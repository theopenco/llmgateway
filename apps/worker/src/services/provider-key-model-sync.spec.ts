import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import {
	getModelIdsByProvider,
	getModelIdsByProviderAndKind,
} from "@llmgateway/shared";

import { syncProviderKeyModels } from "./provider-key-model-sync.js";

import type { ProviderKeyModelProbeResult } from "@llmgateway/actions";
import type { ProviderKeyModelSyncMetadata } from "@llmgateway/db";

const originalHashSecret = process.env.GATEWAY_API_KEY_HASH_SECRET;
const bedrockModels = getModelIdsByProvider().get("aws-bedrock") ?? [];
const [allowedModel, workingModel] = bedrockModels;
const bedrockKinds = getModelIdsByProviderAndKind().get("aws-bedrock");
const rerankModels = bedrockKinds?.rerank ?? [];

async function createKey(
	values: {
		provider?: string;
		allowedModels?: string[] | null;
		modelSyncExcluded?: string[];
		modelSyncEnabled?: boolean;
		trafficScope?: "all" | "internal";
	} = {},
) {
	const id = `model-sync-key-${randomUUID()}`;
	await db.insert(tables.providerKey).values({
		id,
		provider: values.provider ?? "aws-bedrock",
		...encryptProviderKeyForStorage("managed-provider-key", id, null),
		managed: true,
		allowedModels:
			values.allowedModels === undefined
				? [allowedModel]
				: values.allowedModels,
		modelSyncExcluded: values.modelSyncExcluded,
		modelSyncEnabled: values.modelSyncEnabled,
		trafficScope: values.trafficScope,
	});
	return id;
}

async function allowedModelsOf(id: string) {
	const [row] = await db
		.select({ allowedModels: tables.providerKey.allowedModels })
		.from(tables.providerKey)
		.where(eq(tables.providerKey.id, id));
	return row?.allowedModels;
}

async function historyOf(id: string) {
	return await db
		.select()
		.from(tables.platformAuditLog)
		.where(eq(tables.platformAuditLog.resourceId, id));
}

// Only `workingModel` has become available on the account.
const probe = vi.fn(
	async ({
		modelId,
	}: {
		modelId: string;
	}): Promise<ProviderKeyModelProbeResult> =>
		modelId === workingModel
			? { model: modelId, inCatalog: true, valid: true }
			: {
					model: modelId,
					inCatalog: true,
					valid: false,
					statusCode: 404,
					error: "model not enabled",
				},
);

