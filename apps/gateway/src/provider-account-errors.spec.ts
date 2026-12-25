import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { toCustomerLog } from "@llmgateway/shared/customer-log";

import { app } from "./app.js";
import { resetKeyHealth } from "./lib/api-key-health.js";
import {
	PLATFORM_PROVIDER_ERROR_MESSAGE,
	PLATFORM_PROVIDER_REJECTION_MESSAGE,
} from "./lib/provider-account-errors.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

type Log = Awaited<ReturnType<typeof waitForLogs>>[number];

/** Every status code a customer reads on a row, own key or not. */
function customerStatuses(log: Log) {
	const { errorDetails, routingMetadata } = toCustomerLog(log);
	return {
		row: errorDetails?.statusCode,
		attempts: routingMetadata?.routing?.map((attempt) => attempt.status_code),
	};
}

interface EndpointCase {
	name: string;
	path: string;
	provider: string;
	body: () => BodyInit;
	json: boolean;
}

const QUESTIONS = [
	{
		type: "predicate" as const,
		name: "urgent",
		instructions: "Is the request urgent?",
	},
];

const ENDPOINTS: EndpointCase[] = [
	{
		name: "moderations",
		path: "/v1/moderations",
		provider: "openai",
		json: true,
		body: () => JSON.stringify({ input: "hello" }),
	},
	{
		name: "embeddings",
		path: "/v1/embeddings",
		provider: "openai",
		json: true,
		body: () =>
			JSON.stringify({ model: "openai/text-embedding-3-small", input: "hi" }),
	},
	{
		name: "speech",
		path: "/v1/audio/speech",
		provider: "openai",
		json: true,
		body: () =>
			JSON.stringify({ model: "openai/tts-1", voice: "alloy", input: "Hi" }),
	},
	{
		name: "transcriptions",
		path: "/v1/audio/transcriptions",
		provider: "xai",
		json: false,
		body: () => {
			const form = new FormData();
			form.append("model", "xai/grok-stt-2-0");
			form.append(
				"file",
				new File([Buffer.from("MOCK_AUDIO_BYTES")], "audio.mp3", {
					type: "audio/mpeg",
				}),
			);
			return form;
		},
	},
	{
		name: "ocr",
		path: "/v1/ocr",
		provider: "mistral",
		json: true,
		body: () =>
			JSON.stringify({
				model: "mistral/mistral-ocr-latest",
				document: {
					type: "image_url",
					image_url: "https://example.com/doc.png",
				},
			}),
	},
	{
		name: "rerank",
		path: "/v1/rerank",
		provider: "deepinfra",
		json: true,
		body: () =>
			JSON.stringify({
				model: "deepinfra/qwen3-reranker-0.6b",
				query: "query",
				documents: ["first", "second"],
			}),
	},
	{
		name: "search",
		path: "/v1/search",
		provider: "perplexity",
		json: true,
		body: () =>
			JSON.stringify({ model: "perplexity/perplexity-search", query: "q" }),
	},
	{
		name: "decisions",
		path: "/v1/decisions",
		provider: "openai",
		json: true,
		body: () =>
			JSON.stringify({
				model: "openai/gpt-6-luna-decisions",
				input: "Our integration returns 500s.",
				questions: QUESTIONS,
			}),
	},
];

// Provider wording about our own account that must never reach a customer.
const QUOTA_TEXT = "You exceeded your current quota, please check your plan";
const KEY_TEXT = "Incorrect API key provided: sk-abc. Your API key is invalid";
const BAD_REQUEST_TEXT = "Invalid value for 'input': too short";

interface Reply {
	status: number;
	message: string;
	retryAfter?: string;
	/** Replaces the default OpenAI-style error body. */
	body?: unknown;
}

const REPLIES = {
	rateLimit: { status: 429, message: QUOTA_TEXT, retryAfter: "17" },
	invalidKey: { status: 401, message: KEY_TEXT },
	conflict: { status: 409, message: "Conflict on the upstream account" },
	badRequest: { status: 400, message: BAD_REQUEST_TEXT },
	forbidden: { status: 403, message: "Key lacks access to this project" },
	tooLarge: { status: 413, message: "Payload is too large" },
	unprocessable: { status: 422, message: "Input could not be processed" },
	outOfFunds: { status: 402, message: "Insufficient Balance" },
	expiredKey: {
		status: 400,
		message: "API key expired. Please renew the API key.",
	},
	hardLimit: { status: 400, message: "Billing hard limit has been reached" },
	missingModel: {
		status: 404,
		message:
			"Publisher Model projects/our-cloud-project/models/x was not found or your project does not have access to it",
	},
	wrongMethod: { status: 405, message: "Method not allowed for this project" },
	bodyTimeout: { status: 408, message: "Reading the request body timed out" },
	failedDependency: { status: 424, message: "Failed Dependency" },
	noDeploymentQuota: {
		status: 400,
		message: "Insufficient quota available for instant inference.",
	},
	serverError: {
		status: 503,
		message: "Billing backend down for projects/our-cloud-project",
	},
} satisfies Record<string, Reply>;

