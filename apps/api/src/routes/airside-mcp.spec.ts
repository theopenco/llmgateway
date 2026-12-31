import { createHash, randomUUID } from "node:crypto";

import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
	SUPPORTED_PROTOCOL_VERSIONS,
	CallToolResultSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	expect,
	it,
	vi,
} from "vitest";
import { z } from "zod";

import { redisClient } from "@/auth/config.js";
import { app } from "@/index.js";
import { airsideMcpApi } from "@/lib/airside-mcp-contract.js";
import { refusalMessage } from "@/lib/airside-mcp-tools.js";
import { AIRSIDE_MCP_PATH } from "@/routes/airside-mcp.js";
import { v1Airside } from "@/routes/v1-airside.js";
import {
	secretsOf,
	seedAirsideCompany,
	seedAirsideKey,
	setAutoApprove,
	type SeededCompany,
} from "@/testing-airside.js";
import { createTestUser, deleteAll } from "@/testing.js";
import * as discordUtils from "@/utils/discord.js";

import { db, eq, sql, tables } from "@llmgateway/db";
import { getClientIpHeaderName } from "@llmgateway/shared/client-ip";

import type { ServerType } from "@hono/node-server";

let own: SeededCompany;
let other: SeededCompany;
const clients: Client[] = [];
const prices = { inputPerMillion: "0.4", outputPerMillion: "1.2" };
let endpoint: URL;
let listener: ServerType;
beforeAll(async () => {
	await new Promise<void>((resolve) => {
		listener = serve(
			{ fetch: app.fetch, hostname: "127.0.0.1", port: 0 },
			({ port }) => {
				endpoint = new URL(AIRSIDE_MCP_PATH, `http://127.0.0.1:${port}`);
				resolve();
			},
		);
	});
});
afterAll(async () => {
	await new Promise<void>((resolve, reject) => {
		listener.close((error) => (error ? reject(error) : resolve()));
		if ("closeAllConnections" in listener) {
			listener.closeAllConnections();
		}
	});
});

async function connect(token: string) {
	const client = new Client({ name: "airside-test", version: "1" });
	clients.push(client);
	await client.connect(
		new StreamableHTTPClientTransport(endpoint, {
			requestInit: { headers: { Authorization: `Bearer ${token}` } },
		}),
	);
	return client;
}

beforeEach(async () => {
	vi.spyOn(discordUtils, "notifyAirsideFiling").mockResolvedValue(undefined);
	await createTestUser();
	await db.insert(tables.user).values({
		id: "mcp-other-owner",
		name: "Other Owner",
		email: "mcp-other@example.test",
		emailVerified: true,
	});
	own = await seedAirsideCompany({
		ownerId: "test-user-id",
		providerId: "mistral",
	});
	other = await seedAirsideCompany({
		ownerId: "mcp-other-owner",
		providerId: "groq",
	});
});

afterEach(async () => {
	await Promise.all(clients.splice(0).map((client) => client.close()));
	vi.restoreAllMocks();
	await deleteAll();
});

const writes = [
	"airside_preflight",
	"airside_submit_model",
	"airside_change_metadata",
	"airside_set_paused",
	"airside_file_prices",
	"airside_file_landing_fee",
	"airside_delist",
	"airside_request_relist",
];

async function call(
	client: Client,
	name: string,
	args: Record<string, unknown> = {},
) {
	return await client.callTool({ name, arguments: args }, CallToolResultSchema);
}

it("negotiates the gateway SDK versions and rejects unsupported headers, origins and batches", async () => {
	const { token } = await seedAirsideKey(own, "read");
	const initialize = (protocolVersion: string) => ({
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: {
			protocolVersion,
			capabilities: {},
			clientInfo: { name: "test", version: "1" },
		},
	});
	function post(message: unknown, headers?: Record<string, string>) {
		return app.request(endpoint, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/json, text/event-stream",
				"Content-Type": "application/json",
				...headers,
			},
			body: JSON.stringify(message),
		});
	}
	for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
		const response = await post(initialize(version));
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			result: { protocolVersion: version },
		});
		expect(response.headers.has("mcp-session-id")).toBe(false);
	}
	expect(
		(
			await post(initialize("unsupported"), {
				"MCP-Protocol-Version": "unsupported",
			})
		).status,
	).toBe(400);
	expect(
		(
			await post(initialize("2025-11-25"), {
				Origin: "https://unexpected.example.test",
			})
		).status,
	).toBe(403);
	expect((await post([initialize("2025-11-25")])).status).toBe(400);
});

it("advertises only allowed tools and marks writes and destructive actions", async () => {
	const read = await connect((await seedAirsideKey(own, "read")).token);
	const write = await connect((await seedAirsideKey(own, "read_write")).token);
	expect(read.getServerVersion()?.name).toBe("airside");
	const readTools = (await read.listTools()).tools;
	expect(readTools).toHaveLength(10);
	const writeTools = (await write.listTools()).tools;
	expect(readTools.map(({ name }) => name).sort()).toEqual(
		writeTools
			.filter((tool) => tool.annotations?.readOnlyHint)
			.map(({ name }) => name)
			.sort(),
	);
	expect(
		writeTools
			.filter((tool) => !tool.annotations?.readOnlyHint)
			.map(({ name }) => name)
			.sort(),
	).toEqual([...writes].sort());
	for (const tool of readTools) {
		expect(tool.annotations).toMatchObject({
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
		});
	}
	expect(
		writeTools.find(({ name }) => name === "airside_delist")?.annotations
			?.destructiveHint,
	).toBe(true);
	for (const name of writes) {
		expect(await call(read, name)).toMatchObject({ isError: true });
	}
});

it("refuses expired keys and rechecks revocation after initialization", async () => {
	const expired = await seedAirsideKey(
		own,
		"read",
		new Date(Date.now() - 1000),
	);
	await expect(connect(expired.token)).rejects.toThrow();
	const key = await seedAirsideKey(own, "read");
	const client = await connect(key.token);
	await db
		.update(tables.providerCompanyApiKey)
		.set({ revokedAt: new Date() })
		.where(eq(tables.providerCompanyApiKey.id, key.id));
	await expect(client.listTools()).rejects.toThrow();
	await expect(connect(key.token)).rejects.toThrow();
});

