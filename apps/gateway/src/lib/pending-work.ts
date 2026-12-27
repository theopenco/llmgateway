import { streamSSE as honoStreamSSE } from "hono/streaming";

import type { SSEStreamingApi } from "hono/streaming";

/**
 * Registry of request work that must finish before shutdown closes the
 * database pool and Redis connections.
 *
 * A streaming handler keeps running after its HTTP connection is gone (client
 * abort, or the client hanging up right after [DONE]), so server.close()
 * returning does NOT mean the billing/logging tail has finished. Closing the
 * pool at that point fails the tail's cost lookups ("Cannot use a pool after
 * calling end on the pool") and loses the request's log entry.
 */
const pending = new Set<Promise<void>>();

export function trackPendingWork<T>(work: Promise<T>): Promise<T> {
	const entry = work.then(
		() => undefined,
		() => undefined,
	);
	pending.add(entry);
	void entry.then(() => pending.delete(entry));
	return work;
}

export function pendingWorkCount(): number {
	return pending.size;
}

/**
 * Waits until all tracked work settles or the timeout elapses.
 * Returns the number of entries still pending.
 */
export async function waitForPendingWork(timeoutMs: number): Promise<number> {
	const deadline = Date.now() + timeoutMs;
	while (pending.size > 0 && Date.now() < deadline) {
		// Entries never reject (failures are swallowed on registration), and the
		// sleep bounds the wait for work registered after this race started.
		await Promise.race([
			Promise.all([...pending]),
			new Promise((resolve) => setTimeout(resolve, 100)),
		]);
	}
	return pending.size;
}

/**
 * Waits for all tracked work before shutdown closes shared dependencies.
 * The timeout is only a diagnostic threshold: closing the database or Redis
 * while work remains would make the pending handlers fail by construction.
 */
export async function drainPendingWork(
	warnAfterMs: number,
	onDelayed: (remaining: number) => void,
): Promise<void> {
	const remaining = await waitForPendingWork(warnAfterMs);
	if (remaining === 0) {
		return;
	}

	onDelayed(remaining);
	while (pending.size > 0) {
		await Promise.all([...pending]);
	}
}

type HonoStreamSSE = typeof honoStreamSSE;

/** Registers a cleanup that runs when the stream callback ends, however it ends. */
type OnStreamEnd = (cleanup: () => void) => void;

type StreamCallback = (
	stream: SSEStreamingApi,
	onEnd: OnStreamEnd,
) => Promise<void>;

async function runStream(
	cb: StreamCallback,
	stream: SSEStreamingApi,
): Promise<void> {
	const cleanups: Array<() => void> = [];
	try {
		await cb(stream, (cleanup) => cleanups.push(cleanup));
	} finally {
		for (const cleanup of cleanups) {
			cleanup();
		}
	}
}

/**
 * Replacement for hono/streaming's streamSSE that tracks the stream callback in
 * the pending-work registry for its full duration. Gateway routes must use this
 * instead of importing from hono/streaming directly, or their post-stream
 * billing/logging tail races graceful shutdown. A timer, or a listener on the
 * request's signal, belongs in `onEnd`: one that is left behind keeps the whole
 * request, body included, for the life of the process.
 */
export const streamSSE = (
	c: Parameters<HonoStreamSSE>[0],
	cb: StreamCallback,
	onError?: Parameters<HonoStreamSSE>[2],
): ReturnType<HonoStreamSSE> =>
	honoStreamSSE(
		c,
		(stream) => trackPendingWork(runStream(cb, stream)),
		onError,
	);