describe("provider account errors on non-chat endpoints", () => {
	const harness = createGatewayApiTestHarness();

	beforeEach(async () => {
		resetKeyHealth();
		// Only the seeded keys may serve these requests.
		for (const name of Object.keys(process.env)) {
			if (name.startsWith("LLM_")) {
				vi.stubEnv(name, "");
			}
		}
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		await db.insert(tables.apiKey).values({
			id: "account-errors-api-key",
			...hashApiKeyForStorage("account-errors-token"),
			projectId: "project-id",
			description: "Provider account error test key",
			createdBy: "user-id",
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	async function seedPlatformKeys(provider: string) {
		await harness.setProjectMode("credits");
		await harness.setOrganizationCredits("100");
		for (const sortOrder of [0, 1]) {
			const id = `platform-${provider}-${sortOrder}`;
			await db.insert(tables.providerKey).values({
				id,
				provider,
				managed: true,
				organizationId: null,
				sortOrder,
				selectionStrategy: "ordered",
				config: { baseUrl: harness.mockServerUrl },
				...encryptProviderKeyForStorage(`token-${id}`, id, null),
			});
		}
		return [`token-platform-${provider}-0`, `token-platform-${provider}-1`];
	}

	async function seedByokKey(provider: string) {
		await harness.setProjectMode("api-keys");
		const id = `byok-${provider}`;
		await db.insert(tables.providerKey).values({
			id,
			provider,
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
			...encryptProviderKeyForStorage(`token-${id}`, id, "org-id"),
		});
		return [`token-${id}`];
	}

	// Answers every upstream call made with one of `tokens` with the reply at
	// the same index (null reaches the mock server, which succeeds), and records
	// which token each attempt used.
	function mockUpstream(tokens: string[], replies: (Reply | null)[]) {
		const attempts: string[] = [];
		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			const headers = [...new Headers(init?.headers).values()].join(" ");
			const index = tokens.findIndex(
				(token) => headers.includes(token) || url.includes(token),
			);
			if (index === -1) {
				return await originalFetch(input, init);
			}
			attempts.push(tokens[index]);
			const reply = replies[index];
			if (!reply) {
				return await originalFetch(input, init);
			}
			return new Response(
				JSON.stringify(
					reply.body ?? {
						error: { message: reply.message, type: "provider_error" },
					},
				),
				{
					status: reply.status,
					headers: {
						"Content-Type": "application/json",
						...(reply.retryAfter && { "Retry-After": reply.retryAfter }),
					},
				},
			);
		});
		return attempts;
	}

	async function send(endpoint: EndpointCase) {
		const res = await app.request(endpoint.path, {
			method: "POST",
			headers: {
				Authorization: "Bearer account-errors-token",
				...(endpoint.json && { "Content-Type": "application/json" }),
			},
			body: endpoint.body(),
		});
		return {
			status: res.status,
			text: await res.text(),
			retryAfter: res.headers.get("retry-after"),
			shouldRetry: res.headers.get("x-should-retry"),
		};
	}

	/** The status on the row and on every attempt it lists. */
	function expectCustomerStatus(log: Log, status: number) {
		const { row, attempts } = customerStatuses(log);
		expect(row).toBe(status);
		expect(new Set(attempts ?? [status])).toEqual(new Set([status]));
	}

	async function finalLog(expectedCount: number, failed = true) {
		const logs = await waitForLogs(expectedCount);
		expect(logs).toHaveLength(expectedCount);
		for (const log of logs.filter((entry) => failed || entry.hasError)) {
			expect(Number(log.cost ?? 0)).toBe(0);
		}
		const last = logs.find((log) => !log.retried);
		if (!last) {
			throw new Error("No final log");
		}
		return last;
	}

	it("keeps the 403 for a requested voice the platform key cannot use", async () => {
		await seedPlatformKeys("elevenlabs");

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				Authorization: "Bearer account-errors-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				model: "elevenlabs/eleven-multilingual-v2",
				input: "Hello",
				voice: "NoAccessVoiceId00000",
			}),
		});

		expect(res.status).toBe(403);
		expect((await res.json()).error.message).toBe("Forbidden");
	});

	it.each([
		["our default voice", undefined],
		["one of our voice names", "Sarah"],
	])("answers a denied voice with a 502 for %s", async (_, voice) => {
		const tokens = await seedPlatformKeys("elevenlabs");
		const denied: Reply = {
			status: 403,
			message: "",
			body: { detail: { code: "voice_access_denied", message: "No access" } },
		};
		mockUpstream(tokens, [denied, denied]);

		const res = await send({
			name: "speech",
			path: "/v1/audio/speech",
			provider: "elevenlabs",
			json: true,
			body: () =>
				JSON.stringify({
					model: "elevenlabs/eleven-multilingual-v2",
					input: "Hello",
					voice,
				}),
		});

		expect(res.status, res.text).toBe(502);
		expect(JSON.parse(res.text).error.message).toBe(
			PLATFORM_PROVIDER_ERROR_MESSAGE,
		);
	});

	it.each(["rateLimit", "conflict"] as const)(
		"answers a chat %s on every platform key with a 500",
		async (name) => {
			const tokens = await seedPlatformKeys("openai");
			const attempts = mockUpstream(tokens, [REPLIES[name], REPLIES[name]]);

			const res = await send({
				name: "chat",
				path: "/v1/chat/completions",
				provider: "openai",
				json: true,
				body: () =>
					JSON.stringify({
						model: "openai/gpt-4o-mini",
						messages: [{ role: "user", content: "hi" }],
					}),
			});

			expect(attempts).toEqual(tokens);
			expect(res.status, res.text).toBe(500);
			expect(JSON.parse(res.text).error.type).toBe("upstream_error");
		},
	);

	describe.each(ENDPOINTS)("$name", (endpoint) => {
		it("answers a platform-key 429 with a neutral 502 after trying the next key", async () => {
			const tokens = await seedPlatformKeys(endpoint.provider);
			const attempts = mockUpstream(tokens, [
				REPLIES.rateLimit,
				REPLIES.rateLimit,
			]);

			const res = await send(endpoint);

			expect(res.status, res.text).toBe(502);
			expect(JSON.parse(res.text).error.message).toBe(
				PLATFORM_PROVIDER_ERROR_MESSAGE,
			);
			expect(res.text).not.toContain("quota");
			expect(attempts).toEqual(tokens);
			expect(res.retryAfter).toBe("17");
			expect(res.shouldRetry).toBeNull();

			const log = await finalLog(2);
			expect(log.hasError).toBe(true);
			expect(log.finishReason).toBe("upstream_error");
			expect(log.errorDetails?.statusCode).toBe(429);
			expect(log.errorDetails?.responseText).toContain(QUOTA_TEXT);
			expectCustomerStatus(log, 502);
		});

		it("answers a platform-key 401 with a neutral 502", async () => {
			const tokens = await seedPlatformKeys(endpoint.provider);
			mockUpstream(tokens, [REPLIES.invalidKey, REPLIES.invalidKey]);

			const res = await send(endpoint);

			expect(res.status, res.text).toBe(502);
			expect(JSON.parse(res.text).error.message).toBe(
				PLATFORM_PROVIDER_ERROR_MESSAGE,
			);
			expect(res.text).not.toContain("API key");
			expect(res.shouldRetry).toBe("false");
			expect(res.retryAfter).toBeNull();

			const log = await finalLog(2);
			expect(log.finishReason).toBe("gateway_error");
			expect(log.errorDetails?.statusCode).toBe(401);
			expectCustomerStatus(log, 502);
		});

		it.each([
			["conflict", 502, null, null],
			["forbidden", 502, null, "false"],
			["outOfFunds", 502, "30", "false"],
			["expiredKey", 502, null, "false"],
			["hardLimit", 502, "30", "false"],
			["missingModel", 502, null, "false"],
			["wrongMethod", 502, null, "false"],
			["bodyTimeout", 502, null, null],
			["failedDependency", 502, null, null],
			["noDeploymentQuota", 502, "30", "false"],
			["serverError", 503, null, null],
		] as const)(
			"hides the provider's text for a platform-key %s",
			async (name, status, retryAfter, shouldRetry) => {
				const reply = REPLIES[name];
				const tokens = await seedPlatformKeys(endpoint.provider);
				const attempts = mockUpstream(tokens, [reply, reply]);

				const res = await send(endpoint);

				expect(attempts).toEqual(tokens);
				expect(res.status, res.text).toBe(status);
				expect(JSON.parse(res.text)).toEqual({
					error: {
						message: PLATFORM_PROVIDER_ERROR_MESSAGE,
						type: "upstream_error",
						param: null,
						code: "upstream_error",
					},
				});
				expect(res.retryAfter).toBe(retryAfter);
				expect(res.shouldRetry).toBe(shouldRetry);

				const log = await finalLog(2);
				expect(log.errorDetails?.statusCode).toBe(reply.status);
				expect(log.errorDetails?.responseText).toContain(reply.message);
				expectCustomerStatus(
					log,
					reply.status === 402 || reply.status === 403 ? 502 : reply.status,
				);
			},
		);

		it("keeps the status but not the text of a platform-key 400 that names our project", async () => {
			const tokens = await seedPlatformKeys(endpoint.provider);
			mockUpstream(tokens, [
				{
					status: 400,
					message: "Request rejected for projects/our-cloud-project",
				},
				null,
			]);

			const res = await send(endpoint);

			expect(res.status, res.text).toBe(400);
			expect(JSON.parse(res.text).error.message).toBe(
				PLATFORM_PROVIDER_REJECTION_MESSAGE,
			);
		});

		it("serves the request from the next platform key after a 429", async () => {
			const tokens = await seedPlatformKeys(endpoint.provider);
			const attempts = mockUpstream(tokens, [REPLIES.rateLimit, null]);

			const res = await send(endpoint);

			expect(attempts).toEqual(tokens);
			expect(res.status, res.text).toBe(200);

			// The row that succeeded still lists the failed attempt.
			const log = await finalLog(2, false);
			const stored = log.routingMetadata?.routing?.map((a) => a.status_code);
			expect(stored ?? [429, 200]).toEqual([429, 200]);
			expect(customerStatuses(log)).toEqual({
				row: undefined,
				attempts: stored && [502, 200],
			});
		});

		it.each(["badRequest", "tooLarge", "unprocessable"] as const)(
			"passes a real %s through without trying another key",
			async (name) => {
				const reply = REPLIES[name];
				const tokens = await seedPlatformKeys(endpoint.provider);
				const attempts = mockUpstream(tokens, [reply, null]);

				const res = await send(endpoint);

				expect(attempts).toEqual([tokens[0]]);
				expect(res.status, res.text).toBe(reply.status);
				expect(res.text).toContain(reply.message);
			},
		);

		it("retries a platform-key 409 on the next key and passes a real 400 through", async () => {
			const tokens = await seedPlatformKeys(endpoint.provider);
			const attempts = mockUpstream(tokens, [
				REPLIES.conflict,
				REPLIES.badRequest,
			]);

			const res = await send(endpoint);

			expect(attempts).toEqual(tokens);
			expect(res.status, res.text).toBe(400);
			expect(res.text).toContain(BAD_REQUEST_TEXT);
			const log = await finalLog(2);
			expect(log.finishReason).toBe("client_error");
		});

		it.each([
			["rateLimit", "upstream_error", "17", null],
			["conflict", "upstream_error", null, null],
			["invalidKey", "gateway_error", null, "false"],
			["forbidden", "gateway_error", null, "false"],
			["outOfFunds", "gateway_error", "30", "false"],
			["hardLimit", "gateway_error", "30", "false"],
			["bodyTimeout", "upstream_error", null, null],
		] as const)(
			"answers %s on the customer's own key with a 502 that keeps the provider's text",
			async (reply, finishReason, retryAfter, shouldRetry) => {
				const tokens = await seedByokKey(endpoint.provider);
				mockUpstream(tokens, [REPLIES[reply]]);

				const res = await send(endpoint);

				expect(res.status, res.text).toBe(502);
				const body = JSON.parse(res.text);
				expect(body.error.code).toBe("provider_key_error");
				expect(body.error.message).toContain(
					`your own ${endpoint.provider} provider key`,
				);
				expect(body.error.message).toContain(REPLIES[reply].message);
				expect(res.retryAfter).toBe(retryAfter);
				expect(res.shouldRetry).toBe(shouldRetry);

				const log = await finalLog(1);
				expect(log.finishReason).toBe(finishReason);
			},
		);
	});
});
