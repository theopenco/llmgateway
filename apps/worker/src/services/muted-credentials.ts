import {
	and,
	eq,
	gte,
	inArray,
	log,
	providerKey,
	readUntil,
	sql,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import {
	excludeAirsideInference,
	excludeGatewayContentFilterBlocks,
	excludeRecoveredSameProviderRegionRetry,
} from "./log-filters.js";

import type { MappingErrorCounts } from "./model-error-rate-alerts.js";

type AlertCounts = Omit<
	MappingErrorCounts,
	"mappingId" | "modelId" | "providerId" | "region"
>;

export interface MutedCredential {
	id: string;
	provider: string;
}

// Separate from the time for counting, so neither can use up the other's.
const MUTED_LOOKUP_TIMEOUT_MS = 2_000;

// How long the last list read may stand in. Bounded so that a lookup that keeps
// failing, or a worker whose turn comes round rarely, cannot hide failures of a
// credential included again long ago.
const LAST_KNOWN_MAX_AGE_MS = 10 * 60_000;

export interface MutedCredentials {
	credentials: MutedCredential[];
	/** False when the setting could not be read, so `credentials` may be wrong. */
	current: boolean;
}

let lastKnown: { credentials: MutedCredential[]; readAt: number } | undefined;

export function resetLastKnownMutedCredentials(): void {
	lastKnown = undefined;
}

/**
 * The managed credentials excluded from error alerts, of any status: a key
 * turned off since still has requests in the window. Every mapping is judged even
 * when they cannot be read in time: with the list this process read last if that
 * is recent, else with none excluded. An unwanted alert beats a missed one.
 */
export async function readMutedCredentials(): Promise<MutedCredentials> {
	const now = Date.now();
	try {
		const credentials = await readUntil(
			now + MUTED_LOOKUP_TIMEOUT_MS,
			async (tx) =>
				await tx
					.select({ id: providerKey.id, provider: providerKey.provider })
					.from(providerKey)
					.where(
						and(
							eq(providerKey.managed, true),
							eq(providerKey.excludeFromErrorAlerts, true),
						),
					),
		);
		lastKnown = { credentials, readAt: now };
		return { credentials, current: true };
	} catch (error) {
		const recent =
			lastKnown && now - lastKnown.readAt <= LAST_KNOWN_MAX_AGE_MS
				? lastKnown
				: undefined;
		logger.error(
			recent
				? "Could not read which credentials are excluded from error alerts; using the last known ones"
				: "Could not read which credentials are excluded from error alerts; excluding none",
			error instanceof Error ? error : new Error(String(error)),
			{ credentials: recent?.credentials.length ?? 0 },
		);
		return { credentials: recent?.credentials ?? [], current: false };
	}
}

const mappingOf = (usedModel: string) => usedModel.split(":")[0];

/**
 * Every `used_model` of the mappings the credentials served since `start`. The
 * regional names come from `log` itself, as the catalogue can drop a region whose
 * requests still count. That steps from name to name in the used_model index, so
 * it reads one entry per name, not per log.
 */
async function readAffectedModels(
	mutedKeyIds: string[],
	start: Date,
	deadline: number,
): Promise<string[]> {
	return await readUntil(deadline, async (tx) => {
		const { rows } = await tx.execute<{ used_model: string }>(sql`
			with recursive affected as (
				select distinct split_part(${log.usedModel}, ':', 1) as mapping
				from ${log}
				where ${inArray(log.providerKeyId, mutedKeyIds)}
					and ${gte(log.createdAt, start)}
			), names as (
				(select used_model from ${log} order by used_model limit 1)
				union all
				select (
					select next.used_model from ${log} as next
					where next.used_model > names.used_model
					order by next.used_model limit 1
				)
				from names where names.used_model is not null
			)
			select used_model from names
			where split_part(used_model, ':', 1) in (select mapping from affected)
		`);
		return rows.map((row) => row.used_model);
	});
}

/** What the mapping history counts, from `log` and without the credentials. */
async function readCountsWithout(
	mutedKeyIds: string[],
	usedModels: string[],
	start: Date,
	deadline: number,
): Promise<Map<string, AlertCounts>> {
	const mapping = sql<string>`split_part(${log.usedModel}, ':', 1)`;
	const count = (condition: ReturnType<typeof sql>) =>
		sql`count(*) filter (where ${condition})`.mapWith(Number);
	const gatewayError = sql`${log.unifiedFinishReason} = 'gateway_error'`;
	const upstreamError = sql`${log.unifiedFinishReason} = 'upstream_error'`;
	const retried = sql`${log.retried} = true`;
	const rows = await readUntil(
		deadline,
		async (tx) =>
			await tx
				.select({
					mapping,
					logsCount: sql`count(*)`.mapWith(Number),
					cachedCount: count(sql`${log.cached} = true`),
					clientErrorsCount: count(
						sql`${log.unifiedFinishReason} = 'client_error'`,
					),
					gatewayErrorsCount: count(gatewayError),
					upstreamErrorsCount: count(upstreamError),
					retriedGatewayErrorsCount: count(sql`${retried} and ${gatewayError}`),
					retriedUpstreamErrorsCount: count(
						sql`${retried} and ${upstreamError}`,
					),
				})
				.from(log)
				.where(
					and(
						inArray(log.usedModel, usedModels),
						gte(log.createdAt, start),
						eq(log.usedMode, "credits"),
						// A log that names no credential cannot be left out.
						sql`(${log.providerKeyId} is null or not ${inArray(log.providerKeyId, mutedKeyIds)})`,
						excludeRecoveredSameProviderRegionRetry(),
						excludeAirsideInference(),
						excludeGatewayContentFilterBlocks(),
					),
				)
				.groupBy(mapping),
	);
	return new Map(rows.map(({ mapping: key, ...counts }) => [key, counts]));
}

/**
 * Leaves requests served by the `muted` credentials out of `rows`, the mapping
 * counts since `start` read just before. That applies to the whole window: excluding a credential also hides what it did
 * before, and including it again counts everything still in the window.
 *
 * The history has no credential dimension, so the mappings such a credential
 * served are counted from `log`, requests and errors in one statement. Every other
 * row is returned as it is. When that count fails or runs past `deadline`, only
 * those mappings are left out of this check.
 */
export async function withoutMutedCredentials(
	rows: MappingErrorCounts[],
	start: Date,
	deadline: number,
	muted: MutedCredential[],
): Promise<MappingErrorCounts[]> {
	if (muted.length === 0) {
		return rows;
	}
	const mutedKeyIds = muted.map((key) => key.id);
	const providers = new Set(muted.map((key) => key.provider));
	// Until it is known which mappings they served, all of their providers'.
	let isAffected = (row: MappingErrorCounts) => providers.has(row.providerId);
	try {
		const usedModels = await readAffectedModels(mutedKeyIds, start, deadline);
		if (usedModels.length === 0) {
			return rows;
		}
		const mappings = new Set(usedModels.map(mappingOf));
		isAffected = (row) => mappings.has(`${row.providerId}/${row.modelId}`);
		const counts = await readCountsWithout(
			mutedKeyIds,
			usedModels,
			start,
			deadline,
		);
		return rows.flatMap((row) => {
			if (!isAffected(row)) {
				return [row];
			}
			// None left: the excluded credentials served every request.
			const left = counts.get(`${row.providerId}/${row.modelId}`);
			return left ? [{ ...row, ...left }] : [];
		});
	} catch (error) {
		logger.error(
			"Could not count without excluded credentials; their mappings sit out this alert check",
			error instanceof Error ? error : new Error(String(error)),
			{ mappings: rows.filter(isAffected).length },
		);
		return rows.filter((row) => !isAffected(row));
	}
}
