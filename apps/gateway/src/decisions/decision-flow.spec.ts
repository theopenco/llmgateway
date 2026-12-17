import { Decimal } from "decimal.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import * as logs from "@/lib/logs.js";
import { pendingWorkCount, waitForPendingWork } from "@/lib/pending-work.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

const model = "openai/gpt-4o-mini";
const decisionModel = "openai/gpt-6-luna-decisions";
const input = "Ship 17 red and blue boxes by February 29, 2028.";
const quantity = {
	type: "integer",
	name: "quantity",
	instructions: "How many boxes?",
};
const predicate = {
	type: "predicate",
	name: "order",
	instructions: "Is it an order?",
};
const confidence = {
	question_index: 0,
	metric: "confidence",
	operator: "lt",
	threshold: 0.8,
};
const probability = {
	question_index: 0,
	metric: "probability",
	operator: "gte",
	threshold: 0.92,
};
const followUp = { model, when: probability, questions: [quantity] };

function post(body: Record<string, unknown>, ip = "192.0.2.11") {
	return app.request("/v1/decisions", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"x-api-key": "test-token",
			"x-client-ip": ip,
			"x-forwarded-for": "198.51.100.22",
			"x-request-id": "decision-root",
		},
		body: JSON.stringify({ model, input, questions: [quantity], ...body }),
	});
}

function chat(content: unknown, finish = "stop") {
	return Response.json({
		id: "chatcmpl-extraction",
		model: "gpt-4o-mini",
		object: "chat.completion",
		created: 1,
		choices: [
			{
				index: 0,
				finish_reason: finish,
				message: {
					role: "assistant",
					content:
						typeof content === "string" ? content : JSON.stringify(content),
				},
			},
		],
		usage: { prompt_tokens: 82, completion_tokens: 17, total_tokens: 99 },
	});
}

