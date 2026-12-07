import { trackPendingWork } from "@/lib/pending-work.js";

import { logger } from "@llmgateway/logger";

import {
	BACKGROUND_TIMEOUT_ERROR,
	backgroundRunTimeoutMs,
	claimBackgroundOutcome,
	isBackgroundCancelled,
	markBackgroundStarted,
	reapplyBackgroundDeletion,
	storeResponse,
	type StoredResponseData,
	type StoredResponseError,
} from "./tools/response-state.js";

// How often a run checks for a cancel received by another gateway instance.
const CANCEL_POLL_INTERVAL_MS = 2_000;

// Runs on this instance, so a cancel received here aborts at once.
const runs = new Map<string, AbortController>();

function runKey(projectId: string, responseId: string): string {
	return `${projectId}:${responseId}`;
}

/** A run failure with the `error` object the failed response carries. */
export class BackgroundResponseError extends Error {
	public constructor(public readonly details: StoredResponseError) {
		super(details.message);
	}
}

export interface BackgroundRun {
	responseId: string;
	projectId: string;
	/** When the response was queued; the run's deadline counts from it. */
	queuedAtMs: number;
	/** Runs the request and returns the response to store. */
	execute: (signal: AbortSignal) => Promise<StoredResponseData>;
	/** The failed response to store for an error. */
	failed: (error: StoredResponseError) => StoredResponseData;
	/** Runs after a completed or incomplete response is stored. */
	onFinished?: (outcome: StoredResponseData) => Promise<void>;
}

/**
 * Run a queued background response. The run stores its outcome under the
 * response's id unless a cancel (or delete) claimed the outcome first, and is
 * tracked as pending work so graceful shutdown waits for it.
 */
export function startBackgroundResponse(run: BackgroundRun): Promise<void> {
	return trackPendingWork(runBackgroundResponse(run));
}

/**
 * Cancel a queued or running background response. Returns false when its
 * outcome was already claimed (it finished, or was cancelled before).
 */
export async function cancelBackgroundResponse(
	responseId: string,
	projectId: string,
): Promise<boolean> {
	if (!(await claimBackgroundOutcome(responseId, projectId, "cancelled"))) {
		return false;
	}
	runs.get(runKey(projectId, responseId))?.abort();
	return true;
}

async function runBackgroundResponse(run: BackgroundRun): Promise<void> {
	const { responseId, projectId } = run;
	const key = runKey(projectId, responseId);
	const controller = new AbortController();
	runs.set(key, controller);

	const deadline = run.queuedAtMs + backgroundRunTimeoutMs();
	const deadlineTimer = setTimeout(
		() => controller.abort(),
		Math.max(0, deadline - Date.now()),
	);
	const cancelPoll = setInterval(() => {
		isBackgroundCancelled(responseId, projectId).then(
			(cancelled) => {
				if (cancelled) {
					controller.abort();
				}
			},
			(error: unknown) => {
				logger.warn("Failed to check background response cancel", {
					responseId,
					error,
				});
			},
		);
	}, CANCEL_POLL_INTERVAL_MS);

	try {
		if (await isBackgroundCancelled(responseId, projectId)) {
			return;
		}
		await markBackgroundStarted(responseId, projectId);

		let outcome: StoredResponseData;
		try {
			outcome = await run.execute(controller.signal);
		} catch (error) {
			if (!(error instanceof BackgroundResponseError)) {
				logger.error("Background response failed", { responseId, error });
			}
			outcome = run.failed(
				error instanceof BackgroundResponseError
					? error.details
					: { code: "server_error", message: "The response failed." },
			);
		}
		if (Date.now() >= deadline) {
			outcome = run.failed(BACKGROUND_TIMEOUT_ERROR);
		}

		// A cancel that won the claim keeps the cancelled response: the request
		// itself was still logged and billed once by the chat handler.
		if (!(await claimBackgroundOutcome(responseId, projectId, "finished"))) {
			return;
		}
		if (!(await storeResponse(responseId, outcome, projectId))) {
			logger.error("Failed to store background response", { responseId });
		} else if (
			outcome.status === "completed" ||
			outcome.status === "incomplete"
		) {
			await run.onFinished?.(outcome);
		}
		await reapplyBackgroundDeletion(responseId, projectId);
	} catch (error) {
		logger.error("Background response run failed", { responseId, error });
	} finally {
		clearTimeout(deadlineTimer);
		clearInterval(cancelPoll);
		runs.delete(key);
	}
}