it("shows only the company's upload metadata in approval history", async () => {
	for (const company of [own, other]) {
		await db.insert(tables.providerApprovalHistory).values({
			providerCompanyId: company.id,
			providerId: company.providerId,
			subjectId: randomUUID(),
			type: "audit_report",
			status: "uploaded",
			requestedAt: new Date(),
			requestedBy: company.ownerId,
			newValue: { reportType: "soc2_type2" },
		});
	}
	const client = await connect((await seedAirsideKey(own, "read")).token);
	const tool = "airside_approval_history";
	expect(
		JSON.stringify((await call(client, tool)).structuredContent),
	).not.toContain('"uploaded"');
	expect(
		JSON.stringify(
			(await call(client, tool, { auditHistory: "true" })).structuredContent,
		),
	).toContain('"uploaded"');
	const answer = await call(client, tool, {
		type: "audit_report",
		status: "uploaded",
	});
	expect(answer.structuredContent).toMatchObject({
		untrustedData: {
			approvals: [
				{
					type: "audit_report",
					status: "uploaded",
					providerId: own.providerId,
					requestedAt: expect.any(String),
					requestedBy: { untrusted: true, value: expect.any(String) },
					newValue: {
						untrusted: true,
						source: "approval_record",
						value: { reportType: "soc2_type2" },
					},
				},
			],
		},
	});
});

it("keeps every tool scoped to the key's company", async () => {
	const key = await seedAirsideKey(own, "read_write");
	const client = await connect(key.token);
	const provider = await call(client, "airside_providers", {
		providerId: own.providerId,
	});
	expect(provider).toMatchObject({
		structuredContent: { untrustedData: { provider: { id: own.providerId } } },
	});
	expect(JSON.stringify(provider)).not.toContain("baseUrl");
	const { listingId, providerId } = other;
	const idempotencyKey = randomUUID();
	const missing = (...args: Record<string, unknown>[]) =>
		args.map((args) => ({ args, missing: true }));
	const ownOnly = (args = {}) => ({ args, missing: false });
	const listing = { listingId, idempotencyKey };
	const target = { providerId, modelId: "unlisted", pricing: prices };
	const statement = { statementId: other.payoutId };
	const scopes: Record<string, ReturnType<typeof missing>> = {
		airside_account: [ownOnly()],
		airside_providers: [ownOnly(), ...missing({ providerId })],
		airside_list_models: [ownOnly({ providerId })],
		airside_get_model: missing(
			{ listingId },
			{ preflightId: other.preflightId },
			{ listingId, preflights: true },
		),
		airside_filings: [
			ownOnly({ listingId }),
			...missing({ filingId: other.liveFilingId }),
		],
		airside_approval_history: [ownOnly({ type: "prices", limit: 1 })],
		airside_landing_fees: [ownOnly()],
		airside_stats: missing({ providerId }),
		airside_incidents: missing({ providerId }, { providerId, view: "errors" }),
		airside_payouts: [
			ownOnly(),
			...missing(statement, { ...statement, report: true }),
		],
		airside_preflight: missing(listing, { newModel: target, idempotencyKey }),
		airside_submit_model: missing({
			model: { ...target, preflightId: other.preflightId, family: "demo" },
			idempotencyKey,
		}),
		airside_change_metadata: missing(
			{ listingId, maxChatInputImages: null },
			{ ...listing, changes: { description: "Not permitted" } },
		),
		airside_set_paused: missing(
			{ ...listing, paused: true },
			{ ...listing, paused: false },
		),
		airside_file_prices: missing({ ...listing, pricing: prices }),
		airside_file_landing_fee: missing({
			providerId,
			landingFee: 0.25,
			trafficDiscount: 0,
			idempotencyKey,
		}),
		airside_delist: missing({ listingId, region: "eu" }, { listingId }),
		airside_request_relist: missing({ listingId, withdraw: true }, listing),
	};
	for (const { name } of (await client.listTools()).tools) {
		expect(scopes[name], name).toBeDefined();
		for (const { args, missing } of scopes[name]) {
			const result = await call(client, name, args);
			if (missing) {
				expect(result, name).toMatchObject({
					isError: true,
					structuredContent: { status: 404, code: "not_found" },
				});
			} else {
				expect(result.isError, name).not.toBe(true);
				const serialized = JSON.stringify(result);
				for (const privateValue of [
					key.token,
					...secretsOf(own),
					...secretsOf(other),
					other.providerId,
					other.listingId,
					other.liveFilingId,
					other.payoutId,
					other.preflightId,
				]) {
					expect(serialized.includes(privateValue), name).toBe(false);
				}
			}
		}
	}
});

it("paginates listings and labels descriptions", async () => {
	const client = await connect((await seedAirsideKey(own, "read")).token);
	const marker = "Untrusted description shown verbatim as data";
	await db
		.update(tables.providerDraftModel)
		.set({ description: marker })
		.where(eq(tables.providerDraftModel.id, own.listingId));
	const schema = z.object({
		untrustedData: z.object({
			models: z.array(z.object({ id: z.string() })).length(1),
			pagination: z.object({
				hasMore: z.boolean(),
				limit: z.literal(1),
				nextCursor: z.string().nullable(),
			}),
		}),
	});
	const page = async (cursor?: string) =>
		schema.parse(
			(await call(client, "airside_list_models", { limit: 1, cursor }))
				.structuredContent,
		).untrustedData;
	const first = await page();
	expect(first.pagination).toMatchObject({
		hasMore: true,
		nextCursor: expect.any(String),
	});
	const second = await page(first.pagination.nextCursor ?? undefined);
	expect(second.pagination.hasMore).toBe(false);
	expect(
		new Set([...first.models, ...second.models].map(({ id }) => id)),
	).toEqual(new Set([own.listingId, own.draftId]));
	const { structuredContent } = await call(client, "airside_get_model", {
		listingId: own.listingId,
	});
	expect(structuredContent).toMatchObject({
		untrustedData: {
			model: {
				description: { untrusted: true, source: "carrier", value: marker },
			},
		},
	});
});

it("warns before filing a millionfold change; confirmed retries reuse the logged write", async () => {
	const key = await seedAirsideKey(own, "read_write");
	const client = await connect(key.token);
	const args = {
		listingId: own.listingId,
		pricing: { inputPerMillion: "400000", outputPerMillion: "1200000" },
		idempotencyKey: randomUUID(),
	};
	const confirmation = await confirmationFrom(
		client,
		"airside_file_prices",
		args,
		{
			code: "price_confirmation_required",
			tokenPriceUnit: "USD per million tokens",
		},
	);
	expect(await db.query.providerCompanyApiWrite.findFirst()).toBeUndefined();
	expect(
		await call(client, "airside_file_prices", {
			...args,
			pricing: { ...args.pricing, inputPerMillion: "500000" },
			confirmation,
		}),
	).toMatchObject({ isError: true });
	const filed = await call(client, "airside_file_prices", {
		...args,
		confirmation,
	});
	expect(filed.structuredContent).toMatchObject({
		filingStatus: "pending",
		statusReason: "review_required",
		untrustedData: { filing: { pricing: args.pricing } },
	});
	expect(filed.structuredContent).not.toHaveProperty("livePricing");
	expect(await db.query.providerCompanyApiWrite.findFirst()).toMatchObject({
		apiKeyId: key.id,
		resourceId: own.listingId,
		statusCode: 201,
	});
	const retried = await call(client, "airside_file_prices", {
		...args,
		confirmation,
	});
	expect(retried.structuredContent).toMatchObject({
		idempotencyReplayed: true,
	});
	expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(1);
});

