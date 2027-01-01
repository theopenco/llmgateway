import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { getPublicProviderIds } from "@/lib/public-providers.js";
import { cachedPublicResponse } from "@/lib/public-response-cache.js";
import {
	rankingBounds,
	rankingCacheKey,
	rankingCoverage,
	rankingCoverageSchema,
	rankingModels,
	rankingModelTotals,
	rankingRefreshMs,
	rankingWindowSchema,
	settledRankingTime,
} from "@/lib/ranking-history.js";
import { createRoute } from "@/utils/create-route.js";

import {
	and,
	countMappingHistoryOnce,
	db,
	eq,
	gt,
	gte,
	inArray,
	isNull,
	lt,
	model,
	modelProviderMapping,
	modelProviderMappingHistoryHourly,
	or,
	provider,
	sql,
} from "@llmgateway/db";

import type { ServerTypes } from "@/vars.js";
import type { RankingWindow } from "@llmgateway/shared/ranking-period";

export const airsideRankings = new OpenAPIHono<ServerTypes>();

const route = createRoute({
	method: "get",
	path: "/rankings",
	request: {
		query: z.object({
			providerCompanyId: z.string().min(1),
			window: rankingWindowSchema.default("7d"),
		}),
	},
	responses: {
		200: {
			description:
				"Public open-weight model token totals and approximate traffic shares of listed providers. Requires a carrier company membership and an active provider claim.",
			content: {
				"application/json": {
					schema: z.object({
						window: rankingWindowSchema,
						coverage: rankingCoverageSchema,
						providerCoverage: rankingCoverageSchema,
						models: z.array(
							z.object({
								modelId: z.string(),
								name: z.string(),
								totalTokens: z.number(),
								offeredByCompany: z.boolean(),
								providers: z.array(
									z.object({
										providerId: z.string(),
										name: z.string(),
										sharePercent: z.number().int().min(0).max(100),
										isCompanyProvider: z.boolean(),
									}),
								),
							}),
						),
					}),
				},
			},
		},
	},
});

const openModelNames = new Map(
	Array.from(rankingModels)
		.filter(([, definition]) => definition.openWeights === true)
		.map(([id, definition]) => [id, definition.name ?? id]),
);
const openModelIds = Array.from(openModelNames.keys());

async function loadTraffic(window: RankingWindow, settledAt: Date) {
	const { start, end } = rankingBounds(window, settledAt);
	const mh = modelProviderMappingHistoryHourly;
	const [coverage, providerCoverage, totals, mappings] = await Promise.all([
		rankingCoverage(start, end),
		rankingCoverage(start, end, mh),
		rankingModelTotals(start, end, openModelIds),
		db
			.select({
				mappingId: mh.modelProviderMappingId,
				totalTokens: sql<string>`SUM(${mh.totalTokens})`,
			})
			.from(mh)
			.where(
				and(
					gte(mh.hourTimestamp, start),
					lt(mh.hourTimestamp, end),
					gt(mh.logsCount, 0),
					inArray(mh.modelId, openModelIds),
					countMappingHistoryOnce(mh, mh.hourTimestamp),
				),
			)
			.groupBy(mh.modelProviderMappingId),
	]);
	return {
		coverage,
		providerCoverage,
		totals,
		mappings,
	};
}

async function listedMappings(now: Date) {
	const claims = await db.query.providerClaim.findMany({
		where: { status: { eq: "active" } },
		columns: { providerId: true, customName: true },
	});
	const publicProviderIds = getPublicProviderIds(claims);
	const mapping = modelProviderMapping;
	if (publicProviderIds.size === 0) {
		return [];
	}
	const rows = await db
		.select({
			mappingId: mapping.id,
			modelId: mapping.modelId,
			providerId: mapping.providerId,
			name: provider.name,
		})
		.from(mapping)
		.innerJoin(
			model,
			and(eq(model.id, mapping.modelId), eq(model.status, "active")),
		)
		.innerJoin(
			provider,
			and(eq(provider.id, mapping.providerId), eq(provider.status, "active")),
		)
		.where(
			and(
				inArray(mapping.modelId, openModelIds),
				inArray(mapping.providerId, Array.from(publicProviderIds)),
				eq(mapping.status, "active"),
				or(isNull(mapping.deactivatedAt), gt(mapping.deactivatedAt, now)),
			),
		);
	const names = new Map(
		claims.map((claim) => [claim.providerId, claim.customName]),
	);
	return rows
		.filter((row) => row.name !== "LLM Gateway")
		.map((row) => ({ ...row, name: names.get(row.providerId) || row.name }));
}