describe("Decisions extraction and conditional follow-ups", () => {
	const harness = createGatewayApiTestHarness();
	registerDecisionValidationTests();
	beforeEach(async () => {
		vi.stubEnv("CLIENT_IP_HEADER", "x-client-ip");
		await db.insert(tables.apiKey).values({
			id: "decision-key",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			description: "Decision flow",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "decision-provider",
			provider: "openai",
			organizationId: "org-id",
			...encryptProviderKeyForStorage(
				"openai-token",
				"decision-provider",
				"org-id",
			),
			baseUrl: harness.mockServerUrl,
		});
		await db.insert(tables.apiKeyIamRule).values({
			id: "decision-allow-ip",
			apiKeyId: "decision-key",
			ruleType: "allow_ip_cidrs",
			ruleValue: { ipCidrs: ["192.0.2.0/24"] },
			status: "active",
		});
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	test("extracts typed values using a closed schema and bills the actual chat tokens", async () => {
		const values = [17, "2028-02-29", ["red", "blue"], "boxes", true, 17.25];
		const questions = [
			quantity,
			{ type: "date", instructions: "When?" },
			{ type: "list", items: "text", instructions: "Colors?" },
			{ type: "text", instructions: "Item?" },
			{ type: "boolean", instructions: "Time-sensitive?" },
			{ type: "number", instructions: "Total weight?" },
		];
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				chat(
					Object.fromEntries(
						values.map((value, i) => [`q${i}`, { value, confidence: 0.9 }]),
					),
				),
			);
		const res = await post({
			questions,
			safety_identifier: "order-session",
			tools: [{ type: "web_search" }],
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.answers).toEqual(
			questions.map((q, i) => ({
				type: q.type,
				name: i === 0 ? "quantity" : null,
				value: values[i],
				confidence: 0.9,
			})),
		);
		expect(json.usage).toMatchObject({
			input_tokens: 82,
			output_tokens: 17,
			total_tokens: 99,
		});
		expect(json.attempts).toHaveLength(1);
		expect(fetch).toHaveBeenCalledTimes(1);
		const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
		expect(body).not.toHaveProperty("tools");
		expect(body).not.toHaveProperty("safety_identifier");
		expect(body.response_format).toMatchObject({
			type: "json_schema",
			json_schema: {
				strict: true,
				schema: {
					additionalProperties: false,
					required: ["q0", "q1", "q2", "q3", "q4", "q5"],
					properties: {
						q1: {
							additionalProperties: false,
							required: ["value", "confidence"],
						},
					},
				},
			},
		});
		const [log] = await waitForLogs(1);
		expect(log).toMatchObject({
			apiOrigin: "decisions",
			requestId: "decision-root",
			promptTokens: "82",
			completionTokens: "17",
			params: { safety_identifier: "order-session" },
		});
		expect(json.usage.cost).toBeGreaterThan(0);
		expect(Number(log.cost)).toBeCloseTo(json.usage.cost, 10);
	});

	test("runs a separately authorized extraction at the predicate boundary and reports both charges", async () => {
		vi.stubEnv("GATEWAY_RATE_LIMITS_ENABLED", "true");
		vi.stubEnv("GATEWAY_RATE_LIMIT_DECISIONS_RPM", "2");
		vi.stubEnv("GATEWAY_SPEND_TIER_0_INFLIGHT_LIMIT", "1");
		const localFetch = globalThis.fetch;
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementationOnce(async (url, init) => {
				expect(String(url)).toBe(`${harness.mockServerUrl}/v1/decisions`);
				expect(JSON.parse(String(init?.body))).not.toHaveProperty("follow_up");
				return await localFetch(url, init);
			})
			.mockResolvedValueOnce(chat({ q0: { value: 17, confidence: 1 } }));
		const res = await post({
			model: decisionModel,
			questions: [predicate],
			follow_up: followUp,
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(res.headers.get("RateLimit-Remaining")).toBe("0");
		expect(json.attempts).toMatchObject([
			{
				request_id: "decision-root",
				model: decisionModel,
				answers: [{ probability: 0.92 }],
				usage: { total_tokens: 300 },
			},
			{ model, answers: [{ value: 17 }], usage: { total_tokens: 99 } },
		]);
		expect(json.answers).toEqual(json.attempts[1].answers);
		expect(json.usage).toMatchObject({
			input_tokens: 382,
			output_tokens: 17,
			total_tokens: 399,
		});
		expect(json.usage.cost).toBe(
			new Decimal(json.attempts[0].usage.cost)
				.plus(json.attempts[1].usage.cost)
				.toNumber(),
		);
		const logs = await waitForLogs(2);
		expect(logs).toHaveLength(2);
		expect(new Set(logs.map((log) => log.requestId)).size).toBe(2);
		for (const attempt of json.attempts) {
			const log = logs.find((entry) => entry.requestId === attempt.request_id);
			expect(log).toMatchObject({
				apiOrigin: "decisions",
				apiKeyId: "decision-key",
				projectId: "project-id",
			});
			expect(Number(log?.cost)).toBeCloseTo(attempt.usage.cost, 10);
		}
	});

	test("reuses only the questions on low confidence, never recursing or forwarding a prior answer", async () => {
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(chat({ q0: { value: 999, confidence: 0.3 } }))
			.mockResolvedValueOnce(chat({ q0: { value: 17, confidence: 0.5 } }));
		const res = await post({ follow_up: { model, when: confidence } });
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(String(fetch.mock.calls[1][1]?.body)).not.toContain("999");
		expect(json.answers[0].value).toBe(17);
		expect(json.usage.total_tokens).toBe(198);
	});

	test.each([
		{ value: 17, confidence: 0.98 },
		{ value: 17, confidence: 0.8 },
		{ value: null, confidence: 0 },
	])(
		"does not follow up on high confidence, equality or refusal: $confidence",
		async (field) => {
			const fetch = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValueOnce(chat({ q0: field }));
			const res = await post({ follow_up: { model, when: confidence } });
			const json = await res.json();
			expect(res.status, JSON.stringify(json)).toBe(200);
			expect(json.answers[0].type).toBe(
				field.value === null ? "refusal" : "integer",
			);
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(json.attempts).toHaveLength(1);
		},
	);

	test("charges a second Decisions RPM for a chat follow-up and preserves the first charge on rejection", async () => {
		vi.stubEnv("GATEWAY_RATE_LIMITS_ENABLED", "true");
		vi.stubEnv("GATEWAY_RATE_LIMIT_DECISIONS_RPM", "1");
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(chat({ q0: { value: 17, confidence: 0.1 } }));
		const res = await post({ follow_up: { model, when: confidence } });
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(429);
		expect(res.headers.get("RateLimit-Limit")).toBe("1");
		expect(res.headers.get("Retry-After")).toBeTruthy();
		expect(res.headers.get("x-should-retry")).toBe("false");
		expect(json.attempts).toMatchObject([
			{ status: 200, answers: [{ value: 17 }] },
			{ status: 429 },
		]);
		expect(json.attempts[1]).not.toHaveProperty("answers");
		expect(json.attempts[1]).not.toHaveProperty("usage");
		expect(json.usage).toEqual(json.attempts[0].usage);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	test("denied follow-up keeps first usage without sending the second request", async () => {
		await db.insert(tables.apiKeyIamRule).values({
			id: "decision-deny",
			apiKeyId: "decision-key",
			ruleType: "deny_models",
			ruleValue: { models: ["gpt-4o-mini"] },
			status: "active",
		});
		const fetch = vi.spyOn(globalThis, "fetch");
		const res = await post({
			model: decisionModel,
			questions: [predicate],
			follow_up: followUp,
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(403);
		expect(json.attempts).toMatchObject([{ status: 200 }, { status: 403 }]);
		expect(json.usage.cost).toBe(json.attempts[0].usage.cost);
		expect(json.usage.total_tokens).toBe(300);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	test("applies the configured client IP rule to the chat hop", async () => {
		const fetch = vi.spyOn(globalThis, "fetch");
		const res = await post({}, "198.51.100.7");
		expect(res.status).toBe(403);
		expect(fetch).not.toHaveBeenCalled();
	});

	test("rejects invalid requests and nested follow-ups before the first provider call", async () => {
		const fetch = vi.spyOn(globalThis, "fetch");
		for (const invalid of [
			{ questions: [quantity, predicate] },
			{ questions: [quantity, quantity] },
			{ questions: [{ ...quantity, type: "list", items: "list" }] },
			{
				questions: Array.from({ length: 17 }, () => ({
					type: "text",
					instructions: "Item?",
				})),
			},
			{ input: "a".repeat(65537) },
			{
				input: [
					{
						role: "user",
						content: [
							{ type: "input_image", image_url: "https://example.com/a" },
						],
					},
				],
			},
			{ follow_up: followUp },
			{
				follow_up: { ...followUp, when: { ...confidence, question_index: 1 } },
			},
			{ follow_up: { ...followUp, when: { ...confidence, threshold: 1.1 } } },
			{ follow_up: { ...followUp, when: confidence, follow_up: followUp } },
		]) {
			const res = await post(invalid);
			expect(res.status).toBe(400);
		}
		expect(fetch).not.toHaveBeenCalled();
	});

	test.each([
		["date", "2027-02-29"],
		["integer", 17.5],
		["number", "17"],
		["text", "  "],
		["boolean", 1],
		["list", [1, "bad"]],
		["list", Array.from({ length: 33 }, () => 1)],
	] as const)(
		"rejects invalid %s output but keeps billed usage",
		async (type, value) => {
			const fetch = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValueOnce(chat({ q0: { value, confidence: 0.1 } }));
			const questions = [
				{ ...quantity, type, ...(type === "list" && { items: "number" }) },
			];
			const res = await post({
				questions,
				follow_up: { model, when: confidence },
			});
			const json = await res.json();
			expect(res.status, JSON.stringify(json)).toBe(502);
			expect(json.error.code).toBe("invalid_decision_output");
			expect(json.usage.total_tokens).toBe(99);
			expect(json.usage.cost).toBeGreaterThan(0);
			expect(json.attempts[0]).not.toHaveProperty("answers");
			expect(fetch).toHaveBeenCalledTimes(1);
		},
	);

	test("a missing answer is malformed output, not a refusal or a reason to follow up", async () => {
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(chat({ q0: { value: 17, confidence: 0.1 } }));
		const res = await post({
			questions: [quantity, { type: "date", instructions: "When?" }],
			follow_up: { model, when: confidence },
		});
		expect(res.status).toBe(502);
		expect(res.headers.get("x-should-retry")).toBe("false");
		expect(await res.json()).toMatchObject({
			error: { code: "invalid_decision_output" },
			usage: { total_tokens: 99 },
		});
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	test("rejects an invalid second result without dropping either charge or exposing unvalidated content", async () => {
		vi.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(chat({ q0: { value: 17, confidence: 0.1 } }))
			.mockResolvedValueOnce(
				chat({ q0: { value: 17, confidence: 1, extra: "unexpected data" } }),
			);
		const res = await post({ follow_up: { model, when: confidence } });
		const json = await res.json();
		expect(res.status).toBe(502);
		expect(json.attempts).toMatchObject([{ status: 200 }, { status: 502 }]);
		expect(JSON.stringify(json)).not.toContain("unexpected data");
		expect(json.usage.total_tokens).toBe(198);
		expect(await waitForLogs(2)).toHaveLength(2);
	});

	test("an invalid native probability cannot trigger a follow-up", async () => {
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			Response.json({
				model: decisionModel,
				answers: [{ type: "predicate", name: "order", probability: 1.1 }],
				usage: { input_tokens: 38, output_tokens: 0, total_tokens: 38 },
			}),
		);
		const res = await post({
			model: decisionModel,
			questions: [predicate],
			follow_up: followUp,
		});
		expect(res.status).toBe(502);
		const json = await res.json();
		expect(json.error.code).toBe("invalid_decision_output");
		expect(json.usage.input_tokens).toBe(38);
		expect(json.attempts).toMatchObject([
			{ status: 502, usage: { total_tokens: 38 } },
		]);
		expect(json.attempts[0]).not.toHaveProperty("answers");
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});

function registerDecisionValidationTests() {
	test.each([
		{ finalModel: decisionModel, questions: [predicate], tokens: 300 },
		{ finalModel: model, questions: [quantity], tokens: 99 },
	])(
		"times out during final logging for $finalModel without losing either charge",
		async ({ finalModel, questions, tokens }) => {
			const deadline = new AbortController();
			vi.stubEnv("GATEWAY_TIMEOUT_MS", "87654");
			const timeout = AbortSignal.timeout.bind(AbortSignal);
			vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
				ms === 87654 ? deadline.signal : timeout(ms),
			);
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const insertLog = logs.insertLog;
			vi.spyOn(logs, "insertLog").mockImplementation(async (...args) => {
				if (args[0].requestId !== "decision-root") {
					deadline.abort();
					await gate;
				}
				return await insertLog(...args);
			});
			const fetch = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValueOnce(chat({ q0: { value: 17, confidence: 0.1 } }));
			if (finalModel === model) {
				fetch.mockResolvedValueOnce(chat({ q0: { value: 17, confidence: 1 } }));
			}
			try {
				const res = await post({
					follow_up: { model: finalModel, when: confidence, questions },
				});
				expect(res.status).toBe(504);
				expect(res.headers.get("x-should-retry")).toBe("false");
				const json = await res.json();
				expect(json.error.code).toBe("decision_attempt_failed");
				expect(json.attempts).toMatchObject([
					{ status: 200, usage: { total_tokens: 99 } },
					{ status: 504, usage: { total_tokens: tokens } },
				]);
				expect(json.attempts[1]).not.toHaveProperty("answers");
				expect(json.usage.total_tokens).toBe(99 + tokens);
				expect(json.usage.cost).toBe(
					new Decimal(json.attempts[0].usage.cost)
						.plus(json.attempts[1].usage.cost)
						.toNumber(),
				);
				expect(fetch).toHaveBeenCalledTimes(2);
				expect(pendingWorkCount()).toBeGreaterThan(0);
			} finally {
				release();
				await waitForPendingWork(5000);
			}
			expect(await waitForLogs(2)).toHaveLength(2);
		},
	);

	test.each([
		{ type: "choice", probabilities: [0.1, 0.9], status: 502 },
		{ type: "choice", probabilities: [0.8, 0.8], status: 502 },
		{ type: "score", probabilities: [0, 1], status: 502 },
		{ type: "score", probabilities: [0.5, 0], status: 502 },
		{ type: "choice", probabilities: [0.5, 0.5], status: 200 },
		{ type: "score", probabilities: [0.9999999, 0.0000001], status: 200 },
	])(
		"validates native $type distribution $probabilities before branching",
		async ({ type, probabilities, status }) => {
			const question =
				type === "choice"
					? { choices: [{ value: "A" }, { value: "B" }] }
					: { levels: [{ label: "low" }, { label: "high" }] };
			const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
				Response.json({
					model: decisionModel,
					answers: [
						{
							type,
							confidence: status === 200 ? 0.9 : 0.1,
							...(type === "choice" ? { choice: "A" } : { score: 0 }),
							probabilities: probabilities.map((probability, index) => ({
								probability,
								value: type === "choice" ? ["A", "B"][index] : index,
							})),
						},
					],
					usage: { input_tokens: 38, output_tokens: 0, total_tokens: 38 },
				}),
			);
			const res = await post({
				model: decisionModel,
				questions: [{ type, instructions: "Rate this order", ...question }],
				follow_up: { ...followUp, when: confidence },
			});
			const json = await res.json();
			expect(res.status, JSON.stringify(json)).toBe(status);
			expect(json.usage.total_tokens).toBe(38);
			expect(json.usage.cost).toBeGreaterThan(0);
			expect(json.attempts).toMatchObject([
				{ status, usage: { total_tokens: 38 } },
			]);
			if (status === 502) {
				expect(json.error.code).toBe("invalid_decision_output");
				expect(res.headers.get("x-should-retry")).toBe("false");
				expect(json.attempts[0]).not.toHaveProperty("answers");
			}
			expect(fetch).toHaveBeenCalledTimes(1);
		},
	);
}
