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
 * The answer is kept per job in Redis; only with blocking on does a request
 * wait for it.
 */

type Action = ImageSafetyOutcome["action"];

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
/** How long an answer is kept; a failed-open scan is retried sooner. */
const RESULT_TTL_SECONDS = 30 * DAY_SECONDS;
const FAILED_OPEN_TTL_SECONDS = 5 * 60;

const inFlight = new Map<string, Promise<Action>>();

function resultKey(jobId: string): string {
	return `video-safety:output:${jobId}`;
}

const ACTIONS = new Set<string>([
	"passed",
	"logged",
	"blocked",
	"failed_open",
	"failed_closed",
]);

async function readResult(jobId: string): Promise<Action | null> {
	try {
		const value = await redisClient.get(resultKey(jobId));
		return value && ACTIONS.has(value) ? (value as Action) : null;
	} catch (error) {
		// Unknown counts as not screened yet: the scan runs again.
		logger.warn("Failed to read a generated video's screening result", {
			videoJobId: jobId,
			error: toError(error),
		});
		return null;
	}
}

async function storeResult(jobId: string, action: Action): Promise<void> {
	// A failed-closed answer is not kept: the next request screens again.
	if (action === "failed_closed") {
		return;
	}
	const ttl =
		action === "failed_open" ? FAILED_OPEN_TTL_SECONDS : RESULT_TTL_SECONDS;
	try {
		await redisClient.set(resultKey(jobId), action, "EX", ttl);
	} catch (error) {
		logger.warn("Failed to store a generated video's screening result", {
			videoJobId: jobId,
			error: toError(error),
		});
	}
}

/** Whether screening blocked this job's video (only read with video safety on). */
export async function isGeneratedVideoBlocked(
	job: ScreenedVideoJob,
): Promise<boolean> {
	if (job.status !== "completed") {
		return false;
	}
	const settings = await getContentFilterSettings();
	if (!isVideoSafetyActive(settings)) {
		return false;
	}
	return (await readResult(job.id)) === "blocked";
}

function startScreening(
	job: ScreenedVideoJob,
	settings: ContentFilterSettings,
	organization: Parameters<typeof startVideoSafetyScan>[0]["organization"],
	loadContent: () => Promise<Response>,
): Promise<Action> | null {
	const started = startVideoSafetyScan({
		videos: [
			{
				index: 0,
				load: async (maxBytes, signal) => {
					const response = await loadContent();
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
			await storeResult(job.id, outcome.action);
			return outcome.action;
		})
		.catch((error: unknown): Action => {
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
 * video safety off. Throws 403 when screening blocked it, 503 when it failed
 * closed; scan-only mode never holds the request.
 */
export async function screenGeneratedVideo(
	job: ScreenedVideoJob,
	/** The full video, as the content endpoint would serve it. */
	loadContent: () => Promise<Response>,
): Promise<void> {
	if (job.status !== "completed") {
		return;
	}
	const settings = await getContentFilterSettings();
	if (!isVideoSafetyActive(settings)) {
		return;
	}
	const organization = await findOrganizationCachedById(job.organizationId);
	if (!organization || !isVideoSafetyActive(settings, organization)) {
		return;
	}
	let action = await readResult(job.id);
	if (action === null) {
		const pending =
			inFlight.get(job.id) ??
			startScreening(job, settings, organization, loadContent);
		// Scan-only mode never holds the request.
		if (!pending || !settings.imageSafety.enforce) {
			return;
		}
		action = await pending;
	}
	if (action === "blocked" && settings.imageSafety.enforce) {
		throw new HTTPException(403, {
			message: GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
		});
	}
	if (action === "failed_closed") {
		throw new HTTPException(503, {
			message:
				"Video screening is temporarily unavailable. Please retry shortly.",
		});
	}
}
