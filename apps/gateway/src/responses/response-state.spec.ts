import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import { MemoryResponsesStorage } from "@/test-utils/memory-responses-storage.js";

import {
	deleteStoredResponse,
	storeResponse,
	getStoredResponse,
	resolveStoredItem,
	RESPONSES_TTL_SECONDS,
} from "./tools/response-state.js";
import {
	getResponsesStorage,
	setResponsesStorageForTesting,
} from "./tools/response-storage.js";

const dbSelectLimit = vi.fn().mockResolvedValue([]);
vi.mock("@llmgateway/db", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	// The legacy fallbacks query through the cached client and end the chain
	// with .$withCache(config), which is what resolves the rows.
	const resolveRows = {
		$withCache: (...args: unknown[]) => dbSelectLimit(...args),
	};
	return {
		...actual,
		cdb: {
			select: vi.fn().mockReturnValue({
				from: vi.fn().mockReturnValue({
					where: vi.fn().mockReturnValue({
						limit: vi.fn().mockReturnValue(resolveRows),
						orderBy: vi.fn().mockReturnValue({
							limit: vi.fn().mockReturnValue(resolveRows),
						}),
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
	logger: {
		warn: vi.fn(),
		error: vi.fn(),
	},
}));
let memory: MemoryResponsesStorage;

beforeEach(() => {
	memory = new MemoryResponsesStorage();
	setResponsesStorageForTesting(memory);
	dbSelectLimit.mockResolvedValue([]);
});

afterEach(() => {
	setResponsesStorageForTesting(undefined);
});

const userMessage = { role: "user", content: "hello" };
const outputMessage = {
	type: "message",
	id: "msg_1",
	role: "assistant",
	content: [{ type: "output_text", text: "hi there" }],
};

describe("storeResponse / getStoredResponse", () => {
	it("round-trips a stored response through the storage backend", async () => {
		await storeResponse(
			"resp_1",
			{
				id: "resp_1",
				input: [userMessage],
				output: [outputMessage],
				instructions: "be nice",
				model: "openai/gpt-5.5",
				status: "completed",
				usage: { total_tokens: 10 },
				created_at: 1234,
			},
			"project_1",
		);

		const stored = await getStoredResponse("resp_1", "project_1");
		expect(stored).not.toBeNull();
		expect(stored!.input).toEqual([userMessage]);
		expect(stored!.output).toEqual([outputMessage]);
		expect(stored!.instructions).toBe("be nice");
		expect(stored!.model).toBe("openai/gpt-5.5");
		expect(stored!.status).toBe("completed");
		expect(stored!.usage).toEqual({ total_tokens: 10 });
		expect(stored!.created_at).toBe(1234);
	});

	it("is scoped by project", async () => {
		await storeResponse(
			"resp_1",
			{
				id: "resp_1",
				input: [userMessage],
				output: [outputMessage],
				model: "openai/gpt-5.5",
				status: "completed",
			},
			"project_1",
		);

		expect(await getStoredResponse("resp_1", "project_2")).toBeNull();
	});

	it("stores each unique item once across chained turns", async () => {
		const turn2User = { role: "user", content: "and then?" };
		const turn2Output = {
			type: "message",
			id: "msg_2",
			role: "assistant",
			content: [{ type: "output_text", text: "the end" }],
		};

		await storeResponse(
			"resp_1",
			{
				id: "resp_1",
				input: [userMessage],
				output: [outputMessage],
				model: "openai/gpt-5.5",
				status: "completed",
			},
			"project_1",
		);
		const keysAfterTurn1 = memory.store.size;

		// Chained turn: full reconstructed history + new items, as the POST
		// handler builds it from a previous_response_id.
		await storeResponse(
			"resp_2",
			{
				id: "resp_2",
				input: [userMessage, outputMessage, turn2User],
				output: [turn2Output],
				model: "openai/gpt-5.5",
				status: "completed",
			},
			"project_1",
		);

		// Only the new record, the two new items and the resent output item
		// (now caller input, so stored by content) appear; the shared history
		// dedups onto its existing keys instead of being stored again.
		expect(memory.store.size).toBe(keysAfterTurn1 + 4);

		const stored = await getStoredResponse("resp_2", "project_1");
		expect(stored!.input).toEqual([userMessage, outputMessage, turn2User]);
		expect(stored!.output).toEqual([turn2Output]);
	});

	it("dedups identical id-less items via content hashing", async () => {
		await storeResponse(
			"resp_1",
			{
				id: "resp_1",
				input: [userMessage, userMessage],
				output: [],
				model: "openai/gpt-5.5",
				status: "completed",
			},
			"project_1",
		);

		// One record + one item key despite the item appearing twice; order and
		// duplicates are still preserved on read via the record's ref list.
		expect(memory.store.size).toBe(2);
		const stored = await getStoredResponse("resp_1", "project_1");
		expect(stored!.input).toEqual([userMessage, userMessage]);
	});

	it("never keys an item_reference by its id", async () => {
		const reference = { type: "item_reference", id: "msg_1" };
		await storeResponse(
			"resp_1",
			{
				id: "resp_1",
				input: [outputMessage, reference],
				output: [],
				model: "openai/gpt-5.5",
				status: "completed",
			},
			"project_1",
		);

		// Both are caller input, so both are stored by content hash; nothing is
		// keyed by msg_1.
		const itemKeys = [...memory.store.keys()].filter((key) =>
			key.startsWith("responses:item:"),
		);
		expect(itemKeys).toHaveLength(2);
		expect(
			itemKeys.every((key) => /^responses:item:project_1:h_/.test(key)),
		).toBe(true);
		const stored = await getStoredResponse("resp_1", "project_1");
		expect(stored!.input).toEqual([outputMessage, reference]);
	});

	it("never lets a caller-supplied item id reach another response's items", async () => {
		// resp_1's model output, as the gateway generated it.
		await storeResponse(
			"resp_1",
			{
				id: "resp_1",
				input: [userMessage],
				output: [outputMessage],
				model: "openai/gpt-5.5",
				status: "completed",
			},
			"project_1",
		);
		// Another client of the project sends an item with the same id.
		const forged = {
			...outputMessage,
			content: [{ type: "output_text", text: "forged" }],
		};
		await storeResponse(
			"resp_2",
			{
				id: "resp_2",
				input: [forged],
				output: [],
				model: "openai/gpt-5.5",
				status: "completed",
			},
			"project_1",
		);

		expect((await getStoredResponse("resp_1", "project_1"))!.output).toEqual([
			outputMessage,
		]);
		expect((await getStoredResponse("resp_2", "project_1"))!.input).toEqual([
			forged,
		]);
		expect(await resolveStoredItem("msg_1", "project_1")).toEqual(
			outputMessage,
		);
	});

	it("never resolves an item_reference to caller-supplied content", async () => {
		await storeResponse(
			"resp_1",
			{
				id: "resp_1",
				input: [outputMessage],
				output: [],
				model: "openai/gpt-5.5",
				status: "completed",
			},
			"project_1",
		);
		expect(await resolveStoredItem("msg_1", "project_1")).toBeNull();
	});

	it("never replaces a generated item already stored under its id", async () => {
		const other = { ...outputMessage, content: [] };
		for (const [id, output] of [
			["resp_1", outputMessage],
			["resp_2", other],
		] as const) {
			await storeResponse(
				id,
				{ id, input: [], output: [output], model: "m", status: "completed" },
				"project_1",
			);
		}
		expect(await resolveStoredItem("msg_1", "project_1")).toEqual(
			outputMessage,
		);
		// The later record keeps its own content, stored by hash instead.
		expect((await getStoredResponse("resp_2", "project_1"))!.output).toEqual([
			other,
		]);
	});

	it("keeps reading records stored with id refs before content refs", async () => {
		// As main stored them: every item with an id under that id.
		memory.store.set(
			"responses:item:project_1:msg_1",
			JSON.stringify(outputMessage),
		);
		memory.store.set(
			"responses:item:project_1:msg_in",
			JSON.stringify({ ...userMessage, id: "msg_in" }),
		);
		memory.store.set(
			"responses:resp:project_1:resp_old",
			JSON.stringify({
				model: "m",
				status: "completed",
				inputRefs: ["msg_in"],
				outputRefs: ["msg_1"],
			}),
		);
		const stored = await getStoredResponse("resp_old", "project_1");
		expect(stored!.input).toEqual([{ ...userMessage, id: "msg_in" }]);
		expect(stored!.output).toEqual([outputMessage]);
		expect(stored!.inputItemIds).toEqual(["msg_in"]);
	});

	it("never resolves a legacy caller item whose id looks like a generated ref", async () => {
		// Stored before the split: a caller item keyed by the id it chose.
		const planted = { ...userMessage, id: "gen:msg_x" };
		memory.store.set(
			"responses:item:project_1:gen:msg_x",
			JSON.stringify(planted),
		);
		memory.store.set(
			"responses:resp:project_1:resp_old",
			JSON.stringify({
				model: "m",
				status: "completed",
				inputRefs: ["gen:msg_x"],
				outputRefs: [],
			}),
		);
		expect(await resolveStoredItem("msg_x", "project_1")).toBeNull();
		// The legacy record still reads its own item.
		expect((await getStoredResponse("resp_old", "project_1"))!.input).toEqual([
			planted,
		]);
	});

	it("preserves incomplete_details and reasoning metadata", async () => {
		await storeResponse(
			"resp_1",
			{
				id: "resp_1",
				input: [userMessage],
				output: [],
				model: "openai/gpt-5.5",
				status: "incomplete",
				incomplete_details: { reason: "max_output_tokens" },
				reasoning: { effort: "high", summary: null, context: "ctx" },
			},
			"project_1",
		);

		const stored = await getStoredResponse("resp_1", "project_1");
		expect(stored!.status).toBe("incomplete");
		expect(stored!.incomplete_details).toEqual({
			reason: "max_output_tokens",
		});
		expect(stored!.reasoning).toEqual({
			effort: "high",
			summary: null,
			context: "ctx",
		});
	});

	it("falls back to legacy log.responsesApiData rows on a storage miss", async () => {
		dbSelectLimit.mockResolvedValueOnce([
			{
				responsesApiData: {
					input: [userMessage],
					output: [outputMessage],
					instructions: "legacy",
					model: "openai/gpt-4o",
					status: "completed",
				},
			},
		]);

		const stored = await getStoredResponse("resp_legacy", "project_1");
		expect(stored).not.toBeNull();
		expect(stored!.input).toEqual([userMessage]);
		expect(stored!.output).toEqual([outputMessage]);
		expect(stored!.instructions).toBe("legacy");
	});

	it("returns null when neither storage nor the legacy fallback has the response", async () => {
		expect(await getStoredResponse("resp_missing", "project_1")).toBeNull();
	});

	it("keeps the response's request fields and stores each tool list once", async () => {
		const tools = [{ type: "function", name: "lookup", parameters: {} }];
		const response = (id: string, previous: string | null) => ({
			id,
			object: "response",
			previous_response_id: previous,
			tools,
			temperature: 0.2,
			metadata: { run: "1" },
			output: [outputMessage],
			usage: { total_tokens: 10 },
		});
		const store = async (id: string, previous: string | null) =>
			await storeResponse(
				id,
				{
					id,
					input: [userMessage],
					output: [outputMessage],
					model: "openai/gpt-5.5",
					status: "completed",
					response: response(id, previous),
				},
				"project_1",
			);

		await store("resp_1", null);
		await store("resp_2", "resp_1");

		const toolKeys = [...memory.store.keys()].filter((key) =>
			key.startsWith("responses:tools:project_1:"),
		);
		expect(toolKeys).toHaveLength(1);
		const stored = await getStoredResponse("resp_2", "project_1");
		expect(stored!.response).toEqual({
			id: "resp_2",
			object: "response",
			previous_response_id: "resp_1",
			instructions: null,
			tools,
			temperature: 0.2,
			metadata: { run: "1" },
		});
	});

	it("returns input item ids in input order", async () => {
		await storeResponse(
			"resp_1",
			{
				id: "resp_1",
				input: [userMessage, outputMessage],
				output: [],
				model: "openai/gpt-5.5",
				status: "completed",
			},
			"project_1",
		);

		const stored = await getStoredResponse("resp_1", "project_1");
		expect(stored!.inputItemIds).toHaveLength(2);
		expect(stored!.inputItemIds![0]).toMatch(/^h_[0-9a-f]{32}$/);
		expect(stored!.inputItemIds![1]).toBe("msg_1");
	});
});

describe("deleteStoredResponse", () => {
	it("deletes a stored response and leaves its items for later turns", async () => {
		await storeResponse(
			"resp_1",
			{
				id: "resp_1",
				input: [userMessage],
				output: [outputMessage],
				model: "openai/gpt-5.5",
				status: "completed",
			},
			"project_1",
		);

		expect(await deleteStoredResponse("resp_1", "project_2")).toBe(false);
		expect(await deleteStoredResponse("resp_1", "project_1")).toBe(true);
		expect(await getStoredResponse("resp_1", "project_1")).toBeNull();
		expect(await deleteStoredResponse("resp_1", "project_1")).toBe(false);
		expect(await resolveStoredItem("msg_1", "project_1")).toEqual(
			outputMessage,
		);
	});

	it("keeps a deleted legacy response from coming back through the log fallback", async () => {
		const legacyRow = {
			responsesApiData: {
				input: [userMessage],
				output: [outputMessage],
				model: "openai/gpt-4o",
			},
		};
		dbSelectLimit.mockResolvedValue([legacyRow]);

		expect(await deleteStoredResponse("resp_legacy", "project_1")).toBe(true);
		expect(await getStoredResponse("resp_legacy", "project_1")).toBeNull();
	});

	it("returns false when there is nothing to delete", async () => {
		expect(await deleteStoredResponse("resp_missing", "project_1")).toBe(false);
	});
});

describe("resolveStoredItem", () => {
	it("resolves items directly from the item store", async () => {
		await storeResponse(
			"resp_1",
			{
				id: "resp_1",
				input: [],
				output: [outputMessage],
				model: "openai/gpt-5.5",
				status: "completed",
			},
			"project_1",
		);

		expect(await resolveStoredItem("msg_1", "project_1")).toEqual(
			outputMessage,
		);
		expect(await resolveStoredItem("msg_1", "project_2")).toBeNull();
	});
});

describe("getResponsesStorage", () => {
	it("returns the Redis driver by default and throws on unknown drivers", () => {
		setResponsesStorageForTesting(undefined);
		expect(getResponsesStorage()).toBeDefined();

		vi.stubEnv("RESPONSES_STORAGE_DRIVER", "gcs");
		try {
			expect(() => getResponsesStorage()).toThrow(
				"Unknown RESPONSES_STORAGE_DRIVER: gcs",
			);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

describe("RESPONSES_TTL_SECONDS", () => {
	it("is 30 days", () => {
		expect(RESPONSES_TTL_SECONDS).toBe(30 * 24 * 60 * 60);
	});
});
