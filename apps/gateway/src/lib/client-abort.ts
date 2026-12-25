import { isTimeoutError } from "@/lib/timeout-config.js";

/**
 * Await an upstream body read (res.text()/res.json()) but settle immediately
 * when the client disconnects, instead of relying on the fetch AbortSignal to
 * propagate into undici's in-flight body machinery.
 *
 * The abort chain for a body read is long: client socket close -> request
 * signal abort event -> AbortController.abort() -> undici erroring the body
 * stream. The last hop is timing-sensitive: a late abort can be missed
 * entirely (the read then blocks until the fetch timeout fires tens of
 * seconds later) or surface as a generic "terminated" TypeError rather than
 * an AbortError. Racing the read against the client signal directly
 * guarantees a prompt AbortError so a disconnect is always recorded as
 * canceled.
 *
 * When `upstreamController` is undefined (the provider does not support
 * cancellation), the read is returned unchanged: the gateway deliberately
 * finishes reading the upstream response so it can be logged and billed.
 *
 * Aborting `upstreamController` here may overlap a caller's own client-abort
 * listener aborting the same controller; the double abort is intentional
 * (AbortController.abort() is idempotent) so the helper stays safe to use
 * without any external listener wiring.
 */
export function raceClientAbort<T>(
	bodyPromise: Promise<T>,
	clientSignal: AbortSignal,
	upstreamController: AbortController | undefined,
): Promise<T> {
	if (!upstreamController) {
		return bodyPromise;
	}

	let removeListener = () => {};
	const clientAborted = new Promise<never>((_, reject) => {
		const onClientAbort = () => {
			// Tear down the upstream connection too: the losing body read stays
			// pending otherwise and would hold the socket until the fetch timeout.
			upstreamController.abort();
			reject(new DOMException("This operation was aborted", "AbortError"));
		};

		if (clientSignal.aborted) {
			onClientAbort();
			return;
		}
		clientSignal.addEventListener("abort", onClientAbort, { once: true });
		removeListener = () =>
			clientSignal.removeEventListener("abort", onClientAbort);
	});

	// Promise.race keeps handlers attached to the body promise even when the
	// abort wins, so its eventual rejection (e.g. the upstream teardown
	// triggered by upstreamController.abort()) never surfaces as an unhandled
	// rejection.
	return Promise.race([bodyPromise, clientAborted]).finally(removeListener);
}

/**
 * `raceClientAbort` for one read of a stream. What this process already holds
 * is still read after the abort, however many steps it takes to arrive, such as
 * replayed events. A read that waits for the network, or hangs, ends with the
 * current turn of the event loop.
 */
export async function raceStreamRead<T>(
	read: Promise<T>,
	clientSignal: AbortSignal,
	upstreamController: AbortController | undefined,
): Promise<T> {
	try {
		return await raceClientAbort(read, clientSignal, upstreamController);
	} catch (error) {
		if (!upstreamController || !clientSignal.aborted) {
			throw error;
		}
		const turnEnded = new Promise<never>((_, reject) => {
			setImmediate(reject, error);
		});
		return await Promise.race([read, turnEnded]);
	}
}

export async function readErrorBody(
	response: Response,
	clientSignal: AbortSignal,
	upstreamController: AbortController | undefined,
): Promise<string | null> {
	try {
		return await raceClientAbort(
			response.text(),
			clientSignal,
			upstreamController,
		);
	} catch (error) {
		if (upstreamController && clientSignal.aborted) {
			return null;
		}
		return isTimeoutError(error)
			? "Timed out reading the error response body"
			: "Failed to read the error response body";
	}
}

/**
 * True when reading the request body failed because the client disconnected.
 * `@hono/node-server` reports this as a plain error, not an AbortError:
 * "aborted" (ECONNRESET) for a partial upload, and "Body is unusable" when the
 * whole body arrived in several chunks but the client left before it was read.
 */
export function isRequestBodyAbort(
	error: unknown,
	clientSignal: AbortSignal,
): boolean {
	if (!(error instanceof Error) || !clientSignal.aborted) {
		return false;
	}
	return (
		(error instanceof TypeError && error.message === "Body is unusable") ||
		(error.message === "aborted" &&
			"code" in error &&
			error.code === "ECONNRESET") ||
		error.message === "Client connection prematurely closed."
	);
}
