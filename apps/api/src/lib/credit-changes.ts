import { CREDIT_CHANGES_CHANNEL, redisClient } from "@llmgateway/cache";
import { logger } from "@llmgateway/logger";

const watchers = new Map<string, Set<() => void>>();
let subscription: Promise<void> | undefined;

async function subscribe() {
	const client = redisClient.duplicate({
		enableAutoPipelining: false,
		commandTimeout: 3000,
		maxRetriesPerRequest: 1,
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
				watchers.get(id)?.forEach((notify) => notify());
			}
		}
	});
	client.once("end", () => {
		subscription = undefined;
	});
	try {
		await client.subscribe(CREDIT_CHANGES_CHANNEL);
	} catch (error) {
		client.disconnect();
		throw error;
	}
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
		const listeners = watchers.get(id) ?? new Set<() => void>();
		const notify = () => resolve(true);
		listeners.add(notify);
		watchers.set(id, listeners);
		stop.addEventListener(
			"abort",
			() => {
				listeners.delete(notify);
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
