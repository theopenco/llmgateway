import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	airsideCarrierTrafficByModel,
	and,
	db,
	desc,
	eq,
	inArray,
	tables,
} from "@llmgateway/db";
import { providers as catalogueProviders } from "@llmgateway/models";
import { buildCsv } from "@llmgateway/shared";
import {
	AIRSIDE_PAYOUT_STATUSES,
	airsidePayoutAmount,
} from "@llmgateway/shared/airside-billing";

function usd(value: string): string {
	return new Decimal(value).toFixed(2);
}

type StatementRow = typeof tables.airsidePayoutStatement.$inferSelect;

/** Amounts are USD decimal strings with two places. */
export const payoutStatementSchema = z.object({
	id: z.string(),
	providerId: z.string(),
	providerName: z.string(),
	periodStart: z.string(),
	periodEnd: z.string(),
	requestCount: z.number(),
	grossAmount: z.string(),
	gatewayFeeAmount: z.string(),
	adjustmentAmount: z.string(),
	adjustmentNote: z.string().nullable(),
	payoutAmount: z.string(),
	status: z.enum(AIRSIDE_PAYOUT_STATUSES),
	computedAt: z.string(),
	approvedAt: z.string().nullable(),
	paidAt: z.string().nullable(),
	paymentReference: z.string().nullable(),
});

export type PayoutStatement = z.infer<typeof payoutStatementSchema>;

/** Display names of the carriers on `rows`, from their latest claim. */
export async function carrierNames(
	rows: Pick<StatementRow, "providerId">[],
): Promise<Map<string, string>> {
	const providerIds = [...new Set(rows.map((row) => row.providerId))];
	const names = new Map<string, string>();
	if (providerIds.length === 0) {
		return names;
	}
	const claims = await db
		.select({
			providerId: tables.providerClaim.providerId,
			customName: tables.providerClaim.customName,
		})
		.from(tables.providerClaim)
		.where(inArray(tables.providerClaim.providerId, providerIds))
		.orderBy(tables.providerClaim.createdAt);
	for (const claim of claims) {
		if (claim.customName) {
			names.set(claim.providerId, claim.customName);
		}
	}
	for (const providerId of providerIds) {
		if (!names.has(providerId)) {
			names.set(
				providerId,
				catalogueProviders.find((provider) => provider.id === providerId)
					?.name ?? providerId,
			);
		}
	}
	return names;
}

export function serializePayoutStatement(
	row: StatementRow,
	names: Map<string, string>,
): PayoutStatement {
	return {
		id: row.id,
		providerId: row.providerId,
		providerName: names.get(row.providerId) ?? row.providerId,
		periodStart: row.periodStart.toISOString(),
		periodEnd: row.periodEnd.toISOString(),
		requestCount: row.requestCount,
		grossAmount: usd(row.grossAmount),
		gatewayFeeAmount: usd(row.gatewayFeeAmount),
		adjustmentAmount: usd(row.adjustmentAmount),
		adjustmentNote: row.adjustmentNote,
		payoutAmount: airsidePayoutAmount(row).toFixed(2),
		status: row.status,
		computedAt: row.computedAt.toISOString(),
		approvedAt: row.approvedAt?.toISOString() ?? null,
		paidAt: row.paidAt?.toISOString() ?? null,
		paymentReference: row.paymentReference,
	};
}

/**
 * Carriers of the company on the payout mode. Postpaid carriers also get
 * statements, but those only track the carrier's invoice for our admins.
 */
export async function payoutCarrierIds(providerCompanyId: string) {
	const claims = await db.query.providerClaim.findMany({
		where: {
			providerCompanyId: { eq: providerCompanyId },
			billingMode: { eq: "payout" },
			status: { in: ["active", "revoked"] },
		},
		columns: { providerId: true },
	});
	return new Set(claims.map((claim) => claim.providerId));
}

/** The company's payout statements, newest first. */
export async function findPayoutStatements(
	providerCompanyId: string,
	ids?: string[],
) {
	if (ids?.length === 0) {
		return [];
	}
	const carrierIds = await payoutCarrierIds(providerCompanyId);
	const allRows = await db
		.select()
		.from(tables.airsidePayoutStatement)
		.where(
			and(
				eq(tables.airsidePayoutStatement.providerCompanyId, providerCompanyId),
				ids ? inArray(tables.airsidePayoutStatement.id, ids) : undefined,
			),
		)
		.orderBy(
			desc(tables.airsidePayoutStatement.periodStart),
			tables.airsidePayoutStatement.providerId,
		);
	const rows = allRows.filter((row) => carrierIds.has(row.providerId));
	const names = await carrierNames(rows);
	return rows.map((row) => serializePayoutStatement(row, names));
}

const PAYOUT_REPORT_CSV_HEADERS = [
	"period",
	"provider",
	"model",
	"requests",
	"cache_hits",
	"input_tokens",
	"cached_input_tokens",
	"cache_write_tokens",
	"output_tokens",
	"reasoning_tokens",
	"billed_usd",
	"gateway_fee_usd",
] as const;

/** Traffic behind a statement as CSV, recomputed from the current rollups. */
export async function buildPayoutReport(providerCompanyId: string, id: string) {
	const row = await db.query.airsidePayoutStatement.findFirst({
		where: { id: { eq: id }, providerCompanyId: { eq: providerCompanyId } },
	});
	if (
		!row ||
		!(await payoutCarrierIds(providerCompanyId)).has(row.providerId)
	) {
		throw new HTTPException(404, { message: "Statement not found" });
	}
	const models = await airsideCarrierTrafficByModel(
		row.providerId,
		row.periodStart,
		row.periodEnd,
	);
	const period = row.periodStart.toISOString().slice(0, 7);
	const body = buildCsv(
		PAYOUT_REPORT_CSV_HEADERS,
		models.map((model) => [
			period,
			row.providerId,
			model.model,
			model.requestCount,
			model.cacheHitCount,
			model.inputTokens,
			model.cachedInputTokens,
			model.cacheWriteTokens,
			model.outputTokens,
			model.reasoningTokens,
			model.grossAmount,
			model.gatewayFeeAmount,
		]),
	);
	return {
		csv: `${body}\n`,
		filename: `airside-payout-${row.providerId}-${period}.csv`,
	};
}
