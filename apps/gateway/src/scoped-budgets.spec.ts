import { Decimal } from "decimal.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { settleScopedBudget } from "@/lib/scoped-budgets.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { storageRedisClient } from "@llmgateway/cache";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

const primary = "gpt-4o";
const backup = "gpt-4o-mini";
const organizationId = "org-id";
const tag = "support";
const optIn = { "x-budget-backup": backup };
const tinyLimit = "0.000000000001";

function chat(
	id: string,
	model = primary,
	headers: Record<string, string> = {},
	extra = {},
) {
	return app.request("/v1/chat/completions", {
		method: "POST",
		headers: {
			Authorization: `Bearer test-${id}`,
			"Content-Type": "application/json",
			"x-no-cache": "true",
			"x-request-id": "same-client-id",
			...headers,
		},
		body: JSON.stringify({
			model,
			messages: [{ role: "user", content: "Hello" }],
			...extra,
		}),
	});
}

async function key(
	id: string,
	options: {
		usageLimit?: string;
		modelLimit?: string;
		withBackup?: boolean;
		plain?: boolean;
		tagOnly?: boolean;
	} = {},
) {
	const names = options.tagOnly ? [] : [primary, backup];
	await db.insert(tables.apiKey).values({
		id,
		...hashApiKeyForStorage(`test-${id}`),
		description: "Budget key",
		projectId: "project-id",
		createdBy: "user-id",
		usageLimit: options.usageLimit,
		budgetScopes: options.plain ? null : { tag, models: names },
	});
	if (!options.plain && !options.tagOnly) {
		await db.insert(tables.scopedBudget).values([
			{
				id: `${id}-primary`,
				organizationId,
				apiKeyId: id,
				name: primary,
				usageLimit: options.modelLimit ?? "1",
				period: "hour",
				backupModel: options.withBackup ? backup : null,
			},
			{
				id: `${id}-backup`,
				organizationId,
				apiKeyId: id,
				name: backup,
				usageLimit: "1",
			},
		]);
	}
}

async function budget(id: string) {
	const row = await db.query.scopedBudget.findFirst({
		where: { id: { eq: id } },
	});
	if (!row) {
		throw new Error("Missing budget");
	}
	return row;
}

async function denied(response: Response, status: number, code: string) {
	const body = await response.json();
	expect(response.status).toBe(status);
	expect(body.error.code).toBe(code);
}

