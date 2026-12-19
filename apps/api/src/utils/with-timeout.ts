/**
 * Rejects with `createError()` when `promise` has not settled within `ms`. The
 * underlying operation keeps running; only the wait is bounded.
 */
export function withTimeout<T>(
	promise: Promise<T>,
	ms: number,
	createError: () => Error,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(createError()), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