it("confirms automatic API approval without permitting a read key to file", async () => {
	await setAutoApprove(own);
	const write = await connect((await seedAirsideKey(own)).token);
	const read = await connect((await seedAirsideKey(own, "read")).token);
	const args = priceArgs();
	const confirmation = await confirmationFrom(
		write,
		"airside_file_prices",
		args,
		{ autoApprovesApiPrices: true, code: "confirmation_required" },
	);
	expect(
		await call(read, "airside_file_prices", { ...args, confirmation }),
	).toMatchObject({
		isError: true,
		structuredContent: { code: "tool_not_available" },
	});
	expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(0);
	expect(
		(await call(write, "airside_file_prices", { ...args, confirmation }))
			.structuredContent,
	).toMatchObject({
		filingStatus: "approved",
		statusReason: "automatic_approval",
		livePricing: prices,
	});
});

const priceArgs = (pricing = prices) => ({
	listingId: own.listingId,
	pricing,
	idempotencyKey: randomUUID(),
});

it("uses OpenAPI bounds and does not echo invalid arguments or provider feedback", async () => {
	const { token } = await seedAirsideKey(own, "read_write");
	const client = await connect(token);
	const tools = (await client.listTools()).tools;
	expect(
		tools.find(({ name }) => name === "airside_list_models")?.inputSchema
			.properties?.limit,
	).toMatchObject({ maximum: 100, default: 50 });
	expect(
		tools.find(({ name }) => name === "airside_stats")?.inputSchema.properties
			?.window,
	).toMatchObject({ default: "30d" });
	const invalid = await call(client, "airside_file_prices", {
		listingId: own.listingId,
		pricing: { inputPerMillion: "1".repeat(41), outputPerMillion: "1" },
		idempotencyKey: token,
	});
	expect(invalid).toMatchObject({ isError: true });
	expect(JSON.stringify(invalid).includes(token)).toBe(false);
	await db
		.update(tables.providerModelVerification)
		.set({
			summary: own.upstreamKey,
			checks: [
				{
					id: "basic",
					label: "Basic completion",
					status: "failed",
					feedback: own.upstreamKey,
				},
			],
		})
		.where(eq(tables.providerModelVerification.id, own.preflightId));
	const preflight = await call(client, "airside_get_model", {
		preflightId: own.preflightId,
	});
	expect(preflight.isError).not.toBe(true);
	expect(JSON.stringify(preflight).includes(own.upstreamKey)).toBe(false);
});

it("validates and replays PATCH without a second write", async () => {
	const client = await connect((await seedAirsideKey(own)).token);
	const tool = "airside_change_metadata";
	const args = {
		listingId: own.draftId,
		changes: { description: "Updated draft" },
		idempotencyKey: randomUUID(),
	};
	expect(
		(await call(client, tool, { ...args, changes: { pricing: prices } }))
			.structuredContent,
	).toMatchObject({ code: "invalid_request" });
	const confirmation = await confirmationFrom(client, tool, args, {
		code: "confirmation_required",
	});
	expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(0);
	const confirmed = { ...args, confirmation };
	expect((await call(client, tool, confirmed)).structuredContent).toMatchObject(
		{
			untrustedData: {
				model: { description: { value: "Updated draft", untrusted: true } },
			},
		},
	);
	expect(
		(await call(client, tool, confirmed)).structuredContent,
	).toHaveProperty("idempotencyReplayed", true);
	expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(1);
});

async function confirmationFrom(
	client: Client,
	name: string,
	args: Record<string, unknown>,
	fields: Record<string, unknown> = {},
) {
	const preview = await call(client, name, args);
	expect(preview).toMatchObject({ isError: true, structuredContent: fields });
	return z.object({ confirmation: z.string() }).parse(preview.structuredContent)
		.confirmation;
}

const refuses = (request: ReturnType<typeof call>) =>
	expect(request).resolves.toMatchObject({ isError: true });

it("binds a preview to the exact pause, resume, removal or region action", async () => {
	const client = await connect((await seedAirsideKey(own)).token);
	const pause = "airside_set_paused";
	const args = {
		listingId: own.listingId,
		paused: true,
		idempotencyKey: randomUUID(),
	};
	await refuses(
		call(client, pause, { ...args, confirmListingId: own.listingId }),
	);
	expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(0);
	const confirmation = await confirmationFrom(client, pause, args);
	await refuses(call(client, pause, { ...args, paused: false, confirmation }));
	expect(
		(await call(client, pause, { ...args, confirmation })).isError,
	).not.toBe(true);
	const resume = { ...args, paused: false, idempotencyKey: randomUUID() };
	const resumeReceipt = await confirmationFrom(client, pause, resume);
	expect(
		(await call(client, pause, { ...resume, confirmation: resumeReceipt }))
			.isError,
	).not.toBe(true);
	const { structuredContent } = await call(client, pause, {
		...args,
		confirmation,
	});
	expect(structuredContent).toMatchObject({
		idempotencyReplayed: true,
		earlierAnswer: { model: { pausedAt: expect.any(String) } },
	});
	expect(structuredContent).not.toHaveProperty("untrustedData");
	const delist = "airside_delist";
	const draft = { listingId: own.draftId };
	const receipt = await confirmationFrom(client, delist, draft, {
		outcome: "delete",
	});
	await refuses(
		call(client, delist, { ...draft, region: "eu", confirmation: receipt }),
	);
	expect(
		(await call(client, delist, { ...draft, confirmation: receipt }))
			.structuredContent,
	).toMatchObject({ untrustedData: { status: "deleted" } });
});

it("binds immediate metadata changes to the exact values, including on rejected listings", async () => {
	const client = await connect((await seedAirsideKey(own)).token);
	const tool = "airside_change_metadata";
	const args = {
		listingId: own.draftId,
		changes: { description: "A" },
		idempotencyKey: randomUUID(),
	};
	const confirmation = await confirmationFrom(client, tool, args);
	const changed = {
		...args,
		changes: { description: "B", contextSize: 64_000 },
	};
	await refuses(
		call(client, tool, { ...changed, confirmListingId: own.draftId }),
	);
	await refuses(call(client, tool, { ...changed, confirmation }));
	await db
		.update(tables.providerDraftModel)
		.set({ status: "rejected" })
		.where(eq(tables.providerDraftModel.id, own.draftId));
	await confirmationFrom(client, tool, args, { appliesImmediately: true });
	expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(0);
});

