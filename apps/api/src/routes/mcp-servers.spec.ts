import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";
import { MAX_MCP_SERVERS } from "@llmgateway/shared";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { assertSafeResolvedUserUrl } from "@llmgateway/shared/url-safety-node";

vi.mock(import("@llmgateway/shared/url-safety-node"), async (load) => ({
	...(await load()),
	assertSafeResolvedUserUrl: vi.fn(async (url: string) => new URL(url)),
}));

const path = "/mcp-servers/registry-org";
const grant = {
	projectId: "registry-project",
	apiKeyId: "registry-key",
	teamId: "registry-team",
	tools: ["search"],
};
const body = { url: "https://tools.example.com/mcp", grants: [grant] };

describe("MCP server registry", () => {
	let cookie: string;
	beforeEach(async () => {
		cookie = await createTestUser();
		await db.insert(tables.organization).values(
			["registry-org", "foreign"].map((id) => ({
				id,
				name: id,
				billingEmail: `${id}@example.com`,
			})),
		);
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: "registry-org",
			role: "admin",
		});
		await db.insert(tables.project).values([
			{ id: grant.projectId, name: "Tools", organizationId: "registry-org" },
			{ id: "foreign-project", name: "Other", organizationId: "foreign" },
		]);
		await db.insert(tables.apiKey).values(
			[grant.projectId, "foreign-project"].map((projectId, i) => ({
				id: i ? "foreign-key" : grant.apiKeyId,
				projectId,
				createdBy: "test-user-id",
				description: "Test key",
				...hashApiKeyForStorage(`fixture-${i}`),
			})),
		);
		await db.insert(tables.organizationTeam).values({
			id: grant.teamId,
			organizationId: "registry-org",
			name: "Tools",
		});
		await db
			.insert(tables.organizationTeamProject)
			.values({ teamId: grant.teamId, projectId: grant.projectId });
	});
	afterEach(async () => {
		vi.clearAllMocks();
		vi.restoreAllMocks();
		await deleteAll();
	});

	function request(method: string, url: string, value?: unknown) {
		return app.request(url, {
			method,
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify(value),
		});
	}

	test("defaults to disabled, replaces credentials, and deletes without exposing secrets", async () => {
		const bearerToken = crypto.randomUUID();
		const put = await request("PUT", `${path}/docs`, { ...body, bearerToken });
		expect(put.status).toBe(200);
		expect((await put.text()).includes(bearerToken)).toBe(false);
		const row = await db.query.mcpServer.findFirst({
			where: { organizationId: "registry-org" },
		});
		expect(
			Boolean(
				row?.bearerCiphertext && !row.bearerCiphertext.includes(bearerToken),
			),
		).toBe(true);
		expect(await (await request("GET", path)).json()).toEqual({
			servers: [
				{ ...body, alias: "docs", enabled: false, hasBearerToken: true },
			],
		});
		expect(
			(await request("PUT", `${path}/docs`, { ...body, enabled: true })).status,
		).toBe(200);
		expect(await (await request("GET", path)).json()).toEqual({
			servers: [
				{ ...body, alias: "docs", enabled: true, hasBearerToken: false },
			],
		});
		expect((await request("DELETE", `${path}/docs`)).status).toBe(200);
		expect(await (await request("GET", path)).json()).toEqual({ servers: [] });
	});

	test("an organization admin cannot read or change another registry", async () => {
		const foreign = "/mcp-servers/foreign";
		const grants = [
			{
				projectId: "foreign-project",
				apiKeyId: "foreign-key",
				tools: ["search"],
			},
		];
		const [original] = await db
			.insert(tables.mcpServer)
			.values({
				organizationId: "foreign",
				alias: "docs",
				url: body.url,
				grants,
			})
			.returning();
		expect(await (await request("GET", path)).json()).toEqual({ servers: [] });
		expect((await request("GET", foreign)).status).toBe(403);
		expect(
			(
				await request("PUT", `${foreign}/docs`, {
					...body,
					grants,
					enabled: true,
				})
			).status,
		).toBe(403);
		expect((await request("DELETE", `${foreign}/docs`)).status).toBe(403);
		expect(assertSafeResolvedUserUrl).not.toHaveBeenCalled();
		expect(
			await db.query.mcpServer.findMany({
				where: { organizationId: "foreign" },
			}),
		).toEqual([original]);
	});

	test("denies project-admin management before DNS", async () => {
		await db
			.update(tables.userOrganization)
			.set({ role: "project_admin" })
			.where(eq(tables.userOrganization.organizationId, "registry-org"));
		for (const base of [path, "/mcp-servers/foreign"]) {
			expect((await request("GET", base)).status).toBe(403);
			expect((await request("PUT", `${base}/docs`, body)).status).toBe(403);
			expect((await request("DELETE", `${base}/docs`)).status).toBe(403);
		}
		expect(assertSafeResolvedUserUrl).not.toHaveBeenCalled();
	});

	test("rejects unsafe URLs, implicit or foreign grants and arbitrary headers", async () => {
		for (const url of [
			"http://tools.example.com",
			"https://127.0.0.1/rpc",
			"https://user@tools.example.com/",
			`${body.url}?query=1`,
			`${body.url}#fragment`,
		]) {
			expect(
				(await request("PUT", `${path}/docs`, { ...body, url })).status,
			).toBe(400);
		}
		expect(assertSafeResolvedUserUrl).not.toHaveBeenCalled();
		vi.mocked(assertSafeResolvedUserUrl).mockRejectedValueOnce(
			new Error("private DNS result"),
		);
		expect((await request("PUT", `${path}/docs`, body)).status).toBe(400);
		for (const change of [
			{ headers: {} },
			{ grants: [] },
			...[
				{ projectId: grant.projectId, tools: ["search"] },
				{ ...grant, tools: ["*"] },
				{ ...grant, teamId: "foreign-team" },
				{ ...grant, apiKeyId: "foreign-key" },
				{
					projectId: "foreign-project",
					apiKeyId: "foreign-key",
					tools: ["search"],
				},
			].map((item) => ({ grants: [item] })),
		]) {
			expect(
				(await request("PUT", `${path}/docs`, { ...body, ...change })).status,
			).toBe(400);
		}
		expect(await (await request("GET", path)).json()).toEqual({ servers: [] });
	});

	test("bounds registration DNS and never commits a delayed result", async () => {
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
			timeout(ms === 3000 ? 10 : ms),
		);
		let resolve!: (url: URL) => void;
		const pending = new Promise<URL>((done) => {
			resolve = done;
		});
		vi.mocked(assertSafeResolvedUserUrl).mockReturnValueOnce(pending);
		expect((await request("PUT", `${path}/docs`, body)).status).toBe(400);
		resolve(new URL(body.url));
		expect(await (await request("GET", path)).json()).toEqual({ servers: [] });
	});

	test("enforces the server bound even on concurrent registrations", async () => {
		const responses = await Promise.all(
			Array.from({ length: MAX_MCP_SERVERS + 1 }, (_, i) =>
				request("PUT", `${path}/docs-${i}`, body),
			),
		);
		expect(
			responses.filter((response) => response.status === 200),
		).toHaveLength(MAX_MCP_SERVERS);
		expect(
			responses.filter((response) => response.status === 409),
		).toHaveLength(1);
	});
});