describe("scoped API key budgets", () => {
	const harness = createGatewayApiTestHarness();
	let upstream: string[];

	beforeEach(async () => {
		upstream = [];
		const original = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = new Request(input, init);
			if (
				new URL(request.url).origin !== new URL(harness.mockServerUrl).origin
			) {
				throw new Error("Unexpected non-local upstream");
			}
			upstream.push((await request.clone().json()).model);
			return await original(request);
		});
		await db.insert(tables.providerKey).values({
			id: "local",
			...encryptProviderKeyForStorage("test-local", "local", organizationId),
			provider: "openai",
			organizationId,
			baseUrl: harness.mockServerUrl,
		});
		await db
			.insert(tables.scopedBudget)
			.values({ id: "team", organizationId, name: tag, usageLimit: "1" });
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("shares the tag across keys without metadata, ignores spoofed tags and settles only once", async () => {
		await key("one");
		await key("two");
		await db.insert(tables.organization).values({
			id: "other",
			name: "Other",
			billingEmail: "other@example.com",
		});
		await db.insert(tables.scopedBudget).values({
			id: "other-tag",
			organizationId: "other",
			name: tag,
			usageLimit: "0",
		});
		const res = await chat("one", `openai/${primary}`);
		expect(res.status).toBe(200);
		const cost = new Decimal((await budget("team")).usage);
		expect(cost.gt(0)).toBe(true);
		expect(cost.eq((await budget("one-primary")).usage)).toBe(true);
		expect((await budget("two-primary")).usage).toBe("0");
		const [log] = await waitForLogs();
		expect(cost.toNumber()).toBeCloseTo(Number(log.cost), 9);
		await settleScopedBudget(
			organizationId,
			["one-primary", "team"],
			log.id,
			cost,
		);
		expect(cost.eq((await budget("team")).usage)).toBe(true);
		expect(
			(
				await chat(
					"two",
					primary,
					{ "x-tag": "other" },
					{ metadata: { tag: "other" } },
				)
			).status,
		).toBe(200);
		const combined = cost.plus((await budget("two-primary")).usage);
		expect(combined.eq((await budget("team")).usage)).toBe(true);
		expect((await budget("other-tag")).usage).toBe("0");
		await db
			.update(tables.scopedBudget)
			.set({ usageLimit: combined.toFixed() })
			.where(eq(tables.scopedBudget.id, "team"));
		await denied(await chat("one", primary, optIn), 401, "tag_budget_exceeded");
		await denied(
			await chat("two", backup, { "x-tag": "elsewhere" }),
			401,
			"tag_budget_exceeded",
		);
		expect(upstream).toHaveLength(2);
	});

	test("normalizes provider pins, isolates allowances and resets only the expired window", async () => {
		await key("one", { modelLimit: tinyLimit });
		await key("two");
		expect((await chat("one")).status).toBe(200);
		const first = await budget("one-primary");
		await denied(
			await chat("one", `openai/${primary}`),
			401,
			"model_budget_exceeded",
		);
		await denied(
			await chat("one", primary, optIn),
			401,
			"model_budget_exceeded",
		);
		expect((await chat("two")).status).toBe(200);
		await db
			.update(tables.scopedBudget)
			.set({ periodStartedAt: new Date(0) })
			.where(eq(tables.scopedBudget.id, first.id));
		expect((await chat("one")).status).toBe(200);
		const next = await budget(first.id);
		expect(next.periodStartedAt?.getTime()).toBeGreaterThan(0);
		expect(new Decimal(next.usage).eq(first.usage)).toBe(true);
		expect(new Decimal((await budget("team")).usage).gt(next.usage)).toBe(true);
	});

	test("requires an explicit approved backup and records the served model for a stream", async () => {
		await key("one", { modelLimit: "0", withBackup: true });
		await denied(await chat("one"), 401, "model_budget_exceeded");
		await denied(
			await chat("one", primary, { "x-budget-backup": "different" }),
			401,
			"model_budget_exceeded",
		);
		await denied(
			await chat("one", primary, { ...optIn, "x-no-fallback": "true" }),
			401,
			"model_budget_exceeded",
		);
		await denied(
			await chat("one", `openai/${primary}`, optIn),
			401,
			"model_budget_exceeded",
		);
		const response = await chat("one", primary, optIn, { stream: true });
		expect(response.status).toBe(200);
		expect(await response.text()).toContain("[DONE]");
		expect(upstream).toEqual([backup]);
		const logs = await waitForLogs(5);
		expect(
			logs.some(
				(log) =>
					log.requestedModel === primary &&
					log.usedModel === `openai/${backup}`,
			),
		).toBe(true);
		expect((await budget("one-primary")).usage).toBe("0");
		const charged = new Decimal((await budget("one-backup")).usage);
		expect(charged.gt(0) && charged.eq((await budget("team")).usage)).toBe(
			true,
		);
		await db
			.update(tables.scopedBudget)
			.set({ usageLimit: "0" })
			.where(eq(tables.scopedBudget.id, "one-backup"));
		await denied(
			await chat("one", primary, optIn),
			401,
			"model_budget_exceeded",
		);
	});

	test("keeps the primary in metadata and does not charge cached backup replays", async () => {
		await key("one", { modelLimit: "0", withBackup: true });
		await db
			.update(tables.project)
			.set({ cachingEnabled: true, cacheDurationSeconds: 120 })
			.where(eq(tables.project.id, "project-id"));
		const headers = { ...optIn, "x-no-cache": "false" };
		const lookup = vi.spyOn(storageRedisClient, "get");
		const first = await chat("one", primary, headers);
		expect(first.status).toBe(200);
		const body = await first.json();
		expect(body.metadata).toMatchObject({
			requested_model: primary,
			used_model: backup,
		});
		const { usage } = await budget("one-backup");
		expect(new Decimal(usage).gt(0)).toBe(true);
		// setCache skips writes in test mode. Seed the real lookup key with the
		// actual first response and exercise the normal Redis read path.
		const cacheKey = lookup.mock.calls.find(([name]) =>
			String(name).startsWith("project-id:"),
		)?.[0];
		if (!cacheKey) {
			throw new Error("No project response-cache lookup");
		}
		await storageRedisClient.set(cacheKey, JSON.stringify(body), "EX", 120);
		const second = await chat("one", primary, headers);
		expect(second.status).toBe(200);
		expect((await budget("one-backup")).usage).toBe(usage);
		expect((await budget("team")).usage).toBe(usage);
		expect(upstream).toHaveLength(1);
	});

	test("releases both reservations for an unbilled provider rejection", async () => {
		await key("one");
		vi.mocked(globalThis.fetch).mockResolvedValueOnce(
			Response.json(
				{
					error: {
						message: "Invalid parameter",
						type: "invalid_request_error",
					},
				},
				{ status: 400 },
			),
		);
		expect(
			(await chat("one", `openai/${primary}`, { "x-no-fallback": "true" }))
				.status,
		).toBe(400);
		for (const id of ["one-primary", "team"]) {
			expect(await budget(id)).toMatchObject({
				usage: "0",
				reservationId: null,
			});
		}
		expect((await chat("one")).status).toBe(200);
	});

	test.each([primary, backup])(
		"never bypasses a denial on %s or a whole-key cap",
		async (deniedModel) => {
			await key("restricted", { modelLimit: "0", withBackup: true });
			await key("capped", {
				modelLimit: "0",
				withBackup: true,
				usageLimit: "0",
			});
			await db.insert(tables.apiKeyIamRule).values({
				apiKeyId: "restricted",
				ruleType: "deny_models",
				ruleValue: { models: [deniedModel] },
			});
			expect((await chat("restricted", primary, optIn)).status).toBe(403);
			await denied(
				await chat("capped", primary, optIn),
				401,
				"api_key_usage_limit_exceeded",
			);
			expect(upstream).toHaveLength(0);
			expect((await budget("team")).reservationId).toBeNull();
		},
	);

	test("serializes concurrent admissions across keys and leaves ordinary keys alone", async () => {
		await key("one", { tagOnly: true });
		await key("two", { tagOnly: true });
		await key("plain", { plain: true });
		await db
			.update(tables.scopedBudget)
			.set({ usageLimit: tinyLimit })
			.where(eq(tables.scopedBudget.id, "team"));
		const results = await Promise.all([chat("one"), chat("two")]);
		expect(results.filter((res) => res.ok)).toHaveLength(1);
		expect([401, 429]).toContain(results.find((res) => !res.ok)?.status);
		expect(upstream).toHaveLength(1);
		const usage = (await budget("team")).usage;
		expect((await chat("plain", primary, optIn)).status).toBe(200);
		expect((await budget("team")).usage).toBe(usage);
	});

	test("fails closed when a binding is missing or a request names an unlisted model", async () => {
		await key("one");
		await denied(await chat("one", "gpt-4.1"), 403, "model_not_budgeted");
		await denied(await chat("one", "auto"), 403, "scoped_budget_unsupported");
		await db
			.delete(tables.scopedBudget)
			.where(eq(tables.scopedBudget.id, "team"));
		await denied(await chat("one"), 503, "scoped_budget_unavailable");
		expect(upstream).toHaveLength(0);
	});
});