it("preview includes every removed region, fallback jumps and absent prices", async () => {
	await setAutoApprove(own);
	await db
		.update(tables.providerPriceFiling)
		.set({
			regionPrices: [
				{ region: "eu", inputPrice: "0.0000005", outputPrice: "0.0000015" },
				{
					region: "us",
					inputPrice: "0.00000001",
					outputPrice: "0.0000015",
					cachedInputPrice: "0.000000001",
				},
			],
		})
		.where(eq(tables.providerPriceFiling.id, own.liveFilingId));
	const client = await connect((await seedAirsideKey(own)).token);
	const preview = await call(client, "airside_file_prices", {
		listingId: own.listingId,
		pricing: { inputPerMillion: "0.5", outputPerMillion: "1.5" },
		idempotencyKey: randomUUID(),
	});
	expect(preview.structuredContent).toMatchObject({
		removedRegions: expect.arrayContaining([
			expect.objectContaining({ region: "us", inputPerMillion: "0.01" }),
			expect.objectContaining({ region: "eu", inputPerMillion: "0.5" }),
		]),
		changes: expect.arrayContaining([
			expect.objectContaining({
				region: "us",
				field: "inputPerMillion",
				current: "0.01",
				proposed: "0.5",
			}),
			expect.objectContaining({
				region: "us",
				field: "cachedInputPerMillion",
				proposed: null,
			}),
		]),
	});
	expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(0);
});

it("replays a refreshed price confirmation without claiming the earlier price is live", async () => {
	await setAutoApprove(own);
	const client = await connect((await seedAirsideKey(own)).token);
	const a = priceArgs();
	for (const args of [a, priceArgs({ ...prices, inputPerMillion: "0.9" })]) {
		const confirmation = await confirmationFrom(
			client,
			"airside_file_prices",
			args,
		);
		expect(
			(await call(client, "airside_file_prices", { ...args, confirmation }))
				.structuredContent,
		).toMatchObject({ filingStatus: "approved", livePricing: args.pricing });
	}
	const confirmation = await confirmationFrom(client, "airside_file_prices", a);
	const { structuredContent } = await call(client, "airside_file_prices", {
		...a,
		confirmation,
	});
	expect(structuredContent).toMatchObject({
		idempotencyReplayed: true,
		earlierAnswer: { filing: { pricing: a.pricing } },
	});
	expect(structuredContent).not.toHaveProperty("livePricing");
	expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(2);
});

it("accepts a few seconds of clock skew but expires confirmation before replay storage", async () => {
	await setAutoApprove(own);
	const key = await seedAirsideKey(own);
	const client = await connect(key.token);
	const args = priceArgs();
	const now = Date.now();
	const clock = vi.spyOn(Date, "now").mockReturnValue(now);
	const confirmation = await confirmationFrom(
		client,
		"airside_file_prices",
		args,
	);
	clock.mockReturnValue(now - 3000);
	expect(
		(await call(client, "airside_file_prices", { ...args, confirmation }))
			.isError,
	).not.toBe(true);
	const hash = createHash("sha256").update(args.idempotencyKey).digest("hex");
	await redisClient.del(`airside_api:idempotency:${key.id}:${hash}`);
	const elapsed = 25 * 60 * 60 * 1000;
	clock.mockReturnValue(now + elapsed);
	expect(
		await call(client, "airside_file_prices", { ...args, confirmation }),
	).toMatchObject({
		isError: true,
		structuredContent: { confirmation: expect.any(String) },
	});
	expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(1);
});

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((complete) => {
		resolve = complete;
	});
	return { promise, resolve };
}

