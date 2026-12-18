import { Decimal } from "decimal.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import * as retry from "@/chat/tools/retry-with-fallback.js";
import * as classifier from "@/chat/tools/run-tiered-content-filter.js";
import * as filters from "@/chat/tools/tiered-content-filter.js";
import * as logs from "@/lib/logs.js";
import { waitForPendingWork } from "@/lib/pending-work.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { storageRedisClient } from "@llmgateway/cache";
import { db, eq, settleScopedBudget, tables } from "@llmgateway/db";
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
		projectId?: string;
	} = {},
) {
	const names = options.tagOnly ? [] : [primary, backup];
	await db.insert(tables.apiKey).values({
		id,
		...hashApiKeyForStorage(`test-${id}`),
		description: "Budget key",
		projectId: options.projectId ?? "project-id",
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

	test("exhausts one tag across projects without client metadata or a second provider call", async () => {
		await db.insert(tables.project).values({
			id: "second",
			organizationId,
			name: "Second",
			mode: "credits",
		});
		await key("one");
		await key("two", { projectId: "second" });
		await db
			.update(tables.scopedBudget)
			.set({ usageLimit: tinyLimit })
			.where(eq(tables.scopedBudget.id, "team"));
		expect((await chat("one")).status).toBe(200);
		const spent = await budget("team");
		expect(new Decimal(spent.usage).gte(tinyLimit)).toBe(true);
		await denied(await chat("two"), 401, "tag_budget_exceeded");
		expect(await budget("team")).toEqual(spent);
		expect(await budget("two-primary")).toMatchObject({
			usage: "0",
			reservationId: null,
		});
		expect(upstream).toEqual([primary]);
	});

	function suspendFilter() {
		let finishFilter!: (value: null) => void;
		const pending = new Promise<null>((resolve) => {
			finishFilter = resolve;
		});
		vi.spyOn(filters, "resolveTieredContentFilterPlan").mockResolvedValueOnce({
			provider: "openai",
			tier: 1,
			overridden: false,
			level: "strict",
			enforce: false,
			classifier: "jev",
			shadowClassifiers: [],
			internalScope: "full",
			openaiScope: "latest_turn",
			moderateImages: false,
			blockGroups: null,
			csamScoreThreshold: 0.01,
			preserveFlaggedPayloads: false,
			preserveFlaggedGroups: [],
			preserveFlaggedImages: false,
			preserveImagesMinorsThreshold: 0.9,
		});
		vi.spyOn(classifier, "startTieredContentFilter").mockResolvedValueOnce({
			outcome: null,
			pending,
		});
		return () => finishFilter(null);
	}

	test("retries before a shadow verdict and publishes the retry before settlement", async () => {
		await key("one");
		const resume = suspendFilter();
		let releaseRetry!: () => void;
		const blocked = new Promise<void>((resolve) => {
			releaseRetry = resolve;
		});
		const insert = logs.insertLog;
		const publish = vi
			.spyOn(logs, "insertLog")
			.mockImplementationOnce(async (...args) => {
				await blocked;
				return await insert(...args);
			});
		vi.spyOn(retry, "shouldRetryRequest").mockReturnValue(false);
		vi.spyOn(retry, "shouldRetrySameKey").mockReturnValueOnce(true);
		vi.mocked(globalThis.fetch).mockResolvedValueOnce(
			Response.json({ error: { message: "Unavailable" } }, { status: 503 }),
		);
		const completed = vi.fn();
		const response = Promise.resolve(chat("one")).then((res) => {
			completed(res.status);
			return res;
		});
		try {
			await vi.waitFor(() => expect(completed).toHaveBeenCalledWith(200), {
				timeout: 5000,
			});
			expect(upstream).toEqual([primary]);
			expect(publish).not.toHaveBeenCalled();
			resume();
			await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
			expect((await budget("team")).reservationId).toBeTruthy();
		} finally {
			resume();
			releaseRetry();
			expect((await response).status).toBe(200);
			await waitForPendingWork(5000);
		}
		expect(publish).toHaveBeenCalledTimes(2);
		const [[attempt], [terminal, options]] = publish.mock.calls;
		expect(attempt.retried).toBe(true);
		expect(attempt.retriedByLogId).toBe(terminal.id);
		expect((await budget("team")).usage).toBe(options?.scopedBudget?.amount);
	});

	test.each([false, true])(
		"settles only after deferred log publication (failure: %s)",
		async (fail) => {
			await key("one");
			await key("two");
			const finishFilter = suspendFilter();
			const publish = vi.spyOn(logs, "insertLog");
			if (fail) {
				publish.mockRejectedValueOnce(new Error("Queue unavailable"));
			}
			const response = await chat("one");
			const held = await budget("team");
			finishFilter();
			expect(await waitForPendingWork(5000)).toBe(0);
			expect(response.status).toBe(200);
			expect(held.reservationId).toBeTruthy();
			expect(held.usage).toBe("0");
			const settlement = publish.mock.calls[0]?.[1]?.scopedBudget;
			expect(settlement?.ids.sort()).toEqual(["one-primary", "team"]);
			expect(new Decimal(settlement?.amount ?? 0).gt(0)).toBe(true);
			for (const id of ["one-primary", "team"]) {
				expect(await budget(id)).toMatchObject({
					usage: fail ? "0" : settlement?.amount,
					reservationId: fail ? held.reservationId : null,
				});
			}
			if (fail) {
				await denied(await chat("two"), 429, "scoped_budget_busy");
				expect(upstream).toHaveLength(1);
			}
		},
	);

	test("reclaims only expired windows and fences the old log against new spend", async () => {
		await key("one");
		await key("two");
		const lost = {
			reservationId: "lost",
			reservedAt: new Date(0),
			periodStartedAt: new Date(0),
		};
		await db
			.update(tables.scopedBudget)
			.set({ ...lost, period: "day" })
			.where(eq(tables.scopedBudget.id, "team"));
		await db
			.update(tables.scopedBudget)
			.set({ ...lost, periodStartedAt: new Date(), reservedAt: new Date() })
			.where(eq(tables.scopedBudget.id, "one-primary"));
		await denied(await chat("one"), 429, "scoped_budget_busy");
		expect((await chat("two")).status).toBe(200);
		const team = await budget("team");
		expect(team.reservationId).toBeNull();
		expect(new Decimal(team.usage).gt(0)).toBe(true);
		await settleScopedBudget(organizationId, "lost", {
			ids: ["one-primary", "team"],
			amount: "0.2",
		});
		expect(await budget("team")).toEqual(team);
		expect(await budget("one-primary")).toMatchObject({
			usage: "0.2",
			reservationId: null,
		});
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
		await settleScopedBudget(organizationId, log.id, {
			ids: ["one-primary", "team"],
			amount: cost.toFixed(),
		});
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

	test.each([false, true])(
		"keeps the primary in metadata and does not charge cached backup replays (cache-only search: %s)",
		async (cachedSearch) => {
			await key("one", { modelLimit: "0", withBackup: true });
			await db
				.update(tables.project)
				.set({ cachingEnabled: true, cacheDurationSeconds: 120 })
				.where(eq(tables.project.id, "project-id"));
			const headers = { ...optIn, "x-no-cache": "false" };
			const lookup = vi.spyOn(storageRedisClient, "get");
			const extra = {
				messages: [{ role: "user", content: crypto.randomUUID() }],
				...(cachedSearch
					? { tools: [{ type: "web_search", external_web_access: false }] }
					: {}),
			};
			const first = await chat("one", primary, headers, extra);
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
			const second = await chat("one", primary, headers, extra);
			await storageRedisClient.del(cacheKey);
			expect(second.status).toBe(200);
			expect((await budget("one-backup")).usage).toBe(usage);
			expect((await budget("team")).usage).toBe(usage);
			expect(upstream).toHaveLength(1);
			const direct = await chat("one", backup, headers, extra);
			expect((await direct.json()).metadata.requested_model).toBe(backup);
			expect(upstream).toHaveLength(2);
		},
	);

	test.each([false, true])(
		"settles when no fallback candidate remains (stream: %s)",
		async (stream) => {
			await key("one");
			await key("two");
			vi.spyOn(retry, "shouldRetryRequest").mockReturnValueOnce(true);
			vi.spyOn(retry, "selectNextProvider").mockReturnValue(null);
			vi.mocked(globalThis.fetch).mockResolvedValueOnce(
				Response.json({ error: { message: "Unavailable" } }, { status: 503 }),
			);
			const response = await chat("one", primary, {}, { stream });
			expect(await response.text()).toContain("all_providers_failed");
			expect((await chat("two")).status).toBe(200);
			const rows = (await waitForLogs(3)).filter(
				(row) => row.apiKeyId === "one",
			);
			expect(rows).toHaveLength(2);
			const terminal = rows.find((row) => !row.retried);
			expect(terminal?.id).toBe(
				rows.find((row) => row.retried)?.retriedByLogId,
			);
			expect(terminal?.finishReason).toBe("upstream_error");
		},
	);

	test("settles a typed document rejection before admitting another key", async () => {
		await key("one", { tagOnly: true });
		await key("two");
		await db.insert(tables.providerKey).values({
			id: "local-google",
			...encryptProviderKeyForStorage(
				"test-google",
				"local-google",
				organizationId,
			),
			provider: "google-ai-studio",
			organizationId,
			baseUrl: harness.mockServerUrl,
		});
		vi.mocked(globalThis.fetch).mockResolvedValueOnce(
			Response.json(
				{ error: { message: "Unsupported MIME type: application/pdf" } },
				{ status: 400 },
			),
		);
		const response = await chat(
			"one",
			"google-ai-studio/gemini-3.8-flash",
			{ "x-no-fallback": "true" },
			{
				messages: [
					{
						role: "user",
						content: [
							{
								type: "file",
								file: {
									filename: "report.pdf",
									file_data: "data:application/pdf;base64,JVBERi0xLjQK",
								},
							},
							{ type: "text", text: "Read this" },
						],
					},
				],
			},
		);
		expect(response.status).toBe(400);
		expect(await response.text()).toContain("application/pdf");
		expect((await chat("two")).status).toBe(200);
		const rows = (await waitForLogs(2)).filter((row) => row.apiKeyId === "one");
		expect(rows).toHaveLength(1);
		expect(rows[0].finishReason).toBe("client_error");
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
		const rejections = (await waitForLogs(3)).filter(
			(row) => row.errorDetails?.cause === "scoped_budget_unavailable",
		);
		expect(rejections).toHaveLength(1);
		expect(rejections[0]).toMatchObject({
			apiKeyId: "one",
			errorDetails: { statusCode: 503 },
		});
		expect(upstream).toHaveLength(0);
	});
});
