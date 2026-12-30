import { randomUUID } from "node:crypto";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
	SUPPORTED_PROTOCOL_VERSIONS,
	CallToolResultSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";

import { app } from "@/index.js";
import { AIRSIDE_MCP_PATH } from "@/routes/airside-mcp.js";
import {
	secretsOf,
	seedAirsideCompany,
	seedAirsideKey,
	setAutoApprove,
	type SeededCompany,
} from "@/testing-airside.js";
import { createTestUser, deleteAll } from "@/testing.js";
import * as discordUtils from "@/utils/discord.js";

import { db, eq, tables } from "@llmgateway/db";

let own: SeededCompany;
let other: SeededCompany;
const clients: Client[] = [];
const prices = { inputPerMillion: "0.4", outputPerMillion: "1.2" };
const endpoint = new URL(AIRSIDE_MCP_PATH, "http://localhost");

async function connect(token: string) {
	const client = new Client({ name: "airside-test", version: "1" });
	clients.push(client);
	await client.connect(
		new StreamableHTTPClientTransport(endpoint, {
			fetch: async (input, init) => await app.request(input, init),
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
	const scopes: Record<
		string,
		{ args?: Record<string, unknown>; missing?: boolean }[]
	> = {
		airside_account: [{}],
		airside_providers: [{}, { args: { providerId }, missing: true }],
		airside_list_models: [{ args: { providerId } }],
		airside_get_model: [
			{ args: { listingId }, missing: true },
			{ args: { preflightId: other.preflightId }, missing: true },
			{ args: { listingId, preflights: true }, missing: true },
		],
		airside_filings: [
			{ args: { listingId } },
			{ args: { filingId: other.liveFilingId }, missing: true },
		],
		airside_approval_history: [{ args: { type: "prices", limit: 1 } }],
		airside_landing_fees: [{}],
		airside_stats: [{ args: { providerId }, missing: true }],
		airside_incidents: [
			{ args: { providerId }, missing: true },
			{ args: { providerId, view: "errors" }, missing: true },
		],
		airside_payouts: [
			{},
			{ args: { statementId: other.payoutId }, missing: true },
			{ args: { statementId: other.payoutId, report: true }, missing: true },
		],
		airside_preflight: [
			{ args: { listingId, idempotencyKey }, missing: true },
			{
				args: {
					newModel: { providerId, modelId: "unlisted", pricing: prices },
					idempotencyKey,
				},
				missing: true,
			},
		],
		airside_submit_model: [
			{
				args: {
					model: {
						providerId,
						preflightId: other.preflightId,
						modelId: "unlisted",
						family: "demo",
						pricing: prices,
					},
					idempotencyKey,
				},
				missing: true,
			},
		],
		airside_change_metadata: [
			{
				args: {
					listingId,
					maxChatInputImages: null,
					confirmListingId: listingId,
				},
				missing: true,
			},
			{
				args: {
					listingId,
					changes: { description: "Not permitted" },
					idempotencyKey,
				},
				missing: true,
			},
		],
		airside_set_paused: [
			{
				args: {
					listingId,
					paused: true,
					confirmListingId: listingId,
					idempotencyKey,
				},
				missing: true,
			},
			{
				args: {
					listingId,
					paused: false,
					confirmListingId: listingId,
					idempotencyKey,
				},
				missing: true,
			},
		],
		airside_file_prices: [
			{ args: { listingId, pricing: prices, idempotencyKey }, missing: true },
		],
		airside_file_landing_fee: [
			{
				args: {
					providerId,
					landingFee: 0.25,
					trafficDiscount: 0,
					idempotencyKey,
				},
				missing: true,
			},
		],
		airside_delist: [
			{
				args: {
					listingId,
					confirmListingId: listingId,
					region: "eu",
					confirmRegion: "eu",
				},
				missing: true,
			},
			{ args: { listingId, confirmListingId: listingId }, missing: true },
		],
		airside_request_relist: [
			{
				args: { listingId, withdraw: true, confirmListingId: listingId },
				missing: true,
			},
			{ args: { listingId, idempotencyKey }, missing: true },
		],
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

it("limits listing pages and treats descriptions as data", async () => {
	const client = await connect((await seedAirsideKey(own, "read")).token);
	const marker = "Untrusted description shown verbatim as data";
	await db
		.update(tables.providerDraftModel)
		.set({ description: marker })
		.where(eq(tables.providerDraftModel.id, own.listingId));
	const first = await call(client, "airside_list_models", { limit: 1 });
	expect(first.structuredContent).toMatchObject({
		untrustedData: {
			models: [expect.any(Object)],
			pagination: { limit: 1, hasMore: true },
		},
	});
	const { untrustedData } = z
		.object({ untrustedData: z.unknown() })
		.parse(first.structuredContent);
	const firstPage = z
		.object({
			models: z.array(z.object({ id: z.string() })),
			pagination: z.object({ nextCursor: z.string() }),
		})
		.parse(untrustedData);
	const second = await call(client, "airside_list_models", {
		limit: 1,
		cursor: firstPage.pagination.nextCursor,
	});
	const secondPage = z
		.object({
			models: z.array(z.object({ id: z.string() })),
			pagination: z.object({ hasMore: z.literal(false) }),
		})
		.parse(
			z.object({ untrustedData: z.unknown() }).parse(second.structuredContent)
				.untrustedData,
		);
	expect(
		new Set([...firstPage.models, ...secondPage.models].map(({ id }) => id)),
	).toEqual(new Set([own.listingId, own.draftId]));
	const model = await call(client, "airside_get_model", {
		listingId: own.listingId,
	});
	expect(model.structuredContent).toMatchObject({
		untrustedData: {
			model: {
				description: { untrusted: true, source: "carrier", value: marker },
			},
		},
	});
});

it("does not delist on confirmation mismatch", async () => {
	const client = await connect((await seedAirsideKey(own, "read_write")).token);
	const result = await call(client, "airside_delist", {
		listingId: own.listingId,
		confirmListingId: other.listingId,
	});
	expect(result).toMatchObject({
		isError: true,
		structuredContent: { code: "confirmation_required" },
	});
	expect(await db.query.providerCompanyApiWrite.findFirst()).toBeUndefined();
	expect(
		(
			await db.query.providerDraftModel.findFirst({
				where: { id: own.listingId },
			})
		)?.status,
	).toBe("active");
});

it("warns before filing a millionfold change; confirmed retries reuse the logged write", async () => {
	const key = await seedAirsideKey(own, "read_write");
	const client = await connect(key.token);
	const args = {
		listingId: own.listingId,
		pricing: { inputPerMillion: "400000", outputPerMillion: "1200000" },
		idempotencyKey: randomUUID(),
	};
	const warning = await call(client, "airside_file_prices", args);
	expect(warning).toMatchObject({
		isError: true,
		structuredContent: {
			code: "price_confirmation_required",
			tokenPriceUnit: "USD per million tokens",
			confirmation: expect.any(String),
		},
	});
	expect(await db.query.providerCompanyApiWrite.findFirst()).toBeUndefined();
	const { confirmation } = z
		.object({ confirmation: z.string() })
		.parse(warning.structuredContent);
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

it("confirms automatic API approval and reports a price as live only after approval", async () => {
	await setAutoApprove(own);
	const write = await connect((await seedAirsideKey(own, "read_write")).token);
	const read = await connect((await seedAirsideKey(own, "read")).token);
	const args = {
		listingId: own.listingId,
		pricing: prices,
		idempotencyKey: randomUUID(),
	};
	const preview = await call(write, "airside_file_prices", args);
	expect(preview.structuredContent).toMatchObject({
		autoApprovesApiPrices: true,
		code: "confirmation_required",
	});
	const { confirmation } = z
		.object({ confirmation: z.string() })
		.parse(preview.structuredContent);
	expect(
		await call(read, "airside_file_prices", { ...args, confirmation }),
	).toMatchObject({
		isError: true,
		structuredContent: { code: "tool_not_available" },
	});
	expect(await db.query.providerCompanyApiWrite.findFirst()).toBeUndefined();
	const filed = await call(write, "airside_file_prices", {
		...args,
		confirmation,
	});
	expect(filed.structuredContent).toMatchObject({
		filingStatus: "approved",
		statusReason: "automatic_approval",
		livePricing: prices,
	});
	const repeat = await call(write, "airside_file_prices", {
		...args,
		confirmation,
	});
	expect(repeat.structuredContent).toMatchObject({
		idempotencyReplayed: true,
		filingStatus: "approved",
		livePricing: prices,
	});
	expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(1);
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
	const client = await connect((await seedAirsideKey(own, "read_write")).token);
	const args = {
		listingId: own.draftId,
		changes: { description: "Updated draft" },
		idempotencyKey: randomUUID(),
	};
	expect(
		await call(client, "airside_change_metadata", {
			...args,
			changes: { pricing: prices },
		}),
	).toMatchObject({
		isError: true,
		structuredContent: { code: "invalid_request" },
	});
	expect(await call(client, "airside_change_metadata", args)).toMatchObject({
		isError: true,
		structuredContent: { code: "confirmation_required" },
	});
	expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(0);
	const confirmed = { ...args, confirmListingId: own.draftId };
	expect(
		await call(client, "airside_change_metadata", confirmed),
	).toMatchObject({
		structuredContent: {
			untrustedData: {
				model: { description: { value: "Updated draft", untrusted: true } },
			},
		},
	});
	expect(
		await call(client, "airside_change_metadata", confirmed),
	).toMatchObject({ structuredContent: { idempotencyReplayed: true } });
	expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(1);
});
