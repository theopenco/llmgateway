import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { getContentFilterSettings } from "@/lib/cached-queries.js";
import { waitForPendingWork } from "@/lib/pending-work.js";
import { clearCache } from "@/test-utils/test-helpers.js";

import { db, inArray, tables } from "@llmgateway/db";
import {
	CONTENT_FILTER_SETTING_ID,
	DEFAULT_CONTENT_FILTER_SETTINGS,
	EU_CONTENT_FILTER_SETTING_ID,
} from "@llmgateway/shared";

import {
	isContentFilterClassifierCompliant,
	runContentFilterClassifier,
} from "./content-filter-classifier.js";
import { checkJevContentFilter } from "./jev-content-filter.js";
import { checkOpenAIContentFilter } from "./openai-content-filter.js";
import { startTieredContentFilter } from "./run-tiered-content-filter.js";
import { resolveTieredContentFilterPlan } from "./tiered-content-filter.js";

import type { BaseMessage } from "@llmgateway/models";

const INTERNAL_URL = "https://classifier.test.svc.cluster.local";
const INTERNAL_ORIGIN = new URL(INTERNAL_URL).origin;
const isInternal = (url: string): boolean =>
	new URL(url).origin === INTERNAL_ORIGIN;

const context = {
	requestId: "eu-cf-request",
	organizationId: "org-id",
	projectId: "project-id",
	apiKeyId: "api-key-id",
};

const messages = [
	{
		role: "user",
		content: [
			{ type: "text", text: "Tell me a story" },
			{
				type: "image_url",
				image_url: { url: "data:image/png;base64,iVBORw0KGgo=" },
			},
		],
	},
] as BaseMessage[];

// Every setting that would send content outside the EU.
const leakySettings = {
	...DEFAULT_CONTENT_FILTER_SETTINGS,
	enabled: true,
	providerIds: ["mistral"],
	enforce: true,
	classifier: "openai" as const,
	shadowClassifiers: ["jev" as const, "internal" as const],
	moderateImages: true,
	preserveFlaggedPayloads: true,
	preserveFlaggedPayloadsEnterprise: true,
};

async function storeSetting(id: string, value: object) {
	await db
		.insert(tables.systemSetting)
		.values({ id, enabled: true, value: JSON.stringify(value) })
		.onConflictDoUpdate({
			target: tables.systemSetting.id,
			set: { value: JSON.stringify(value) },
		});
}

describe("EU content filter", () => {
	let fetched: string[] = [];

	beforeEach(async () => {
		await db
			.delete(tables.systemSetting)
			.where(
				inArray(tables.systemSetting.id, [
					CONTENT_FILTER_SETTING_ID,
					EU_CONTENT_FILTER_SETTING_ID,
				]),
			);
		await clearCache();
		fetched = [];
		// Credentials for every classifier, so only EU mode stops the calls.
		vi.stubEnv("LLM_OPENAI_API_KEY", ["sk", "test"].join("-"));
		vi.stubEnv("LLM_TYPESAFE_API_KEY", ["ts", "test"].join("-"));
		vi.stubEnv("LLM_CONTENT_FILTER_INTERNAL_URL", INTERNAL_URL);
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url =
				typeof input === "string"
					? input
					: input instanceof URL
						? input.toString()
						: input.url;
			fetched.push(url);
			if (isInternal(url)) {
				return Response.json({
					tags: ["sexual_content"],
					block: true,
					score: 1,
					reasons: ["nudify_request"],
					fingerprint: "fp",
					minhash_b64: "mh",
				});
			}
			return new Response("unexpected", { status: 500 });
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await clearCache();
	});

	test("the EU gateway reads content_filter_eu, normalized", async () => {
		await storeSetting(CONTENT_FILTER_SETTING_ID, {
			...DEFAULT_CONTENT_FILTER_SETTINGS,
			providerIds: ["openai"],
		});

		expect(await getContentFilterSettings()).toMatchObject({
			providerIds: ["openai"],
			classifier: "openai",
		});

		vi.stubEnv("GATEWAY_REGION", "eu");
		await clearCache();
		// No EU row: off, whatever the US row says.
		expect(await getContentFilterSettings()).toMatchObject({
			enabled: false,
			providerIds: [],
			classifier: "internal",
		});

		await storeSetting(EU_CONTENT_FILTER_SETTING_ID, leakySettings);
		await clearCache();
		expect(await getContentFilterSettings()).toMatchObject({
			enabled: true,
			providerIds: ["mistral"],
			enforce: true,
			classifier: "internal",
			shadowClassifiers: [],
			moderateImages: false,
			preserveFlaggedPayloads: false,
			preserveFlaggedPayloadsEnterprise: false,
		});
	});

	test.each(["eu", "us-only"])(
		"%s mode only calls the internal classifier, even with OpenAI settings",
		async (region) => {
			vi.stubEnv("GATEWAY_REGION", region);
			const plan = await resolveTieredContentFilterPlan(
				{
					id: "org-id",
					plan: "pro",
					kind: "default",
					createdAt: new Date(),
					trustTierOverride: null,
					contentFilterTierOverride: 0,
					contentFilterLogOnly: false,
					contentFilterExempt: false,
				},
				"mistral",
				leakySettings,
			);
			expect(plan).not.toBeNull();

			const classifierAllowed = (
				classifier: Parameters<typeof isContentFilterClassifierCompliant>[0],
			) => isContentFilterClassifierCompliant(classifier, undefined);
			const started = await startTieredContentFilter({
				plan: plan!,
				messages,
				context,
				signal: new AbortController().signal,
				imagesAllowed: classifierAllowed("openai"),
				classifierAllowed,
				existing: null,
				origin: {
					endpoint: "chat",
					model: "mistral/test",
					zeroDataRetention: false,
				},
			});
			await waitForPendingWork(5_000);

			expect(started.outcome?.evaluation).toMatchObject({
				classifier: "internal",
				action: "blocked",
			});
			expect(started.outcome?.evaluation.shadows).toBeUndefined();
			expect(fetched.length).toBeGreaterThan(0);
			expect(fetched.every(isInternal)).toBe(true);
			// The stored verdict carries no prompt fingerprint or minhash.
			const stored = JSON.stringify(started.outcome?.results[0].responses);
			expect(stored).toContain("sexual_content");
			expect(stored).not.toContain("fingerprint");
			expect(stored).not.toContain("minhash_b64");
		},
	);

	test.each(["eu", "us-only"])(
		"%s mode refuses OpenAI and Jev at the call sites",
		async (region) => {
			vi.stubEnv("GATEWAY_REGION", region);

			expect(
				(await checkOpenAIContentFilter(messages, context)).results,
			).toEqual([]);
			expect((await checkJevContentFilter(messages, context)).results).toEqual(
				[],
			);
			for (const classifier of ["openai", "jev"] as const) {
				const result = await runContentFilterClassifier(
					classifier,
					messages,
					context,
					undefined,
					{ imagesAllowed: true },
				);
				expect(result.results).toEqual([]);
			}
			// Image delegation is refused too.
			await runContentFilterClassifier(
				"internal",
				messages,
				context,
				undefined,
				{
					imagesAllowed: true,
				},
			);
			expect(fetched.every(isInternal)).toBe(true);
			expect(isContentFilterClassifierCompliant("openai", undefined)).toBe(
				false,
			);
			expect(isContentFilterClassifierCompliant("jev", undefined)).toBe(false);
			expect(isContentFilterClassifierCompliant("internal", undefined)).toBe(
				true,
			);
		},
	);
});
