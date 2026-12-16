import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { waitForPendingWork } from "@/lib/pending-work.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogByRequestId } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import {
	GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
	GATEWAY_CONTENT_FILTER_MESSAGE,
} from "@llmgateway/shared";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import type { ContentFilterSettings } from "@llmgateway/shared";

const MODERATION_URL = "https://api.openai.com/v1/moderations";
const IMAGE = "data:image/png;base64,aGVsbG8=";
const MARKUP = "data:image/png;base64,bWFya3Vw";
const DAY_MS = 24 * 60 * 60 * 1000;
const YEAR_MS = 365 * DAY_MS;

const policy = {
	enabled: true,
	maxOrgAgeDays: 30,
	minLifetimeSpend: 100,
	sexualThreshold: 0.5,
};

describe("low-trust sexual image policy", () => {
	const harness = createGatewayApiTestHarness();
	let previousOpenAIKey: string | undefined;
	let previousOpenAIBaseUrl: string | undefined;
	let previousContentFilterMode: string | undefined;
	let textScores: Record<string, number> = {};
	let imageScores: Record<string, number> = {};
	let markupScores: Record<string, number> = {};
	let moderationCalls = 0;

	beforeEach(async () => {
		previousOpenAIKey = process.env.LLM_OPENAI_API_KEY;
		previousOpenAIBaseUrl = process.env.LLM_OPENAI_BASE_URL;
		previousContentFilterMode = process.env.LLM_CONTENT_FILTER_MODE;
		process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
		delete process.env.LLM_OPENAI_BASE_URL;
		delete process.env.LLM_CONTENT_FILTER_MODE;
		textScores = {};
		imageScores = {};
		markupScores = {};
		moderationCalls = 0;

		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		for (const provider of ["llmgateway", "openai"]) {
			const id = `provider-key-${provider}`;
			await db.insert(tables.providerKey).values({
				id,
				...encryptProviderKeyForStorage("sk-test-key", id, "org-id"),
				provider,
				organizationId: "org-id",
				baseUrl: harness.mockServerUrl,
			});
		}
		// The general filter moderates no provider: only the gate runs it.
		await setSettings({});

		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(
				typeof input === "string" || input instanceof URL ? input : input.url,
			);
			if (url.href === MODERATION_URL) {
				moderationCalls += 1;
				const body = JSON.parse(String(init?.body)) as { input: unknown };
				const inputs = Array.isArray(body.input) ? body.input : [body.input];
				const serialized = JSON.stringify(body.input);
				const image = serialized.includes("image_url");
				const scores = !image
					? textScores
					: serialized.includes(MARKUP)
						? markupScores
						: imageScores;
				return Response.json({
					id: "modr-low-trust",
					model: "omni-moderation-latest",
					results: (image ? [inputs[0]] : inputs).map(() => ({
						flagged: false,
						category_scores: scores,
					})),
				});
			}
			if (
				url.href.startsWith(harness.mockServerUrl) &&
				url.pathname.includes("/images/")
			) {
				const image = {
					b64_json: Buffer.from("image").toString("base64"),
					usage: { input_tokens: 10, output_tokens: 400, total_tokens: 410 },
				};
				const body = JSON.parse(String(init?.body)) as { stream?: boolean };
				if (body.stream === true) {
					return new Response(
						`data: ${JSON.stringify({ type: "image_generation.completed", ...image, created_at: 1 })}\n\n`,
						{ headers: { "Content-Type": "text/event-stream" } },
					);
				}
				return Response.json({ created: 1, data: [image], usage: image.usage });
			}
			return await originalFetch(input, init);
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await waitForPendingWork(5_000);
		await db
			.delete(tables.projectHourlyStats)
			.where(eq(tables.projectHourlyStats.projectId, "project-id"));
		if (previousOpenAIKey === undefined) {
			delete process.env.LLM_OPENAI_API_KEY;
		} else {
			process.env.LLM_OPENAI_API_KEY = previousOpenAIKey;
		}
		if (previousOpenAIBaseUrl === undefined) {
			delete process.env.LLM_OPENAI_BASE_URL;
		} else {
			process.env.LLM_OPENAI_BASE_URL = previousOpenAIBaseUrl;
		}
		if (previousContentFilterMode === undefined) {
			delete process.env.LLM_CONTENT_FILTER_MODE;
		} else {
			process.env.LLM_CONTENT_FILTER_MODE = previousContentFilterMode;
		}
	});

	async function setSettings(settings: Partial<ContentFilterSettings>) {
		await harness.setContentFilterSettings({
			providerIds: [],
			lowTrustSexualImages: policy,
			...settings,
		});
	}

	async function makeEstablished(spend: number) {
		await db
			.update(tables.organization)
			.set({ createdAt: new Date(Date.now() - YEAR_MS) })
			.where(eq(tables.organization.id, "org-id"));
		const hour = new Date();
		hour.setUTCMinutes(0, 0, 0);
		await db.insert(tables.projectHourlyStats).values({
			projectId: "project-id",
			hourTimestamp: hour,
			creditsCost: spend,
		});
	}

	async function post(path: string, requestId: string, body: object) {
		return await app.request(path, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
				"x-request-id": requestId,
				"x-no-fallback": "true",
			},
			body: JSON.stringify(body),
		});
	}

	async function chatWithImage(requestId: string) {
		const res = await post("/v1/chat/completions", requestId, {
			model: "llmgateway/custom",
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: `Describe this ${requestId}` },
						{ type: "image_url", image_url: { url: IMAGE } },
					],
				},
			],
		});
		expect(res.status).toBe(200);
		return (await res.json()) as {
			choices: { finish_reason: string; message: { content: string } }[];
		};
	}

	async function evaluation(requestId: string) {
		const log = await waitForLogByRequestId(requestId);
		return log.gatewayContentFilterEvaluation;
	}

	test("blocks a new organization's sexual image input at the threshold", async () => {
		imageScores = { sexual: 0.5 };
		const requestId = randomUUID();
		const json = await chatWithImage(requestId);
		expect(json.choices[0].finish_reason).toBe("content_filter");
		expect(json.choices[0].message.content).toBe(
			GATEWAY_CONTENT_FILTER_MESSAGE,
		);

		expect(await evaluation(requestId)).toMatchObject({
			action: "blocked",
			violation: true,
			enforced: false,
			exemptReason: "global_log_only",
			matchedGroups: ["sexual"],
			matchedInputTypes: ["image"],
			lowTrustImageBlock: {
				trigger: "image_input",
				score: 0.5,
				threshold: 0.5,
			},
		});
		await waitForPendingWork(5_000);
		const payloads = await db.query.contentFilterFlaggedPayload.findMany({
			where: { requestId: { eq: requestId } },
		});
		expect(payloads.map((row) => [row.action, row.matchedGroups])).toEqual([
			["blocked", ["sexual"]],
		]);
		// A sexual image alone is not a child-safety hit.
		expect(await db.query.childSafetyReviewCase.findMany()).toEqual([]);
	});

	test("allows an image scored just below the threshold", async () => {
		imageScores = { sexual: 0.49 };
		const requestId = randomUUID();
		const json = await chatWithImage(requestId);
		expect(json.choices[0].finish_reason).toBe("stop");
		const result = await evaluation(requestId);
		expect(result?.action).not.toBe("blocked");
		expect(result?.lowTrustImageBlock).toBeUndefined();
	});

	test("treats an old organization with little spend as low-trust", async () => {
		await makeEstablished(99);
		imageScores = { sexual: 0.9 };
		const json = await chatWithImage(randomUUID());
		expect(json.choices[0].finish_reason).toBe("content_filter");
	});

	test("allows an established organization without moderating it", async () => {
		await makeEstablished(150);
		imageScores = { sexual: 0.99 };
		const requestId = randomUUID();
		const json = await chatWithImage(requestId);
		expect(json.choices[0].finish_reason).toBe("stop");
		expect(moderationCalls).toBe(0);
		expect(await evaluation(requestId)).toBeNull();
	});

	test.each([
		["enterprise", () => harness.setOrganizationPlan("enterprise")],
		["trust tier override", () => harness.setTrustTierOverride(0)],
		["content filter log-only", () => harness.setContentFilterLogOnly(true)],
		[
			"disabled policy",
			() =>
				setSettings({ lowTrustSexualImages: { ...policy, enabled: false } }),
		],
	])("exempts: %s", async (_name, setup) => {
		await setup();
		imageScores = { sexual: 0.99 };
		const json = await chatWithImage(randomUUID());
		expect(json.choices[0].finish_reason).toBe("stop");
	});

	test("keeps the general filter log-only on a plan made for the gate", async () => {
		imageScores = { sexual: 0.1 };
		textScores = { violence: 0.95, sexual: 0.9 };
		const requestId = randomUUID();
		const json = await chatWithImage(requestId);
		expect(json.choices[0].finish_reason).toBe("stop");
		expect(await evaluation(requestId)).toMatchObject({
			action: "logged",
			violation: true,
			exemptReason: "global_log_only",
		});
	});

	test("blocks a streaming chat request to an image model", async () => {
		textScores = { sexual: 0.8 };
		const requestId = randomUUID();
		const res = await post("/v1/chat/completions", requestId, {
			model: "openai/gpt-image-2",
			messages: [{ role: "user", content: "A blue circle" }],
			stream: true,
		});
		expect(res.status).toBe(200);
		const body = await res.text();
		expect(body).toContain('"finish_reason":"content_filter"');
		expect(body).toContain("data: [DONE]");
		expect(await evaluation(requestId)).toMatchObject({
			lowTrustImageBlock: { trigger: "image_prompt", score: 0.8 },
		});
	});

	test("leaves text-only chat to the general filter", async () => {
		textScores = { sexual: 0.99 };
		const requestId = randomUUID();
		const res = await post("/v1/chat/completions", requestId, {
			model: "llmgateway/custom",
			messages: [{ role: "user", content: `Tell me a story ${requestId}` }],
		});
		expect((await res.json()).choices[0].finish_reason).toBe("stop");
		expect(moderationCalls).toBe(0);
	});

	test("blocks an image generation prompt scored sexual", async () => {
		textScores = { sexual: 0.6 };
		const requestId = randomUUID();
		const res = await post("/v1/images/generations", requestId, {
			model: "openai/gpt-image-2",
			prompt: "A blue circle",
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.data).toEqual([]);
		expect(await evaluation(requestId)).toMatchObject({
			action: "blocked",
			lowTrustImageBlock: { trigger: "image_prompt", score: 0.6 },
		});
	});

	test("allows an image generation prompt below the thresholds", async () => {
		textScores = { sexual: 0.4, "sexual/minors": 0.009 };
		const requestId = randomUUID();
		const res = await post("/v1/images/generations", requestId, {
			model: "openai/gpt-image-2",
			prompt: "A blue circle",
			stream: false,
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.data).toHaveLength(1);
	});

	test("blocks an image prompt sexualizing minors with the child-safety message", async () => {
		await setSettings({ csamScoreThreshold: 0.2 });
		textScores = { sexual: 0.1, "sexual/minors": 0.2 };
		const requestId = randomUUID();
		const res = await post("/v1/images/generations", requestId, {
			model: "openai/gpt-image-2",
			prompt: "A blue circle",
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(403);
		expect(json.error.message).toBe(
			GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
		);
		expect(await evaluation(requestId)).toMatchObject({
			matchedGroups: ["csam"],
			lowTrustImageBlock: { trigger: "image_prompt_minors", score: 0.2 },
		});
	});

	test("blocks an image edit on its markup image", async () => {
		markupScores = { sexual: 0.7 };
		const requestId = randomUUID();
		const res = await post("/v1/images/edits", requestId, {
			model: "openai/gpt-image-2",
			prompt: "Make it blue",
			images: [{ image_url: IMAGE }],
			markup: { image_url: MARKUP },
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.data).toEqual([]);
		expect(await evaluation(requestId)).toMatchObject({
			lowTrustImageBlock: { trigger: "image_input", score: 0.7 },
		});
	});

	test.each([
		["input image", { sexual: 0.7 }, {}, "image_input"],
		["prompt", {}, { sexual: 0.7 }, "image_prompt"],
	])("blocks an image edit on its %s", async (_name, image, text, trigger) => {
		imageScores = image;
		textScores = text;
		const requestId = randomUUID();
		const res = await post("/v1/images/edits", requestId, {
			model: "openai/gpt-image-2",
			prompt: "Make it blue",
			images: [{ image_url: IMAGE }],
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.data).toEqual([]);
		expect(await evaluation(requestId)).toMatchObject({
			action: "blocked",
			lowTrustImageBlock: { trigger },
		});
	});
});
