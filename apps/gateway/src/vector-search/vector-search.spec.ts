import dns from "node:dns";
import { once } from "node:events";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { createServer as createTcpServer } from "node:net";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";

import { redisClient } from "@llmgateway/cache";
import { db, eq, tables } from "@llmgateway/db";
import {
	INFLIGHT_LIMITED_KEYS,
	resolvePathRateLimit,
} from "@llmgateway/shared";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

vi.mock(
	import("@llmgateway/shared/url-safety-node"),
	async (importOriginal) => ({
		...(await importOriginal()),
		fetchSafeUserUrl: vi.fn(),
	}),
);

const outbound = vi.mocked(fetchSafeUserUrl);
const path = "/v1/vector-search";
const binding = {
	name: "guides",
	organizationId: "org-id",
	projectId: "project-id",
	apiKeyIds: ["reader"],
	endpoint: "https://vectors.example.com",
	tokenEnv: "VECTOR_SEARCH_TOKEN_GUIDES",
	database: "docs",
	collection: "guides_index",
	vectorField: "embedding",
	idField: "document_id",
	textField: "excerpt",
	dimensions: 3,
};
const query = { collection: "guides", vector: [1, 0, 0] };
const backendToken = ["fixture", "milvus"].join(":");
const hit = {
	document_id: "9223372036854775806",
	distance: 0.98,
	excerpt: "Quick start",
};

function configure(...bindings: unknown[]) {
	vi.stubEnv("VECTOR_SEARCH_BINDINGS", JSON.stringify(bindings));
}

function request(
	body: unknown = query,
	headers: Record<string, string> = {},
	signal?: AbortSignal,
) {
	return app.request(path, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: "Bearer vector-fixture",
			...headers,
		},
		body: typeof body === "string" ? body : JSON.stringify(body),
		signal,
	});
}

