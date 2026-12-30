import { logger } from "@llmgateway/logger";

// Work started after an answer, by label, so shutdown can wait for it.
const pending = new Map<Promise<void>, string>();

/**
 * Runs work that must not delay the answer. Shutdown waits for it (see
 * {@link drainBackgroundTasks}); a failure is logged.
 */
export function runInBackground(
	label: string,
	task: () => Promise<unknown>,
): void {
	const run = (async () => {
		try {
			await task();
		} catch (error) {
			logger.error(
				`Background task failed: ${label}`,
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	})();
	pending.set(run, label);
	void run.finally(() => pending.delete(run));
}

/** Waits up to capMs for pending background work and logs what was cut. */
export async function drainBackgroundTasks(capMs: number): Promise<void> {
	if (pending.size === 0) {
		return;
	}
	logger.info("Waiting for background tasks", { count: pending.size });
	let timer: NodeJS.Timeout | undefined;
	const cut = await Promise.race([
		Promise.all(pending.keys()).then(() => false),
		new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(true), capMs);
		}),
	]);
	clearTimeout(timer);
	if (!cut) {
		return;
	}
	const counts = new Map<string, number>();
	for (const label of pending.values()) {
		counts.set(label, (counts.get(label) ?? 0) + 1);
	}
	for (const [label, count] of counts) {
		logger.error(
			"Background task cut at shutdown",
			new Error(`${count} pending: ${label}`),
			{ task: label, count },
		);
	}
}
