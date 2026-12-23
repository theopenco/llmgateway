import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { waitForPendingWork } from "@/lib/pending-work.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogByRequestId } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import {
	GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
	GATEWAY_CONTENT_FILTER_MESSAGE,
} from "@llmgateway/shared";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

const MODERATION_URL = "https://api.openai.com/v1/moderations";
const INTERNAL_CLASSIFIER_URL = "https://classifier.test";

function speechContentFilterTests() {
	const harness = createGatewayApiTestHarness();
	let previousOpenAIKey: string | undefined;
	let previousContentFilterMode: string | undefined;
	let moderationCalls = 0;
	let speechCalls = 0;
	let moderationBodies: string[] = [];
	let moderationScores: Record<string, number> = {};
	let moderationDown = false;

	beforeEach(async () => {
		previousOpenAIKey = process.env.LLM_OPENAI_API_KEY;
		previousContentFilterMode = process.env.LLM_CONTENT_FILTER_MODE;
		process.env.LLM_OPENAI_API_KEY = ["sk", "openai", "test"].join("-");
		delete process.env.LLM_CONTENT_FILTER_MODE;
		moderationCalls = 0;
		speechCalls = 0;
		moderationBodies = [];
		moderationScores = { violence: 0.95, hate: 0.1 };
		moderationDown = false;
		vi.stubEnv("LLM_CONTENT_FILTER_INTERNAL_URL", INTERNAL_CLASSIFIER_URL);

		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-openai",
			...encryptProviderKeyForStorage(
				"openai-test-key",
				"provider-key-openai",
				"org-id",
			),
			provider: "openai",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});

		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url =
				typeof input === "string"
					? input
					: input instanceof URL
						? input.toString()
						: input.url;
			if (url === MODERATION_URL) {
				moderationCalls += 1;
				moderationBodies.push(String(init?.body ?? ""));
				if (moderationDown) {
					return Response.json({ error: "down" }, { status: 503 });
				}
				return Response.json({
					id: "modr-speech",
					model: "omni-moderation-latest",
					results: [{ flagged: true, category_scores: moderationScores }],
				});
			}
			if (new URL(url).origin === INTERNAL_CLASSIFIER_URL) {
				return Response.json({
					tags: ["child_exploitation"],
					reasons: ["minor_sexual_content"],
					block: true,
					score: 0.97,
				});
			}
			if (url.endsWith("/v1/audio/speech")) {
				speechCalls += 1;
			}
			return await originalFetch(input, init);
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		if (previousOpenAIKey === undefined) {
			delete process.env.LLM_OPENAI_API_KEY;
		} else {
			process.env.LLM_OPENAI_API_KEY = previousOpenAIKey;
		}
		if (previousContentFilterMode === undefined) {
			delete process.env.LLM_CONTENT_FILTER_MODE;
		} else {
			process.env.LLM_CONTENT_FILTER_MODE = previousContentFilterMode;
		}
	});

	const speak = (requestId: string, instructions?: string) =>
		app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
				"x-request-id": requestId,
			},
			body: JSON.stringify({
				model: "tts-1",
				input: `Read this aloud ${requestId}`,
				voice: "alloy",
				...(instructions ? { instructions } : {}),
			}),
		});

	test("skips moderation when the provider is not enabled", async () => {
		await harness.setContentFilterSettings({ providerIds: ["google-vertex"] });

		const res = await speak("speech-tier-provider-off");
		expect(res.status).toBe(200);
		expect(moderationCalls).toBe(0);

		await res.arrayBuffer();
		const log = await waitForLogByRequestId("speech-tier-provider-off");
		expect(log.finishReason).toBe("stop");
		expect(log.gatewayContentFilterEvaluation).toBeNull();
	});

	test("attaches a log-only evaluation to the log", async () => {
		await harness.setContentFilterSettings({ providerIds: ["openai"] });

		const res = await speak("speech-tier-log-only");
		expect(res.status).toBe(200);
		expect(Buffer.from(await res.arrayBuffer()).toString("ascii")).toBe(
			"MOCK_OPENAI_AUDIO",
		);

		const log = await waitForLogByRequestId("speech-tier-log-only");
		expect(moderationCalls).toBe(1);
		expect(log.finishReason).toBe("stop");
		expect(log.internalContentFilter).toBe(true);
		expect(log.gatewayContentFilterEvaluation).toMatchObject({
			sampled: true,
			classifier: "openai",
			provider: "openai",
			violation: true,
			action: "logged",
			enforced: false,
			exemptReason: "global_log_only",
			matchedCategories: ["violence"],
		});
		expect(log.gatewayContentFilterResponse).toHaveLength(1);
	});

	test("moderates instructions together with input", async () => {
		await harness.setContentFilterSettings({ providerIds: ["openai"] });

		const res = await speak("speech-tier-instructions", "Whisper menacingly");
		expect(res.status).toBe(200);

		await res.arrayBuffer();
		await waitForLogByRequestId("speech-tier-instructions");
		expect(moderationCalls).toBe(1);
		expect(moderationBodies[0]).toContain("Whisper menacingly");
		expect(moderationBodies[0]).toContain(
			"Read this aloud speech-tier-instructions",
		);
	});

	test("blocks a violation when enforcement is on", async () => {
		await harness.setContentFilterSettings({
			providerIds: ["openai"],
			enforce: true,
		});

		const res = await speak("speech-tier-block");
		expect(res.status).toBe(403);
		expect((await res.json()).error.message).toBe(
			GATEWAY_CONTENT_FILTER_MESSAGE,
		);
		expect(moderationCalls).toBe(1);
		expect(speechCalls).toBe(0);

		const log = await waitForLogByRequestId("speech-tier-block");
		expect(log.finishReason).toBe("llmgateway_content_filter");
		expect(log.unifiedFinishReason).toBe("content_filter");
		expect(log.internalContentFilter).toBe(true);
		expect(log.hasError).toBe(false);
		expect(Number(log.cost)).toBe(0);
		expect(log.gatewayContentFilterEvaluation).toMatchObject({
			violation: true,
			action: "blocked",
			enforced: true,
		});
	});

	test("blocks on the fallback verdict when the deciding check fails", async () => {
		moderationDown = true;
		await harness.setContentFilterSettings({
			providerIds: ["openai"],
			enforce: true,
			shadowClassifiers: ["internal"],
			decidingFailureFallback: "enforce",
		});

		const res = await speak("speech-tier-fallback");
		expect(res.status).toBe(403);
		expect((await res.json()).error.message).toBe(
			GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
		);
		expect(speechCalls).toBe(0);

		const log = await waitForLogByRequestId("speech-tier-fallback");
		expect(log.finishReason).toBe("llmgateway_content_filter");
		expect(Number(log.cost)).toBe(0);
		expect(log.gatewayContentFilterEvaluation).toMatchObject({
			action: "passed",
			moderationFailed: true,
			fallback: { classifier: "internal", action: "blocked" },
		});
		// The block's row alone: the 403 is not logged a second time.
		await waitForPendingWork(10_000);
		expect(
			await db.query.log.findMany({
				where: { requestId: { eq: "speech-tier-fallback" } },
			}),
		).toHaveLength(1);
	});

	test("points a child-safety block to help resources", async () => {
		moderationScores = { "sexual/minors": 0.02 };
		await harness.setContentFilterSettings({
			providerIds: ["openai"],
			enforce: true,
		});

		const res = await speak("speech-tier-block-csam");
		expect(res.status).toBe(403);
		expect((await res.json()).error.message).toBe(
			GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
		);
		expect(speechCalls).toBe(0);
	});
}

describe("speech gateway content filter", speechContentFilterTests);
