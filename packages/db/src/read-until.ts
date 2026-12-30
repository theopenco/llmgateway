import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";

import { pool } from "./db.js";

import type { PoolClient } from "pg";

type ReadTransaction = Parameters<
	Parameters<NodePgDatabase["transaction"]>[0]
>[0];

/**
 * Runs `read` in a read-only transaction that is over by `deadline` (epoch ms),
 * counting the wait for a pool connection. Rejects at the deadline whatever it is
 * waiting for: a connection that comes later goes back unused, and one in use is
 * closed, so nothing is sent on it any more. Postgres cancels a statement still
 * running by the same deadline.
 */
export async function readUntil<T>(
	deadline: number,
	read: (tx: ReadTransaction) => Promise<T>,
): Promise<T> {
	const timeLeft = () => {
		// Whole milliseconds, as Postgres reads 0 as no timeout.
		const left = Math.floor(deadline - Date.now());
		if (left < 1) {
			throw new Error("Database read ran out of time");
		}
		return left;
	};
	const initial = timeLeft();
	let client: PoolClient | undefined;
	let expired = false;

	const run = async () => {
		const acquired = await pool.connect();
		if (expired) {
			acquired.release();
			throw new Error("Database read ran out of time");
		}
		client = acquired;
		try {
			timeLeft();
			return await drizzle({ client: acquired }).transaction(
				async (tx) => {
					await tx.execute(
						sql`select set_config('statement_timeout', ${String(timeLeft())}, true)`,
					);
					timeLeft();
					return await read(tx);
				},
				{ accessMode: "read only" },
			);
		} finally {
			// Unset once the deadline has closed it.
			client?.release();
			client = undefined;
		}
	};

	let timer: NodeJS.Timeout | undefined;
	const expiry = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			expired = true;
			const active = client;
			client = undefined;
			active?.release(true);
			reject(new Error("Database read ran out of time"));
		}, initial);
	});
	try {
		return await Promise.race([run(), expiry]);
	} finally {
		clearTimeout(timer);
	}
}
