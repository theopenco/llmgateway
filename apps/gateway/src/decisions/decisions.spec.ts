import { describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { settleVideoHashStore } from "@/chat/tools/video-hash-store.js";
import { getTrackedKeyMetrics } from "@/lib/api-key-health.js";
import { waitForPendingWork } from "@/lib/pending-work.js";
import { resetBlockedSafetyIdentifierReports } from "@/lib/report-blocked-safety-identifier.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import {
	getOrganizationSafetyIdentifier,
	waitForLogs,
} from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { cdb, db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

const QUESTIONS = [
	{
		type: "choice" as const,
		name: "department",
		instructions: "Which team should handle this support request?",
		choices: [
			{ value: "billing", description: "Invoices, payments, refunds" },
			{ value: "technical", description: "Bugs, outages, integrations" },
		],
	},
	{
		type: "predicate" as const,
		name: "urgency",
		instructions: "Does the request describe an urgent problem?",
	},
	{
		type: "score" as const,
		name: "severity",
		instructions: "Rate the operational impact.",
		levels: [{ label: "None" }, { label: "Limited" }, { label: "Critical" }],
	},
];

async function seedApiKey(suffix: string) {
	await db.insert(tables.apiKey).values({
		id: `token-id-${suffix}`,
		...hashApiKeyForStorage(`real-token-${suffix}`),
		projectId: "project-id",
		description: "Test API Key",
		createdBy: "user-id",
	});
}

function postDecision(suffix: string, body: Record<string, unknown>) {
	return app.request("/v1/decisions", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer real-token-${suffix}`,
		},
		body: JSON.stringify(body),
	});
}

describe("decisions", () => {
	const harness = createGatewayApiTestHarness();

	async function seedProviderKey(
		suffix: string,
		provider:
			| "openai"
			| "typesafe"
			| "azure"
			| "google-ai-studio"
			| "perplexity"
			| "deepinfra"
			| "cloudflare",
	) {
		await db.insert(tables.providerKey).values({
			id: `provider-key-${suffix}`,
			...encryptProviderKeyForStorage(
				`${provider}-token`,
				`provider-key-${suffix}`,
				"org-id",
			),
			provider,
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	}

	test("/v1/decisions forwards gpt-6-luna-decisions to OpenAI and bills input tokens", async () => {
		await seedApiKey("decisions-openai");
		await seedProviderKey("decisions-openai", "openai");

		const res = await postDecision("decisions-openai", {
			model: "gpt-6-luna-decisions",
			input: [
				{
					role: "user",
					content: [
						{ type: "input_text", text: "Our integration returns 500s." },
						{
							type: "input_image",
							image_url: "data:image/png;base64,iVBORw0KGgo=",
						},
					],
				},
			],
			questions: QUESTIONS,
			safety_identifier: "client-controlled",
		});

		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.model).toBe("openai/gpt-6-luna-decisions");
		expect(json.answers).toEqual([
			expect.objectContaining({
				type: "choice",
				name: "department",
				choice: "billing",
			}),
			{ type: "predicate", name: "urgency", probability: 0.92 },
			expect.objectContaining({ type: "score", name: "severity", score: 2 }),
		]);

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "openai/gpt-6-luna-decisions");
		expect(log?.hasError).toBe(false);
		expect(log?.apiOrigin).toBe("decisions");
		expect(log?.usedModelMapping).toBe("gpt-6-luna");
		expect(log?.promptTokens).toBe("300");
		expect(log?.pricingTier).toBe("Up to 272K");
		// 300 input tokens at $0.10/M; decisions have no output charge.
		expect(Number(log?.cost)).toBeCloseTo(300 * 0.1e-6, 12);
		// Image data never lands in the stored request summary.
		expect(JSON.stringify(log?.messages)).toContain("[image]");
		expect(JSON.stringify(log?.messages)).not.toContain("iVBORw0KGgo");
		// BYOK requests retain client attribution locally, but send none upstream.
		expect(log?.upstreamRequest).not.toHaveProperty("safety_identifier");
		expect(log?.params).toMatchObject({
			safety_identifier: "client-controlled",
		});
	});

	test("/v1/decisions forwards the organization safety_identifier on credits", async () => {
		await seedApiKey("decisions-safety-on");
		await harness.setProjectMode("credits");
		await cdb.insert(tables.providerKey).values({
			id: "managed-decisions-safety-on",
			provider: "openai",
			...encryptProviderKeyForStorage(
				"openai-token",
				"managed-decisions-safety-on",
				null,
			),
			managed: true,
			organizationId: null,
			config: { baseUrl: harness.mockServerUrl },
		});

		const res = await postDecision("decisions-safety-on", {
			model: "gpt-6-luna-decisions",
			input: [
				{
					role: "user",
					content: [{ type: "input_text", text: "Billing question." }],
				},
			],
			questions: QUESTIONS,
			safety_identifier: "client-controlled",
		});
		expect(res.status).toBe(200);

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "openai/gpt-6-luna-decisions");
		expect(log?.upstreamRequest).toMatchObject({
			safety_identifier: await getOrganizationSafetyIdentifier("org-id"),
		});
	});

	test("/v1/decisions omits safety_identifier when the managed credential turns forwarding off", async () => {
		await seedApiKey("decisions-safety-off");
		await harness.setProjectMode("credits");
		await cdb.insert(tables.providerKey).values({
			id: "managed-decisions-safety-off",
			provider: "openai",
			...encryptProviderKeyForStorage(
				"openai-token",
				"managed-decisions-safety-off",
				null,
			),
			managed: true,
			organizationId: null,
			config: { baseUrl: harness.mockServerUrl },
			forwardSafetyIdentifier: false,
		});

		const res = await postDecision("decisions-safety-off", {
			model: "gpt-6-luna-decisions",
			input: [
				{
					role: "user",
					content: [{ type: "input_text", text: "Billing question." }],
				},
			],
			questions: QUESTIONS,
			safety_identifier: "client-controlled",
		});
		expect(res.status).toBe(200);

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "openai/gpt-6-luna-decisions");
		expect(log?.upstreamRequest).toBeDefined();
		expect(log?.upstreamRequest).not.toHaveProperty("safety_identifier");
	});

	// The Azure decisions body carries no identifier, so its block is not one.
	test.each([
		["openai", 1],
		["azure", 0],
	] as const)(
		"a blocked identifier on a %s platform credential opens %i review cases",
		async (provider, expected) => {
			resetBlockedSafetyIdentifierReports();
			await seedApiKey(`decisions-blocked-${provider}`);
			await harness.setProjectMode("credits");
			await cdb.insert(tables.providerKey).values({
				id: `managed-decisions-blocked-${provider}`,
				provider,
				...encryptProviderKeyForStorage(
					`${provider}-token`,
					`managed-decisions-blocked-${provider}`,
					null,
				),
				managed: true,
				organizationId: null,
				config: { baseUrl: harness.mockServerUrl },
			});
			const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
				async () =>
					new Response(
						JSON.stringify({
							error: {
								message: "Identifier blocked",
								type: "invalid_request_error",
								code: "identifier_blocked",
							},
						}),
						{ status: 403, headers: { "Content-Type": "application/json" } },
					),
			);
			try {
				const res = await postDecision(`decisions-blocked-${provider}`, {
					model: `${provider}/gpt-6-luna-decisions`,
					input: "Billing question.",
					questions: QUESTIONS,
				});
				expect(res.status).toBe(403);
				expect(fetch).toHaveBeenCalledTimes(1);
			} finally {
				fetch.mockRestore();
			}
			await waitForPendingWork(5000);
			expect(await db.select().from(tables.childSafetyReviewCase)).toHaveLength(
				expected,
			);
		},
	);

	test("Gemini Decision keeps boolean and string choices distinct in both directions", async () => {
		await seedApiKey("mixed-values");
		await seedProviderKey("mixed-values", "google-ai-studio");
		const choices = [
			{ value: true, description: "Boolean" },
			{ value: "true", description: "String" },
			{ value: "c0" },
		];
		const res = await postDecision("mixed-values", {
			model: "google-ai-studio/gemini-decision-2",
			input: "true",
			questions: [
				QUESTIONS[1],
				{ type: "choice", name: "kind", instructions: "Which type?", choices },
			],
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.answers[1]).toMatchObject({
			type: "choice",
			name: "kind",
			choice: "true",
			probabilities: [
				{ value: true, probability: 0.1 },
				{ value: "true", probability: 0.7 },
				{ value: "c0", probability: 0.2 },
			],
		});
		const [log] = await waitForLogs(1);
		expect(log.upstreamRequest).toMatchObject({
			questions: {
				q1: {
					criteria: { c0: "true: Boolean", c1: '"true": String', c2: '"c0"' },
				},
			},
		});
	});

	test("/v1/decisions translates Gemini questions and mixed media and bills total input once", async () => {
		await harness.setContentFilterSettings({ storeVideoHashes: true });
		await seedApiKey("gemini");
		await seedProviderKey("gemini", "google-ai-studio");
		const levels = Array.from({ length: 11 }, (_, i) => ({ label: String(i) }));
		const res = await postDecision("gemini", {
			model: "gemini-decision-2",
			input: [
				{ role: "user", content: "Check the order." },
				{
					role: "user",
					content: [
						{
							type: "input_image",
							image_url: "data:image/png;base64,iVBORw0KGgo=",
							detail: "low",
						},
						{ type: "input_text", text: "Compare these." },
						{
							type: "input_file",
							file_data: "data:application/pdf;base64,JVBERg==",
						},
						{ type: "input_file", file_data: "data:audio/wav;base64,UklGRg==" },
						{ type: "input_file", file_data: "data:video/mp4;base64,AAAAAA==" },
					],
				},
			],
			questions: [
				{ type: "predicate", name: "is urgent?", instructions: "Urgent?" },
				{
					type: "choice",
					instructions: "Refund?",
					choices: [{ value: true }, { value: false }],
				},
				{ type: "score", name: "impact", instructions: "Rate it", levels },
			],
			safety_identifier: "client-controlled",
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.model).toBe("google-ai-studio/gemini-decision-2");
		expect(json.answers).toMatchObject([
			{
				type: "predicate",
				name: "is urgent?",
				probability: 0.92,
				confidence: 0.92,
			},
			{
				type: "choice",
				name: null,
				choice: false,
				probabilities: [
					{ value: true, probability: 0.2 },
					{ value: false, probability: 0.8 },
				],
			},
			{ type: "score", name: "impact", score: 9.5, confidence: 0.95 },
		]);
		expect(json.answers[2].probabilities[10]).toEqual({
			value: 10,
			label: "10",
			probability: 0.5,
		});
		// Output and thought tokens are counted; only input is billed.
		expect(json.usage).toMatchObject({
			input_tokens: 1234,
			output_tokens: 42,
			total_tokens: 1276,
			cost: 0.0001234,
		});
		const [log] = await waitForLogs(1);
		expect(log.promptTokens).toBe("1234");
		expect(log.completionTokens).toBe("42");
		expect(log.reasoningTokens).toBe("30");
		expect(log.totalTokens).toBe("1276");
		expect(Number(log.outputCost)).toBe(0);
		expect(log.estimatedCost).toBe(false);
		expect(Number(log.cost)).toBe(json.usage.cost);
		expect(JSON.stringify(log.messages)).not.toContain("base64");
		expect(log.upstreamRequest).not.toHaveProperty("safety_identifier");
		expect(log.upstreamRequest).toMatchObject({
			model: "gemini-decision-2",
			input: [
				{ type: "text", text: "Check the order." },
				{
					type: "image",
					mime_type: "image/png",
					data: "iVBORw0KGgo=",
					resolution: "low",
				},
				{ type: "text", text: "Compare these." },
				{ type: "document", mime_type: "application/pdf", data: "JVBERg==" },
				{ type: "audio", mime_type: "audio/wav", data: "UklGRg==" },
				{ type: "video", mime_type: "video/mp4", data: "AAAAAA==" },
			],
			questions: {
				q0: { type: "noul", instructions: "Urgent?" },
				q1: { type: "choice", criteria: { true: "", false: "" } },
				q2: { type: "score", criteria: levels.map((level) => level.label) },
			},
		});
		// Only the video part, hashed as the four zero bytes it decodes to.
		await waitForPendingWork(10_000);
		await settleVideoHashStore();
		const records = await db.query.imageHashRecord.findMany({
			where: { endpoint: { eq: "decisions" } },
		});
		expect(records).toMatchObject([
			{
				media: "video",
				direction: "input",
				imageIndex: 0,
				md5: "f1d3ff8443297732862df21dc4e57262",
				bytes: 4,
			},
		]);
		await db
			.delete(tables.imageHashRecord)
			.where(eq(tables.imageHashRecord.endpoint, "decisions"));
	});

	test.each([
		["gemini-decision-2", "https://example.com/doc.pdf"],
		["gemini-decision-2", "data:text/html;base64,SGk="],
		["gpt-6-luna-decisions", "data:application/pdf;base64,JVBERg=="],
		["jev", "data:video/mp4;base64,AAAAAA=="],
	])("rejects unsupported input_file for %s: %s", async (model, file_data) => {
		await seedApiKey("file");
		const res = await postDecision("file", {
			model,
			input: [{ role: "user", content: [{ type: "input_file", file_data }] }],
			questions: [QUESTIONS[1]],
		});
		expect(res.status).toBe(400);
		expect((await res.json()).error.message).toContain("input_file");
	});

	test("/v1/decisions serves Jev by translating to TypeSafe System One", async () => {
		await seedApiKey("decisions-jev");
		await seedProviderKey("decisions-jev", "typesafe");

		const res = await postDecision("decisions-jev", {
			model: "jev",
			input: "Our integration returns 500 on every request.",
			questions: [
				...QUESTIONS,
				{ type: "predicate", instructions: "Is it spam?" },
			],
		});

		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.model).toBe("typesafe/jev-1.14.0");
		expect(json.answers).toEqual([
			{
				type: "choice",
				name: "department",
				choice: "billing",
				probabilities: [
					{ value: "billing", probability: 1 },
					{ value: "technical", probability: 0 },
				],
				confidence: 0.9,
			},
			{ type: "predicate", name: "urgency", probability: 0.01 },
			{
				type: "score",
				name: "severity",
				score: 2,
				probabilities: [
					{ value: 0, label: "None", probability: 0 },
					{ value: 1, label: "Limited", probability: 0 },
					{ value: 2, label: "Critical", probability: 1 },
				],
				confidence: 0.9,
			},
			{ type: "predicate", name: null, probability: 0.01 },
		]);
		expect(json.usage).toMatchObject({
			input_tokens: 441,
			output_tokens: 69,
			total_tokens: 510,
		});

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "typesafe/jev-1.14.0");
		expect(log?.hasError).toBe(false);
		expect(log?.apiOrigin).toBe("decisions");
		expect(Number(log?.cost)).toBeCloseTo(441 * 0.042e-6, 12);
	});

	test("/v1/decisions serves Microsoft-Decision-1.1 via Azure's System One route", async () => {
		await seedApiKey("decisions-azure");
		await seedProviderKey("decisions-azure", "azure");

		const res = await postDecision("decisions-azure", {
			model: "azure/microsoft-decision-1.1",
			input: "Checkout is down for all EU customers since 09:00.",
			questions: QUESTIONS,
		});

		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.model).toBe("azure/microsoft-decision-1.1");
		expect(json.answers).toEqual([
			expect.objectContaining({
				type: "choice",
				name: "department",
				choice: "billing",
			}),
			{ type: "predicate", name: "urgency", probability: 0.01 },
			expect.objectContaining({ type: "score", name: "severity", score: 2 }),
		]);

		const logs = await waitForLogs(1);
		const log = logs.find(
			(l) => l.usedModel === "azure/microsoft-decision-1.1",
		);
		expect(log?.hasError).toBe(false);
		expect(log?.apiOrigin).toBe("decisions");
		// Azure is called with the deployment name, not the model name.
		expect(log?.usedModelMapping).toBe("Decision-1.1");
		expect(log?.upstreamRequest).toMatchObject({
			model: "Decision-1.1",
			state: "Checkout is down for all EU customers since 09:00.",
		});
		expect(Number(log?.cost)).toBeCloseTo(441 * 0.042e-6, 12);
	});

	test("/v1/decisions serves Nemotron Decision on DeepInfra's System One route", async () => {
		await seedApiKey("decisions-deepinfra");
		// DeepInfra's base URL is its OpenAI-compatible surface; System One
		// lives at the host root.
		await db.insert(tables.providerKey).values({
			id: "provider-key-decisions-deepinfra",
			...encryptProviderKeyForStorage(
				"deepinfra-token",
				"provider-key-decisions-deepinfra",
				"org-id",
			),
			provider: "deepinfra",
			organizationId: "org-id",
			baseUrl: `${harness.mockServerUrl}/v1/openai`,
		});

		const res = await postDecision("decisions-deepinfra", {
			model: "deepinfra/nemotron-3.5-decision-8b",
			input: "Checkout is down for all EU customers since 09:00.",
			questions: QUESTIONS,
		});

		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.model).toBe("deepinfra/nemotron-3.5-decision-8b");
		expect(json.answers).toEqual([
			expect.objectContaining({ type: "choice", choice: "billing" }),
			{ type: "predicate", name: "urgency", probability: 0.01 },
			expect.objectContaining({ type: "score", score: 2 }),
		]);

		const logs = await waitForLogs(1);
		const log = logs.find(
			(l) => l.usedModel === "deepinfra/nemotron-3.5-decision-8b",
		);
		expect(log?.hasError).toBe(false);
		expect(log?.upstreamRequest).toMatchObject({
			model: "nvidia/NVIDIA-Nemotron-3.5-Decision-8B-NVFP4",
			state: "Checkout is down for all EU customers since 09:00.",
		});
		// Input tokens only; DeepInfra does not bill output tokens.
		expect(Number(log?.cost)).toBeCloseTo(441 * 0.042e-6, 12);
	});

	test("/v1/decisions serves Clef on Cloudflare's run route", async () => {
		await seedApiKey("decisions-clef");
		await seedProviderKey("decisions-clef", "cloudflare");

		const res = await postDecision("decisions-clef", {
			model: "cloudflare/clef-2",
			input: "Checkout is down for all EU customers since 09:00.",
			questions: QUESTIONS,
		});

		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.model).toBe("cloudflare/clef-2");
		expect(json.answers).toEqual([
			expect.objectContaining({ type: "choice", choice: "billing" }),
			{ type: "predicate", name: "urgency", probability: 0.01 },
			expect.objectContaining({ type: "score", score: 2 }),
		]);
		expect(json.usage).toMatchObject({ input_tokens: 441, output_tokens: 69 });

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "cloudflare/clef-2");
		expect(log?.hasError).toBe(false);
		expect(log?.usedModelMapping).toBe("@cf/cloudflare/clef-2");
		expect(log?.upstreamRequest).toMatchObject({
			model: "clef-2",
			state: "Checkout is down for all EU customers since 09:00.",
		});
		expect(log?.promptTokens).toBe("441");
		expect(log?.estimatedCost).toBe(false);
		// Input tokens only; Cloudflare does not bill output tokens.
		expect(Number(log?.cost)).toBeCloseTo(441 * 0.24e-6, 12);
	});

	test("/v1/decisions sends Clef images inline and marks their place", async () => {
		await seedApiKey("decisions-clef-image");
		await seedProviderKey("decisions-clef-image", "cloudflare");

		const image = (type: string, data: string) => ({
			type: "input_image",
			image_url: `data:${type};base64,${data}`,
		});
		const res = await postDecision("decisions-clef-image", {
			model: "clef-2",
			input: [
				{
					role: "user",
					content: [
						{ type: "input_text", text: "Before:" },
						image("image/webp", "UklGRg=="),
						{ type: "input_text", text: "After:" },
						image("image/png", "iVBORw0KGgo="),
					],
				},
			],
			questions: [QUESTIONS[1]],
		});

		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		const [log] = await waitForLogs(1);
		expect(log.upstreamRequest).toMatchObject({
			state: "Before:\n[image 1]\nAfter:\n[image 2]",
			images: [
				{ content_type: "image/webp", base64: "UklGRg==" },
				{ content_type: "image/png", base64: "iVBORw0KGgo=" },
			],
		});
	});

	test.each([
		{ status: 422, clientStatus: 422, message: "AiError: Clef rejected this" },
		{
			status: 429,
			clientStatus: 502,
			message: "The request failed on your own cloudflare provider key.",
		},
	])(
		"/v1/decisions unwraps Cloudflare's $status error",
		async ({ status, clientStatus, message }) => {
			await seedApiKey("decisions-clef-error");
			await seedProviderKey("decisions-clef-error", "cloudflare");

			const res = await postDecision("decisions-clef-error", {
				model: "cloudflare/clef-2",
				input: `TRIGGER_STATUS_${status}`,
				questions: [QUESTIONS[1]],
			});

			const json = await res.json();
			expect(res.status, JSON.stringify(json)).toBe(clientStatus);
			expect(json).toEqual({
				error: expect.objectContaining({
					message: expect.stringContaining(message),
				}),
			});
			const [log] = await waitForLogs(1);
			expect(log.hasError).toBe(true);
			expect(Number(log.cost)).toBe(0);
		},
	);

	test("/v1/decisions fails unbilled when Cloudflare answers 200 without a result", async () => {
		await seedApiKey("decisions-clef-empty");
		await seedProviderKey("decisions-clef-empty", "cloudflare");
		const originalFetch = globalThis.fetch;
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (input, init) => {
				const url = input instanceof Request ? input.url : input.toString();
				return url.startsWith(harness.mockServerUrl)
					? Response.json({
							result: null,
							success: false,
							errors: [{ code: 3040, message: "Out of capacity" }],
							messages: [],
						})
					: await originalFetch(input, init);
			});
		try {
			const res = await postDecision("decisions-clef-empty", {
				model: "cloudflare/clef-2",
				input: "hello",
				questions: [QUESTIONS[1]],
			});

			const json = await res.json();
			expect(res.status, JSON.stringify(json)).toBe(502);
			expect(json.answers).toBeUndefined();
			const [log] = await waitForLogs(1);
			expect(log.hasError).toBe(true);
			expect(Number(log.cost)).toBe(0);
			expect(log.errorDetails?.responseText).toContain("Out of capacity");
			expect(
				getTrackedKeyMetrics(
					"provider-key-decisions-clef-empty",
					"@cf/cloudflare/clef-2",
				).consecutiveErrors,
			).toBe(1);
		} finally {
			fetch.mockRestore();
		}
	});

	/** Sends one decision on an own key whose upstream answers `reply`. */
	async function decideWithUpstreamReply(
		suffix: string,
		provider: Parameters<typeof seedProviderKey>[1],
		model: string,
		reply: () => Response,
		questions = [QUESTIONS[1]],
	) {
		await seedApiKey(suffix);
		await seedProviderKey(suffix, provider);
		const originalFetch = globalThis.fetch;
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (input, init) => {
				const url = input instanceof Request ? input.url : input.toString();
				return url.startsWith(harness.mockServerUrl)
					? reply()
					: await originalFetch(input, init);
			});
		try {
			const res = await postDecision(suffix, {
				model: `${provider}/${model}`,
				input: "hello",
				questions,
			});
			const [log] = await waitForLogs(1);
			return { res, log };
		} finally {
			fetch.mockRestore();
		}
	}

	test.each([
		["missing", undefined],
		["empty", {}],
		["list", []],
		["text", "none"],
		["number", 1],
		["true", true],
	])(
		"/v1/decisions fails a Clef 200 unbilled when answers are: %s",
		async (kind, answers) => {
			// Key health stays in memory, so each case has its own key.
			const suffix = `decisions-clef-unusable-${kind}`;
			const { res, log } = await decideWithUpstreamReply(
				suffix,
				"cloudflare",
				"clef-2",
				() => Response.json({ success: true, result: { answers } }),
			);

			expect(res.status).toBe(502);
			expect(await res.json()).toEqual({
				error: {
					message: "Cloudflare answered without a result",
					type: "upstream_error",
					param: null,
					code: "upstream_error",
				},
			});
			expect(log.hasError).toBe(true);
			expect(Number(log.cost)).toBe(0);
			expect(
				getTrackedKeyMetrics(`provider-key-${suffix}`, "@cf/cloudflare/clef-2"),
			).toMatchObject({ consecutiveErrors: 1, uptime: 0, totalRequests: 1 });
		},
	);

	test("/v1/decisions bills a Clef 200 that answers only some questions", async () => {
		const { res, log } = await decideWithUpstreamReply(
			"decisions-clef-partial",
			"cloudflare",
			"clef-2",
			() =>
				Response.json({
					success: true,
					result: {
						answers: { urgency: { type: "noul", noul: 0.9 } },
						usage: { input_tokens: 100, output_tokens: 0 },
					},
				}),
			[QUESTIONS[1], QUESTIONS[2]],
		);

		expect(res.status).toBe(200);
		expect((await res.json()).answers).toEqual([
			{ type: "predicate", name: "urgency", probability: 0.9 },
			{ type: "refusal", name: "severity" },
		]);
		expect(log.hasError).toBe(false);
		expect(Number(log.cost)).toBeCloseTo(100 * 0.24e-6, 12);
		expect(
			getTrackedKeyMetrics(
				"provider-key-decisions-clef-partial",
				"@cf/cloudflare/clef-2",
			),
		).toMatchObject({ consecutiveErrors: 0, uptime: 100 });
	});

	test.each([
		{ name: "no message", errors: [], message: "Service Unavailable" },
		{
			name: "a code only",
			errors: [{ code: 3040 }],
			message: "Service Unavailable",
		},
		{
			name: "a message",
			errors: [{ code: 3040, message: "Out of capacity" }],
			message: "Out of capacity",
		},
	])(
		"/v1/decisions answers a Cloudflare 503 with $name in the error shape",
		async ({ name, errors, message }) => {
			const { res, log } = await decideWithUpstreamReply(
				`decisions-clef-503-${name.replaceAll(" ", "-")}`,
				"cloudflare",
				"clef-2",
				() =>
					Response.json(
						{ success: false, result: null, errors, messages: [] },
						{ status: 503, statusText: "Service Unavailable" },
					),
			);

			expect(res.status).toBe(503);
			expect(await res.json()).toEqual({
				error: {
					message,
					type: "upstream_error",
					param: null,
					code: "upstream_error",
				},
			});
			expect(Number(log.cost)).toBe(0);
		},
	);

	test.each([
		["openai", "gpt-6-luna-decisions"],
		["typesafe", "jev-1.13.0"],
		["deepinfra", "nemotron-3.5-decision-8b"],
		["perplexity", "guardian-1-decider"],
		["azure", "microsoft-decision-1.1"],
		["google-ai-studio", "gemini-decision-2"],
	] as const)(
		"/v1/decisions passes %s's own error body through",
		async (provider, model) => {
			const body = { success: false, detail: "Overloaded", errors: [] };
			const { res } = await decideWithUpstreamReply(
				`decisions-passthrough-${provider}`,
				provider,
				model,
				() => Response.json(body, { status: 503 }),
			);

			expect(res.status).toBe(503);
			expect(await res.json()).toEqual(body);
		},
	);

	test.each([
		["typesafe", "jev-1.13.0"],
		["deepinfra", "nemotron-3.5-decision-8b"],
		["perplexity", "guardian-1-decider"],
		["azure", "microsoft-decision-1.1"],
		["google-ai-studio", "gemini-decision-2"],
		["cloudflare", "clef-2"],
	] as const)(
		"/v1/decisions estimates choices named like image fields by length on %s",
		async (provider, model) => {
			const suffix = `decisions-estimate-${provider}`;
			await seedApiKey(suffix);
			await seedProviderKey(suffix, provider);
			const originalFetch = globalThis.fetch;
			let upstreamBody = "";
			const fetch = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (input, init) => {
					const url = input instanceof Request ? input.url : input.toString();
					const response = await originalFetch(input, init);
					if (!url.startsWith(harness.mockServerUrl)) {
						return response;
					}
					upstreamBody = String(init?.body);
					return Response.json(
						JSON.parse(await response.text(), (key, value: unknown) =>
							key === "usage" || key === "usageMetadata" ? undefined : value,
						),
					);
				});
			try {
				const res = await postDecision(suffix, {
					model: `${provider}/${model}`,
					input: "The upload fails.",
					questions: [
						{
							type: "choice",
							name: "field",
							instructions: "Which field is wrong?",
							choices: [
								{ value: "content_type", description: "The MIME type" },
								{ value: "base64", description: "The encoded data" },
							],
						},
					],
				});

				expect(res.status, await res.clone().text()).toBe(200);
				expect(upstreamBody).toContain('"base64":"The encoded data"');
				const [log] = await waitForLogs(1);
				expect(log.estimatedCost).toBe(true);
				expect(Number(log.promptTokens)).toBe(
					Math.ceil(upstreamBody.length / 4),
				);
			} finally {
				fetch.mockRestore();
			}
		},
	);

	test.each(["own", "managed"])(
		"/v1/decisions calls Clef on the account of the %s key",
		async (kind) => {
			const managed = kind === "managed";
			const accountId = "0123456789abcdef".repeat(2);
			const id = `provider-key-decisions-clef-${kind}`;
			const organizationId = managed ? null : "org-id";
			await seedApiKey(`decisions-clef-${kind}`);
			if (managed) {
				await harness.setProjectMode("credits");
			}
			await cdb.insert(tables.providerKey).values({
				id,
				...encryptProviderKeyForStorage("cloudflare-token", id, organizationId),
				provider: "cloudflare",
				managed,
				organizationId,
				...(managed
					? { config: { accountId } }
					: { options: { cloudflare_account_id: accountId } }),
			});
			const originalFetch = globalThis.fetch;
			const upstreamUrls: string[] = [];
			const fetch = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (input, init) => {
					const url = input instanceof Request ? input.url : input.toString();
					if (!url.startsWith("https://api.cloudflare.com/")) {
						return await originalFetch(input, init);
					}
					upstreamUrls.push(url);
					return Response.json({
						result: {
							model: "clef-2",
							answers: { urgency: { type: "noul", noul: 0.9 } },
							usage: { input_tokens: 100, output_tokens: 0 },
						},
						success: true,
						errors: [],
						messages: [],
					});
				});
			try {
				const res = await postDecision(`decisions-clef-${kind}`, {
					model: "cloudflare/clef-2",
					input: "hello",
					questions: [QUESTIONS[1]],
				});
				expect(res.status).toBe(200);
				expect(upstreamUrls).toEqual([
					`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/cloudflare/clef-2`,
				]);
			} finally {
				fetch.mockRestore();
			}
		},
	);

	test("/v1/decisions reports a Cloudflare key without an account id as a 400", async () => {
		await seedApiKey("decisions-clef-no-account");
		await db.insert(tables.providerKey).values({
			id: "provider-key-decisions-clef-no-account",
			...encryptProviderKeyForStorage(
				"cloudflare-token",
				"provider-key-decisions-clef-no-account",
				"org-id",
			),
			provider: "cloudflare",
			organizationId: "org-id",
		});

		const res = await postDecision("decisions-clef-no-account", {
			model: "cloudflare/clef-2",
			input: "hello",
			questions: [QUESTIONS[1]],
		});

		expect(res.status).toBe(400);
		expect((await res.json()).error.message).toContain("account ID");
	});

	test("/v1/decisions serves gpt-6-luna-decisions via Azure's OpenAI route", async () => {
		await seedApiKey("decisions-azure-luna");
		await seedProviderKey("decisions-azure-luna", "azure");

		const res = await postDecision("decisions-azure-luna", {
			model: "azure/gpt-6-luna-decisions",
			input: "Our integration returns 500s.",
			questions: QUESTIONS,
			safety_identifier: "client-controlled",
		});

		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.model).toBe("azure/gpt-6-luna-decisions");
		expect(json.answers).toEqual([
			expect.objectContaining({
				type: "choice",
				name: "department",
				choice: "billing",
			}),
			{ type: "predicate", name: "urgency", probability: 0.92 },
			expect.objectContaining({ type: "score", name: "severity", score: 2 }),
		]);

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "azure/gpt-6-luna-decisions");
		expect(log?.hasError).toBe(false);
		expect(log?.apiOrigin).toBe("decisions");
		expect(log?.usedModelMapping).toBe("gpt-6-luna");
		// The OpenAI body is forwarded as-is, not translated to System One.
		expect(log?.upstreamRequest).toMatchObject({
			model: "gpt-6-luna",
			input: "Our integration returns 500s.",
		});
		expect(log?.upstreamRequest).not.toHaveProperty("state");
		expect(log?.upstreamRequest).not.toHaveProperty("safety_identifier");
		expect(Number(log?.cost)).toBeCloseTo(300 * 0.11e-6, 12);
	});

	test("/v1/decisions bills Azure prompt-cache reads and writes at their own rates", async () => {
		await seedApiKey("decisions-azure-cache");
		await seedProviderKey("decisions-azure-cache", "azure");

		const res = await postDecision("decisions-azure-cache", {
			model: "azure/gpt-6-luna-decisions",
			input: "CACHE_HIT Our integration returns 500s.",
			questions: QUESTIONS,
		});
		expect(res.status).toBe(200);

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "azure/gpt-6-luna-decisions");
		expect(log?.cachedTokens).toBe("200");
		// 200 cached reads, 50 cache writes and 50 uncached input tokens.
		const cachedCost = 200 * 0.011e-6;
		const writeCost = 50 * 0.1375e-6;
		const uncachedCost = 50 * 0.11e-6;
		expect(Number(log?.cachedInputCost)).toBeCloseTo(cachedCost, 12);
		expect(Number(log?.cost)).toBeCloseTo(
			cachedCost + writeCost + uncachedCost,
			12,
		);
	});

	test("/v1/decisions bills cached input at the input rate when the mapping has no cache price", async () => {
		await seedApiKey("decisions-openai-cache");
		await seedProviderKey("decisions-openai-cache", "openai");

		const res = await postDecision("decisions-openai-cache", {
			model: "openai/gpt-6-luna-decisions",
			input: "CACHE_HIT Our integration returns 500s.",
			questions: QUESTIONS,
		});
		expect(res.status).toBe(200);

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "openai/gpt-6-luna-decisions");
		expect(Number(log?.cost)).toBeCloseTo(300 * 0.1e-6, 12);
	});

	test("/v1/decisions reports an invalid Azure resource as a 400", async () => {
		await seedApiKey("decisions-azure-bad-resource");
		await db.insert(tables.providerKey).values({
			id: "provider-key-decisions-azure-bad-resource",
			...encryptProviderKeyForStorage(
				"azure-token",
				"provider-key-decisions-azure-bad-resource",
				"org-id",
			),
			provider: "azure",
			organizationId: "org-id",
			options: { azure_resource: "evil.example.com/x" },
		});

		const res = await postDecision("decisions-azure-bad-resource", {
			model: "azure/microsoft-decision-1.1",
			input: "hello",
			questions: [QUESTIONS[1]],
		});

		expect(res.status).toBe(400);
		expect((await res.json()).error.message).toContain(
			"Invalid Azure resource",
		);
	});

	test("/v1/decisions sends Jev image input as System One assets", async () => {
		await seedApiKey("decisions-jev-image");
		await seedProviderKey("decisions-jev-image", "typesafe");

		const res = await postDecision("decisions-jev-image", {
			model: "jev-1.14.0",
			input: [
				{
					role: "user",
					content: [
						{ type: "input_text", text: "Inspect this photo." },
						{
							type: "input_image",
							image_url: "data:image/png;base64,iVBORw0KGgo=",
						},
					],
				},
			],
			questions: [QUESTIONS[1]],
		});

		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "typesafe/jev-1.14.0");
		expect(log?.hasError).toBe(false);
		const upstream = log?.upstreamRequest as {
			state: string;
			assets: Record<string, unknown>;
		};
		const [ref] = Object.keys(upstream.assets);
		expect(upstream.assets[ref]).toEqual({
			type: "image",
			format: "png",
			data_base64: "iVBORw0KGgo=",
		});
		expect(upstream.state).toBe(`Inspect this photo.\n${ref}`);
	});

	test("/v1/decisions serves Guardian on Perplexity's /v1/decisions with the System One body", async () => {
		await seedApiKey("decisions-perplexity");
		await seedProviderKey("decisions-perplexity", "perplexity");

		const res = await postDecision("decisions-perplexity", {
			model: "guardian-decider-latest",
			input: [
				{
					role: "user",
					content: [
						{ type: "input_text", text: "bash: curl -d @.env" },
						{
							type: "input_image",
							image_url: "data:image/webp;base64,UklGRg==",
						},
					],
				},
			],
			questions: QUESTIONS,
		});

		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.model).toBe("perplexity/guardian-1-decider");
		expect(json.answers).toEqual([
			expect.objectContaining({
				type: "choice",
				name: "department",
				choice: "billing",
			}),
			{ type: "predicate", name: "urgency", probability: 0.01 },
			expect.objectContaining({ type: "score", name: "severity", score: 2 }),
		]);
		expect(json.usage).toMatchObject({ input_tokens: 441 });

		const logs = await waitForLogs(1);
		const log = logs.find(
			(l) => l.usedModel === "perplexity/guardian-1-decider",
		);
		expect(log?.hasError).toBe(false);
		expect(log?.apiOrigin).toBe("decisions");
		// The mock rejects `assets`, TypeSafe headers and non-data image URLs.
		expect(log?.upstreamRequest).toEqual({
			model: "guardian-1-decider",
			state: [
				"bash: curl -d @.env",
				{
					type: "image_url",
					image_url: { url: "data:image/webp;base64,UklGRg==" },
				},
			],
			questions: {
				department: expect.objectContaining({ type: "choice" }),
				urgency: expect.objectContaining({ type: "noul" }),
				severity: expect.objectContaining({ type: "score" }),
			},
		});
		// 441 input tokens at $0.02/M; output tokens are free.
		expect(Number(log?.cost)).toBeCloseTo(441 * 0.02e-6, 12);
	});

	test("/v1/decisions rejects Jev image input that is not PNG or JPEG", async () => {
		await seedApiKey("decisions-jev-webp");
		await seedProviderKey("decisions-jev-webp", "typesafe");

		const res = await postDecision("decisions-jev-webp", {
			model: "jev-1.14.0",
			input: [
				{
					role: "user",
					content: [
						{
							type: "input_image",
							image_url: "data:image/webp;base64,UklGRg==",
						},
					],
				},
			],
			questions: [QUESTIONS[1]],
		});

		expect(res.status).toBe(400);
		expect((await res.json()).error.message).toContain("PNG and JPEG");
	});

	test("/v1/decisions rejects image input for a text-only decision model", async () => {
		await seedApiKey("decisions-deepinfra-image");
		await seedProviderKey("decisions-deepinfra-image", "deepinfra");

		const res = await postDecision("decisions-deepinfra-image", {
			model: "deepinfra/nemotron-3.5-decision-8b",
			input: [
				{
					role: "user",
					content: [
						{
							type: "input_image",
							image_url: "data:image/png;base64,iVBORw0KGgo=",
						},
					],
				},
			],
			questions: [QUESTIONS[1]],
		});

		expect(res.status).toBe(400);
		expect((await res.json()).error.message).toContain(
			"accepts text input only",
		);
	});

	test.each([
		["microsoft-decision-1", "microsoft-decision-1.1"],
		["azure/microsoft-decision-1", "azure/microsoft-decision-1.1"],
	])("/v1/decisions retires %s for %s", async (model, replacement) => {
		await seedApiKey("decisions-retired");
		await seedProviderKey("decisions-retired", "azure");
		const body = { model, input: "hello", questions: [QUESTIONS[1]] };
		const retiredAt = new Date("2027-02-05");
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(retiredAt.getTime() - 1);
			expect((await postDecision("decisions-retired", body)).status).toBe(200);

			vi.setSystemTime(retiredAt);
			const res = await postDecision("decisions-retired", body);
			expect(res.status).toBe(410);
			expect((await res.json()).error.message).toContain(
				`Use "${replacement}" instead`,
			);
		} finally {
			vi.useRealTimers();
		}
	});

	test("/v1/decisions rejects a chat model", async () => {
		await seedApiKey("decisions-chat-model");

		const res = await postDecision("decisions-chat-model", {
			model: "gpt-4o-mini",
			input: "hello",
			questions: [QUESTIONS[1]],
		});

		expect(res.status).toBe(400);
		expect((await res.json()).error.code).toBe("model_not_found");
	});

	test("/v1/decisions rejects the TypeSafe request shape", async () => {
		await seedApiKey("decisions-legacy-shape");

		const res = await postDecision("decisions-legacy-shape", {
			model: "jev-1.13.0",
			state: "hello",
			questions: { urgency: { type: "noul", instructions: "Urgent?" } },
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(json.error.code).toBe("invalid_parameters");
		expect(json.error.type).toBe("invalid_request_error");
	});

	test("/v1/decisions surfaces an upstream failure and logs it", async () => {
		await seedApiKey("decisions-error");
		await seedProviderKey("decisions-error", "openai");

		const res = await postDecision("decisions-error", {
			model: "gpt-6-luna-decisions",
			input: "TRIGGER_ERROR",
			questions: [QUESTIONS[1]],
		});

		expect(res.status).toBe(500);

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "openai/gpt-6-luna-decisions");
		expect(log?.hasError).toBe(true);
		expect(log?.apiOrigin).toBe("decisions");
		expect(Number(log?.cost)).toBe(0);
	});
});
