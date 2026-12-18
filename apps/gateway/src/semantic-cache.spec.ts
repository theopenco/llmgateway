import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { storageRedisClient } from "@llmgateway/cache";
import { cdb, db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import * as semanticCache from "./lib/semantic-cache.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

const question = "Where can I find the installation guide?";
const paraphrase = "How do I get the installation manual?";
const unrelated = "What time does the museum open?";
const statusHeader = "x-llmgateway-semantic-cache";
const scoreHeader = "x-llmgateway-semantic-score";
const matchHeader = "x-llmgateway-semantic-match";
const model = "openai/gpt-4o-mini";
const embeddingModel = "openai/text-embedding-3-small";

describe("opt-in semantic response caching", () => {
	const harness = createGatewayApiTestHarness();
	let namespace: string;
	let upstream: Record<string, unknown>[];
	let finishReason: string;
	let includeUsage: boolean;
	let client: typeof storageRedisClient;

	beforeEach(async () => {
		namespace = randomUUID();
		upstream = [];
		finishReason = "stop";
		includeUsage = true;
		const duplicate = storageRedisClient.duplicate.bind(storageRedisClient);
		vi.spyOn(storageRedisClient, "duplicate").mockImplementation((options) => {
			client = duplicate(options);
			return client;
		});
		await db
			.update(tables.project)
			.set({ cachingEnabled: true, cacheDurationSeconds: 30 })
			.where(eq(tables.project.id, "project-id"));
		await db.insert(tables.apiKey).values(
			["primary", "secondary"].map((name) => ({
				id: `${namespace}-${name}`,
				...hashApiKeyForStorage(`semantic-${name}`),
				projectId: "project-id",
				description: "Semantic test",
				createdBy: "user-id",
			})),
		);
		await db.insert(tables.providerKey).values({
			id: "semantic-provider",
			provider: "openai",
			organizationId: "org-id",
			...encryptProviderKeyForStorage(
				"test-token",
				"semantic-provider",
				"org-id",
			),
			baseUrl: harness.mockServerUrl,
		});
		const localFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.origin !== harness.mockServerUrl) {
				throw new Error("Only the local test provider is allowed");
			}
			const body = JSON.parse(
				input instanceof Request
					? await input.clone().text()
					: String(init?.body),
			);
			upstream.push(body);
			if (url.pathname.endsWith("/embeddings")) {
				const cosine =
					body.input === paraphrase
						? 0.995
						: body.input === unrelated
							? 0.2
							: 1;
				const embedding = Array<number>(body.dimensions ?? 128).fill(0);
				embedding[0] = cosine;
				const squaredCosine = cosine * cosine;
				embedding[1] = Math.sqrt(1 - squaredCosine);
				return Response.json({
					object: "list",
					data: [{ index: 0, object: "embedding", embedding }],
					...(includeUsage && {
						usage: { prompt_tokens: 11, total_tokens: 11 },
					}),
				});
			}
			if (body.stream) {
				return await localFetch(input, init);
			}
			return Response.json({
				id: randomUUID(),
				object: "chat.completion",
				created: 123,
				model: body.model,
				choices: [
					{
						index: 0,
						message: {
							role: "assistant",
							content: `Answer ${upstream.length}`,
						},
						finish_reason: finishReason,
					},
				],
				usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
			});
		});
	});
	afterEach(() => {
		semanticCache.closeSemanticCache();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	function post(
		path: string,
		body: unknown,
		key = "primary",
		headers: Record<string, string> = {},
	) {
		return app.request(`/v1/${path}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer semantic-${key}`,
				"x-no-fallback": "true",
				...headers,
			},
			body: JSON.stringify(body),
		});
	}

	async function embed(
		input: string,
		key = "primary",
		extra: Record<string, unknown> = {},
	) {
		const response = await post(
			"embeddings",
			{ model: embeddingModel, input, semantic_cache: true, ...extra },
			key,
		);
		expect(response.status).toBe(200);
		return await response.json();
	}

	async function receipt(
		input: string,
		key = "primary",
		extra: Record<string, unknown> = {},
	): Promise<string> {
		const result = await embed(input, key, extra);
		expect(typeof result.semantic_cache_token).toBe("string");
		expect(result.usage.prompt_tokens).toBe(11);
		expect(result.usage.cost).toBeGreaterThan(0);
		return result.semantic_cache_token;
	}

	function request(input: string, token?: string) {
		return {
			model,
			messages: [{ role: "user", content: input }],
			temperature: 0,
			...(token && {
				semantic_cache: { embedding_token: token, namespace, mode: "reuse" },
			}),
		};
	}
	function chat(
		input: string,
		token?: string,
		extra: Record<string, unknown> = {},
		key = "primary",
		headers: Record<string, string> = {},
	) {
		return post(
			"chat/completions",
			{ ...request(input, token), ...extra },
			key,
			headers,
		);
	}

	test("bills only explicit embeddings and fresh chat, refreshes hit metadata and keeps replay costs zero", async () => {
		const prime = await chat(question, await receipt(question));
		expect(prime.headers.get(statusHeader)).toBe("MISS");
		const first = await prime.json();
		expect(first.usage.cost).toBeGreaterThan(0);
		const token = await receipt(paraphrase);
		const replay = await chat(paraphrase, token);
		expect(replay.status).toBe(200);
		expect(replay.headers.get(statusHeader)).toBe("HIT");
		expect(replay.headers.get("x-llmgateway-cache")).toBe("HIT");
		expect(Number(replay.headers.get(scoreHeader))).toBeCloseTo(0.995, 5);
		expect(replay.headers.get(matchHeader)).toBe(first.metadata.log_id);
		const hit = await replay.json();
		expect(hit.id).toBe(first.id);
		expect(hit.choices).toEqual(first.choices);
		expect(hit.metadata.cached).toBe(true);
		expect(hit.metadata.log_id).not.toBe(first.metadata.log_id);
		expect(hit.metadata.request_id).not.toBe(first.metadata.request_id);
		expect(hit.usage).toMatchObject({
			total_tokens: 19,
			cost: 0,
			cost_details: { total_cost: 0, input_cost: 0, output_cost: 0 },
		});
		expect(upstream).toHaveLength(3);
		expect(upstream.every((body) => !("semantic_cache" in body))).toBe(true);
		const logs = await waitForLogs(4);
		expect(logs).toHaveLength(4);
		expect(
			logs.filter(
				(log) => log.apiOrigin === "embeddings" && Number(log.cost) > 0,
			),
		).toHaveLength(2);
		const cached = logs.find((log) => log.cached);
		expect(cached?.id).toBe(hit.metadata.log_id);
		expect(cached?.messages).toEqual(request(paraphrase).messages);
		expect(Number(cached?.cost)).toBe(0);
		expect(Number(cached?.dataStorageCost)).toBe(0);
		expect(JSON.stringify(logs).includes(token)).toBe(false);
	});

	test("replays both answers after two concurrent cold misses on one key", async () => {
		const inputs = [question, unrelated];
		const tokens = await Promise.all(inputs.map((input) => receipt(input)));
		const askBoth = () =>
			Promise.all(inputs.map((input, i) => chat(input, tokens[i])));
		const deferred = vi
			.spyOn(semanticCache, "storeSemanticResponse")
			.mockResolvedValue(undefined);
		const misses = await askBoth();
		expect(misses.map((result) => result.headers.get(statusHeader))).toEqual([
			"MISS",
			"MISS",
		]);
		const writes = deferred.mock.calls.slice();
		deferred.mockRestore();
		expect(writes).toHaveLength(2);
		await Promise.all(
			writes.map((args) => semanticCache.storeSemanticResponse(...args)),
		);

		const hits = await askBoth();
		for (const [i, hit] of hits.entries()) {
			expect(hit.headers.get(statusHeader)).toBe("HIT");
			expect((await hit.json()).id).toBe((await misses[i].json()).id);
		}
		expect(upstream.filter((body) => body.messages)).toHaveLength(2);
	});

	test("observes without replay by default and rejects low similarity, negation, dates and changed instructions", async () => {
		const messages = (content: string, instruction = "Use English.") => [
			{ role: "system", content: instruction },
			{ role: "user", content },
		];
		const first = await chat(question, await receipt(question), {
			messages: messages(question),
		});
		const seed = await first.json();
		const token = await receipt(paraphrase);
		const observed = await chat(paraphrase, token, {
			messages: messages(paraphrase),
			semantic_cache: { namespace, embedding_token: token },
		});
		expect(observed.headers.get(statusHeader)).toBe("WOULD_HIT");
		expect(observed.headers.get(matchHeader)).toBe(seed.metadata.log_id);
		expect(observed.headers.get("x-llmgateway-cache")).toBeNull();
		expect((await observed.json()).usage.cost).toBeGreaterThan(0);
		const stricter = await chat(paraphrase, token, {
			messages: messages(paraphrase),
			semantic_cache: {
				namespace,
				embedding_token: token,
				mode: "reuse",
				threshold: 0.999,
			},
		});
		expect(stricter.headers.get(statusHeader)).toBe("MISS");
		expect(Number(stricter.headers.get(scoreHeader))).toBeCloseTo(0.995, 5);
		const low = await chat(unrelated, await receipt(unrelated), {
			messages: messages(unrelated),
		});
		expect(low.headers.get(statusHeader)).toBe("MISS");
		expect(low.headers.has(scoreHeader)).toBe(true);
		expect(Number(low.headers.get(scoreHeader))).toBeCloseTo(0.29686, 5);
		for (const text of [
			"Where can I not find the installation guide?",
			"Where is the installation guide from 2024?",
			"  Installation?  ",
		]) {
			const guarded = await chat(text, await receipt(text), {
				messages: messages(text),
			});
			expect(guarded.headers.get(statusHeader)).toBe("BYPASS");
			expect(guarded.headers.get("x-llmgateway-cache")).toBeNull();
		}
		const changed = await chat(paraphrase, token, {
			messages: messages(paraphrase, "Use French."),
		});
		expect(changed.headers.get(statusHeader)).toBe("MISS");
	});

	test.each([
		["Can I enable access?", "Can I disable access?"],
		["Should I approve the transaction?", "Should I reject the transaction?"],
	])(
		"separates opposite actions even with identical vectors: %s",
		async (original, opposite) => {
			const token = await receipt(original);
			const first = await chat(original, token);
			expect(first.headers.get(statusHeader)).toBe("MISS");
			const fresh = await chat(opposite, await receipt(opposite));
			expect(fresh.headers.get(statusHeader)).toBe("MISS");
			expect(fresh.headers.get(matchHeader)).toBeNull();
			expect((await fresh.json()).choices).not.toEqual(
				(await first.json()).choices,
			);
			expect((await chat(original, token)).headers.get(statusHeader)).toBe(
				"HIT",
			);
			expect(upstream.filter((body) => body.messages)).toHaveLength(2);
		},
	);

	test("replays a paraphrase exactly at the inclusive threshold", async () => {
		await chat(question, await receipt(question));
		const embedding_token = await receipt(paraphrase);
		const observed = await chat(paraphrase, embedding_token, {
			semantic_cache: { namespace, embedding_token },
		});
		expect(observed.headers.get(statusHeader)).toBe("WOULD_HIT");
		const threshold = Number(observed.headers.get(scoreHeader));
		expect(threshold).toBeCloseTo(0.995, 5);
		const replay = await chat(paraphrase, embedding_token, {
			semantic_cache: { namespace, embedding_token, threshold, mode: "reuse" },
		});
		expect(replay.headers.get(statusHeader)).toBe("HIT");
		expect(upstream).toHaveLength(4);
	});

	test("validates thresholds and never treats raw vectors as signed provider receipts", async () => {
		const token = await receipt(question);
		for (const threshold of [0.949, 1.001, "0.98", null]) {
			expect(
				(
					await chat(question, token, {
						semantic_cache: { namespace, embedding_token: token, threshold },
					})
				).status,
			).toBe(400);
		}
		expect(
			(
				await chat(question, token, {
					semantic_cache: {
						namespace,
						embedding_token: token,
						embedding: [1, 0],
					},
				})
			).status,
		).toBe(400);
		expect(upstream).toHaveLength(1);
		await chat(question, token);
		for (const invalid of [token + "x", await receipt(paraphrase)]) {
			const result = await chat(question, invalid);
			expect(result.headers.get(statusHeader)).toBe("BYPASS");
			expect((await result.json()).usage.cost).toBeGreaterThan(0);
		}
	});

	test("partitions by key, embedding space, namespace, chat model, parameters and current policy", async () => {
		const token = await receipt(question);
		expect((await chat(question, token)).headers.get(statusHeader)).toBe(
			"MISS",
		);
		expect(
			(await chat(question, token, {}, "secondary")).headers.get(statusHeader),
		).toBe("BYPASS");
		expect(
			(
				await chat(
					question,
					await receipt(question, "secondary"),
					{},
					"secondary",
				)
			).headers.get(statusHeader),
		).toBe("MISS");
		for (const extra of [
			{ dimensions: 256 },
			{ model: "openai/text-embedding-3-large" },
		]) {
			expect(
				(
					await chat(question, await receipt(question, "primary", extra))
				).headers.get(statusHeader),
			).toBe("MISS");
		}
		for (const extra of [
			{ model: "openai/gpt-4o" },
			{ max_tokens: 64 },
			{
				semantic_cache: {
					namespace: "different",
					embedding_token: token,
					mode: "reuse",
				},
			},
		]) {
			expect(
				(await chat(question, token, extra)).headers.get(statusHeader),
			).toBe("MISS");
		}
		await cdb
			.update(tables.apiKey)
			.set({
				providerCompliancePolicy: {
					enabled: true,
					allowedProviders: ["openai"],
				},
			})
			.where(eq(tables.apiKey.id, `${namespace}-primary`));
		expect((await chat(question, token)).headers.get(statusHeader)).toBe(
			"BYPASS",
		);
		expect(
			(await chat(question, await receipt(question))).headers.get(statusHeader),
		).toBe("MISS");
		await cdb
			.update(tables.apiKey)
			.set({
				providerCompliancePolicy: {
					enabled: true,
					blockedProviders: ["openai"],
				},
			})
			.where(eq(tables.apiKey.id, `${namespace}-primary`));
		expect((await chat(question, token)).status).toBe(403);
	});

	test("invalidates receipts and answers when the content filter exemption ends", async () => {
		await cdb
			.update(tables.organization)
			.set({ contentFilterExempt: true })
			.where(eq(tables.organization.id, "org-id"));
		const token = await receipt(question);
		expect((await chat(question, token)).headers.get(statusHeader)).toBe(
			"MISS",
		);
		await cdb
			.update(tables.organization)
			.set({ contentFilterExempt: false })
			.where(eq(tables.organization.id, "org-id"));
		expect((await chat(question, token)).headers.get(statusHeader)).toBe(
			"BYPASS",
		);
		expect(
			(await chat(question, await receipt(question))).headers.get(statusHeader),
		).toBe("MISS");
	});

	test("keeps exact cache entries and semantic entries separate and honors no-cache in both directions", async () => {
		vi.stubEnv("NODE_ENV", "development");
		const token = await receipt(question);
		const bypass = await chat(question, token, {}, "primary", {
			"x-no-cache": "true",
		});
		expect(bypass.headers.get(statusHeader)).toBe("BYPASS");
		const firstSemantic = await chat(question, token);
		expect(firstSemantic.headers.get(statusHeader)).toBe("MISS");
		const exact = await chat(question);
		expect(exact.headers.get(statusHeader)).toBeNull();
		expect(exact.headers.get("x-llmgateway-cache")).toBeNull();
		const exactBody = await exact.json();
		const exactReplay = await chat(question);
		expect(exactReplay.headers.get("x-llmgateway-cache")).toBe("HIT");
		expect((await exactReplay.json()).id).toBe(exactBody.id);
		const hit = await chat(question, token);
		expect(hit.headers.get(statusHeader)).toBe("HIT");
		expect((await hit.json()).id).toBe((await firstSemantic.json()).id);
		expect(
			(
				await chat(question, token, {}, "primary", { "x-no-cache": "true" })
			).headers.get("x-llmgateway-cache"),
		).toBeNull();
	});

	test("only caches a completed, single-turn, stateless text response", async () => {
		const token = await receipt(question);
		finishReason = "length";
		await chat(question, token);
		finishReason = "stop";
		expect((await chat(question, token)).headers.get(statusHeader)).toBe(
			"MISS",
		);
		for (const extra of [
			{ temperature: 0.1 },
			{ response_format: { type: "json_object" } },
			{
				tools: [
					{
						type: "function",
						function: {
							name: "lookup",
							parameters: { type: "object", properties: {} },
						},
					},
				],
			},
			{
				messages: [
					{ role: "user", content: "Older question" },
					{ role: "assistant", content: "Old reply" },
					...request(question).messages,
				],
			},
			{ stream: true },
		]) {
			const result = await chat(question, token, extra);
			expect(result.status).toBe(200);
			expect(result.headers.get(statusHeader)).toBe("BYPASS");
			expect(result.headers.get("x-llmgateway-cache")).toBeNull();
			await result.text();
		}
		expect(
			(
				await chat(question, token, {}, "primary", {
					"x-session-id": "session",
				})
			).headers.get(statusHeader),
		).toBe("BYPASS");
	});

	test.each([
		"metadata-only",
		"key ZDR",
		"organization ZDR",
		"project disabled",
	])("neither issues nor replays after switching to %s", async (mode) => {
		// A ZDR-compliant route exercises the cache gate, not a provider-policy rejection.
		await db.insert(tables.providerKey).values({
			id: "semantic-azure",
			provider: "azure",
			organizationId: "org-id",
			...encryptProviderKeyForStorage("test-token", "semantic-azure", "org-id"),
			baseUrl: harness.mockServerUrl,
		});
		const embeddingRoute = { model: "azure/text-embedding-3-small" };
		const chatRoute = { model: "azure/gpt-4o-mini" };
		const token = await receipt(question, "primary", embeddingRoute);
		expect(
			(await chat(question, token, chatRoute)).headers.get(statusHeader),
		).toBe("MISS");
		expect(
			(await chat(question, token, chatRoute)).headers.get(statusHeader),
		).toBe("HIT");
		const providerCompliancePolicy = { enabled: true, zeroDataRetention: true };
		if (mode === "key ZDR") {
			await cdb
				.update(tables.apiKey)
				.set({ providerCompliancePolicy })
				.where(eq(tables.apiKey.id, `${namespace}-primary`));
		} else if (mode === "project disabled") {
			await cdb
				.update(tables.project)
				.set({ cachingEnabled: false })
				.where(eq(tables.project.id, "project-id"));
		} else {
			await cdb
				.update(tables.organization)
				.set(
					mode === "organization ZDR"
						? { providerCompliancePolicy }
						: { retentionLevel: "none" },
				)
				.where(eq(tables.organization.id, "org-id"));
		}
		expect(
			(await embed(question, "primary", embeddingRoute)).semantic_cache_token,
		).toBeUndefined();
		const result = await chat(question, token, chatRoute);
		expect(result.status).toBe(200);
		expect(result.headers.get(statusHeader)).toBe("BYPASS");
		expect(result.headers.get("x-llmgateway-cache")).toBeNull();
		expect((await result.json()).usage.cost).toBeGreaterThan(0);
	});

	test("isolates a different tenant even on the same upstream and fails open when storage is unavailable", async () => {
		const token = await receipt(question);
		await chat(question, token);
		await db.insert(tables.organization).values({
			id: "other-org",
			name: "Other Organization",
			billingEmail: "other@example.com",
			plan: "pro",
			retentionLevel: "retain",
			credits: "100.00",
		});
		await db.insert(tables.project).values({
			id: "other-project",
			name: "Other Project",
			organizationId: "other-org",
			mode: "api-keys",
			cachingEnabled: true,
			cacheDurationSeconds: 30,
		});
		await db.insert(tables.userOrganization).values({
			id: "other-member",
			userId: "user-id",
			organizationId: "other-org",
		});
		await db.insert(tables.apiKey).values({
			id: `${namespace}-other`,
			...hashApiKeyForStorage("semantic-other"),
			projectId: "other-project",
			description: "Other test",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "other-provider",
			provider: "openai",
			organizationId: "other-org",
			...encryptProviderKeyForStorage(
				"test-token",
				"other-provider",
				"other-org",
			),
			baseUrl: harness.mockServerUrl,
		});
		expect(
			(await chat(question, token, {}, "other")).headers.get(statusHeader),
		).toBe("BYPASS");
		const other = await receipt(question, "other");
		expect(
			(await chat(question, other, {}, "other")).headers.get(statusHeader),
		).toBe("MISS");
		vi.spyOn(client, "mget").mockRejectedValueOnce(
			new Error("Storage unavailable"),
		);
		const fresh = await chat(question, token);
		expect(fresh.headers.get(statusHeader)).toBe("BYPASS");
		expect((await fresh.json()).usage.cost).toBeGreaterThan(0);
	});

	test("discards a stalled connection and releases all 64 slots without disconnecting shared storage", async () => {
		const lookup = vi.spyOn(semanticCache, "lookupSemanticCache");
		const token = await receipt(question);
		expect((await chat(question, token)).headers.get(statusHeader)).toBe(
			"MISS",
		);
		const stalled = client;
		const disconnect = vi.spyOn(stalled, "disconnect");
		const reads = vi
			.spyOn(stalled, "mget")
			.mockImplementation(() => new Promise<never>(() => undefined));
		const attempts = Array.from({ length: 65 }, () =>
			semanticCache.lookupSemanticCache(...lookup.mock.calls[0]),
		);
		expect(await Promise.all(attempts)).toEqual(Array(65).fill(null));
		expect(reads).toHaveBeenCalledTimes(64);
		expect(disconnect).toHaveBeenCalledTimes(1);
		expect(await storageRedisClient.ping()).toBe("PONG");
		expect((await chat(question, token)).headers.get(statusHeader)).toBe("HIT");
		expect(client).not.toBe(stalled);
		expect(upstream).toHaveLength(2);
	});

	test("requires explicit embeddings opt-in and reported usage, and expires slots and receipts without sliding TTL", async () => {
		expect(
			(await embed(question, "primary", { semantic_cache: false }))
				.semantic_cache_token,
		).toBeUndefined();
		includeUsage = false;
		expect((await embed(question)).semantic_cache_token).toBeUndefined();
		includeUsage = true;
		const store = vi.spyOn(semanticCache, "storeSemanticResponse");
		const token = await receipt(question);
		await chat(question, token);
		expect(store).toHaveBeenCalledTimes(1);
		const [key] = store.mock.calls[0][0].keys;
		const ttl = await storageRedisClient.pttl(key);
		expect(ttl).toBeGreaterThan(0);
		expect(ttl).toBeLessThanOrEqual(30000);
		expect((await chat(question, token)).headers.get(statusHeader)).toBe("HIT");
		expect(await storageRedisClient.pttl(key)).toBeLessThanOrEqual(ttl);
		await storageRedisClient.pexpire(key, 0);
		expect((await chat(question, token)).headers.get(statusHeader)).toBe(
			"MISS",
		);
		const advanced = Date.now() + 31000;
		vi.spyOn(Date, "now").mockReturnValue(advanced);
		expect((await chat(question, token)).headers.get(statusHeader)).toBe(
			"BYPASS",
		);
	});
});