describe("syncProviderKeyModels", () => {
	beforeEach(async () => {
		process.env.GATEWAY_API_KEY_HASH_SECRET = "model-sync-test-secret";
		probe.mockClear();
		await db.delete(tables.platformAuditLog);
		await db
			.delete(tables.providerKey)
			.where(eq(tables.providerKey.managed, true));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await db.delete(tables.platformAuditLog);
		await db
			.delete(tables.providerKey)
			.where(eq(tables.providerKey.managed, true));
		if (originalHashSecret === undefined) {
			delete process.env.GATEWAY_API_KEY_HASH_SECRET;
		} else {
			process.env.GATEWAY_API_KEY_HASH_SECRET = originalHashSecret;
		}
	});

	it("enables newly working models and records the run", async () => {
		expect(bedrockModels.length).toBeGreaterThan(2);
		const id = await createKey();

		expect(await syncProviderKeyModels({ probe })).toBe(1);

		expect(await allowedModelsOf(id)).toEqual([allowedModel, workingModel]);
		// Already-allowed models are never re-tested, so they cannot be removed.
		expect(
			probe.mock.calls.some(([options]) => options.modelId === allowedModel),
		).toBe(false);

		const [entry] = await historyOf(id);
		expect(entry?.action).toBe("provider_key.models_synced");
		expect(entry?.userId).toBeNull();
		const metadata = entry?.metadata as
			ProviderKeyModelSyncMetadata | null | undefined;
		expect(metadata?.added).toEqual([workingModel]);
		expect(metadata?.probed).toBe(
			bedrockModels.length - 1 - rerankModels.length,
		);
		expect(metadata?.failed).toContainEqual({
			model: bedrockModels[2],
			statusCode: 404,
			error: "model not enabled",
		});
	});

	it("does not re-enable a model an admin removed", async () => {
		const id = await createKey({ modelSyncExcluded: [workingModel!] });

		await syncProviderKeyModels({ probe });

		expect(await allowedModelsOf(id)).toEqual([allowedModel]);
		expect(
			probe.mock.calls.some(([options]) => options.modelId === workingModel),
		).toBe(false);
	});

	it("skips a key with model sync turned off", async () => {
		const id = await createKey({ modelSyncEnabled: false });

		expect(await syncProviderKeyModels({ probe })).toBe(0);

		expect(await allowedModelsOf(id)).toEqual([allowedModel]);
		expect(probe).not.toHaveBeenCalled();
		expect(await historyOf(id)).toEqual([]);
	});

	it("skips an internal-only key", async () => {
		await createKey({ trafficScope: "internal" });

		expect(await syncProviderKeyModels({ probe })).toBe(0);
		expect(probe).not.toHaveBeenCalled();
	});

	it("counts models without a live probe as skipped", async () => {
		const id = await createKey();

		await syncProviderKeyModels({
			probe: async ({ modelId }) => ({
				model: modelId,
				inCatalog: true,
				valid: null,
			}),
		});

		const [entry] = await historyOf(id);
		expect(entry?.metadata).toMatchObject({
			probed: 0,
			skipped: bedrockModels.length - 1,
			added: [],
		});
		expect(await allowedModelsOf(id)).toEqual([allowedModel]);
	});

	// The two rerank cases run the real probe, so they also see its requests.
	it("never tests or enables a rerank model, though it would pass", async () => {
		expect(rerankModels.length).toBeGreaterThan(0);
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () =>
				Response.json({
					results: [
						{ index: 0, relevance_score: 0.1 },
						{ index: 1, relevance_score: 0.9 },
					],
				}),
			);
		const id = await createKey();

		expect(await syncProviderKeyModels()).toBe(1);

		const allowed = await allowedModelsOf(id);
		for (const model of rerankModels) {
			expect(allowed).not.toContain(model);
		}
		expect(
			fetchMock.mock.calls.filter(([url]) => String(url).includes("rerank")),
		).toEqual([]);
		// Every other model type still syncs.
		expect(allowed).toEqual(
			expect.arrayContaining([
				...(bedrockKinds?.text ?? []),
				...(bedrockKinds?.embedding ?? []),
			]),
		);
		const [entry] = await historyOf(id);
		expect(entry?.metadata).toMatchObject({
			skipped: rerankModels.length + (bedrockKinds?.video.length ?? 0),
			failed: [],
		});
	});

	it("keeps a rerank model allowed by hand, though it would fail", async () => {
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () =>
				Response.json({ message: "no access" }, { status: 403 }),
			);
		const byHand = [allowedModel!, ...rerankModels];
		const id = await createKey({ allowedModels: byHand });

		expect(await syncProviderKeyModels()).toBe(1);

		expect(await allowedModelsOf(id)).toEqual(byHand);
		expect(fetchMock).toHaveBeenCalled();
		expect(
			fetchMock.mock.calls.filter(([url]) => String(url).includes("rerank")),
		).toEqual([]);
	});

	it("passes the stop signal to probes and drops an aborted run", async () => {
		const id = await createKey();
		const controller = new AbortController();
		const signals: (AbortSignal | undefined)[] = [];

		const synced = await syncProviderKeyModels({
			signal: controller.signal,
			probe: async ({ modelId, abortSignal }) => {
				signals.push(abortSignal);
				controller.abort();
				return { model: modelId, inCatalog: true, valid: true };
			},
		});

		expect(synced).toBe(0);
		expect(signals.every((signal) => signal === controller.signal)).toBe(true);
		// Only the first batch started.
		expect(signals.length).toBeLessThanOrEqual(5);
		expect(await allowedModelsOf(id)).toEqual([allowedModel]);
		expect(await historyOf(id)).toHaveLength(0);
	});

	it("syncs a credential at most once a day", async () => {
		const id = await createKey();

		expect(await syncProviderKeyModels({ probe })).toBe(1);
		probe.mockClear();
		expect(await syncProviderKeyModels({ probe })).toBe(0);

		expect(probe).not.toHaveBeenCalled();
		expect(await historyOf(id)).toHaveLength(1);
	});

	it("skips unrestricted credentials and other providers", async () => {
		const unrestricted = await createKey({ allowedModels: null });
		const openaiModels = getModelIdsByProvider().get("openai") ?? [];
		const other = await createKey({
			provider: "openai",
			allowedModels: [openaiModels[0]!],
		});

		expect(await syncProviderKeyModels({ probe })).toBe(0);

		expect(probe).not.toHaveBeenCalled();
		expect(await allowedModelsOf(unrestricted)).toBeNull();
		expect(await allowedModelsOf(other)).toEqual([openaiModels[0]]);
	});

	it("does not restrict a credential whose restriction was cleared mid-run", async () => {
		const id = await createKey();

		await syncProviderKeyModels({
			probe,
			onProgress: async () => {
				await db
					.update(tables.providerKey)
					.set({ allowedModels: null })
					.where(eq(tables.providerKey.id, id));
			},
		});

		expect(await allowedModelsOf(id)).toBeNull();
		expect(await historyOf(id)).toHaveLength(0);
	});
});
