import { vi } from "vitest";

import { lockCheckCoverage } from "@/lib/internal-check-coverage.js";

import { db, eq, sql, tables } from "@llmgateway/db";

/**
 * Runs `request` while another save has the provider's credentials locked and
 * `keyId` switched off, not committed yet. That one commits once the request
 * waits for the lock, or is through without waiting. `beforeCommit` is what else
 * that save does by then.
 */
export async function whileSwitchingOff<T>(
	provider: string,
	keyId: string,
	request: () => Promise<T>,
	beforeCommit?: (tx: Pick<typeof db, "select" | "update">) => Promise<unknown>,
): Promise<T> {
	const { result } = await db.transaction(async (tx) => {
		await lockCheckCoverage(tx, provider);
		await tx
			.update(tables.providerKey)
			.set({ status: "inactive" })
			.where(eq(tables.providerKey.id, keyId));
		let done = false;
		const running = request().finally(() => {
			done = true;
		});
		await vi.waitUntil(
			async () => {
				const { rows } = await tx.execute<{ pid: number }>(
					sql`SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
				);
				return done || rows.length > 0;
			},
			{ timeout: 5000, interval: 20 },
		);
		await beforeCommit?.(tx);
		// Wrapped, so the transaction does not wait for a request waiting for it.
		return { result: running };
	});
	return await result;
}
