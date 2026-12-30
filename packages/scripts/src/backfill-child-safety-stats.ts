/* eslint-disable no-console */
/**
 * Backfill `child_safety_hourly_stats` for the hours before the gateway began
 * counting, from preserved payloads (text tier) and image/video review hits
 * (hash and classifier tiers). Content-free: reads metadata columns only.
 *
 * Pass the first hour the deployed gateway counted as `--until`. Hours from
 * the first live-counted hour on are never written, whatever `--until` says,
 * and live buckets are never overwritten. Re-running replaces the same
 * backfilled buckets, so it is idempotent.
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
	firstLiveChildSafetyHour,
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
	if (until.getTime() > Date.now()) {
		throw new Error("--until must not be in the future");
	}
	// Whole hours only, and never past the first live-counted hour.
	const firstLive = await firstLiveChildSafetyHour();
	const requested = childSafetyStatHour(until);
	const hour =
		firstLive && firstLive.getTime() < requested.getTime()
			? firstLive
			: requested;
	if (hour !== requested) {
		console.log(
			`--until is after the first live hour; using ${hour.toISOString()}.`,
		);
	}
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
	const { written, skipped } = await writeChildSafetyBackfill(rows);
	console.log(`Wrote ${written} buckets, skipped ${skipped} live ones.`);
}

main()
	.then(() => process.exit(0))
	.catch((error: unknown) => {
		console.error(error);
		process.exit(1);
	});
