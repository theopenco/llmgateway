import type { LogInsertData } from "@llmgateway/db";

/**
 * Watches for the log row an in-process call publishes under a known id, so the
 * caller learns what that call was billed from the chat handler's own
 * accounting at the moment it logs.
 *
 * A background response needs the billed usage of its chat hop even when the
 * hop was cancelled or failed, and the chat reply then carries none. Reading
 * the log table back is not a reliable source: rows reach it (and are billed)
 * through the log queue and the worker, seconds later or longer under load.
 * Every row instead passes through `insertLog` as it is published, which hands
 * it to the watcher registered for its id. The watch is keyed by the row's id
 * rather than by async context, so it holds no matter which callback the chat
 * handler logs from; the hop's final row carries the response id (see
 * `ResponsesContext`), and nothing outside this process can log under it.
 */
export class HopLogWatcher {
	/** The published final (non-retried) row, once there is one. */
	public row: LogInsertData | undefined;
	/**
	 * Publishing the final row failed. The queue may still have taken it (a
	 * lost reply), so whether the call was billed is unknown.
	 */
	public unpublished = false;
	private readonly pending = new Set<Promise<unknown>>();

	public constructor(public readonly logId: string) {}

	public record(row: LogInsertData): void {
		this.row = row;
	}

	/** A write of this id's row that publishes after its call has returned. */
	public track(write: Promise<unknown>): void {
		this.pending.add(write);
		const settle = () => {
			this.pending.delete(write);
		};
		write.then(settle, settle);
	}

	/**
	 * Wait for writes still publishing this id's row. Returns false when some
	 * are still pending after `timeoutMs`.
	 */
	public async settled(timeoutMs: number): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (this.pending.size > 0) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				return false;
			}
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				Promise.allSettled([...this.pending]),
				new Promise((resolve) => {
					timer = setTimeout(resolve, remaining);
				}),
			]);
			clearTimeout(timer);
		}
		return true;
	}

	public close(): void {
		if (watchers.get(this.logId) === this) {
			watchers.delete(this.logId);
		}
	}
}

const watchers = new Map<string, HopLogWatcher>();

/** Watch for the row logged under `logId` until the watcher is closed. */
export function watchHopLog(logId: string): HopLogWatcher {
	const watcher = new HopLogWatcher(logId);
	watchers.set(logId, watcher);
	return watcher;
}

/** Called by `insertLog` for every row it published. */
export function recordHopLog(row: LogInsertData): void {
	if (row.id && row.retried !== true) {
		watchers.get(row.id)?.record(row);
	}
}

/** Called by `insertLog` when publishing a row failed. */
export function recordUnpublishedHopLog(row: LogInsertData): void {
	if (row.id && row.retried !== true) {
		const watcher = watchers.get(row.id);
		if (watcher) {
			watcher.unpublished = true;
		}
	}
}

/**
 * Called where a row is published after its request returned (the chat
 * handler defers a row until a background content filter settles), so a
 * watcher waits for it instead of concluding nothing was logged.
 */
export function trackHopLogWrite(
	logId: string | undefined,
	write: Promise<unknown>,
): void {
	if (logId) {
		watchers.get(logId)?.track(write);
	}
}
