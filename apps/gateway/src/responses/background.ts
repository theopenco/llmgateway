import { trackPendingWork } from "@/lib/pending-work.js";
import { requestLogContext } from "@/lib/request-log-context.js";

import { logger } from "@llmgateway/logger";

import {
	BACKGROUND_FAILED_ERROR,
	BACKGROUND_HEARTBEAT_INTERVAL_MS,
	BACKGROUND_INTERRUPTED_ERROR,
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

// Attempts at storing a run's outcome, with a growing delay between them.
const STORE_ATTEMPTS = 3;
const STORE_RETRY_DELAY_MS = 500;

/** Why a run was aborted: a cancel, its deadline, or this pod shutting down. */
type AbortReason = "cancelled" | "deadline" | "interrupted";

// Runs on this instance, so a cancel received here aborts at once.
const runs = new Map<string, (reason: AbortReason) => void>();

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
}

/**
 * Run a queued background response. The run stores its outcome under the
 * response's id unless a cancel (or delete) claimed the outcome first, and is
 * tracked as pending work so graceful shutdown waits for it.
 *
 * The run outlives the request that queued it, so it leaves that request's log
 * context: its chat call is logged on its own, and a rejection of it before
 * the chat handler runs (a rate or concurrency limit) still gets its own row.
 */
export function startBackgroundResponse(run: BackgroundRun): Promise<void> {
	return requestLogContext.exit(() =>
		trackPendingWork(runBackgroundResponse(run)),
	);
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
	runs.get(runKey(projectId, responseId))?.("cancelled");
	return true;
}

/** Background runs on this instance that have not finished. */
export function backgroundRunCount(): number {
	return runs.size;
}

/**
 * Wait until this instance's background runs finish or the timeout elapses.
 * Returns the number still running.
 */
export async function waitForBackgroundRuns(
	timeoutMs: number,
): Promise<number> {
	const deadline = Date.now() + timeoutMs;
	while (runs.size > 0 && Date.now() < deadline) {
		await new Promise((resolve) =>
			setTimeout(resolve, Math.min(1_000, deadline - Date.now())),
		);
	}
	return runs.size;
}

/**
 * Interrupt every background run on this instance, for graceful shutdown. Each
 * aborts its chat call, which the chat handler still logs and bills as a
 * cancelled request, and stores its response as failed. Returns the number
 * of runs interrupted; they settle as pending work.
 */
export function abortBackgroundRuns(): number {
	const count = runs.size;
	for (const abort of runs.values()) {
		abort("interrupted");
	}
	return count;
}

/** The error a run aborted for `reason` fails with; none for a cancel. */
function abortError(
	reason: AbortReason | undefined,
): StoredResponseError | undefined {
	switch (reason) {
		case "deadline":
			return BACKGROUND_TIMEOUT_ERROR;
		case "interrupted":
			return BACKGROUND_INTERRUPTED_ERROR;
		default:
			return undefined;
	}
}

async function runBackgroundResponse(run: BackgroundRun): Promise<void> {
	const { responseId, projectId } = run;
	const key = runKey(projectId, responseId);
	const controller = new AbortController();
	let abortReason: AbortReason | undefined;
	const abort = (reason: AbortReason) => {
		if (!controller.signal.aborted) {
			abortReason = reason;
			controller.abort();
		}
	};
	runs.set(key, abort);

	const deadline = run.queuedAtMs + backgroundRunTimeoutMs();
	const deadlineTimer = setTimeout(
		() => abort("deadline"),
		Math.max(0, deadline - Date.now()),
	);
	const cancelPoll = setInterval(() => {
		isBackgroundCancelled(responseId, projectId).then(
			(cancelled) => {
				if (cancelled) {
					abort("cancelled");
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
	let heartbeat: ReturnType<typeof setInterval> | undefined;

	// A cancel that won the claim keeps the cancelled response: the request
	// itself was still logged and billed once by the chat handler.
	const finish = async (outcome: StoredResponseData) => {
		if (!(await claimBackgroundOutcome(responseId, projectId, "finished"))) {
			return;
		}
		// The claim is taken, so nothing else will store this outcome: retry a
		// failed write. If every attempt fails, the record stays pending with no
		// heartbeat, so it reads as failed within the heartbeat bound.
		for (let attempt = 1; ; attempt++) {
			if (await storeResponse(responseId, outcome, projectId)) {
				break;
			}
			if (attempt === STORE_ATTEMPTS) {
				logger.error("Failed to store background response", { responseId });
				break;
			}
			await new Promise((resolve) =>
				setTimeout(resolve, STORE_RETRY_DELAY_MS * attempt),
			);
		}
		await reapplyBackgroundDeletion(responseId, projectId);
	};

	try {
		try {
			if (await isBackgroundCancelled(responseId, projectId)) {
				return;
			}
			await markBackgroundStarted(responseId, projectId);
		} catch (error) {
			// Nothing ran, so nothing was billed. Fail the response now instead of
			// leaving it queued until it reads as stale.
			logger.error("Failed to start background response", {
				responseId,
				error,
			});
			await finish(run.failed(BACKGROUND_FAILED_ERROR));
			return;
		}

		// Readers fail a response whose heartbeat stops (its pod died) long
		// before the run's deadline.
		heartbeat = setInterval(() => {
			markBackgroundStarted(responseId, projectId).catch((error: unknown) => {
				logger.warn("Failed to write background response heartbeat", {
					responseId,
					error,
				});
			});
		}, BACKGROUND_HEARTBEAT_INTERVAL_MS);

		let outcome: StoredResponseData;
		try {
			outcome = await run.execute(controller.signal);
		} catch (error) {
			// Only a call the abort stopped fails with the abort's reason; an
			// outcome that arrived despite a late abort is kept as it is.
			const aborted = abortError(abortReason);
			if (!aborted && !(error instanceof BackgroundResponseError)) {
				logger.error("Background response failed", { responseId, error });
			}
			outcome = run.failed(
				aborted ??
					(error instanceof BackgroundResponseError
						? error.details
						: BACKGROUND_FAILED_ERROR),
			);
		}

		await finish(outcome);
	} catch (error) {
		logger.error("Background response run failed", { responseId, error });
	} finally {
		clearTimeout(deadlineTimer);
		clearInterval(cancelPoll);
		clearInterval(heartbeat);
		runs.delete(key);
	}
}
