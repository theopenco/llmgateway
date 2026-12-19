import { isNotNull, notInArray, or, sql, eq } from "drizzle-orm";

import { db } from "./db.js";
import { modelProviderMapping, systemSetting } from "./schema.js";

import type { AnyColumn, SQL } from "drizzle-orm";

/**
 * `system_setting` row holding the first history bucket (an hour boundary, as
 * an ISO timestamp) written in the exact layout. The worker creates it once.
 * It may be moved to a later hour boundary only while it is still in the
 * future; once it has passed, never move or delete it, since hourly rows are
 * kept and are read relative to it.
 *
 * Before the cutover the minute aggregator merged a mapping's regional traffic
 * into its region-less root row, so a regional request was stored twice. From
 * the cutover on, each request is stored on exactly one mapping row. Both
 * worker versions write the legacy layout before the cutover, so pods of
 * either version can run side by side during a deploy. A pre-change worker
 * still writing after the cutover (a stuck rollout, or a revert) is detected
 * and its minutes rebuilt by the worker's `repairLegacyMinutesAfterCutover`.
 */
export const MAPPING_HISTORY_CUTOVER_SETTING_ID =
	"mapping-history-exact-layout-cutover";

/** The cutover, or null while every row still uses the legacy layout. */
export async function getMappingHistoryCutover(): Promise<Date | null> {
	const [row] = await db
		.select({ value: systemSetting.value })
		.from(systemSetting)
		.where(eq(systemSetting.id, MAPPING_HISTORY_CUTOVER_SETTING_ID));
	return row?.value ? new Date(row.value) : null;
}

/**
 * Keeps every mapping-history row whose requests are not also counted on
 * another row, so summing the rows of a provider counts each request once:
 * legacy regional rows before the cutover are dropped, because their region-less
 * root already holds that traffic. Without a cutover every bucket is legacy.
 *
 * Apply it to any query that sums history across a provider's mappings. Do not
 * apply it to a query scoped to one regional mapping.
 *
 * Regional rows whose mapping row was since deleted are kept: there is no way
 * to tell them apart from other orphans, so their legacy buckets stay doubled.
 */
export function countMappingHistoryOnce(
	table: { modelProviderMappingId: AnyColumn },
	bucket: AnyColumn,
): SQL {
	return or(
		// Never null, so the expression stays negatable.
		sql`${bucket} >= coalesce((select ${systemSetting.value}::timestamp from ${systemSetting} where ${systemSetting.id} = ${MAPPING_HISTORY_CUTOVER_SETTING_ID}), 'infinity'::timestamp)`,
		notInArray(
			table.modelProviderMappingId,
			db
				.select({ id: modelProviderMapping.id })
				.from(modelProviderMapping)
				.where(isNotNull(modelProviderMapping.region)),
		),
	)!;
}
