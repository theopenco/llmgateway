export interface CachedLoad<T> {
	value: T | undefined;
	/** Set when the last load failed and there is no earlier value to serve. */
	error?: unknown;
}

interface Entry<T> {
	value: T | undefined;
	error?: unknown;
	expiresAt: number;
	pending?: Promise<void>;
}

export interface LoadCacheOptions<T> {
	load: (key: string) => Promise<T | undefined>;
	ttlMs: number;
	/** How long a failed load is remembered before the next attempt. */
	errorTtlMs: number;
	maxEntries?: number;
	/** Called once per failed load, not on every read of the cached failure. */
	onLoadError?: (error: unknown, key: string) => void;
	now?: () => number;
}

/**
 * Per-process cache for third-party loads made while rendering. Concurrent
 * reads share one load, failures are cached for `errorTtlMs`, and a failed
 * refresh keeps serving the last good value.
 */
export function createLoadCache<T>({
	load,
	ttlMs,
	errorTtlMs,
	maxEntries = 100,
	onLoadError,
	now = Date.now,
}: LoadCacheOptions<T>) {
	const entries = new Map<string, Entry<T>>();

	const store = (key: string, entry: Entry<T>) => {
		entries.delete(key);
		entries.set(key, entry);
		if (entries.size > maxEntries) {
			const oldest = entries.keys().next().value;
			if (oldest !== undefined) {
				entries.delete(oldest);
			}
		}
	};

	const refresh = async (key: string, previous: Entry<T> | undefined) => {
		try {
			const value = await load(key);
			store(key, { value, expiresAt: now() + ttlMs });
		} catch (error) {
			onLoadError?.(error, key);
			const value = previous?.value;
			store(key, {
				value,
				error: value === undefined ? error : undefined,
				expiresAt: now() + errorTtlMs,
			});
		}
	};

	return async (key: string): Promise<CachedLoad<T>> => {
		const entry = entries.get(key);
		let pending = entry?.pending;
		if (!pending && (!entry || entry.expiresAt <= now())) {
			// Deferred so `store` in refresh always runs after this entry is set.
			pending = Promise.resolve().then(() => refresh(key, entry));
			store(key, {
				value: entry?.value,
				error: entry?.error,
				expiresAt: entry?.expiresAt ?? 0,
				pending,
			});
		}
		if (pending) {
			await pending;
		}
		const current = entries.get(key);
		return { value: current?.value, error: current?.error };
	};
}
