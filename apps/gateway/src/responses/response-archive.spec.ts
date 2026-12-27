import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { StoredResponsesUnavailableError } from "@/lib/error-response.js";
import { waitForPendingWork } from "@/lib/pending-work.js";
import { MemoryResponsesStorage } from "@/test-utils/memory-responses-storage.js";

import { swrWrap } from "@llmgateway/cache";

import { ARCHIVED_HOT_TTL_SECONDS } from "./tools/response-archive.js";
import {
	claimBackgroundRunOutcome,
	deleteStoredResponse,
	getStoredResponse,
	resolveItemReferences,
	RESPONSES_TTL_SECONDS,
	storeItems,
	storeResponse,
	type StoredResponseData,
} from "./tools/response-state.js";
import { setResponsesStorageForTesting } from "./tools/response-storage.js";

const { gcs, setting, legalHold } = vi.hoisted(() => ({
	legalHold: vi.fn(),
	gcs: {
		objects: new Map<string, Buffer>(),
		writeGcsObject: vi.fn(),
		readGcsObject: vi.fn(),
		deleteGcsObject: vi.fn(),
	},
	setting: vi.fn(),
}));

vi.mock("@llmgateway/shared/gcs", () => gcs);
vi.mock("@/lib/cached-queries.js", () => ({
	getResponsesArchiveSetting: setting,
}));
vi.mock("@llmgateway/db", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	isProjectOnLegalHold: legalHold,
}));
vi.mock("@llmgateway/logger", () => ({
	logger: { warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@llmgateway/cache", () => ({
	setSwrSchemaVersion: vi.fn(),
	redisClient: {},
	storageRedisClient: {},
	swrWrap: vi.fn().mockResolvedValue([]),
}));

const PROJECT = "project_1";
const OBJECT = `responses/v1/${PROJECT}/resp_1`;
const BUNDLE_KEY = `responses:bundle:${PROJECT}:resp_1`;
const input = [{ role: "user", content: "hello" }];
const output = [
	{
		type: "message",
		id: "msg_1",
		role: "assistant",
		content: [{ type: "output_text", text: "hi there" }],
	},
];

function response(
	overrides: Partial<StoredResponseData> = {},
): StoredResponseData {
	return {
		id: "resp_1",
		input,
		output,
		instructions: "be nice",
		model: "openai/gpt-5.5",
		status: "completed",
		usage: { total_tokens: 10 },
		created_at: 1234,
		response: {
			id: "resp_1",
			tools: [{ type: "function", name: "f" }],
			instructions: "be nice",
		},
		...overrides,
	};
}

let memory: MemoryResponsesStorage;

beforeEach(() => {
	memory = new MemoryResponsesStorage();
	setResponsesStorageForTesting(memory);
	vi.stubEnv("RESPONSES_STORAGE_GCS_BUCKET", "bucket");
	setting.mockReset().mockResolvedValue("on");
	legalHold.mockReset().mockResolvedValue(false);
	gcs.objects.clear();
	gcs.writeGcsObject
		.mockReset()
		.mockImplementation(async (_bucket: string, path: string, data: Buffer) => {
			gcs.objects.set(path, data);
		});
	gcs.readGcsObject
		.mockReset()
		.mockImplementation(
			async (_bucket: string, path: string) => gcs.objects.get(path) ?? null,
		);
	gcs.deleteGcsObject
		.mockReset()
		.mockImplementation(async (_bucket: string, path: string) => {
			gcs.objects.delete(path);
		});
});

afterEach(async () => {
	await waitForPendingWork(1_000);
	vi.useRealTimers();
	vi.unstubAllEnvs();
	setResponsesStorageForTesting(undefined);
});

async function storeAndArchive(data = response()) {
	expect(await storeResponse(data.id, data, PROJECT)).toBe(true);
	expect(await waitForPendingWork(1_000)).toBe(0);
}

/** What Redis does an hour after the upload. */
function expireFromRedis() {
	memory.buffers.clear();
}

describe("responses archive", () => {
	it.each([
		["the setting is off", () => setting.mockResolvedValue("off")],
		["the setting was never used", () => setting.mockResolvedValue("never")],
		[
			"the setting cannot be read",
			() => setting.mockRejectedValue(new Error("down")),
		],
		[
			"no bucket is configured",
			() => vi.stubEnv("RESPONSES_STORAGE_GCS_BUCKET", ""),
		],
	])("keeps responses in Redis when %s", async (_name, arrange) => {
		arrange();
		await storeAndArchive();
		expect(gcs.writeGcsObject).not.toHaveBeenCalled();
		expect(memory.buffers.size).toBe(0);
		expect((await getStoredResponse("resp_1", PROJECT))?.output).toEqual(
			output,
		);
	});

	it("reads back the same response from Redis and from the bucket", async () => {
		setting.mockResolvedValue("off");
		await storeAndArchive();
		const record = await getStoredResponse("resp_1", PROJECT);
		memory.store.clear();

		setting.mockResolvedValue("on");
		await storeAndArchive();
		expect(await getStoredResponse("resp_1", PROJECT)).toEqual(record);
		expect(gcs.readGcsObject).not.toHaveBeenCalled();

		expireFromRedis();
		expect(await getStoredResponse("resp_1", PROJECT)).toEqual(record);
		expect(gcs.readGcsObject).toHaveBeenCalledTimes(1);
		// Back in Redis for the rest of the chain.
		await getStoredResponse("resp_1", PROJECT);
		expect(gcs.readGcsObject).toHaveBeenCalledTimes(1);
		expect(memory.bufferTtls.get(BUNDLE_KEY)).toBe(ARCHIVED_HOT_TTL_SECONDS);
	});

	it("shortens the Redis copy only after the upload, without waiting for it", async () => {
		let finish = () => {};
		gcs.writeGcsObject.mockImplementation(
			() => new Promise<void>((resolve) => (finish = resolve)),
		);
		expect(await storeResponse("resp_1", response(), PROJECT)).toBe(true);
		expect(memory.bufferTtls.get(BUNDLE_KEY)).toBe(RESPONSES_TTL_SECONDS);
		finish();
		await waitForPendingWork(1_000);
		expect(memory.bufferTtls.get(BUNDLE_KEY)).toBe(ARCHIVED_HOT_TTL_SECONDS);
	});

	it("keeps the response in Redis for the full retention when uploads fail", async () => {
		gcs.writeGcsObject.mockRejectedValue(new Error("down"));
		await storeAndArchive();
		expect(gcs.writeGcsObject).toHaveBeenCalledTimes(2);
		expect(memory.bufferTtls.get(BUNDLE_KEY)).toBe(RESPONSES_TTL_SECONDS);
		expect(await getStoredResponse("resp_1", PROJECT)).not.toBeNull();
	});

	it("answers an unreachable bucket with a retryable 503, not as missing", async () => {
		await storeAndArchive();
		expireFromRedis();
		gcs.readGcsObject.mockRejectedValue(new Error("down"));
		const read = getStoredResponse("resp_1", PROJECT);
		await expect(read).rejects.toBeInstanceOf(StoredResponsesUnavailableError);
		await expect(read).rejects.toMatchObject({
			status: 503,
			code: "storage_unavailable",
		});
		await expect(
			resolveItemReferences([{ type: "item_reference", id: "msg_1" }], PROJECT),
		).rejects.toBeInstanceOf(StoredResponsesUnavailableError);
	});

	it("still reads archived responses after the setting is turned off", async () => {
		await storeAndArchive();
		expireFromRedis();
		setting.mockResolvedValue("off");
		expect(await getStoredResponse("resp_1", PROJECT)).not.toBeNull();
	});

	it("scopes reads to the project and never looks up a malformed id", async () => {
		await storeAndArchive();
		expect(await getStoredResponse("resp_1", "project_2")).toBeNull();
		gcs.readGcsObject.mockClear();
		expect(
			await getStoredResponse(`../${PROJECT}/resp_1`, "project_2"),
		).toBeNull();
		expect(gcs.readGcsObject).not.toHaveBeenCalled();
	});

	it("reads a response past its retention as gone", async () => {
		await storeAndArchive();
		expireFromRedis();
		const retentionMs = (RESPONSES_TTL_SECONDS + 1) * 1000;
		vi.useFakeTimers({
			now: Date.now() + retentionMs,
			toFake: ["Date"],
		});
		expect(await getStoredResponse("resp_1", PROJECT)).toBeNull();
	});

	it("deletes the object and the Redis copy", async () => {
		await storeAndArchive();
		expect(await deleteStoredResponse("resp_1", PROJECT)).toBe(true);
		await waitForPendingWork(1_000);
		expect(gcs.objects.size).toBe(0);
		expect(memory.buffers.size).toBe(0);
		expect(await getStoredResponse("resp_1", PROJECT)).toBeNull();
		expect(
			await resolveItemReferences(
				[{ type: "item_reference", id: "msg_1" }],
				PROJECT,
				{ legacyFallback: false },
			),
		).toEqual([]);
	});

	it("confirms a deletion only once the object is gone", async () => {
		await storeAndArchive();
		expireFromRedis();
		gcs.readGcsObject.mockRejectedValue(new Error("down"));
		gcs.deleteGcsObject.mockRejectedValue(new Error("down"));
		await expect(
			deleteStoredResponse("resp_1", PROJECT),
		).rejects.toBeInstanceOf(StoredResponsesUnavailableError);
		// Hidden already, even though the bucket could not be read.
		expect(await getStoredResponse("resp_1", PROJECT)).toBeNull();

		// The retry removes the object, so losing Redis cannot bring it back.
		gcs.deleteGcsObject.mockImplementation(
			async (_bucket: string, path: string) => {
				gcs.objects.delete(path);
			},
		);
		expect(await deleteStoredResponse("resp_1", PROJECT)).toBe(false);
		expect(gcs.objects.size).toBe(0);
	});

	it("reads a legacy response while the bucket is unreachable", async () => {
		gcs.readGcsObject.mockRejectedValue(new Error("down"));
		vi.mocked(swrWrap).mockResolvedValueOnce([
			{ responsesApiData: { input, output, model: "openai/gpt-5.5" } },
		]);
		expect((await getStoredResponse("resp_1", PROJECT))?.output).toEqual(
			output,
		);
	});

	it("makes items resolvable again after Redis lost its index", async () => {
		await storeAndArchive();
		expireFromRedis();
		memory.store.clear();
		await getStoredResponse("resp_1", PROJECT);
		expect(
			await resolveItemReferences(
				[{ type: "item_reference", id: "msg_1" }],
				PROJECT,
			),
		).toEqual(output);
	});

	it("rebuilds the index before the Redis copy, for the time that is left", async () => {
		await storeAndArchive();
		expireFromRedis();
		memory.store.clear();
		const dayMs = 24 * 60 * 60 * 1000;
		const agedMs = 29 * dayMs;
		vi.useFakeTimers({ now: Date.now() + agedMs, toFake: ["Date"] });
		const index = vi
			.spyOn(memory, "setManyUnlessDifferent")
			.mockRejectedValueOnce(new Error("down"));
		expect(await getStoredResponse("resp_1", PROJECT)).not.toBeNull();
		// The index failed, so the next read must come here again.
		expect(memory.buffers.size).toBe(0);
		await getStoredResponse("resp_1", PROJECT);
		expect(memory.buffers.size).toBe(1);
		const [, ttlSeconds] = index.mock.calls.at(-1) as unknown as [
			unknown,
			number,
		];
		expect(ttlSeconds).toBeGreaterThan(0);
		expect(ttlSeconds).toBeLessThanOrEqual(dayMs / 1000);
	});

	it("stops a background run it can no longer read when deleting it", async () => {
		gcs.readGcsObject.mockRejectedValue(new Error("down"));
		expect(await deleteStoredResponse("resp_1", PROJECT)).toBe(true);
		// The run cannot claim its outcome any more, nor un-hide the response.
		expect(await claimBackgroundRunOutcome("resp_1", PROJECT, "run")).toBe(
			false,
		);
		await storeAndArchive(
			response({ response: { id: "resp_1", background: true } }),
		);
		expect(await getStoredResponse("resp_1", PROJECT)).toBeNull();
		expect(gcs.objects.size).toBe(0);
	});

	it("does not touch the bucket while the setting was never used", async () => {
		setting.mockResolvedValue("never");
		gcs.readGcsObject.mockRejectedValue(new Error("down"));
		gcs.deleteGcsObject.mockRejectedValue(new Error("down"));
		legalHold.mockRejectedValue(new Error("down"));
		expect(await getStoredResponse("resp_x", PROJECT)).toBeNull();
		expect(await deleteStoredResponse("resp_x", PROJECT)).toBe(false);
		await storeAndArchive();
		expect(await deleteStoredResponse("resp_1", PROJECT)).toBe(true);
		expect(gcs.readGcsObject).not.toHaveBeenCalled();
		expect(gcs.deleteGcsObject).not.toHaveBeenCalled();
	});

	it("handles a new bundle while the setting is still cached as never used", async () => {
		await storeAndArchive();
		setting.mockResolvedValue("never");
		expect(await getStoredResponse("resp_1", PROJECT)).not.toBeNull();
		expect(await deleteStoredResponse("resp_1", PROJECT)).toBe(true);
		expect(gcs.objects.size).toBe(0);
	});

	it("deletes a response that was never archived without the bucket", async () => {
		setting.mockResolvedValue("off");
		await storeAndArchive();
		gcs.deleteGcsObject.mockRejectedValue(new Error("down"));
		expect(await deleteStoredResponse("resp_1", PROJECT)).toBe(true);
		expect(gcs.deleteGcsObject).not.toHaveBeenCalled();
	});

	it("uses an item's own copy while the bucket is unreachable", async () => {
		await storeAndArchive();
		await storeItems(PROJECT, [{ item: output[0], generated: true }]);
		expireFromRedis();
		gcs.readGcsObject.mockRejectedValue(new Error("down"));
		expect(
			await resolveItemReferences(
				[{ type: "item_reference", id: "msg_1" }],
				PROJECT,
			),
		).toEqual(output);
	});

	it("leaves no Redis copy when a delete overtakes a read", async () => {
		await storeAndArchive();
		expireFromRedis();
		const object = gcs.objects.get(OBJECT)!;
		gcs.readGcsObject.mockImplementationOnce(async () => {
			await deleteStoredResponse("resp_1", PROJECT);
			return object;
		});
		expect(await getStoredResponse("resp_1", PROJECT)).toBeNull();
		expect(memory.buffers.size).toBe(0);
	});

	it("asks the bucket when the setting cannot be read", async () => {
		await storeAndArchive();
		expireFromRedis();
		setting.mockRejectedValue(new Error("down"));
		expect(await getStoredResponse("resp_1", PROJECT)).not.toBeNull();
	});

	it("tries a failed read once more, within the same deadline", async () => {
		await storeAndArchive();
		expireFromRedis();
		gcs.readGcsObject.mockRejectedValueOnce(new Error("blip"));
		expect(await getStoredResponse("resp_1", PROJECT)).not.toBeNull();
		const timeouts = gcs.readGcsObject.mock.calls.map(
			([, , options]) => (options as { timeoutMs: number }).timeoutMs,
		);
		expect(timeouts).toHaveLength(2);
		expect(timeouts[0]).toBeLessThan(5_000);
		expect(timeouts[1]).toBeLessThanOrEqual(5_000);
	});

	it.each(["readable", "unreadable"])(
		"only hides a %s response of an organization on legal hold",
		async (bucket) => {
			legalHold.mockResolvedValue(true);
			await storeAndArchive();
			if (bucket === "unreadable") {
				expireFromRedis();
				gcs.readGcsObject.mockRejectedValue(new Error("down"));
			}
			expect(await deleteStoredResponse("resp_1", PROJECT)).toBe(true);
			// Asked again, as a retry or a client would.
			expect(await deleteStoredResponse("resp_1", PROJECT)).toBe(false);
			expect(await getStoredResponse("resp_1", PROJECT)).toBeNull();
			expect(gcs.deleteGcsObject).not.toHaveBeenCalled();
			expect(gcs.objects.has(OBJECT)).toBe(true);
			expect(memory.buffers.has(BUNDLE_KEY)).toBe(bucket === "readable");
		},
	);

	it("keeps an upload that finishes after a delete on legal hold", async () => {
		legalHold.mockResolvedValue(true);
		await storeResponse("resp_1", response(), PROJECT);
		await deleteStoredResponse("resp_1", PROJECT);
		await waitForPendingWork(1_000);
		expect(gcs.objects.has(OBJECT)).toBe(true);
		expect(await getStoredResponse("resp_1", PROJECT)).toBeNull();
	});

	it("does not confirm a delete while the hold cannot be checked", async () => {
		await storeAndArchive();
		legalHold.mockRejectedValue(new Error("down"));
		await expect(
			deleteStoredResponse("resp_1", PROJECT),
		).rejects.toBeInstanceOf(StoredResponsesUnavailableError);
		expect(gcs.objects.has(OBJECT)).toBe(true);
	});

	it("removes an upload that finishes after the response was deleted", async () => {
		let finish = () => {};
		gcs.writeGcsObject.mockImplementation(
			(_bucket: string, path: string, data: Buffer) =>
				new Promise<void>((resolve) => {
					finish = () => {
						gcs.objects.set(path, data);
						resolve();
					};
				}),
		);
		await storeResponse("resp_1", response(), PROJECT);
		await deleteStoredResponse("resp_1", PROJECT);
		finish();
		await waitForPendingWork(1_000);
		expect(gcs.objects.has(OBJECT)).toBe(false);
	});

	it("resolves references to generated items only", async () => {
		const own = { type: "message", id: "msg_own", role: "user", content: "x" };
		await storeResponse(
			"resp_1",
			response({ output: [...output, own] }),
			PROJECT,
			{ isGeneratedOutput: (item) => item !== own },
		);
		await waitForPendingWork(1_000);
		expireFromRedis();
		expect(
			await resolveItemReferences(
				[
					{ type: "item_reference", id: "msg_own" },
					{ type: "item_reference", id: "msg_1" },
				],
				PROJECT,
				{ legacyFallback: false },
			),
		).toEqual(output);
	});

	it.each([true, false])(
		"keeps a repeated item id on the first response (archived first: %s)",
		async (archivedFirst) => {
			const other = { ...output[0]!, content: [] };
			setting.mockResolvedValue(archivedFirst ? "on" : "off");
			await storeAndArchive();
			setting.mockResolvedValue(archivedFirst ? "off" : "on");
			await storeAndArchive(response({ id: "resp_2", output: [other] }));
			expect(
				await resolveItemReferences(
					[{ type: "item_reference", id: "msg_1" }],
					PROJECT,
				),
			).toEqual(output);
			expect((await getStoredResponse("resp_2", PROJECT))?.output).toEqual([
				other,
			]);
		},
	);

	it("fails a reference it cannot look up instead of dropping it", async () => {
		await storeAndArchive();
		vi.spyOn(memory, "getMany").mockRejectedValue(new Error("down"));
		await expect(
			resolveItemReferences([{ type: "item_reference", id: "msg_1" }], PROJECT),
		).rejects.toBeInstanceOf(StoredResponsesUnavailableError);
	});

	describe("background responses", () => {
		const background = { id: "resp_1", background: true };
		const queued = () =>
			response({
				status: "queued",
				output: [],
				usage: undefined,
				created_at: Math.floor(Date.now() / 1000),
				response: background,
			});

		it("uploads the outcome, not the queued response", async () => {
			await storeAndArchive(queued());
			expect(gcs.writeGcsObject).not.toHaveBeenCalled();
			expect((await getStoredResponse("resp_1", PROJECT))?.status).toBe(
				"queued",
			);
			await claimBackgroundRunOutcome("resp_1", PROJECT, "run");
			await storeAndArchive(response({ response: background }));
			expireFromRedis();
			expect((await getStoredResponse("resp_1", PROJECT))?.status).toBe(
				"completed",
			);
		});

		it("finishes a response queued before the archive was turned on", async () => {
			setting.mockResolvedValue("off");
			await storeAndArchive(queued());
			setting.mockResolvedValue("on");
			await storeAndArchive(response({ response: background }));
			expireFromRedis();
			expect((await getStoredResponse("resp_1", PROJECT))?.status).toBe(
				"completed",
			);
		});

		it("finishes a response queued before the archive was turned off", async () => {
			await storeAndArchive(queued());
			setting.mockResolvedValue("off");
			await storeAndArchive(response({ response: background }));
			expect((await getStoredResponse("resp_1", PROJECT))?.status).toBe(
				"completed",
			);
		});
	});
});
