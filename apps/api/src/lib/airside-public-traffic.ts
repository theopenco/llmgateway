import { STATUS_CODES } from "node:http";

import { z } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";

import type { queryCompanyIncidents } from "@/lib/airside-incidents.js";
import type { companyStatsSchema } from "@/lib/airside-stats.js";
import type { incidentErrorTypesSchema } from "@/lib/mapping-error-shapes.js";

/**
 * Traffic and incidents in the public Airside API. See `airside-public.ts`:
 * these shapes are the public contract, whatever the console shows.
 */

/** Days behind each `window` of the traffic report. */
const STATS_WINDOW_DAYS = {
	"24h": 1,
	"3d": 3,
	"7d": 7,
	"30d": 30,
	"90d": 90,
} as const;

export type StatsWindow = keyof typeof STATS_WINDOW_DAYS;

export const statsWindowSchema = z.enum(
	Object.keys(STATS_WINDOW_DAYS) as [StatsWindow, ...StatsWindow[]],
);
export const publicIncidentsWindowSchema = z.enum(["1h", "4h", "24h", "3d"]);

export const statsWindowDays = (window: StatsWindow) =>
	STATS_WINDOW_DAYS[window];

const WINDOW = "The window you asked for, counted back from now.";
const REGION = "Null for the default region.";
const AMOUNT_DECIMALS = 6;

const billedAmount = z.string().openapi({
	description: "Billed traffic in USD, as a decimal string.",
	example: "12.5",
});

const usd = (amount: number) =>
	new Decimal(amount).toDecimalPlaces(AMOUNT_DECIMALS).toFixed();

const count = z.number().int();
const modelFields = {
	providerId: z.string(),
	modelId: z.string(),
	region: z.string().nullable().openapi({ description: REGION }),
};

export const publicStatsSchema = z.object({
	window: statsWindowSchema.openapi({ description: WINDOW }),
	providerIds: z.array(z.string()),
	totals: z.object({
		requestCount: count,
		errorCount: count,
		cacheCount: count,
		inputTokens: count,
		outputTokens: count,
		totalTokens: count,
		billedAmount,
	}),
	models: z.array(
		z.object({
			...modelFields,
			requestCount: count,
			errorCount: count,
			inputTokens: count,
			outputTokens: count,
			billedAmount,
		}),
	),
	daily: z.array(
		z.object({
			day: z.string().openapi({ description: "Start of the UTC day." }),
			requestCount: count,
			errorCount: count,
			outputTokens: count,
			billedAmount,
		}),
	),
});

function splitRegion(model: string) {
	const at = model.lastIndexOf(":");
	return at < 0
		? { modelId: model, region: null }
		: { modelId: model.slice(0, at), region: model.slice(at + 1) };
}

export function publicStats(
	window: StatsWindow,
	{ providerIds, totals, byModel, daily }: z.infer<typeof companyStatsSchema>,
): z.infer<typeof publicStatsSchema> {
	return {
		window,
		providerIds,
		totals: {
			requestCount: totals.requestCount,
			errorCount: totals.errorCount,
			cacheCount: totals.cacheCount,
			inputTokens: totals.inputTokens,
			outputTokens: totals.outputTokens,
			totalTokens: totals.totalTokens,
			billedAmount: usd(totals.cost),
		},
		models: byModel.map((row) => ({
			providerId: row.providerId,
			...splitRegion(row.model),
			requestCount: row.requestCount,
			errorCount: row.errorCount,
			inputTokens: row.inputTokens,
			outputTokens: row.outputTokens,
			billedAmount: usd(row.cost),
		})),
		daily: daily.map((row) => ({
			day: row.day,
			requestCount: row.requestCount,
			errorCount: row.errorCount,
			outputTokens: row.outputTokens,
			billedAmount: usd(row.cost),
		})),
	};
}

export const publicIncidentsSchema = z.object({
	window: publicIncidentsWindowSchema.openapi({ description: WINDOW }),
	providerIds: z.array(z.string()),
	models: z.array(
		z.object({
			...modelFields,
			requestCount: count,
			errorCount: count,
			upstreamErrorCount: count,
			gatewayErrorCount: count,
			errorRate: z.number().openapi({
				description: "A fraction of the requests: 0.05 is 5%.",
			}),
		}),
	),
});

export function publicIncidents(
	window: z.infer<typeof publicIncidentsWindowSchema>,
	{ providerIds, mappings }: Awaited<ReturnType<typeof queryCompanyIncidents>>,
): z.infer<typeof publicIncidentsSchema> {
	return {
		window,
		providerIds,
		models: mappings.map((row) => ({
			providerId: row.providerId,
			modelId: row.modelId,
			region: row.region,
			requestCount: row.requestCount,
			errorCount: row.errorCount,
			upstreamErrorCount: row.upstreamErrorCount,
			gatewayErrorCount: row.gatewayErrorCount,
			errorRate: row.errorRate,
		})),
	};
}

export const publicIncidentErrorsSchema = z.object({
	window: publicIncidentsWindowSchema.openapi({ description: WINDOW }),
	errors: z.array(
		z.object({
			statusCode: z.number().nullable().openapi({
				description:
					"The HTTP status your API answered with. Null if it gave none, for example after a timeout.",
			}),
			statusPhrase: z.string().nullable().openapi({
				description: "The standard phrase for the status, not your API's text.",
				example: "Service Unavailable",
			}),
			classification: z.string().nullable(),
			count,
			streamedCount: count.openapi({
				description: "How many of `count` were streaming requests.",
			}),
			timeline: z
				.array(
					z.object({
						startedAt: z.string().openapi({
							description: "Start of the interval.",
						}),
						count,
					}),
				)
				.openapi({
					description:
						"When they happened, oldest first. Intervals without an error are left out.",
				}),
			models: z.array(
				z.object({ ...modelFields, count, streamedCount: count }),
			),
		}),
	),
	sampledErrors: count.openapi({
		description: "How many failed requests this was counted from.",
	}),
	sampleLimit: count.openapi({
		description: "The most failed requests read per model.",
	}),
	cappedModels: count.openapi({
		description: "Models that reached `sampleLimit`; they failed more often.",
	}),
});

/**
 * Errors by status and time. Never with a provider's text: it can quote the
 * customer's prompt, or a key.
 */
export function publicIncidentErrors(
	window: z.infer<typeof publicIncidentsWindowSchema>,
	report: z.infer<typeof incidentErrorTypesSchema>,
): z.infer<typeof publicIncidentErrorsSchema> {
	return {
		window,
		errors: report.errors.map((error) => {
			// Stored as 0 when the provider never answered.
			const statusCode = error.statusCode || null;
			return {
				statusCode,
				statusPhrase: (statusCode && STATUS_CODES[statusCode]) || null,
				classification: error.classification,
				count: error.count,
				streamedCount: error.streamedCount,
				timeline: (error.buckets ?? []).map(({ start, count }) => ({
					startedAt: new Date(start).toISOString(),
					count,
				})),
				models: error.models.map((model) => ({
					providerId: model.providerId,
					modelId: model.modelId,
					region: model.region,
					count: model.count,
					streamedCount: model.streamedCount,
				})),
			};
		}),
		sampledErrors: report.sampledErrors,
		sampleLimit: report.sampleLimit,
		cappedModels: report.cappedMappings,
	};
}
