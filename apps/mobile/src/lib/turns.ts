import { ApiError } from "@/api/errors";

export const pause = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Whether the server asked to come back later. */
export function mustWait(error: unknown) {
	return error instanceof ApiError && error.status === 429;
}

/**
 * A workspace makes only so many pictures or videos at once. Work turned away
 * for that goes again each time other work of the same set has finished.
 */
export function takeTurns() {
	const running = new Set<Promise<unknown>>();
	return async <T>(work: () => Promise<T>, onWait?: () => void): Promise<T> => {
		for (;;) {
			const attempt: Promise<T> = work().finally(() => running.delete(attempt));
			running.add(attempt);
			try {
				return await attempt;
			} catch (error) {
				if (!mustWait(error) || !running.size) {
					throw error;
				}
			}
			onWait?.();
			await Promise.race(
				[...running].map((other) => other.catch(() => undefined)),
			);
			// The place comes free a moment after the work is done.
			await pause(1000);
		}
	};
}