interface ProviderTraffic {
	providerId: string;
	name: string;
	totalTokens: number;
}

function providerShares(
	traffic: ProviderTraffic[],
	ownProviderIds: Set<string>,
) {
	const total = traffic.reduce((sum, row) => sum + row.totalTokens, 0);
	const shares = traffic
		.sort(
			(a, b) =>
				b.totalTokens - a.totalTokens ||
				a.providerId.localeCompare(b.providerId),
		)
		.map((row) => {
			const exactShare = (row.totalTokens / total) * 100;
			const sharePercent = Math.floor(exactShare);
			return {
				providerId: row.providerId,
				name: row.name,
				isCompanyProvider: ownProviderIds.has(row.providerId),
				sharePercent,
				remainder: exactShare - sharePercent,
			};
		});
	const remaining =
		100 - shares.reduce((sum, row) => sum + row.sharePercent, 0);
	// Allocate leftover percentage points to the largest fractional shares.
	for (const row of [...shares]
		.sort((a, b) => b.remainder - a.remainder)
		.slice(0, remaining)) {
		row.sharePercent++;
	}
	return shares.map(
		({ providerId, name, sharePercent, isCompanyProvider }) => ({
			providerId,
			name,
			sharePercent,
			isCompanyProvider,
		}),
	);
}

airsideRankings.openapi(route, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { providerCompanyId, window } = c.req.valid("query");
	const membership = await db.query.providerCompanyMember.findFirst({
		where: {
			providerCompanyId: { eq: providerCompanyId },
			userId: { eq: user.id },
		},
		columns: { id: true },
	});
	if (!membership) {
		throw new HTTPException(404, { message: "Provider company not found" });
	}
	const claims = await db.query.providerClaim.findMany({
		where: {
			providerCompanyId: { eq: providerCompanyId },
			status: { eq: "active" },
		},
		columns: { providerId: true },
	});
	if (!claims.length) {
		throw new HTTPException(403, {
			message: "An approved provider is required to view rankings",
		});
	}

	const now = new Date();
	const settledAt = settledRankingTime(now);
	const ownProviderIds = new Set(claims.map((claim) => claim.providerId));
	const [traffic, listed] = await Promise.all([
		cachedPublicResponse(
			rankingCacheKey("airside-rankings:v4", window, settledAt),
			{ refreshAfterMs: rankingRefreshMs(window, settledAt, now) },
			() => loadTraffic(window, settledAt),
		),
		// Read visibility on every request, even when the historical totals are cached.
		listedMappings(now),
	]);
	// Orphaned mapping IDs cannot distinguish replaced listings from delisted ones.
	const trafficByMapping = new Map(
		traffic.mappings.map((row) => [row.mappingId, Number(row.totalTokens)]),
	);
	const providersByModel = new Map<string, Map<string, ProviderTraffic>>();
	for (const listing of listed) {
		const { modelId, providerId, name } = listing;
		const providers =
			providersByModel.get(modelId) ?? new Map<string, ProviderTraffic>();
		const totalTokens =
			(providers.get(providerId)?.totalTokens ?? 0) +
			(trafficByMapping.get(listing.mappingId) ?? 0);
		providers.set(providerId, { providerId, name, totalTokens });
		providersByModel.set(modelId, providers);
	}

	const models = traffic.totals
		.flatMap((row) => {
			const providers = providersByModel.get(row.modelId);
			const totalTokens = Number(row.totalTokens);
			if (!providers || totalTokens <= 0) {
				return [];
			}
			return [
				{
					modelId: row.modelId,
					name: openModelNames.get(row.modelId) ?? row.modelId,
					totalTokens,
					offeredByCompany: Array.from(ownProviderIds).some((id) =>
						providers.has(id),
					),
					providers: providerShares(
						Array.from(providers.values()).filter(
							(provider) => provider.totalTokens > 0,
						),
						ownProviderIds,
					),
				},
			];
		})
		.sort(
			(a, b) =>
				b.totalTokens - a.totalTokens || a.modelId.localeCompare(b.modelId),
		);
	c.header("Cache-Control", "private, no-store");
	return c.json({
		window,
		coverage: traffic.coverage,
		providerCoverage: traffic.providerCoverage,
		models,
	});
});
