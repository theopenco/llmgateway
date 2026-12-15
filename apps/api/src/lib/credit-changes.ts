import { CREDIT_CHANGES_CHANNEL, redisClient } from "@llmgateway/cache";
import { logger } from "@llmgateway/logger";

const watchers = new Map<string, Set<(changed: boolean) => void>>();
let subscription: Promise<unknown> | undefined;

function subscribe() {
	const client = redisClient.duplicate({
		enableAutoPipelining: false,
		commandTimeout: 3000,
		autoResubscribe: false,
		retryStrategy: () => null,
	});
	client.on("error", (error) =>
		logger.warn("Credit subscription failed", { error }),
	);
	client.on("message", (_, payload) => {
		let ids: unknown;
		try {
			ids = JSON.parse(payload);
		} catch {
			return;
		}
		if (Array.isArray(ids)) {
			for (const id of ids) {
				watchers.get(id)?.forEach((notify) => notify(true));
			}
		}
	});
	const ready = client.subscribe(CREDIT_CHANGES_CHANNEL);
	const reset = () => {
		if (subscription !== ready) {
			return;
		}
		subscription = undefined;
		for (const listeners of watchers.values()) {
			listeners.forEach((notify) => notify(false));
		}
	};
	client.once("end", reset);
	void ready.catch(() => {
		reset();
		client.disconnect();
	});
	return ready;
}

export async function watchCreditChanges(id: string, signal: AbortSignal) {
	subscription ??= subscribe();
	await subscription;
	const controller = new AbortController();
	const stop = AbortSignal.any([
		signal,
		controller.signal,
		AbortSignal.timeout(20_000),
	]);
	const changed = new Promise<boolean>((resolve) => {
		if (stop.aborted) {
			resolve(false);
			return;
		}
		const listeners = watchers.get(id) ?? new Set<(changed: boolean) => void>();
		listeners.add(resolve);
		watchers.set(id, listeners);
		stop.addEventListener(
			"abort",
			() => {
				listeners.delete(resolve);
				if (listeners.size === 0) {
					watchers.delete(id);
				}
				resolve(false);
			},
			{ once: true },
		);
	});
	return { changed, close: () => controller.abort() };
}
