import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

type LogInsert = typeof tables.log.$inferInsert;

const ORG_ID = "pk-org";
const PROJECT_ID = "pk-project";
const PLATFORM_KEY_ID = "pk-platform-key";
const OWN_KEY_ID = "pk-own-key";

describe("provider key ids on customer log reads", () => {
	let cookie: string;

	beforeEach(async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "admin@example.com");
		cookie = await createTestUser();
		await db.insert(tables.organization).values([
			{
				id: ORG_ID,
				name: "Test Organization",
				billingEmail: "test@example.com",
			},
			{
				id: "pk-other-org",
				name: "Other Organization",
				billingEmail: "test@example.com",
			},
		]);
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: ORG_ID,
		});
		await db.insert(tables.project).values({
			id: PROJECT_ID,
			name: "Test Project",
			organizationId: ORG_ID,
		});
		await db.insert(tables.apiKey).values({
			id: "pk-api-key",
			...hashApiKeyForStorage("pk-token"),
			projectId: PROJECT_ID,
			description: "Test API Key",
			createdBy: "test-user-id",
		});
		await db.insert(tables.providerKey).values([
			{
				id: PLATFORM_KEY_ID,
				...encryptProviderKeyForStorage("test-token", PLATFORM_KEY_ID, null),
				provider: "openai",
				managed: true,
			},
			{
				id: OWN_KEY_ID,
				...encryptProviderKeyForStorage("test-token", OWN_KEY_ID, ORG_ID),
				provider: "openai",
				organizationId: ORG_ID,
			},
			{
				id: "pk-other-key",
				...encryptProviderKeyForStorage(
					"test-token",
					"pk-other-key",
					"pk-other-org",
				),
				provider: "openai",
				organizationId: "pk-other-org",
			},
		]);
		await db.insert(tables.log).values([
			logRow("platform", {
				providerKeyId: PLATFORM_KEY_ID,
				usedMode: "credits",
			}),
			logRow("own", { providerKeyId: OWN_KEY_ID, usedMode: "api-keys" }),
			logRow("env", { providerKeyId: null, usedMode: "credits" }),
		]);
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteAll();
	});

	function logRow(name: string, overrides: Partial<LogInsert>): LogInsert {
		return {
			id: `pk-log-${name}`,
			requestId: `pk-request-${name}`,
			organizationId: ORG_ID,
			projectId: PROJECT_ID,
			apiKeyId: "pk-api-key",
			duration: 100,
			requestedModel: "gpt-4o-mini",
			requestedProvider: "openai",
			usedModel: "openai/gpt-4o-mini",
			usedProvider: "openai",
			responseSize: 10,
			content: `content ${name}`,
			finishReason: "stop",
			mode: "hybrid",
			usedMode: "credits",
			...overrides,
		};
	}

	async function get(path: string) {
		const res = await app.request(path, { headers: { Cookie: cookie } });
		const text = await res.text();
		return { status: res.status, text, body: JSON.parse(text) };
	}

	/** One stored row as the list and both single-row lookups return it. */
	async function read(name: string) {
		const [list, byId, byRequestId] = await Promise.all([
			get(`/logs?projectId=${PROJECT_ID}`),
			get(`/logs/pk-log-${name}`),
			get(`/logs/pk-request-${name}`),
		]);
		return {
			texts: [list.text, byId.text, byRequestId.text],
			rows: [
				list.body.logs.find(
					(log: { id: string }) => log.id === `pk-log-${name}`,
				),
				byId.body.log,
				byRequestId.body.log,
			],
		};
	}

	test("leaves out the id of a platform key", async () => {
		const { texts, rows } = await read("platform");
		for (const row of rows) {
			expect(row).toMatchObject({
				providerKeyId: null,
				usedMode: "credits",
				usedProvider: "openai",
				content: "content platform",
			});
		}
		for (const text of texts) {
			expect(text).not.toContain(PLATFORM_KEY_ID);
		}
	});

	test.each([
		["a failed request", { hasError: true, finishReason: "upstream_error" }],
		["our own inference provider", { usedProvider: "llmgateway" }],
		[
			"a row that does not say whose key it was",
			{ usedMode: "unknown" as LogInsert["usedMode"] },
		],
	])("leaves out the id of a platform key on %s", async (_name, overrides) => {
		await db
			.insert(tables.log)
			.values(
				logRow("variant", { providerKeyId: PLATFORM_KEY_ID, ...overrides }),
			);
		const { texts, rows } = await read("variant");
		for (const row of rows) {
			expect(row.providerKeyId).toBeNull();
		}
		for (const text of texts) {
			expect(text).not.toContain(PLATFORM_KEY_ID);
		}
	});

	test("keeps the id of the customer's own key", async () => {
		for (const row of (await read("own")).rows) {
			expect(row.providerKeyId).toBe(OWN_KEY_ID);
		}
	});

	test("keeps null when no stored key served the request", async () => {
		for (const row of (await read("env")).rows) {
			expect(row.providerKeyId).toBeNull();
		}
	});

	test("filters by a platform key like by a key that does not exist", async () => {
		const [platform, missing] = await Promise.all([
			get(`/logs?providerKeyId=${PLATFORM_KEY_ID}`),
			get("/logs?providerKeyId=pk-missing"),
		]);
		expect(missing.status).toBe(404);
		expect(platform).toEqual(missing);
	});

	test("still filters by the customer's own key", async () => {
		const { status, body } = await get(`/logs?providerKeyId=${OWN_KEY_ID}`);
		expect(status).toBe(200);
		expect(body.logs.map((log: { id: string }) => log.id)).toEqual([
			"pk-log-own",
		]);
	});

	test("still refuses the key of another organization", async () => {
		const { status, body } = await get("/logs?providerKeyId=pk-other-key");
		expect(status).toBe(403);
		expect(body.message).toBe("You don't have access to this provider key");
	});

	test("admin pages keep the stored id", async () => {
		const mapping = "model=openai/gpt-4o-mini&provider=openai";
		await db.insert(tables.log).values(
			logRow("failed", {
				providerKeyId: PLATFORM_KEY_ID,
				hasError: true,
				finishReason: "upstream_error",
				unifiedFinishReason: "upstream_error",
				errorDetails: {
					statusCode: 500,
					statusText: "Internal Server Error",
					responseText: "failed",
				},
			}),
		);
		const { status, body } = await get(
			`/admin/unstable-mappings/errors?${mapping}&groupByKey=true`,
		);
		expect(status).toBe(200);
		expect(body.errors[0].providerKeyId).toBe(PLATFORM_KEY_ID);
	});
});