describe("private vector search", () => {
	createGatewayApiTestHarness();
	beforeEach(async () => {
		configure(binding);
		vi.stubEnv(binding.tokenEnv, backendToken);
		await db.insert(tables.apiKey).values({
			id: "reader",
			...hashApiKeyForStorage("vector-fixture"),
			projectId: "project-id",
			createdBy: "user-id",
			description: "Vector search reader",
		});
	});
	afterEach(() => {
		outbound.mockReset();
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	test("distinguishes collection, backend and configuration errors in OpenAPI", async () => {
		const response = await app.request("/openapi.json");
		const spec = await response.json();
		expect(spec).toHaveProperty(
			["paths", path, "post", "responses"],
			expect.objectContaining({
				404: expect.objectContaining({
					description: expect.stringMatching(/collection/i),
				}),
				502: expect.objectContaining({
					description: expect.stringMatching(/Milvus.*invalid/i),
				}),
				503: expect.objectContaining({
					description: expect.stringMatching(/configuration.*quota/i),
				}),
			}),
		);
	});

	test("preserves rank and IDs when a nullable text field is null", async () => {
		outbound.mockResolvedValueOnce(
			Response.json({
				code: 0,
				data: [hit, { document_id: 42, distance: 0.9, excerpt: null }],
			}),
		);
		const response = await request();
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			collection: query.collection,
			results: [
				{ id: hit.document_id, distance: hit.distance, text: hit.excerpt },
				{ id: "42", distance: 0.9 },
			],
		});
	});

	test("bounds authorized searches per collection even for RPM-exempt enterprise organizations", async () => {
		await db
			.update(tables.organization)
			.set({ plan: "enterprise" })
			.where(eq(tables.organization.id, binding.organizationId));
		await db.insert(tables.apiKey).values({
			id: "second-reader",
			...hashApiKeyForStorage("second-vector-fixture"),
			projectId: binding.projectId,
			createdBy: "user-id",
			description: "Second reader",
		});
		configure({ ...binding, apiKeyIds: ["reader", "second-reader"] });
		const key = "rate_limit:vector_collection:org-id:project-id:guides";
		const now = Date.now();
		await redisClient.zadd(
			key,
			...Array.from({ length: 119 }, (_, i) => [now, `request-${i}`]).flat(),
		);
		try {
			outbound.mockResolvedValueOnce(Response.json({ code: 0, data: [] }));
			expect((await request()).status).toBe(200);
			const denied = await request(query, {
				Authorization: "Bearer second-vector-fixture",
			});
			expect(denied.status).toBe(429);
			expect(denied.headers.get("RateLimit-Limit")).toBe("120");
			expect(Number(denied.headers.get("Retry-After"))).toBeGreaterThan(0);
			expect(await redisClient.zcard(key)).toBe(120);
			expect(await redisClient.ttl(key)).toBeGreaterThan(0);
			expect(outbound).toHaveBeenCalledTimes(1);
		} finally {
			await redisClient.del(key);
		}
	});

	test("fails closed before egress when collection quota cannot be checked", async () => {
		const key = "rate_limit:vector_collection:org-id:project-id:guides";
		await redisClient.set(key, "invalid", "EX", 60);
		try {
			expect((await request()).status).toBe(503);
			expect(outbound).not.toHaveBeenCalled();
		} finally {
			await redisClient.del(key);
		}
	});

	test("projects only permitted fields at the maximum result count", async () => {
		const data = Array.from({ length: 20 }, (_, i) => ({
			...hit,
			document_id: i,
			embedding: Array(4096).fill(1),
			metadata: "x".repeat(12000),
		}));
		outbound.mockResolvedValueOnce(Response.json({ code: 0, data }));
		const response = await request({ ...query, top_k: 20 });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			collection: query.collection,
			results: data.map((row) => ({
				id: String(row.document_id),
				distance: row.distance,
				text: row.excerpt,
			})),
		});
		expect(outbound).toHaveBeenCalledTimes(1);
	});

	test("disables the route in EU mode", async () => {
		vi.stubEnv("GATEWAY_REGION", "eu");
		expect((await request()).status).toBe(404);
		expect(outbound).not.toHaveBeenCalled();
	});

	test("queries Milvus REST v2 for one nearest neighbor, forwarding only the trusted IP and projecting only approved fields", async () => {
		vi.stubEnv("CLIENT_IP_HEADER", "x-client-ip");
		await db.insert(tables.apiKeyIamRule).values({
			apiKeyId: "reader",
			ruleType: "allow_ip_cidrs",
			ruleValue: { ipCidrs: ["192.0.2.0/24"] },
		});
		const headers = {
			"x-forwarded-for": "198.51.100.1",
			"x-client-ip": "192.0.2.7",
			"x-api-key": "untrusted",
			Cookie: "private",
		};
		const denied = await request(query, {
			...headers,
			"x-forwarded-for": "192.0.2.7",
			"x-client-ip": "198.51.100.1",
		});
		expect(denied.status).toBe(403);
		expect(outbound).not.toHaveBeenCalled();
		outbound.mockResolvedValueOnce(
			Response.json({
				code: 0,
				cost: 7,
				data: [
					{
						...hit,
						credential: backendToken,
						embedding: query.vector,
						extra: { secret: true },
					},
				],
			}),
		);
		const response = await request({ ...query, top_k: 1 }, headers);
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toContain("no-store");
		expect(await response.json()).toEqual({
			collection: query.collection,
			results: [
				{ id: hit.document_id, distance: hit.distance, text: hit.excerpt },
			],
		});
		expect(outbound).toHaveBeenCalledTimes(1);
		const [url, init] = outbound.mock.calls[0];
		expect(String(url)).toBe(`${binding.endpoint}/v2/vectordb/entities/search`);
		expect(init?.method).toBe("POST");
		expect(init?.redirect).toBe("error");
		const sentHeaders = new Headers(init?.headers);
		expect(sentHeaders.get("authorization") === `Bearer ${backendToken}`).toBe(
			true,
		);
		expect(sentHeaders.get("x-client-ip")).toBe("192.0.2.7");
		for (const name of ["x-forwarded-for", "x-api-key", "cookie"]) {
			expect(sentHeaders.has(name)).toBe(false);
		}
		expect(JSON.parse(String(init?.body))).toEqual({
			dbName: "docs",
			collectionName: "guides_index",
			annsField: "embedding",
			data: [query.vector],
			limit: 1,
			outputFields: ["document_id", "excerpt"],
		});
		expect(resolvePathRateLimit(path, "POST")?.key).toBe("vector_search");
		expect(INFLIGHT_LIMITED_KEYS.has("vector_search")).toBe(true);
	});

	test("resolves equal aliases only inside the authenticated tenant, including empty results and ID-only bindings", async () => {
		await db.insert(tables.project).values({
			id: "other-project",
			name: "Other project",
			organizationId: "org-id",
		});
		await db.insert(tables.apiKey).values({
			id: "other-reader",
			projectId: "other-project",
			createdBy: "user-id",
			description: "Other reader",
			...hashApiKeyForStorage("other-vector-fixture"),
		});
		const other = { Authorization: "Bearer other-vector-fixture" };
		configure({ ...binding, apiKeyIds: ["reader", "other-reader"] });
		expect((await request(query, other)).status).toBe(404);
		expect(outbound).not.toHaveBeenCalled();
		configure(
			{
				...binding,
				apiKeyIds: ["other-reader"],
				projectId: "other-project",
				collection: "other_index",
			},
			{ ...binding, textField: undefined },
		);
		outbound
			.mockResolvedValueOnce(Response.json({ code: 0, data: [] }))
			.mockResolvedValueOnce(
				Response.json({ code: 0, data: [{ ...hit, document_id: 42 }] }),
			);
		expect(await (await request(query, other)).json()).toEqual({
			collection: "guides",
			results: [],
		});
		expect(JSON.parse(String(outbound.mock.calls[0][1]?.body))).toMatchObject({
			collectionName: "other_index",
		});
		expect(await (await request()).json()).toEqual({
			collection: "guides",
			results: [{ id: "42", distance: hit.distance }],
		});
		expect(JSON.parse(String(outbound.mock.calls[1][1]?.body))).toMatchObject({
			collectionName: binding.collection,
			limit: 5,
			outputFields: ["document_id"],
		});
	});

	test("disabled, unknown, and unauthorized collections are indistinguishable", async () => {
		vi.stubEnv("VECTOR_SEARCH_BINDINGS", undefined);
		const disabled = await request();
		expect(disabled.status).toBe(404);
		const error = await disabled.text();
		for (const change of [
			{ name: "other" },
			{ organizationId: "other-org" },
			{ projectId: "other-project" },
			{ apiKeyIds: ["other-reader"] },
		]) {
			configure({ ...binding, ...change });
			const response = await request();
			expect(response.status).toBe(404);
			expect(await response.text()).toBe(error);
		}
		expect(outbound).not.toHaveBeenCalled();
	});

	test("a private search cannot outlive the project grant", async () => {
		outbound.mockResolvedValueOnce(Response.json({ code: 0, data: [] }));
		expect((await request()).status).toBe(200);
		await db
			.delete(tables.userOrganization)
			.where(eq(tables.userOrganization.id, "user-org-id"));
		expect((await request()).status).toBe(403);
		expect(outbound).toHaveBeenCalledTimes(1);
	});

	test("rejects expired keys before egress", async () => {
		await db
			.update(tables.apiKey)
			.set({ expiresAt: new Date(0) })
			.where(eq(tables.apiKey.id, "reader"));
		expect((await request()).status).toBe(401);
		expect(outbound).not.toHaveBeenCalled();
	});

	test("does not export a vector under key-level compliance restrictions", async () => {
		await db
			.update(tables.apiKey)
			.set({
				providerCompliancePolicy: { enabled: true, zeroDataRetention: true },
			})
			.where(eq(tables.apiKey.id, "reader"));
		expect((await request()).status).toBe(403);
		expect(outbound).not.toHaveBeenCalled();
	});

	test("denies keys with restrictions that cannot be verified for an external index", async () => {
		await db.insert(tables.apiKeyIamRule).values({
			apiKeyId: "reader",
			ruleType: "allow_providers",
			ruleValue: { providers: ["custom"] },
		});
		expect((await request()).status).toBe(403);
		expect(outbound).not.toHaveBeenCalled();
	});

	test("respects an organization disabling retention even after a grant was cached", async () => {
		outbound.mockResolvedValueOnce(Response.json({ code: 0, data: [] }));
		expect((await request()).status).toBe(200);
		await db
			.update(tables.organization)
			.set({ retentionLevel: "none" })
			.where(eq(tables.organization.id, "org-id"));
		expect((await request()).status).toBe(403);
		expect(outbound).toHaveBeenCalledTimes(1);
	});

	test("rejects dimension, number, top-k, extra fields, filter expressions and oversized bodies before egress", async () => {
		for (const change of [
			{ vector: [1, 0] },
			{ vector: [1, null, 0] },
			{ vector: [1, "0", 0] },
			{ vector: Array(4097).fill(1) },
			{ top_k: 0 },
			{ top_k: 21 },
			{ top_k: 1.5 },
			{ top_k: "2" },
			{ filter: "private == true" },
			{ expr: "true" },
			{ endpoint: "https://other.example" },
			{ outputFields: ["*"] },
			{ projectId: "other-project" },
			{ collection: "../guides" },
		]) {
			expect((await request({ ...query, ...change })).status).toBe(400);
		}
		expect(
			(await request('{"collection":"guides","vector":[1e500,0,0]}')).status,
		).toBe(400);
		expect((await request("{")).status).toBe(400);
		expect((await request(query, { "Content-Encoding": "gzip" })).status).toBe(
			415,
		);
		expect(
			(await request(" ".repeat(128 * 1024) + JSON.stringify(query))).status,
		).toBe(413);
		expect(outbound).not.toHaveBeenCalled();
	});

	test("fails closed on ambiguous bindings, unsafe targets, or missing credentials", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		for (const entries of [
			[binding, { ...binding, collection: "also_guides" }],
			[binding, { ...binding, projectId: "other-project" }],
			[{ ...binding, textField: "*" }],
			[{ ...binding, textField: binding.vectorField }],
			[{ ...binding, tokenEnv: "PATH" }],
			...[
				"http://example.com",
				"https://127.0.0.1",
				"https://user@example.com",
				"https://example.com/path",
				"https://example.com?url=x",
			].map((endpoint) => [{ ...binding, endpoint }]),
		]) {
			configure(...entries);
			expect((await request()).status).toBe(503);
		}
		configure(binding);
		vi.stubEnv(binding.tokenEnv, undefined);
		expect((await request()).status).toBe(503);
		expect(outbound).not.toHaveBeenCalled();
	});

	test("rejects a private socket DNS answer before connecting to the configured backend", async () => {
		const transport = await vi.importActual<{
			fetchSafeUserUrl: typeof fetchSafeUserUrl;
		}>("@llmgateway/shared/url-safety-node");
		outbound.mockImplementationOnce(transport.fetchSafeUserUrl);
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		const connected = vi.fn();
		const server = createTcpServer((socket) => {
			connected();
			socket.destroy();
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const original = dns.lookup;
		const lookup = vi
			.spyOn(dns, "lookup")
			.mockImplementation(((hostname: string, ...args: unknown[]) =>
				Reflect.apply(original, dns, [
					hostname === "vectors.example.com" ? "127.0.0.1" : hostname,
					...args,
				])) as typeof dns.lookup);
		syncBuiltinESMExports();
		try {
			const address = server.address();
			if (!address || typeof address === "string") {
				throw new Error("Missing test server address");
			}
			configure({
				...binding,
				endpoint: `${binding.endpoint}:${address.port}`,
			});
			const response = await request();
			expect(response.status).toBe(502);
			expect(lookup).toHaveBeenCalledWith(
				"vectors.example.com",
				expect.objectContaining({ all: true }),
				expect.any(Function),
			);
			expect(connected).not.toHaveBeenCalled();
		} finally {
			lookup.mockRestore();
			syncBuiltinESMExports();
			server.close();
		}
	});

	test("never passes through backend errors, excessive hits, unsafe IDs or oversized responses", async () => {
		for (const upstream of [
			new Response(backendToken, { status: 401 }),
			new Response(backendToken, { status: 503 }),
			Response.json({ code: 100, message: backendToken, data: [] }),
			new Response("not JSON"),
			Response.json({ code: 0, data: [hit, hit] }),
			Response.json({ code: 0, data: [{ ...hit, distance: null }] }),
			Response.json({ code: 0, data: [{ ...hit, excerpt: false }] }),
			Response.json({ code: 0, data: [{ ...hit, document_id: 2 ** 54 }] }),
			Response.json({ code: 0, data: [{ ...hit, excerpt: "a".repeat(4097) }] }),
			Response.json({ code: 0, data: [{ ...hit, excerpt: backendToken }] }),
			Response.json({ code: 0, data: [], extra: "a".repeat(512 * 1024) }),
		]) {
			outbound.mockResolvedValueOnce(upstream);
			const response = await request({ ...query, top_k: 1 });
			expect(response.status).toBe(502);
			expect((await response.text()).includes(backendToken)).toBe(false);
		}
	});

	test("a disconnected client cancels an active backend reader", async () => {
		const client = new AbortController();
		const canceled = vi.fn();
		outbound.mockResolvedValueOnce(
			new Response(
				new ReadableStream(
					{
						pull() {
							client.abort();
						},
						cancel: canceled,
					},
					{ highWaterMark: 0 },
				),
			),
		);
		expect((await request(query, {}, client.signal)).status).toBe(499);
		expect(canceled).toHaveBeenCalledTimes(1);
	});

	test("the deadline includes stalled headers and body reads on a real HTTP connection", async () => {
		const server = createServer((req, res) => {
			if (req.url === "/body") {
				res.write('{"code":0,');
			}
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		try {
			const address = server.address();
			if (!address || typeof address === "string") {
				throw new Error("Missing test server address");
			}
			const timeout = AbortSignal.timeout.bind(AbortSignal);
			vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
				timeout(ms === 5000 ? 250 : ms),
			);
			for (const stage of ["headers", "body"]) {
				outbound.mockImplementationOnce(async (_, init) => {
					const response = await fetch(
						`http://127.0.0.1:${address.port}/${stage}`,
						init,
					);
					global.gc?.();
					return response;
				});
				expect((await request()).status).toBe(504);
			}
		} finally {
			server.closeAllConnections();
			server.close();
		}
	});
});
