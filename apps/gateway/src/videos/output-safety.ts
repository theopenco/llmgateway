import { HTTPException } from "hono/http-exception";

import {
	isVideoSafetyActive,
	readVideoBody,
	startVideoSafetyScan,
} from "@/chat/tools/video-safety.js";
import {
	findOrganizationCachedById,
	getContentFilterSettings,
} from "@/lib/cached-queries.js";

import { redisClient } from "@llmgateway/cache";
import { logger, toError } from "@llmgateway/logger";
import { GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE } from "@llmgateway/shared";

import type { ImageSafetyOutcome } from "@/chat/tools/image-safety.js";
import type { ContentFilterSettings } from "@llmgateway/shared";

/**
 * Generated videos are screened once, when their content is first served by
 * the gateway (the moderation service is reachable only from gateway pods).
 * The service's decision is kept per job in Redis, so turning blocking on
 * later still applies it; only with blocking on does a request wait.
 */

/** What is kept per job: the decision, not the action it led to. */
type Verdict = "block" | "allow" | "failed_open";
/** A fresh scan can also fail closed, which is never kept. */
type ScreeningResult = Verdict | "failed_closed";

export interface ScreenedVideoJob {
	id: string;
	status: string;
	organizationId: string;
	projectId: string;
	apiKeyId: string;
	requestId: string;
	model: string;
	usedProvider: string;
}

const DAY_SECONDS = 24 * 60 * 60;
/** How long a decision is kept; a failed-open scan is retried sooner. */
const RESULT_TTL_SECONDS = 30 * DAY_SECONDS;
const FAILED_OPEN_TTL_SECONDS = 5 * 60;

const inFlight = new Map<string, Promise<ScreeningResult>>();

function resultKey(jobId: string): string {
	return `video-safety:output:${jobId}`;
}

const VERDICTS = new Set<string>(["block", "allow", "failed_open"]);

function toResult(outcome: ImageSafetyOutcome): ScreeningResult {
	switch (outcome.action) {
		case "blocked":
			return "block";
		case "logged":
			// Scan-only: keep what the service decided, for when blocking is on.
			return outcome.decision === "block" ? "block" : "allow";
		case "passed":
			return "allow";
		case "failed_open":
		case "failed_closed":
			return outcome.action;
	}
}

async function readResult(jobId: string): Promise<Verdict | null> {
	try {
		const value = await redisClient.get(resultKey(jobId));
		return value && VERDICTS.has(value) ? (value as Verdict) : null;
	} catch (error) {
		// Unknown counts as not screened yet: the scan runs again.
		logger.warn("Failed to read a generated video's screening result", {
			videoJobId: jobId,
			error: toError(error),
		});
		return null;
	}
}

async function storeResult(
	jobId: string,
	result: ScreeningResult,
): Promise<void> {
	// A failed-closed answer is not kept: the next request screens again.
	if (result === "failed_closed") {
		return;
	}
	const ttl =
		result === "failed_open" ? FAILED_OPEN_TTL_SECONDS : RESULT_TTL_SECONDS;
	try {
		await redisClient.set(resultKey(jobId), result, "EX", ttl);
	} catch (error) {
		logger.warn("Failed to store a generated video's screening result", {
			videoJobId: jobId,
			error: toError(error),
		});
	}
}

/**
 * Settings and organization when screening applies to this job (video safety
 * on, the organization not exempt), else null.
 */
async function screeningPolicy(job: ScreenedVideoJob) {
	if (job.status !== "completed") {
		return null;
	}
	const settings = await getContentFilterSettings();
	if (!isVideoSafetyActive(settings)) {
		return null;
	}
	const organization = await findOrganizationCachedById(job.organizationId);
	if (!organization || !isVideoSafetyActive(settings, organization)) {
		return null;
	}
	return { settings, organization };
}

/** Whether blocking is on and screening blocked this job's video. */
export async function isGeneratedVideoBlocked(
	job: ScreenedVideoJob,
): Promise<boolean> {
	const policy = await screeningPolicy(job);
	if (!policy?.settings.imageSafety.enforce) {
		return false;
	}
	return (await readResult(job.id)) === "block";
}

function startScreening(
	job: ScreenedVideoJob,
	settings: ContentFilterSettings,
	organization: Parameters<typeof startVideoSafetyScan>[0]["organization"],
	loadContent: (signal: AbortSignal) => Promise<Response>,
): Promise<ScreeningResult> | null {
	const started = startVideoSafetyScan({
		videos: [
			{
				index: 0,
				load: async (maxBytes, signal) => {
					const response = await loadContent(signal);
					if (!response.ok) {
						await response.body?.cancel();
						throw new Error(`Video content returned ${response.status}`);
					}
					return {
						bytes: await readVideoBody(response, maxBytes, signal),
						mimeType:
							response.headers.get("content-type")?.split(";")[0]?.trim() ||
							null,
					};
				},
			},
		],
		direction: "output",
		settings,
		organization,
		context: {
			requestId: job.requestId,
			organizationId: job.organizationId,
			projectId: job.projectId,
			apiKeyId: job.apiKeyId,
		},
		// Zero data retention rejects video requests.
		origin: { endpoint: "videos", model: job.model, zeroDataRetention: false },
		provider: job.usedProvider,
		// The scan outlives the request that started it.
		signal: new AbortController().signal,
	});
	if (!started) {
		return null;
	}
	const pending = started.outcome
		.then(async (outcome) => {
			const result = toResult(outcome);
			await storeResult(job.id, result);
			return result;
		})
		.catch((error: unknown): ScreeningResult => {
			// The scan settles on its own; this guards the background path.
			logger.error("Generated video screening rejected", toError(error), {
				videoJobId: job.id,
			});
			return "failed_open";
		})
		.finally(() => inFlight.delete(job.id));
	inFlight.set(job.id, pending);
	return pending;
}

/**
 * Screens a completed job's video before its bytes are served. No-op with
 * video safety off or for an exempt organization. With blocking on, throws
 * 403 when the service blocked it and 503 when screening failed closed;
 * scan-only mode never holds the request.
 */
export async function screenGeneratedVideo(
	job: ScreenedVideoJob,
	/** The full video, as the content endpoint would serve it. */
	loadContent: (signal: AbortSignal) => Promise<Response>,
): Promise<void> {
	const policy = await screeningPolicy(job);
	if (!policy) {
		return;
	}
	const { settings, organization } = policy;
	let result: ScreeningResult | null = await readResult(job.id);
	if (result === null) {
		const pending =
			inFlight.get(job.id) ??
			startScreening(job, settings, organization, loadContent);
		// Scan-only mode never holds the request.
		if (!pending || !settings.imageSafety.enforce) {
			return;
		}
		result = await pending;
	}
	if (!settings.imageSafety.enforce) {
		return;
	}
	if (result === "block") {
		throw new HTTPException(403, {
			message: GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
		});
	}
	if (result === "failed_closed") {
		throw new HTTPException(503, {
			message:
				"Video screening is temporarily unavailable. Please retry shortly.",
		});
	}
}
