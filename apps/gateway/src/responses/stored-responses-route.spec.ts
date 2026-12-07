import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { responses } from "./responses.js";
import { storeResponse } from "./tools/response-state.js";
import {
	setResponsesStorageForTesting,
	type ResponsesStorage,
} from "./tools/response-storage.js";

vi.mock("@/lib/gateway-read-access.js", () => ({
	getAuthenticatedReadAccess: vi.fn(),
}));
vi.mock("@/app.js", () => ({ app: { request: vi.fn() } }));
vi.mock("@/lib/cached-queries.js", () => ({
	findApiKeyByToken: vi.fn(() => ({
		id: "key",
		projectId: "project",
		keyType: "user",
		status: "active",
		expiresAt: null,
	})),
	findProjectById: vi.fn(() => ({
		id: "project",
		organizationId: "org",
		status: "active",
	})),
	findOrganizationById: vi.fn(() => ({ id: "org", status: "active" })),
	findWalletById: vi.fn(),
}));
vi.mock("@/lib/api-key-usage-limits.js", () => ({
	assertMemberProjectAccess: vi.fn(),
	assertMemberWithinBudget: vi.fn(),
	assertApiKeyWithinUsageLimits: vi.fn(),
	assertProjectWithinBudget: vi.fn(),
}));
vi.mock("@/lib/client-error-log.js", () => ({
	logGatewayClientError: vi.fn(),
}));
vi.mock("@llmgateway/db", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	const rows = { $withCache: vi.fn().mockResolvedValue([]) };
	return {
		...actual,
		cdb: {
			select: () => ({
				from: () => ({
					where: () => ({
						limit: () => rows,
						orderBy: () => ({ limit: () => rows }),
					}),
				}),
			}),
		},
	};
});
vi.mock("@llmgateway/cache", () => ({
	setSwrSchemaVersion: vi.fn(),
	redisClient: {},
	storageRedisClient: {},
	swrWrap: async <T>(
		_key: string,
		_tables: string[],
		fetcher: () => Promise<T>,
	) => await fetcher(),
}));
vi.mock("@llmgateway/logger", () => ({
	logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

class MemoryResponsesStorage implements ResponsesStorage {
	public store = new Map<string, string>();

	public async set(key: string, value: string): Promise<void> {
		this.store.set(key, value);
	}

	public async setMany(
		entries: { key: string; value: string }[],
	): Promise<void> {
		for (const entry of entries) {
			this.store.set(entry.key, entry.value);
		}
	}

	public async get(key: string): Promise<string | null> {
		return this.store.get(key) ?? null;
	}

	public async getMany(keys: string[]): Promise<(string | null)[]> {
		return keys.map((key) => this.store.get(key) ?? null);
	}
}

function call(path: string, method = "GET") {
	return responses.request(path, {
		method,
		headers: { Authorization: "Bearer test-token" },
	});
}

const reasoning = {
	type: "reasoning",
	id: "rs_1",
	summary: [],
	encrypted_content: "secret",
};
const answer = {
	type: "message",
	id: "msg_1",
	role: "assistant",
	status: "completed",
	content: [{ type: "output_text", text: "Paris", annotations: [] }],
};

beforeEach(async () => {
	setResponsesStorageForTesting(new MemoryResponsesStorage());
	await storeResponse(
		"resp_2",
		{
			id: "resp_2",
			input: [
				{ role: "user", content: "Capital of France?" },
				reasoning,
				answer,
				{ role: "user", content: "And of Spain?" },
				{ role: "user", content: "And of Spain?" },
			],
			output: [answer],
			instructions: "Be brief.",
			model: "openai/gpt-5.5",
			status: "completed",
			usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
			created_at: 1000,
			response: {
				id: "resp_2",
				object: "response",
				created_at: 1000,
				status: "completed",
				model: "openai/gpt-5.5",
				previous_response_id: "resp_1",
				instructions: "Be brief.",
				tools: [{ type: "function", name: "lookup", parameters: null }],
				temperature: 0.3,
				max_output_tokens: 64,
				metadata: { run: "7" },
				store: true,
				background: false,
				output: [answer],
				usage: { input_tokens: 5 },
			},
		},
		"project",
	);
});

afterEach(() => {
	setResponsesStorageForTesting(undefined);
});

describe("GET /v1/responses/:id", () => {
	it("echoes the request fields the response was created with", async () => {
		const response = await call("/resp_2");
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			id: "resp_2",
			object: "response",
			previous_response_id: "resp_1",
			instructions: "Be brief.",
			tools: [{ type: "function", name: "lookup" }],
			temperature: 0.3,
			max_output_tokens: 64,
			metadata: { run: "7" },
			output: [answer],
			usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
			store: true,
		});
	});
});

describe("GET /v1/responses/:id metadata", () => {
	it("returns only the caller's metadata, never the routing metadata", async () => {
		await storeResponse(
			"resp_routed",
			{
				id: "resp_routed",
				input: [],
				output: [],
				model: "openai/gpt-5.5",
				status: "completed",
				response: {
					id: "resp_routed",
					object: "response",
					metadata: {
						run: "7",
						used_provider: "openai",
						routing: [{ provider: "openai", apiKeyHash: "hash" }],
						project_id: "project",
					},
				},
			},
			"project",
		);

		const body = (await (await call("/resp_routed")).json()) as {
			metadata: unknown;
		};
		expect(body.metadata).toEqual({ run: "7" });
	});
});

describe("GET /v1/responses/:id/input_items", () => {
	it("lists input items newest first with ids and content parts", async () => {
		const response = await call("/resp_2/input_items");
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			data: Record<string, unknown>[];
			first_id: string;
			last_id: string;
			has_more: boolean;
		};
		expect(body).toMatchObject({ object: "list", has_more: false });
		expect(body.data).toHaveLength(5);
		expect(body.data[4]).toMatchObject({
			type: "message",
			role: "user",
			status: "completed",
			content: [{ type: "input_text", text: "Capital of France?" }],
		});
		expect(body.data[2]).toEqual(answer);
		expect(body.data[3]).not.toHaveProperty("encrypted_content");
		expect(body.data[0]!.id).toBe(`${body.data[1]!.id as string}_1`);
		expect(body.first_id).toBe(body.data[0]!.id);
		expect(body.last_id).toBe(body.data[4]!.id);
	});

	it("pages with limit and after, in either order", async () => {
		const first = (await (
			await call("/resp_2/input_items?order=asc&limit=2")
		).json()) as { data: { id: string }[]; has_more: boolean; last_id: string };
		expect(first.data.map((item) => item.id)).toHaveLength(2);
		expect(first.data[1]!.id).toBe("rs_1");
		expect(first.has_more).toBe(true);

		const rest = (await (
			await call(
				`/resp_2/input_items?order=asc&limit=10&after=${first.last_id}`,
			)
		).json()) as { data: { id: string }[]; has_more: boolean };
		expect(rest.data).toHaveLength(3);
		expect(rest.data[0]!.id).toBe("msg_1");
		expect(rest.has_more).toBe(false);
	});

	it("returns encrypted reasoning when include asks for it", async () => {
		const body = (await (
			await call(
				"/resp_2/input_items?order=asc&include[]=reasoning.encrypted_content",
			)
		).json()) as { data: Record<string, unknown>[] };
		expect(body.data[1]).toEqual(reasoning);
	});

	it.each([
		"limit=0",
		"limit=101",
		"limit=abc",
		"order=sideways",
		"after=nope",
	])("rejects %s", async (query) => {
		expect((await call(`/resp_2/input_items?${query}`)).status).toBe(400);
	});

	it("answers 404 for an unknown response", async () => {
		expect((await call("/resp_missing/input_items")).status).toBe(404);
	});
});

describe("DELETE /v1/responses/:id", () => {
	it("deletes the response so it can no longer be read", async () => {
		const response = await call("/resp_2", "DELETE");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			id: "resp_2",
			object: "response",
			deleted: true,
		});
		expect((await call("/resp_2")).status).toBe(404);
		expect((await call("/resp_2/input_items")).status).toBe(404);
		expect((await call("/resp_2", "DELETE")).status).toBe(404);
	});
});
