import { describe, expect, test } from "vitest";

import {
	isModelGroupBy,
	mergeModelBreakdown,
	parseGroupBy,
	pickBreakdown,
	resolveGroupBy,
	shouldStripApiKeyId,
	toApiGroupBy,
	withModelView,
} from "./group-by.js";

import type { ActivityModelUsage } from "@/types/activity";

function row(id: string, provider: string, n: number): ActivityModelUsage {
	return {
		id,
		provider,
		requestCount: n,
		inputTokens: n,
		outputTokens: n,
		cachedTokens: n,
		cacheWriteTokens: n,
		totalTokens: n,
		cost: n,
		inputCost: n,
		outputCost: n,
		cachedInputCost: n,
		cacheWriteInputCost: n,
		creditsRequestCount: n,
		apiKeysRequestCount: n,
		creditsCost: n,
		apiKeysCost: n,
	};
}

describe("parseGroupBy", () => {
	test("accepts the known dimensions", () => {
		expect(parseGroupBy("model")).toBe("model");
		expect(parseGroupBy("apiKey")).toBe("apiKey");
		expect(parseGroupBy("user")).toBe("user");
	});

	test("falls back to model for missing or unknown values", () => {
		expect(parseGroupBy(null)).toBe("model");
		expect(parseGroupBy("")).toBe("model");
		expect(parseGroupBy("USER")).toBe("model");
		expect(parseGroupBy("provider")).toBe("model");
	});
});

describe("resolveGroupBy", () => {
	test("keeps user for an entitled viewer", () => {
		expect(resolveGroupBy("user", true)).toBe("user");
	});

	test("downgrades user to model for an unentitled viewer", () => {
		expect(resolveGroupBy("user", false)).toBe("model");
	});

	test("leaves the ungated dimensions alone", () => {
		expect(resolveGroupBy("model", false)).toBe("model");
		expect(resolveGroupBy("apiKey", false)).toBe("apiKey");
	});
});

describe("shouldStripApiKeyId", () => {
	test("strips a stale api key filter on the non-model dimensions", () => {
		expect(shouldStripApiKeyId("apiKey", true)).toBe(true);
		expect(shouldStripApiKeyId("user", true)).toBe(true);
	});

	test("keeps the api key filter on both model views", () => {
		expect(shouldStripApiKeyId("model", true)).toBe(false);
		expect(shouldStripApiKeyId("mapping", true)).toBe(false);
	});

	test("does nothing without an api key filter", () => {
		expect(shouldStripApiKeyId("apiKey", false)).toBe(false);
		expect(shouldStripApiKeyId("user", false)).toBe(false);
	});

	// Regression: an unentitled viewer resolves to "model", so no URL rewrite is
	// requested. A rewrite here would cancel DeveloperRouteGuard's redirect and
	// leave a developer on the project-wide Model Usage page.
	test("never asks for a rewrite when an unentitled viewer requested user", () => {
		const resolved = resolveGroupBy(parseGroupBy("user"), false);
		expect(resolved).toBe("model");
		expect(shouldStripApiKeyId(resolved, true)).toBe(false);
	});
});

describe("model views", () => {
	test("the shared view only changes the model breakdown", () => {
		expect(withModelView("model", "canonical")).toBe("model");
		expect(withModelView("model", "mapping")).toBe("mapping");
		expect(withModelView("apiKey", "mapping")).toBe("apiKey");
		expect(withModelView("user", "mapping")).toBe("user");
	});

	test("mapping is a model view queried as the model breakdown", () => {
		expect(isModelGroupBy("mapping")).toBe(true);
		expect(isModelGroupBy("apiKey")).toBe(false);
		expect(toApiGroupBy("mapping")).toBe("model");
		expect(toApiGroupBy("user")).toBe("user");
	});
});

describe("mergeModelBreakdown", () => {
	const rows = [
		row("anthropic/claude-5", "anthropic", 1),
		row("gpt-5", "openai", 2),
		row("aws-bedrock/claude-5:us", "aws-bedrock", 3),
		row("unknown", "unknown", 4),
		row("anthropic/claude-5", "anthropic", 5),
	];

	test("merges providers and regions into the canonical model", () => {
		const merged = mergeModelBreakdown(rows, "canonical");
		expect(merged.map((r) => [r.id, r.provider, r.requestCount])).toEqual([
			["claude-5", "anthropic, aws-bedrock", 9],
			["gpt-5", "openai", 2],
			["unknown", "unknown", 4],
		]);
		expect(merged[0].cost).toBe(9);
		expect(merged[0].apiKeysCost).toBe(9);
	});

	test("keeps mappings apart while summing their buckets", () => {
		const merged = mergeModelBreakdown(rows, "mapping");
		expect(merged.map((r) => [r.id, r.provider, r.requestCount])).toEqual([
			["anthropic/claude-5", "anthropic", 6],
			["openai/gpt-5", "openai", 2],
			["aws-bedrock/claude-5:us", "aws-bedrock", 3],
			["unknown", "unknown", 4],
		]);
	});

	test.each(["model", "mapping"] as const)(
		"keeps the bucket total when providers share a bare id (%s)",
		(groupBy) => {
			const items = pickBreakdown(
				{
					modelBreakdown: [
						row("gpt-5", "openai", 1),
						row("gpt-5", "azure", 2),
						row("openai/gpt-5", "openai", 4),
						row("unknown", "llmgateway", 8),
					],
					apiKeyBreakdown: [],
					userBreakdown: [],
				},
				groupBy,
			);
			// The chart stores one value per id, so a repeated id would lose usage.
			const byId = Object.fromEntries(items.map((i) => [i.id, i.cost]));
			expect(byId).toEqual(
				groupBy === "model"
					? { "gpt-5": 7, unknown: 8 }
					: { "openai/gpt-5": 5, "azure/gpt-5": 2, unknown: 8 },
			);
		},
	);

	test("does not mutate the input rows", () => {
		mergeModelBreakdown(rows, "canonical");
		expect(rows[0].requestCount).toBe(1);
	});
});