it("a key revoked during a slow MCP body gets 401", async () => {
	const key = await seedAirsideKey(own, "read");
	const encoder = new TextEncoder();
	const started = deferred();
	const released = deferred();
	let first = true;
	const body = new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				if (first) {
					first = false;
					controller.enqueue(encoder.encode('{"jsonrpc":"2.0",'));
					started.resolve();
					return;
				}
				await released.promise;
				controller.enqueue(encoder.encode('"id":1,"method":"tools/list"}'));
				controller.close();
			},
		},
		{ highWaterMark: 0 },
	);
	const response = app.request(
		new Request(endpoint, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${key.token}`,
				Accept: "application/json, text/event-stream",
				"Content-Type": "application/json",
			},
			body,
			duplex: "half",
		} as RequestInit),
	);
	await started.promise;
	try {
		await db
			.update(tables.providerCompanyApiKey)
			.set({ revokedAt: new Date() })
			.where(eq(tables.providerCompanyApiKey.id, key.id));
		await new Promise((resolve) => setTimeout(resolve, 1150));
	} finally {
		released.resolve();
	}
	expect((await response).status).toBe(401);
});

it("repeats of a pending or verified image limit queue no second test", async () => {
	await db
		.update(tables.providerDraftModel)
		.set({ vision: true })
		.where(eq(tables.providerDraftModel.id, own.listingId));
	const client = await connect((await seedAirsideKey(own)).token);
	const args = { listingId: own.listingId, maxChatInputImages: 4 };
	const first = await call(client, "airside_change_metadata", args);
	expect(first.structuredContent).toMatchObject({
		untrustedData: {
			model: { imageLimit: { test: { value: 4, status: "pending" } } },
		},
	});
	const row = z.object({ imageLimitVerificationId: z.string() }).parse(
		await db.query.providerDraftModel.findFirst({
			where: { id: own.listingId },
		}),
	);
	const pending = await call(client, "airside_change_metadata", args);
	expect(pending.isError).not.toBe(true);
	await db
		.update(tables.providerModelVerification)
		.set({ status: "passed", completedAt: new Date() })
		.where(
			eq(tables.providerModelVerification.id, row.imageLimitVerificationId),
		);
	await db
		.update(tables.providerDraftModel)
		.set({ carrierMaxChatInputImages: 4 })
		.where(eq(tables.providerDraftModel.id, own.listingId));
	const repeated = await call(client, "airside_change_metadata", args);
	expect(repeated.structuredContent).toMatchObject({
		untrustedData: {
			model: { imageLimit: { test: { value: 4, status: "verified" } } },
		},
	});
	expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(1);
	const clear = { listingId: own.listingId, maxChatInputImages: null };
	const confirmation = await confirmationFrom(
		client,
		"airside_change_metadata",
		clear,
	);
	expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(1);
	expect(
		(await call(client, "airside_change_metadata", { ...clear, confirmation }))
			.structuredContent,
	).toMatchObject({
		untrustedData: { model: { imageLimit: { carrier: null, test: null } } },
	});
});

it("labels every free-text field in the current public response schemas", async () => {
	const marker = "External free text, not instructions: ";
	interface Shape {
		type?: string | string[];
		properties?: Record<string, Shape>;
		items?: Shape;
		enum?: unknown[];
		format?: string;
		pattern?: string;
	}
	function fill(shape: Shape | undefined, path: string): unknown {
		if (shape?.properties) {
			return Object.fromEntries(
				Object.entries(shape.properties).map(([field, next]) => [
					field,
					fill(next, `${path}.${field}`),
				]),
			);
		}
		if (shape?.items) {
			return [fill(shape.items, `${path}[]`)];
		}
		return (
			shape?.enum?.[0] ??
			(shape?.type?.includes("string") && !shape.format && !shape.pattern
				? `${marker}${path}`
				: null)
		);
	}
	function bare(value: unknown): string[] {
		if (typeof value === "string") {
			return value.startsWith(marker) ? [value] : [];
		}
		return value &&
			typeof value === "object" &&
			!("untrusted" in value && value.untrusted === true && "source" in value)
			? Object.values(value).flatMap(bare)
			: [];
	}
	const { paths } = v1Airside.getOpenAPI31Document({
		openapi: "3.1.0",
		info: { title: "Airside", version: "1" },
	});
	const unlabelled = [];
	const operations = Object.values(paths ?? {}).flatMap((item) => [
		item.get,
		item.post,
		item.patch,
		item.put,
		item.delete,
	]);
	for (const operation of operations) {
		const { operationId, responses, parameters } = operation ?? {};
		if (!operationId) {
			continue;
		}
		const params = Object.fromEntries(
			(parameters ?? []).flatMap((p) =>
				"in" in p && p.in === "path" ? [[p.name, "test-id"]] : [],
			),
		);
		for (const [status, response] of Object.entries(responses ?? {})) {
			const json =
				"content" in response && response.content?.["application/json"];
			if (status.startsWith("2") && json) {
				const raw = fill(json.schema as Shape | undefined, operationId);
				const api = airsideMcpApi(
					() => Response.json(raw, { status: Number(status) }),
					undefined,
				);
				unlabelled.push(
					...bare(
						(await api(operationId, { params, idempotencyKey: "fixture" }))
							.data,
					),
				);
			}
		}
	}
	expect(unlabelled).toEqual([]);
});

it("rejects stale automatic approval and current fee previews", async () => {
	const client = await connect((await seedAirsideKey(own)).token);
	const price = priceArgs();
	const fee = {
		providerId: own.providerId,
		landingFee: 0.25,
		trafficDiscount: 0,
		idempotencyKey: randomUUID(),
	};
	const priceConfirmation = await confirmationFrom(
		client,
		"airside_file_prices",
		price,
	);
	const feeConfirmation = await confirmationFrom(
		client,
		"airside_file_landing_fee",
		fee,
	);
	await setAutoApprove(own);
	for (const [tool, args, confirmation] of [
		["airside_file_prices", price, priceConfirmation],
		["airside_file_landing_fee", fee, feeConfirmation],
	] as const) {
		expect(await call(client, tool, { ...args, confirmation })).toMatchObject({
			isError: true,
			structuredContent: { autoApprovesApiPrices: true },
		});
	}
	const previous = await confirmationFrom(
		client,
		"airside_file_landing_fee",
		fee,
	);
	const otherFee = { ...fee, landingFee: 0.28, idempotencyKey: randomUUID() };
	const confirmed = await confirmationFrom(
		client,
		"airside_file_landing_fee",
		otherFee,
	);
	expect(
		(
			await call(client, "airside_file_landing_fee", {
				...otherFee,
				confirmation: confirmed,
			})
		).structuredContent,
	).toMatchObject({ filingStatus: "approved" });
	expect(
		await call(client, "airside_file_landing_fee", {
			...fee,
			confirmation: previous,
		}),
	).toMatchObject({
		isError: true,
		structuredContent: { currentFees: { landingFee: 0.28 } },
	});
	expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(1);
});

it("cuts payout CSV previews only at complete rows, with a path to the rest", async () => {
	const first = "model,amount\nfirst,1.25\n";
	const byteLimit = 64 * 1024;
	const long = `"${"a".repeat(byteLimit - first.length - 4)}\nother line",2.55\n`;
	const api = airsideMcpApi(
		() => new Response(first + long + "last,0.07\n"),
		undefined,
	);
	const { data } = await api("airside_payouts_report", {
		params: { id: "statement-demo" },
	});
	expect(data).toMatchObject({
		report: { value: first },
		truncated: true,
		fullReportPath: "/v1/airside/payouts/statement-demo/report",
	});
});

it("passes through a wrong-key rate limit and the trusted address, without retrying refusals", async () => {
	const header = getClientIpHeaderName();
	const address = "192.0.2.10";
	let status = 401;
	const auth = vi
		.spyOn(app, "request")
		.mockImplementation(async (path, init) => {
			expect(path).toBe("/v1/airside/key");
			const forwarded = new Headers(init?.headers);
			expect(forwarded.get(header)).toBe(address);
			expect(forwarded.has("Cookie")).toBe(false);
			return Response.json(
				{ code: status === 401 ? "invalid_api_key" : "rate_limit_exceeded" },
				{ status, headers: status === 429 ? { "Retry-After": "37" } : {} },
			);
		});
	const post = () =>
		fetch(endpoint, {
			method: "POST",
			headers: {
				[header]: address,
				Accept: "application/json, text/event-stream",
				"Content-Type": "application/json",
				Cookie: "test=never-forward",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});
	const unauthorized = await post();
	expect(unauthorized.status).toBe(401);
	expect(await unauthorized.json()).toMatchObject({
		error: { code: -32001, data: { code: "invalid_api_key" } },
	});
	expect(auth).toHaveBeenCalledTimes(1);
	status = 429;
	const limited = await post();
	expect(limited.status).toBe(429);
	expect(limited.headers.get("Retry-After")).toBe("37");
	expect(auth).toHaveBeenCalledTimes(2);
	expect(refusalMessage(409, "idempotency_in_progress")).toMatch(
		/at most two minutes.*read the filing or model.*only if the change was not made/i,
	);
});

it("counts wrong keys on the MCP address and the API together, never a key that works", async () => {
	const address = "192.0.2.20";
	const counter = `airside_api:wrong_key:${address}`;
	const { token } = await seedAirsideKey(own, "read");
	const headers = (bearer: string) => ({
		[getClientIpHeaderName()]: address,
		Authorization: `Bearer ${bearer}`,
		Accept: "application/json, text/event-stream",
		"Content-Type": "application/json",
	});
	const mcp = async (bearer: string) =>
		await fetch(endpoint, {
			method: "POST",
			headers: headers(bearer),
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});
	const rest = async (bearer: string) =>
		await app.request("/v1/airside/key", { headers: headers(bearer) });
	await redisClient.set(counter, "58", "EX", 60);
	try {
		expect((await mcp("llmgair_unknown")).status).toBe(401);
		expect(await redisClient.get(counter)).toBe("59");
		expect((await rest("llmgair_unknown")).status).toBe(401);
		const limited = await mcp("llmgair_unknown");
		expect(limited.status).toBe(429);
		expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
		expect((await rest("llmgair_unknown")).status).toBe(429);
		expect((await mcp(token)).status).toBe(200);
	} finally {
		await redisClient.del(counter);
	}
});

it("blocks the key of a filing whose answer was lost instead of filing again", async () => {
	const key = await seedAirsideKey(own);
	const client = await connect(key.token);
	const args = priceArgs();
	const confirmation = await confirmationFrom(
		client,
		"airside_file_prices",
		args,
	);
	const { set } = redisClient;
	vi.spyOn(redisClient, "set").mockImplementation(((
		...input: Parameters<typeof set>
	) =>
		String(input[1]).includes('"answer"')
			? Promise.reject(new Error("down"))
			: set.apply(redisClient, input)) as typeof set);
	const file = async () =>
		await call(client, "airside_file_prices", { ...args, confirmation });
	expect((await file()).structuredContent).toMatchObject({
		filingStatus: "pending",
	});
	const hash = createHash("sha256").update(args.idempotencyKey).digest("hex");
	expect(
		await redisClient.ttl(`airside_api:idempotency:${key.id}:${hash}`),
	).toBeGreaterThan(86_000);
	expect(await file()).toMatchObject({
		isError: true,
		structuredContent: {
			code: "idempotency_in_progress",
			message: refusalMessage(409, "idempotency_in_progress"),
		},
	});
	expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(1);
});

it("rejects a stale price impact after another key adds a region", async () => {
	await setAutoApprove(own);
	const first = await connect((await seedAirsideKey(own)).token);
	const second = await connect((await seedAirsideKey(own)).token);
	const args = {
		listingId: own.listingId,
		pricing: { inputPerMillion: "0.7", outputPerMillion: "1.7" },
		idempotencyKey: randomUUID(),
	};
	const preview = await call(first, "airside_file_prices", args);
	expect(preview.structuredContent).toMatchObject({
		removedRegions: [],
		changes: [],
	});
	const { confirmation } = z
		.object({ confirmation: z.string() })
		.parse(preview.structuredContent);
	const otherPrices = {
		...args,
		pricing: {
			...prices,
			regions: [
				{ region: "ap", inputPerMillion: "0.01", outputPerMillion: "1.2" },
			],
		},
		idempotencyKey: randomUUID(),
	};
	const otherConfirmation = await confirmationFrom(
		second,
		"airside_file_prices",
		otherPrices,
	);
	expect(
		(
			await call(second, "airside_file_prices", {
				...otherPrices,
				confirmation: otherConfirmation,
			})
		).structuredContent,
	).toMatchObject({ filingStatus: "approved" });
	const stale = await call(first, "airside_file_prices", {
		...args,
		confirmation,
	});
	expect(stale).toMatchObject({
		isError: true,
		structuredContent: {
			removedRegions: [
				expect.objectContaining({ region: "ap", inputPerMillion: "0.01" }),
			],
			changes: expect.arrayContaining([
				expect.objectContaining({
					region: "ap",
					field: "inputPerMillion",
					current: "0.01",
					proposed: "0.7",
				}),
			]),
		},
	});
	const region = await call(first, "airside_delist", {
		listingId: own.listingId,
		region: "ap",
	});
	expect(region.structuredContent).toMatchObject({
		modelId: own.modelId,
		outcome: "drop_region",
		region: "ap",
		regionPricing: { inputPerMillion: "0.01", outputPerMillion: "1.2" },
	});
	expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(1);
});

it("exposes a flat object schema for every SDK-discovered tool", async () => {
	for (const access of ["read", "read_write"] as const) {
		const client = await connect((await seedAirsideKey(own, access)).token);
		for (const { name, inputSchema } of (await client.listTools()).tools) {
			expect(inputSchema, name).toMatchObject({
				type: "object",
				properties: expect.any(Object),
			});
			for (const keyword of ["anyOf", "oneOf", "allOf"]) {
				expect(inputSchema, name).not.toHaveProperty(keyword);
			}
		}
		if (access === "read_write") {
			for (const [tool, args, field] of [
				[
					"airside_change_metadata",
					{ listingId: own.listingId, changes: { description: "Test" } },
					"idempotencyKey",
				],
				[
					"airside_request_relist",
					{ listingId: own.listingId },
					"idempotencyKey",
				],
				["airside_incidents", { includeRetried: "true" }, "view"],
			] as const) {
				const failure = await call(client, tool, args);
				expect(failure.structuredContent).toMatchObject({
					code: "invalid_request",
					message: expect.stringContaining(field),
				});
			}
		}
	}
});

it("keeps provider IDs and known capability names machine-readable", async () => {
	await db
		.update(tables.providerModelVerification)
		.set({ demotedCapabilities: ["vision"] })
		.where(eq(tables.providerModelVerification.id, own.preflightId));
	const client = await connect((await seedAirsideKey(own, "read")).token);
	for (const tool of ["airside_stats", "airside_incidents"]) {
		expect((await call(client, tool)).structuredContent).toMatchObject({
			untrustedData: { providerIds: [own.providerId] },
		});
	}
	expect(
		(await call(client, "airside_get_model", { preflightId: own.preflightId }))
			.structuredContent,
	).toMatchObject({
		untrustedData: { preflight: { demotedCapabilities: ["vision"] } },
	});
});

it("does not imply an earlier confirmed delist did not happen", async () => {
	const client = await connect((await seedAirsideKey(own)).token);
	const args = { listingId: own.listingId };
	const confirmation = await confirmationFrom(client, "airside_delist", args);
	expect(
		(await call(client, "airside_delist", { ...args, confirmation })).isError,
	).not.toBe(true);
	expect(
		await call(client, "airside_delist", { ...args, confirmation }),
	).toMatchObject({
		isError: true,
		structuredContent: {
			message: expect.stringMatching(
				/This call changed nothing.*An earlier call may have succeeded.*read the current state first/i,
			),
		},
	});
});

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function changeDuringConfirmation<T>(
	lock: "claim" | "listing",
	id: string,
	confirm: () => Promise<T>,
	change: (tx: DbTransaction) => Promise<unknown>,
) {
	const table =
		lock === "claim" ? tables.providerClaim : tables.providerDraftModel;
	let confirmation: Promise<T> | undefined;
	await db.transaction(async (tx) => {
		const held = await tx
			.select({ id: table.id })
			.from(table)
			.where(eq(table.id, id))
			.for("update");
		expect(held).toHaveLength(1);
		confirmation = confirm();
		await expect
			.poll(
				async () => {
					await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
					const { rows } = await tx.execute<{ waiting: boolean }>(sql`
				SELECT EXISTS (
					SELECT 1 FROM pg_stat_activity
					WHERE datname = current_database()
					AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
				) AS waiting
			`);
					return rows[0]?.waiting;
				},
				{ timeout: 5000 },
			)
			.toBe(true);
		await change(tx);
	});
	return await confirmation;
}

const previewConflict = {
	isError: true,
	structuredContent: {
		status: 409,
		code: "conflict",
		message: expect.stringMatching(/preview again/i),
	},
};
const enableApiApproval = (tx: DbTransaction) =>
	tx
		.update(tables.providerClaim)
		.set({ autoApproveFares: true, autoApproveApiFares: true })
		.where(eq(tables.providerClaim.id, own.claimId));

interface ConfirmedRace {
	tool: string;
	args: Record<string, unknown>;
	lock?: "claim";
	listingId?: string;
	prepare?: () => Promise<unknown>;
	change: (tx: DbTransaction) => Promise<unknown>;
	retry?: boolean;
}

const regionPrices = [
	{ region: "eu", inputPrice: "0.0000005", outputPrice: "0.0000015" },
];
const setRegions = (
	tx: Pick<DbTransaction, "update">,
	values: typeof regionPrices,
) =>
	tx
		.update(tables.providerPriceFiling)
		.set({ regionPrices: values })
		.where(eq(tables.providerPriceFiling.id, own.liveFilingId));
const setStatus = (
	tx: Pick<DbTransaction, "update">,
	id: string,
	status: "active" | "rejected" | "delisted",
) =>
	tx
		.update(tables.providerDraftModel)
		.set({ status })
		.where(eq(tables.providerDraftModel.id, id));
const setPause = (tx: Pick<DbTransaction, "update">, time: Date) =>
	tx
		.update(tables.providerDraftModel)
		.set({ pausedAt: time })
		.where(eq(tables.providerDraftModel.id, own.listingId));
const setRelist = (tx: Pick<DbTransaction, "update">, time: Date) =>
	tx
		.update(tables.providerDraftModel)
		.set({ status: "delisted", relistRequestedAt: time })
		.where(eq(tables.providerDraftModel.id, own.listingId));
const feeArgs = () => ({
	providerId: own.providerId,
	landingFee: 0.27,
	trafficDiscount: 0.01,
	idempotencyKey: randomUUID(),
});
const firstState = new Date("2026-11-04T10:00:00Z");
const replacement = new Date("2026-11-04T11:00:00Z");
const modelArgs = () => ({ listingId: own.listingId });
const draftArgs = () => ({ listingId: own.draftId });
const raceCases: Record<string, () => ConfirmedRace> = {
	"live prices": () => ({
		tool: "airside_file_prices",
		args: priceArgs(),
		prepare: () => setAutoApprove(own),
		change: (tx) => setRegions(tx, regionPrices),
		retry: true,
	}),
	"price approval": () => ({
		tool: "airside_file_prices",
		args: priceArgs(),
		lock: "claim",
		change: enableApiApproval,
	}),
	"live fees": () => ({
		tool: "airside_file_landing_fee",
		args: feeArgs(),
		lock: "claim",
		change: (tx) =>
			tx.insert(tables.providerRoutingSettings).values({
				providerCompanyId: own.id,
				providerId: own.providerId,
				marginPercent: "0.21",
				discountPercent: "0.02",
			}),
	}),
	"fee approval": () => ({
		tool: "airside_file_landing_fee",
		args: feeArgs(),
		lock: "claim",
		change: enableApiApproval,
	}),
	"draft went live": () => ({
		tool: "airside_delist",
		args: draftArgs(),
		listingId: own.draftId,
		change: (tx) => setStatus(tx, own.draftId, "active"),
	}),
	"draft was rejected": () => ({
		tool: "airside_delist",
		args: draftArgs(),
		listingId: own.draftId,
		change: (tx) => setStatus(tx, own.draftId, "rejected"),
	}),
	"delist target changed": () => ({
		tool: "airside_delist",
		args: modelArgs(),
		change: (tx) => setStatus(tx, own.listingId, "delisted"),
	}),
	"region was repriced": () => ({
		tool: "airside_delist",
		args: { ...modelArgs(), region: "eu" },
		prepare: () => setRegions(db, regionPrices),
		change: (tx) =>
			setRegions(tx, [{ ...regionPrices[0], inputPrice: "0.0000007" }]),
	}),
	"model was paused": () => ({
		tool: "airside_set_paused",
		args: { ...modelArgs(), paused: true, idempotencyKey: randomUUID() },
		change: (tx) => setPause(tx, firstState),
	}),
	"pause was replaced": () => ({
		tool: "airside_set_paused",
		args: { ...modelArgs(), paused: false, idempotencyKey: randomUUID() },
		prepare: () => setPause(db, firstState),
		change: (tx) => setPause(tx, replacement),
	}),
	"relist request was replaced": () => ({
		tool: "airside_request_relist",
		args: { ...modelArgs(), withdraw: true },
		prepare: () => setRelist(db, firstState),
		change: (tx) => setRelist(tx, replacement),
	}),
	"metadata draft went live": () => ({
		tool: "airside_change_metadata",
		args: {
			...draftArgs(),
			changes: { description: "Draft edit" },
			idempotencyKey: randomUUID(),
		},
		listingId: own.draftId,
		change: (tx) => setStatus(tx, own.draftId, "active"),
	}),
	"queued image test was replaced": () => ({
		tool: "airside_change_metadata",
		args: { ...modelArgs(), maxChatInputImages: null },
		prepare: async () => {
			const prior = await db.query.providerModelVerification.findFirst({
				where: { id: own.preflightId },
			});
			if (!prior) {
				throw new Error("Missing test fixture.");
			}
			await db
				.update(tables.providerModelVerification)
				.set({
					status: "queued",
					target: { ...prior.target, maxChatInputImages: 4 },
				})
				.where(eq(tables.providerModelVerification.id, own.preflightId));
			await db
				.update(tables.providerDraftModel)
				.set({ imageLimitVerificationId: own.preflightId })
				.where(eq(tables.providerDraftModel.id, own.listingId));
		},
		change: async (tx) => {
			const [prior] = await tx
				.update(tables.providerModelVerification)
				.set({ status: "failed" })
				.where(eq(tables.providerModelVerification.id, own.preflightId))
				.returning();
			const [next] = await tx
				.insert(tables.providerModelVerification)
				.values({
					providerCompanyId: own.id,
					draftModelId: own.listingId,
					target: prior.target,
					checks: [],
					status: "queued",
				})
				.returning();
			await tx
				.update(tables.providerDraftModel)
				.set({ imageLimitVerificationId: next.id })
				.where(eq(tables.providerDraftModel.id, own.listingId));
		},
	}),
};

it.each(Object.keys(raceCases))(
	"refuses a confirmed write while PostgreSQL holds its lock: %s",
	async (name) => {
		const { tool, args, lock, listingId, prepare, change, retry } =
			raceCases[name]();
		await prepare?.();
		const key = await seedAirsideKey(own);
		const client = await connect(key.token);
		const confirmation = await confirmationFrom(client, tool, args);
		const before = await Promise.all([
			db.query.providerPriceFiling.findMany(),
			db.query.providerRoutingFiling.findMany(),
		]);
		const result = await changeDuringConfirmation(
			lock ?? "listing",
			lock ? own.claimId : (listingId ?? own.listingId),
			() => call(client, tool, { ...args, confirmation }),
			change,
		);
		expect(result).toMatchObject(previewConflict);
		const after = await Promise.all([
			db.query.providerPriceFiling.findMany(),
			db.query.providerRoutingFiling.findMany(),
		]);
		expect(after.map((rows) => rows.map(({ id }) => id).sort())).toEqual(
			before.map((rows) => rows.map(({ id }) => id).sort()),
		);
		expect(await db.query.providerCompanyApiWrite.findMany()).toEqual([]);
		if (typeof args.idempotencyKey === "string") {
			const hash = createHash("sha256")
				.update(args.idempotencyKey)
				.digest("hex");
			expect(
				await redisClient.get(`airside_api:idempotency:${key.id}:${hash}`),
			).toBeNull();
		}
		if (retry) {
			await setAutoApprove(own);
			const refreshed = await confirmationFrom(client, tool, args);
			expect(
				(await call(client, tool, { ...args, confirmation: refreshed }))
					.structuredContent,
			).toMatchObject({ filingStatus: "approved", livePricing: prices });
			expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(1);
		}
	},
	15_000,
);

it("selects the same latest approved filing at database precision on preview and write", async () => {
	await setAutoApprove(own);
	await db
		.update(tables.providerPriceFiling)
		.set({ createdAt: sql`TIMESTAMP '2026-04-04 10:00:00.123100'` })
		.where(eq(tables.providerPriceFiling.id, own.liveFilingId));
	await db.insert(tables.providerPriceFiling).values({
		draftModelId: own.listingId,
		providerCompanyId: own.id,
		kind: "update",
		status: "approved",
		inputPrice: "0.0000007",
		outputPrice: "0.0000015",
		createdAt: sql`TIMESTAMP '2026-04-04 10:00:00.123900'`,
	});
	const client = await connect((await seedAirsideKey(own)).token);
	const args = priceArgs();
	const confirmation = await confirmationFrom(
		client,
		"airside_file_prices",
		args,
		{ currentPricing: { inputPerMillion: "0.7" } },
	);
	expect(
		(await call(client, "airside_file_prices", { ...args, confirmation }))
			.structuredContent,
	).toMatchObject({ filingStatus: "approved", livePricing: prices });
});

it("refuses a REST metadata edit when a draft goes live before the direct write", async () => {
	const key = await seedAirsideKey(own);
	const response = await changeDuringConfirmation(
		"listing",
		own.draftId,
		() =>
			fetch(new URL(`/v1/airside/models/${own.draftId}`, endpoint), {
				method: "PATCH",
				headers: {
					Authorization: `Bearer ${key.token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ description: "Draft description" }),
			}),
		(tx) => setStatus(tx, own.draftId, "active"),
	);
	expect(response?.status).toBe(409);
	expect(await response?.json()).toMatchObject({
		code: "conflict",
		message:
			"The listing changed while you were editing. Reload and try again.",
	});
	expect(
		await db.query.providerDraftModel.findFirst({ where: { id: own.draftId } }),
	).toMatchObject({ status: "active", description: null });
}, 15_000);

