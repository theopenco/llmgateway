import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import { db, eq, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { resetKeyHealth } from "./lib/api-key-health.js";
import { waitForPendingWork } from "./lib/pending-work.js";
import {
	blockedSafetyIdentifierWindowKey,
	resetBlockedSafetyIdentifierReports,
} from "./lib/report-blocked-safety-identifier.js";
import { SAFETY_IDENTIFIER_BLOCKED_CODE } from "./lib/safety-identifier-errors.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { overrideProviderPriorities } from "./test-utils/routing-priority.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

const model = "gpt-6-luna";
const blockedError = {
	message: "Identifier blocked",
	type: "invalid_request_error",
	param: null,
	code: "identifier_blocked",
};

describe("blocked safety identifier", () => {
	const harness = createGatewayApiTestHarness();
	const envKeys = ["LLM_AWS_MANTLE_API_KEY", "LLM_AWS_BEDROCK_API_KEY"];
	const previousEnv: Record<string, string | undefined> = {};

	beforeEach(() => {
		// OpenAI wins routing, so Azure and the second OpenAI key are the
		// fallbacks that must stay untouched.
		overrideProviderPriorities({ openai: 2 });
		resetKeyHealth();
		resetBlockedSafetyIdentifierReports();
		for (const key of envKeys) {
			previousEnv[key] = process.env[key];
			Reflect.deleteProperty(process.env, key);
		}
	});

	afterEach(async () => {
		// Detached review writes must land before the harness reseeds.
		expect(await waitForPendingWork(5000)).toBe(0);
		vi.restoreAllMocks();
		for (const key of envKeys) {
			const value = previousEnv[key];
			if (value !== undefined) {
				process.env[key] = value;
			}
		}
	});

	async function setup(
		options: { byok?: boolean; forwardSafetyIdentifier?: boolean } = {},
	) {
		await harness.setProjectMode(options.byok ? "api-keys" : "credits");
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		for (const [provider, index] of [
			["openai", 0],
			["openai", 1],
			["azure", 0],
		] as const) {
			const id = `managed-${provider}-${index}`;
			await db.insert(tables.providerKey).values({
				id,
				provider,
				managed: true,
				organizationId: null,
				...encryptProviderKeyForStorage(
					["test", provider, index].join("-"),
					id,
					null,
				),
				allowedModels: [model],
				sortOrder: index,
				forwardSafetyIdentifier: options.forwardSafetyIdentifier ?? true,
				config: {
					baseUrl: `https://${provider}-${index}.example.com`,
					...(provider === "azure" && {
						deploymentType: "ai-foundry",
						useResponsesApi: "true",
					}),
				},
			});
		}
		if (options.byok) {
			await db.insert(tables.providerKey).values({
				id: "byok-openai",
				provider: "openai",
				organizationId: "org-id",
				...encryptProviderKeyForStorage(
					["test", "byok"].join("-"),
					"byok-openai",
					"org-id",
				),
				baseUrl: "https://openai-byok.example.com",
			});
		}
		await harness.setRoutingMetrics(model, "azure", { uptime: 100 });
		await harness.setRoutingMetrics(model, "openai", { uptime: 100 });
	}

	function mockUpstreams(shape: "http" | "stream", status: number) {
		const attempts: string[] = [];
		const fetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(
				input instanceof Request ? input.url : input.toString(),
			);
			attempts.push(url.hostname);
			if (!url.hostname.startsWith("openai")) {
				return await fetch(`${harness.mockServerUrl}/v1/responses`, init);
			}
			if (shape === "http") {
				return new Response(JSON.stringify({ error: blockedError }), {
					status,
					headers: { "Content-Type": "application/json" },
				});
			}
			const events = [
				{
					type: "response.created",
					response: { id: "resp_blocked", status: "in_progress" },
					sequence_number: 0,
				},
				{ type: "error", error: blockedError, sequence_number: 1 },
			];
			return new Response(
				events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		});
		return attempts;
	}

	async function request(stream: boolean) {
		return await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				Authorization: "Bearer test-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				model,
				stream,
				messages: [{ role: "user", content: `Hello ${stream}` }],
			}),
		});
	}

	// A 403 would otherwise read as a bad credential, and an in-stream error as
	// an upstream failure; both used to fall back.
	test.each([
		["http", 403, false],
		["http", 403, true],
		["http", 400, false],
		["stream", 200, true],
	] as const)(
		"%s %i error (stream: %s) fails without trying another key or provider",
		async (shape, status, stream) => {
			await setup();
			const attempts = mockUpstreams(shape, status);
			const warn = vi.spyOn(logger, "warn");

			const res = await request(stream);
			const text = await res.text();

			expect(attempts).toEqual(["openai-0.example.com"]);
			expect(text).toContain(SAFETY_IDENTIFIER_BLOCKED_CODE);
			expect(text).toContain('"type":"invalid_request_error"');
			expect(text).not.toContain("Hello");
			if (!stream) {
				expect(res.status).toBe(status);
				expect(JSON.parse(text)).toMatchObject({
					error: {
						code: SAFETY_IDENTIFIER_BLOCKED_CODE,
						type: "invalid_request_error",
					},
				});
			}

			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0]).toMatchObject({
				usedProvider: "openai",
				finishReason: "client_error",
				unifiedFinishReason: "client_error",
				retried: false,
			});
			expect(warn).toHaveBeenCalledWith(
				"Upstream provider blocked the organization safety identifier",
				expect.objectContaining({
					organizationId: "org-id",
					usedProvider: "openai",
				}),
			);
		},
	);

	test("opens one review case per organization and never suspends it", async () => {
		await setup();
		mockUpstreams("http", 403);

		for (const stream of [false, true]) {
			await (await request(stream)).text();
		}
		await waitForPendingWork(5000);

		const cases = await db.select().from(tables.childSafetyReviewCase);
		expect(cases).toHaveLength(1);
		expect(cases[0]).toMatchObject({
			organizationId: "org-id",
			status: "open",
			hitCount: 1,
			autoSuspended: false,
			suspendedAt: null,
		});
		const hits = await db.select().from(tables.childSafetyReviewHit);
		expect(hits).toEqual([
			expect.objectContaining({
				caseId: cases[0].id,
				source: "provider_safety_identifier",
				trigger: SAFETY_IDENTIFIER_BLOCKED_CODE,
				provider: "openai",
				model,
			}),
		]);
		const [org] = await db
			.select({ status: tables.organization.status })
			.from(tables.organization)
			.where(eq(tables.organization.id, "org-id"));
		expect(org.status).toBe("active");
	});

	test("records one hit per organization per hour across instances", async () => {
		await setup();
		mockUpstreams("http", 403);

		await (await request(false)).text();
		await waitForPendingWork(5000);
		// Another gateway instance has its own local window.
		resetBlockedSafetyIdentifierReports();
		await (await request(true)).text();
		await waitForPendingWork(5000);
		expect(await db.select().from(tables.childSafetyReviewHit)).toHaveLength(1);

		// Once the fleet window lapses, the next block is recorded.
		await redisClient.del(blockedSafetyIdentifierWindowKey("org-id"));
		resetBlockedSafetyIdentifierReports();
		await (await request(false)).text();
		await waitForPendingWork(5000);
		const cases = await db.select().from(tables.childSafetyReviewCase);
		expect(cases).toHaveLength(1);
		expect(cases[0].hitCount).toBe(2);
	});

	test.each([
		["an organization key", { byok: true }],
		[
			"a managed key that forwards no identifier",
			{ forwardSafetyIdentifier: false },
		],
	] as const)(
		"opens no review case when the request used %s",
		async (_label, options) => {
			await setup(options);
			const attempts = mockUpstreams("http", 403);
			const warn = vi.spyOn(logger, "warn");

			const text = await (await request(false)).text();
			await waitForPendingWork(5000);

			expect(attempts).toHaveLength(1);
			expect(text).toContain(SAFETY_IDENTIFIER_BLOCKED_CODE);
			expect(warn).toHaveBeenCalledWith(
				"Upstream provider blocked the organization safety identifier",
				expect.objectContaining({ sentSafetyIdentifier: false }),
			);
			expect(await db.select().from(tables.childSafetyReviewCase)).toEqual([]);
		},
	);

	test("the Responses API returns the same error without fallback", async () => {
		await setup();
		const attempts = mockUpstreams("http", 403);

		const res = await app.request("/v1/responses", {
			method: "POST",
			headers: {
				Authorization: "Bearer test-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ model, input: "Hello responses" }),
		});

		expect(attempts).toEqual(["openai-0.example.com"]);
		expect(res.status).toBe(403);
		expect(await res.text()).toContain(SAFETY_IDENTIFIER_BLOCKED_CODE);
	});
});
