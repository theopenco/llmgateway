import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { cdb, eq, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { resetContentFilterCredentialCooldowns } from "./chat/tools/content-filter-credential.js";
import { checkOpenAIContentFilter } from "./chat/tools/openai-content-filter.js";
import { resetKeyHealth } from "./lib/api-key-health.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";

type Endpoint = "chat" | "stream" | "moderations" | "embeddings" | "responses";
type TrafficScope = "all" | "customer" | "internal";

const ENDPOINTS: Endpoint[] = [
	"chat",
	"stream",
	"moderations",
	"embeddings",
	"responses",
];

describe("managed key traffic scope through the gateway", () => {
	const harness = createGatewayApiTestHarness();
	let previousInsecure: string | undefined;
	let previousProviderEnv = new Map<string, string | undefined>();
	let sequence = 0;

	beforeEach(async () => {
		resetKeyHealth();
		resetContentFilterCredentialCooldowns();
		previousInsecure = process.env.ALLOW_INSECURE_PROVIDER_URLS;
		previousProviderEnv = new Map(
			Object.entries(process.env).filter(([name]) => name.startsWith("LLM_")),
		);
		for (const name of previousProviderEnv.keys()) {
			process.env[name] = "";
		}
		process.env.ALLOW_INSECURE_PROVIDER_URLS = "true";
		await harness.setProjectMode("credits");
		await cdb.insert(tables.apiKey).values({
			id: "scope-api-key",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			description: "Traffic scope test key",
			createdBy: "user-id",
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (previousInsecure === undefined) {
			delete process.env.ALLOW_INSECURE_PROVIDER_URLS;
		} else {
			process.env.ALLOW_INSECURE_PROVIDER_URLS = previousInsecure;
		}
		for (const name of ["LLM_OPENAI_API_KEY", "LLM_OPENAI_BASE_URL"]) {
			Reflect.deleteProperty(process.env, name);
		}
		for (const [name, value] of previousProviderEnv) {
			if (value === undefined) {
				Reflect.deleteProperty(process.env, name);
			} else {
				process.env[name] = value;
			}
		}
	});

	async function seedKey(
		id: string,
		trafficScope: TrafficScope,
		sortOrder: number,
	) {
		await cdb.insert(tables.providerKey).values({
			id,
			provider: "openai",
			managed: true,
			organizationId: null,
			sortOrder,
			trafficScope,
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
					return new Response(
						JSON.stringify({ error: { message: "Upstream refused" } }),
						{
							status: failing[id],
							headers: { "Content-Type": "application/json" },
						},
					);
				}
			}
			return await originalFetch(input, init);
		});
		return attempts;
	}

	async function send(endpoint: Endpoint, sessionId?: string) {
		sequence++;
		const input = `Traffic scope test ${sequence}`;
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
		"never serves %s with an internal-only key, even listed first",
		async (endpoint) => {
			await seedKey("internal", "internal", 0);
			await seedKey("shared", "all", 1);
			const attempts = observeUpstream();
			const { status, text } = await send(endpoint);
			expect(status, text).toBe(200);
			expect(attempts).toEqual(["shared"]);
		},
	);

	it.each(ENDPOINTS)(
		"never retries %s on an internal-only key",
		async (endpoint) => {
			await seedKey("shared", "all", 0);
			await seedKey("internal", "internal", 1);
			await seedKey("customer", "customer", 2);
			const attempts = observeUpstream({ shared: 429, customer: 429 });
			await send(endpoint);
			expect(attempts).toContain("shared");
			expect(attempts).toContain("customer");
			expect(attempts).not.toContain("internal");
		},
	);

	it.each(ENDPOINTS)(
		"keeps serving %s from the env var when every managed key is internal-only",
		async (endpoint) => {
			await seedKey("internal", "internal", 0);
			process.env.LLM_OPENAI_API_KEY = "token-env";
			process.env.LLM_OPENAI_BASE_URL = harness.mockServerUrl;
			const attempts = observeUpstream();
			const { status, text } = await send(endpoint);
			expect(status, text).toBe(200);
			expect(attempts).toEqual(["env"]);
		},
	);

	it.each(ENDPOINTS)(
		"fails %s rather than use the internal-only key as the last one",
		async (endpoint) => {
			await seedKey("internal", "internal", 0);
			const attempts = observeUpstream();
			await send(endpoint);
			expect(attempts).toEqual([]);
		},
	);

	it("moves a running session off a key that becomes internal-only", async () => {
		await seedKey("first", "all", 0);
		await seedKey("second", "all", 1);
		const attempts = observeUpstream();
		expect((await send("chat", "scope-session")).status).toBe(200);
		await cdb
			.update(tables.providerKey)
			.set({ trafficScope: "internal" })
			.where(eq(tables.providerKey.id, "first"));
		expect((await send("chat", "scope-session")).status).toBe(200);
		expect(attempts).toEqual(["first", "second"]);
	});

	describe("content filter", () => {
		const check = async (content: string) =>
			await checkOpenAIContentFilter([{ role: "user", content }], {
				requestId: "request-id",
				organizationId: "org-id",
				projectId: "project-id",
				apiKeyId: "scope-api-key",
			});

		beforeEach(() => {
			vi.spyOn(logger, "warn").mockImplementation(() => {});
		});

		it("uses the internal-only key for every check", async () => {
			await seedKey("shared", "all", 0);
			await seedKey("internal", "internal", 1);
			const attempts = observeUpstream();
			for (const text of ["one", "two", "three"]) {
				expect((await check(text)).results).toHaveLength(1);
			}
			expect(attempts).toEqual(["internal", "internal", "internal"]);
		});

		it("finishes a check on the shared key when the internal-only one is rate limited", async () => {
			await seedKey("shared", "all", 0);
			await seedKey("internal", "internal", 1);
			await seedKey("customer", "customer", 2);
			const attempts = observeUpstream({ internal: 429 });
			const result = await check("rate limited");
			expect(result.errors).toEqual([]);
			expect(result.results).toHaveLength(1);
			// Still on its cooldown, so the next check goes straight to the shared key.
			await check("cooling down");
			expect(attempts).toEqual(["internal", "shared", "shared"]);
		});

		it("finishes a check on the shared key when the internal-only one is revoked, and reports it", async () => {
			const error = vi.spyOn(logger, "error").mockImplementation(() => {});
			await seedKey("shared", "all", 0);
			await seedKey("internal", "internal", 1);
			const attempts = observeUpstream({ internal: 401 });
			const result = await check("revoked");
			expect(result.errors).toEqual([]);
			expect(result.results).toHaveLength(1);
			await check("after the revocation");
			expect(attempts).toEqual(["internal", "shared", "shared"]);
			expect(error).toHaveBeenCalledExactlyOnceWith(
				"Internal-only credential unhealthy, using the shared ones",
				{ providerKeyId: "internal", status: 401 },
			);
		});

		// Unlike a 401 or 403, a 402 does not mark the key unhealthy at once.
		it.each([402, 403])(
			"finishes a check on the shared key after a %d",
			async (status) => {
				vi.spyOn(logger, "error").mockImplementation(() => {});
				await seedKey("shared", "all", 0);
				await seedKey("internal", "internal", 1);
				const attempts = observeUpstream({ internal: status });
				const result = await check("refused");
				expect(result.errors).toEqual([]);
				expect(result.results).toHaveLength(1);
				expect(attempts).toEqual(["internal", "shared"]);
			},
		);

		it("still fails open when no key can answer", async () => {
			vi.spyOn(logger, "error").mockImplementation(() => {});
			await seedKey("internal", "internal", 0);
			await seedKey("customer", "customer", 1);
			const attempts = observeUpstream({ internal: 401 });
			const result = await check("nobody left");
			expect(result.flagged).toBe(false);
			expect(result.results).toEqual([]);
			expect(attempts).toEqual(["internal"]);
		});
	});
});
