/* eslint-disable no-console */
/**
 * Backfill `child_safety_hourly_stats` for the hours before the gateway began
 * counting, from preserved payloads (text tier) and image/video review hits
 * (hash and classifier tiers). Content-free: reads metadata columns only.
 *
 * Pass the first hour the deployed gateway counted as `--until`; hours from
 * then on hold live counts and must not be overwritten. Re-running replaces
 * the same buckets, so it is idempotent.
 *
 * Usage:
 *   pnpm --filter @llmgateway/scripts backfill-child-safety-stats --until=2026-12-21T10:00:00Z          # dry run
 *   pnpm --filter @llmgateway/scripts backfill-child-safety-stats --until=2026-12-21T10:00:00Z --commit # write
 *
 * Environment:
 *   DATABASE_URL - defaults to local postgres if unset
 */

import {
	childSafetyStatHour,
	computeChildSafetyBackfill,
	writeChildSafetyBackfill,
} from "@llmgateway/db";

function arg(name: string): string | undefined {
	const prefix = `--${name}=`;
	return process.argv
		.find((value) => value.startsWith(prefix))
		?.slice(prefix.length);
}

async function main() {
	const untilArg = arg("until");
	const until = untilArg ? new Date(untilArg) : null;
	if (!until || Number.isNaN(until.getTime())) {
		throw new Error("--until=<ISO time> is required");
	}
	// Whole hours only: a partial hour would overwrite live counts.
	const hour = childSafetyStatHour(until);
	const rows = await computeChildSafetyBackfill(hour);
	const totals: Record<string, number> = {};
	for (const row of rows) {
		totals[row.tier] = (totals[row.tier] ?? 0) + (row.count ?? 1);
	}
	console.log(JSON.stringify({ until: hour.toISOString(), totals }));
	if (!process.argv.includes("--commit")) {
		console.log("Dry run; pass --commit to write.");
		return;
	}
	const buckets = await writeChildSafetyBackfill(rows);
	console.log(`Wrote ${buckets} buckets.`);
}

main()
	.then(() => process.exit(0))
	.catch((error: unknown) => {
		console.error(error);
		process.exit(1);
	});
