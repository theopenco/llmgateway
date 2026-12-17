import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

vi.mock("node:dns/promises", async (importOriginal) => {
	const dns = await importOriginal<Record<string, unknown>>();
	return {
		...dns,
		lookup: async (host: string) => {
			if (host === "retry.example" || host === "missing.example") {
				throw Object.assign(new Error("DNS failure"), {
					code: host === "retry.example" ? "EAI_AGAIN" : "ENOTFOUND",
				});
			}
			return [
				{
					address: host === "agent.example" ? "1.1.1.1" : "10.0.0.1",
					family: 4,
				},
			];
		},
	};
});

const path = "/projects/project/a2a-agents";
const card = {
	protocolVersion: "0.3.0",
	name: "Translator",
	description: "Translate text",
	version: "1.0.0",
	url: "https://agent.example/rpc",
	capabilities: { streaming: false },
	defaultInputModes: ["text/plain"],
	defaultOutputModes: ["text/plain"],
	skills: [
		{
			id: "translate",
			name: "Translate",
			description: "Translate text",
			tags: ["text"],
		},
	],
};
const registration = { id: "translator", card };
const policy = {
	enabled: true,
	allowedKeyIds: ["project-key"],
	allowedTeamIds: ["team"],
};

describe("project A2A registry", () => {
	let cookie: string;
	function call(method: string, url: string, body?: unknown) {
		return app.request(url, {
			method,
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	beforeEach(async () => {
		cookie = await createTestUser();
		await db.insert(tables.organization).values([
			{ id: "org", name: "Test", billingEmail: "test@example.com" },
			{ id: "other", name: "Other", billingEmail: "other@example.com" },
		]);
		await db
			.insert(tables.userOrganization)
			.values({ userId: "test-user-id", organizationId: "org", role: "owner" });
		for (const [projectId, organizationId] of [
			["project", "org"],
			["sibling", "org"],
			["foreign", "other"],
		]) {
			await db
				.insert(tables.project)
				.values({ id: projectId, name: projectId, organizationId });
			await db.insert(tables.apiKey).values({
				id: `${projectId}-key`,
				projectId,
				description: "fixture",
				createdBy: "test-user-id",
				...hashApiKeyForStorage(`${projectId}-token`),
			});
		}
		await db.insert(tables.organizationTeam).values([
			{ id: "team", name: "Translation", organizationId: "org" },
			{ id: "unassigned", name: "Other", organizationId: "org" },
			{ id: "foreign-team", name: "Foreign", organizationId: "other" },
		]);
		await db
			.insert(tables.organizationTeamProject)
			.values({ teamId: "team", projectId: "project" });
	});
	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteAll();
	});

	async function register(url = card.url) {
		const created = await call("POST", path, {
			...registration,
			card: { ...card, url },
		});
		expect(created.status, await created.clone().text()).toBe(201);
		const { agent } = await created.json();
		expect(agent).toMatchObject({
			id: "translator",
			registrationId: expect.any(String),
			enabled: false,
			allowedKeyIds: [],
			allowedTeamIds: [],
		});
		return `${path}/translator?registrationId=${encodeURIComponent(agent.registrationId)}`;
	}

	test("registers disabled, scopes duplicate IDs to the project and replaces grants atomically", async () => {
		const item = await register();
		expect((await call("POST", path, registration)).status).toBe(409);
		expect(
			(await call("POST", "/projects/sibling/a2a-agents", registration)).status,
		).toBe(201);
		const updated = await call("PUT", item, policy);
		expect(updated.status).toBe(200);
		const listed = await call("GET", path);
		expect(await listed.json()).toMatchObject({
			agents: [
				{
					id: "translator",
					...policy,
					card: { name: card.name, url: card.url, skills: card.skills },
				},
			],
		});
		expect((await call("DELETE", item)).status).toBe(200);
		expect(await (await call("GET", path)).json()).toEqual({ agents: [] });
		expect((await call("PUT", item, policy)).status).toBe(404);
	});

	test("stale grants and deletes cannot target a replacement registration", async () => {
		const original = await register();
		expect((await call("DELETE", original)).status).toBe(200);
		const url = "https://agent.example/replacement";
		const replacement = await register(url);
		expect(replacement).not.toBe(original);
		for (const method of ["PUT", "DELETE"]) {
			const body = method === "PUT" ? policy : undefined;
			expect((await call(method, `${path}/translator`, body)).status).toBe(400);
			expect((await call(method, original, body)).status).toBe(404);
		}
		const { agents } = await (await call("GET", path)).json();
		expect(agents).toMatchObject([
			{ enabled: false, allowedKeyIds: [], allowedTeamIds: [], card: { url } },
		]);
		expect(replacement).toBe(
			`${path}/translator?registrationId=${encodeURIComponent(agents[0].registrationId)}`,
		);
	});

	test("denies foreign projects and non-admin members, including registry reads", async () => {
		expect((await app.request(path)).status).toBe(401);
		expect(
			(await call("POST", "/projects/foreign/a2a-agents", registration)).status,
		).toBe(404);
		const item = await register();
		const before = await db.query.a2aAgent.findMany();
		await db
			.update(tables.userOrganization)
			.set({ role: "developer" })
			.where(eq(tables.userOrganization.organizationId, "org"));
		for (const method of ["GET", "POST", "PUT", "DELETE"]) {
			const single = method === "PUT" || method === "DELETE";
			const response = await call(
				method,
				single ? item : path,
				method === "POST"
					? registration
					: method === "PUT"
						? policy
						: undefined,
			);
			expect(response.status).toBe(404);
		}
		expect(await db.query.a2aAgent.findMany()).toEqual(before);
	});

	test("rejects broad, unassigned, sibling and cross-tenant grants", async () => {
		for (const invalid of [
			{ enabled: true },
			{ ...policy, allowedKeyIds: ["sibling-key"] },
			{ ...policy, allowedKeyIds: ["foreign-key"] },
			{ ...policy, allowedTeamIds: ["foreign-team"] },
			{ ...policy, allowedTeamIds: ["unassigned"] },
		]) {
			expect(
				(await call("POST", path, { ...registration, ...invalid })).status,
			).toBe(400);
		}
	});

	test("requires text/plain in both default modes", async () => {
		for (const field of ["defaultInputModes", "defaultOutputModes"]) {
			const response = await call("POST", path, {
				...registration,
				card: { ...card, [field]: ["text"] },
			});
			expect(response.status).toBe(400);
		}
	});

	test("distinguishes transient DNS failures from missing records", async () => {
		for (const [url, status] of [
			["https://retry.example", 503],
			["https://missing.example", 400],
		] as const) {
			const response = await call("POST", path, {
				...registration,
				card: { ...card, url },
			});
			expect(response.status).toBe(status);
		}
		expect(await (await call("GET", path)).json()).toEqual({ agents: [] });
	});

	test("rejects private DNS, non-HTTPS and credential-bearing URLs even with relaxed provider settings", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		for (const url of [
			"http://agent.example",
			"https://127.0.0.1",
			"https://private.example",
			"https://user@agent.example",
			"https://agent.example/?token=x",
			"https://agent.example:9443/",
		]) {
			expect(
				(await call("POST", path, { ...registration, card: { ...card, url } }))
					.status,
			).toBe(400);
		}
		expect(
			(
				await call("POST", path, {
					...registration,
					card: { ...card, defaultInputModes: ["image/png"] },
				})
			).status,
		).toBe(400);
		expect(
			(
				await call("POST", path, {
					...registration,
					card: { ...card, security: [{ bearer: [] }] },
				})
			).status,
		).toBe(400);
		expect(await (await call("GET", path)).json()).toEqual({ agents: [] });
	});
});
