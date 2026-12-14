import {
	fanOutCacheInvalidation,
	redisClient,
	resetSwrLocalMirrorClaims,
	SWR_PREFIX,
	waitForCacheInvalidationFanout,
} from "@llmgateway/cache";
import { logger } from "@llmgateway/logger";

import type { Redis } from "ioredis";

const SCAN_COUNT = 500;
const CLEAR_FANOUT_TIMEOUT_MS = 60_000;

// Everything that holds serialized database rows: the Drizzle query cache with
// its table/tag indices, and the SWR fallback mirrors.
//
// Indices before rows: a row cached between the two scans would otherwise keep
// its row key (written after that scan) while losing the index entry that makes
// it evictable, leaving it readable until its TTL. The reverse leaves only an
// index entry pointing at a deleted key, which costs nothing.
function rowCachePatterns(): string[] {
	return [
		"drizzle:table_keys:*",
		"drizzle:tags:*",
		"drizzle:tables:*",
		"drizzle:cache:*",
		`${SWR_PREFIX}*`,
	];
}

async function unlinkByPattern(
	client: Redis,
	pattern: string,
): Promise<number> {
	let cursor = "0";
	let removed = 0;

	do {
		const [next, keys] = await client.scan(
			cursor,
			"MATCH",
			pattern,
			"COUNT",
			SCAN_COUNT,
		);
		cursor = next;
		if (keys.length > 0) {
			await client.unlink(...keys);
			removed += keys.length;
		}
	} while (cursor !== "0");

	return removed;
}

/**
 * Drop every cached database row.
 *
 * Called after migrations apply so rows cached under the previous column layout
 * cannot be served to code that expects the new one. SCAN rather than KEYS, so
 * this is safe to run against a production Redis.
 *
 * Best-effort: cache entries expire on their own TTL, so a Redis hiccup here
 * must not fail a deploy.
 */
export async function clearRowCaches(): Promise<void> {
	try {
		let removed = 0;
		await fanOutCacheInvalidation(
			"clearRowCaches",
			redisClient,
			async (client) => {
				let removedHere = 0;
				for (const pattern of rowCachePatterns()) {
					removedHere += await unlinkByPattern(client, pattern);
				}
				if (client === redisClient) {
					removed = removedHere;
				}
			},
			// A full SCAN of a remote Redis takes longer than one eviction.
			{ timeoutMs: CLEAR_FANOUT_TIMEOUT_MS },
		);
		resetSwrLocalMirrorClaims();
		logger.info("Cleared cached database rows", { removed });
	} catch (error) {
		logger.error(
			"Error clearing cached database rows",
			error instanceof Error ? error : new Error(String(error)),
		);
	} finally {
		// The migration CLI exits right after this returns.
		await waitForCacheInvalidationFanout();
	}
}