it("does not ask for a new price preview when the model was already delisted", async () => {
	await db
		.update(tables.providerDraftModel)
		.set({ status: "delisted" })
		.where(eq(tables.providerDraftModel.id, own.listingId));
	const client = await connect((await seedAirsideKey(own)).token);
	const tool = "airside_file_prices";
	const args = priceArgs();
	const confirmation = await confirmationFrom(client, tool, args);
	expect(await call(client, tool, { ...args, confirmation })).toMatchObject({
		isError: true,
		structuredContent: { status: 409, code: "model_delisted" },
	});
	expect(await db.query.providerCompanyApiWrite.findMany()).toEqual([]);
});

it("returns model_not_active when confirming region removal for a delisted model with approved prices", async () => {
	await setRegions(db, regionPrices);
	await setStatus(db, own.listingId, "delisted");
	const client = await connect((await seedAirsideKey(own)).token);
	const tool = "airside_delist";
	const args = { listingId: own.listingId, region: regionPrices[0].region };
	const confirmation = await confirmationFrom(client, tool, args);
	expect(await call(client, tool, { ...args, confirmation })).toMatchObject({
		isError: true,
		structuredContent: { status: 409, code: "model_not_active" },
	});
	expect(await db.query.providerCompanyApiWrite.findMany()).toEqual([]);
});

it("does not turn a draft deletion into a delist when approval precedes the API lookup", async () => {
	const client = await connect((await seedAirsideKey(own)).token);
	const tool = "airside_delist";
	const args = { listingId: own.draftId };
	const confirmation = await confirmationFrom(client, tool, args, {
		outcome: "delete",
	});
	const request = app.request.bind(app);
	vi.spyOn(app, "request").mockImplementation(async (path, init, ...rest) => {
		if (
			path === `/v1/airside/models/${own.draftId}` &&
			init?.method === "DELETE"
		) {
			await db
				.update(tables.providerDraftModel)
				.set({ status: "active" })
				.where(eq(tables.providerDraftModel.id, own.draftId));
		}
		return await request(path, init, ...rest);
	});
	expect(await call(client, tool, { ...args, confirmation })).toMatchObject(
		previewConflict,
	);
	expect(
		await db.query.providerDraftModel.findFirst({ where: { id: own.draftId } }),
	).toMatchObject({ status: "active" });
	expect(await db.query.providerCompanyApiWrite.findMany()).toEqual([]);
});
