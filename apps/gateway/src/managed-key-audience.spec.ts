import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { cdb, eq, type ProviderKeyVariant, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { resetContentFilterCredentialCooldowns } from "./chat/tools/content-filter-credential.js";
import { checkOpenAIContentFilter } from "./chat/tools/openai-content-filter.js";
import { resetKeyHealth } from "./lib/api-key-health.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { clearCache } from "./test-utils/test-helpers.js";

const ENDPOINTS = [
	"chat",
	"stream",
	"moderations",
	"embeddings",
	"responses",
] as const;

const NOT_ENTERPRISE: ProviderKeyVariant[] = ["default", "plans"];

describe("managed key audience through the gateway", () => {
	const harness = createGatewayApiTestHarness();
	let sequence = 0;

	beforeEach(async () => {
		resetKeyHealth();
		resetContentFilterCredentialCooldowns();
		for (const name of Object.keys(process.env)) {
			if (name.startsWith("LLM_")) {
				vi.stubEnv(name, "");
			}
		}
		await harness.setProjectMode("credits");
		await harness.setOrganizationPlan("enterprise");
		await cdb.insert(tables.apiKey).values({
			id: "audience-api-key",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			description: "Audience test key",
			createdBy: "user-id",
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	async function seedKey(
		id: string,
		audience: ProviderKeyVariant[] | null,
		sortOrder: number,
	) {
		await cdb.insert(tables.providerKey).values({
			id,
			provider: "openai",
			managed: true,
			organizationId: null,
			sortOrder,
			audience,
			config: { baseUrl: harness.mockServerUrl },
			...encryptProviderKeyForStorage(`token-${id}`, id, null),
		});
	}

	/** Key ids in the order they were sent upstream; `failing` answer a status. */
	function observeUpstream(failing: Record<string, number> = {}) {
		const attempts: string[] = [];
		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (!url.startsWith(harness.mockServerUrl)) {
				throw new Error("Unexpected non-local upstream");
			}
			const id = new Headers(init?.headers)
				.get("authorization")
				?.replace("Bearer token-", "");
			if (id) {
				attempts.push(id);
				if (failing[id]) {
					return Response.json(
						{ error: { message: "Upstream refused" } },
						{ status: failing[id] },
					);
				}
			}
			return await originalFetch(input, init);
		});
		return attempts;
	}

	async function send(
		endpoint: (typeof ENDPOINTS)[number],
		sessionId?: string,
	) {
		sequence++;
		const input = `Audience test ${sequence}`;
		const messages = [{ role: "user", content: input }];
		const requests = {
			chat: ["/v1/chat/completions", { model: "openai/gpt-4.1", messages }],
			stream: [
				"/v1/chat/completions",
				{ model: "openai/gpt-4.1", messages, stream: true },
			],
			moderations: ["/v1/moderations", { input }],
			embeddings: [
				"/v1/embeddings",
				{ model: "openai/text-embedding-3-small", input },
			],
			responses: ["/v1/responses", { model: "openai/gpt-4.1", input }],
		} as const;
		const [path, body] = requests[endpoint];
		const response = await app.request(path, {
			method: "POST",
			headers: {
				Authorization: "Bearer test-token",
				"Content-Type": "application/json",
				...(sessionId && { "x-session-id": sessionId }),
			},
			body: JSON.stringify(body),
		});
		return { status: response.status, text: await response.text() };
	}

	it.each(ENDPOINTS)(
		"serves %s for enterprise from another key, even listed later",
		async (endpoint) => {
			await seedKey("no-ent", NOT_ENTERPRISE, 0);
			await seedKey("shared", null, 1);
			const attempts = observeUpstream();
			const { status, text } = await send(endpoint);
			expect(status, text).toBe(200);
			expect(attempts).toEqual(["shared"]);
		},
	);

	it.each(ENDPOINTS)(
		"never retries %s for enterprise on a key that excludes it",
		async (endpoint) => {
			await seedKey("shared", null, 0);
			await seedKey("no-ent", NOT_ENTERPRISE, 1);
			const attempts = observeUpstream({ shared: 429 });
			await send(endpoint);
			expect(new Set(attempts)).toEqual(new Set(["shared"]));
		},
	);

	it.each(ENDPOINTS)(
		"fails %s for enterprise when no key serves it, never as a 429",
		async (endpoint) => {
			await seedKey("no-ent", NOT_ENTERPRISE, 0);
			// A managed key switches the env vars off, whomever it serves.
			vi.stubEnv("LLM_OPENAI_API_KEY", "token-env");
			vi.stubEnv("LLM_OPENAI_BASE_URL", harness.mockServerUrl);
			const attempts = observeUpstream();
			const { status, text } = await send(endpoint);
			expect(status, text).toBeGreaterThanOrEqual(400);
			expect(status).not.toBe(429);
			expect(attempts).toEqual([]);
		},
	);

	it.each(ENDPOINTS)("serves %s for a listed kind", async (endpoint) => {
		await harness.setOrganizationPlan("pro");
		await seedKey("no-ent", NOT_ENTERPRISE, 0);
		const attempts = observeUpstream();
		const { status, text } = await send(endpoint);
		expect(status, text).toBe(200);
		expect(attempts).toEqual(["no-ent"]);
	});

	it("moves a running session off a key that starts to exclude it", async () => {
		await seedKey("first", null, 0);
		await seedKey("second", null, 1);
		const attempts = observeUpstream();
		expect((await send("chat", "audience-session")).status).toBe(200);
		await cdb
			.update(tables.providerKey)
			.set({ audience: NOT_ENTERPRISE })
			.where(eq(tables.providerKey.id, "first"));
		expect((await send("chat", "audience-session")).status).toBe(200);
		expect(attempts).toEqual(["first", "second"]);
	});

	it("keeps the content filter's own calls to the organization's keys", async () => {
		const check = async (content: string) =>
			await checkOpenAIContentFilter([{ role: "user", content }], {
				requestId: "request-id",
				organizationId: "org-id",
				projectId: "project-id",
				apiKeyId: "audience-api-key",
			});
		await seedKey("no-ent", NOT_ENTERPRISE, 0);
		await seedKey("shared", null, 1);
		const attempts = observeUpstream();
		await check("enterprise one");
		await check("enterprise two");
		expect(attempts).toEqual(["shared", "shared"]);

		await harness.setOrganizationPlan("pro");
		await clearCache();
		await check("pay as you go one");
		await check("pay as you go two");
		expect(new Set(attempts.slice(2))).toEqual(new Set(["no-ent", "shared"]));
	});
});
