import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";

describe("project guardrails API", () => {
	let token: string;

	afterEach(async () => {
		await deleteAll();
	});

	beforeEach(async () => {
		token = await createTestUser();

		await db.insert(tables.organization).values({
			id: "test-org-id",
			name: "Test Organization",
			billingEmail: "test@example.com",
			plan: "enterprise",
		});

		await db.insert(tables.userOrganization).values({
			id: "test-user-org-id",
			userId: "test-user-id",
			organizationId: "test-org-id",
		});

		await db.insert(tables.project).values([
			{
				id: "test-project-id",
				name: "Test Project",
				organizationId: "test-org-id",
			},
			{
				id: "other-project-id",
				name: "Other Project",
				organizationId: "test-org-id",
			},
		]);
	});

	function authed(path: string, init: RequestInit = {}) {
		return app.request(path, {
			...init,
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
		});
	}

	test("requires authentication", async () => {
		const res = await app.request(
			"/guardrails/projects/test-project-id/config",
		);
		expect(res.status).toBe(401);
	});

	test("developers cannot manage project guardrails", async () => {
		await db
			.update(tables.userOrganization)
			.set({ role: "developer" })
			.where(eq(tables.userOrganization.id, "test-user-org-id"));

		const res = await authed("/guardrails/projects/test-project-id/config");
		expect(res.status).toBe(403);
	});

	test("non-enterprise organizations are rejected", async () => {
		await db
			.update(tables.organization)
			.set({ plan: "pro" })
			.where(eq(tables.organization.id, "test-org-id"));

		const res = await authed("/guardrails/projects/test-project-id/config");
		expect(res.status).toBe(403);
	});

	test("rejects a project outside the user's organizations", async () => {
		await db.insert(tables.organization).values({
			id: "foreign-org-id",
			name: "Foreign Organization",
			billingEmail: "foreign@example.com",
			plan: "enterprise",
		});
		await db.insert(tables.project).values({
			id: "foreign-project-id",
			name: "Foreign Project",
			organizationId: "foreign-org-id",
		});

		const res = await authed("/guardrails/projects/foreign-project-id/config");
		expect(res.status).toBe(403);
	});

	test("output screening is opt-in, survives partial updates and resets to off", async () => {
		const path = "/guardrails/config/test-org-id";
		const update = (body: unknown) =>
			authed(path, { method: "PUT", body: JSON.stringify(body) });
		const outputScreening = {
			enabled: true,
			webhookUrl: "https://policy.example.com/verdict",
		};
		expect(
			(await (await update({ enabled: true })).json()).outputScreening,
		).toBeNull();
		expect(
			(await (await update({ outputScreening })).json()).outputScreening,
		).toEqual(outputScreening);
		expect(
			(await (await update({ maxFileSizeMb: 7 })).json()).outputScreening,
		).toEqual(outputScreening);
		expect(
			(await (await update({ outputScreening: null })).json()).outputScreening,
		).toBeNull();
		await update({ outputScreening });
		expect(
			(await (await authed(`${path}/reset`, { method: "POST" })).json())
				.outputScreening,
		).toBeNull();
	});

	test("rejects unsafe webhook targets without saving them", async () => {
		const path = "/guardrails/projects/test-project-id/config";
		for (const webhookUrl of [
			"http://policy.example.com",
			"https://127.0.0.1",
			"https://[::1]",
			"https://metadata.google.internal",
			"https://user@policy.example.com",
			"https://policy.example.com/?token=bad",
			"https://policy.example.com:8080",
			`https://policy.example.com/${"x".repeat(2048)}`,
		]) {
			const result = await authed(path, {
				method: "PUT",
				body: JSON.stringify({
					outputScreening: { enabled: true, webhookUrl },
				}),
			});
			expect(result.status).toBe(400);
		}
		expect(await (await authed(path)).json()).toBeNull();
	});

	test("requires a screening choice when overriding a screened organization", async () => {
		const path = "/guardrails/projects/test-project-id/config";
		const update = (body: unknown) =>
			authed(path, { method: "PUT", body: JSON.stringify(body) });
		const outputScreening = {
			enabled: true,
			webhookUrl: "https://policy.example.com/verdict",
		};
		await authed("/guardrails/config/test-org-id", {
			method: "PUT",
			body: JSON.stringify({ outputScreening }),
		});
		expect((await update({ inheritOrganization: false })).status).toBe(400);
		expect(await (await authed(path)).json()).toBeNull();
		await update({ enabled: true });
		expect((await update({ inheritOrganization: false })).status).toBe(400);
		expect((await (await authed(path)).json()).inheritOrganization).toBe(true);
		const explicit = await update({
			inheritOrganization: false,
			outputScreening: { enabled: true },
		});
		expect((await explicit.json()).outputScreening).toEqual({ enabled: true });
		const reset = await authed(`${path}/reset`, { method: "POST" });
		expect(await reset.json()).toMatchObject({
			inheritOrganization: true,
			outputScreening: null,
		});
		const inherited = await authed(
			"/guardrails/projects/test-project-id/inherited",
		);
		expect((await inherited.json()).config.outputScreening).toEqual(
			outputScreening,
		);
		expect(
			(await update({ inheritOrganization: false, outputScreening: null }))
				.status,
		).toBe(200);
	});

	test("project admins can opt into local screening but not export responses", async () => {
		const path = "/guardrails/projects/test-project-id";
		const outputScreening = {
			enabled: true,
			webhookUrl: "https://policy.example.com/verdict",
		};
		for (const endpoint of [
			"/guardrails/config/test-org-id",
			`${path}/config`,
		]) {
			const saved = await authed(endpoint, {
				method: "PUT",
				body: JSON.stringify({ outputScreening }),
			});
			expect((await saved.json()).outputScreening).toEqual(outputScreening);
		}
		await db
			.update(tables.userOrganization)
			.set({ role: "project_admin" })
			.where(eq(tables.userOrganization.id, "test-user-org-id"));
		await db.insert(tables.userProject).values({
			userOrganizationId: "test-user-org-id",
			projectId: "test-project-id",
		});
		const inherited = await authed(`${path}/inherited`);
		expect((await inherited.json()).config.outputScreening).toEqual({
			enabled: true,
		});
		const project = await authed(`${path}/config`);
		expect((await project.json()).outputScreening).toEqual({ enabled: true });
		const partial = await authed(`${path}/config`, {
			method: "PUT",
			body: JSON.stringify({ maxFileSizeMb: 7 }),
		});
		expect((await partial.json()).outputScreening).toEqual({ enabled: true });
		const stored = await db.query.guardrailConfig.findFirst({
			where: { projectId: { eq: "test-project-id" } },
		});
		expect(stored?.outputScreening).toEqual(outputScreening);
		const update = (webhookUrl?: string) =>
			authed("/guardrails/projects/test-project-id/config", {
				method: "PUT",
				body: JSON.stringify({
					inheritOrganization: false,
					outputScreening: { enabled: true, webhookUrl },
				}),
			});
		expect((await update("https://policy.example.com/verdict")).status).toBe(
			403,
		);
		expect((await update()).status).toBe(200);
	});

	test("project config starts empty and defaults to inheriting", async () => {
		const res = await authed("/guardrails/projects/test-project-id/config");
		expect(res.status).toBe(200);
		expect(await res.json()).toBeNull();

		const saved = await authed("/guardrails/projects/test-project-id/config", {
			method: "PUT",
			body: JSON.stringify({ enabled: true }),
		});
		expect(saved.status).toBe(200);

		const body = await saved.json();
		expect(body.projectId).toBe("test-project-id");
		expect(body.organizationId).toBe("test-org-id");
		expect(body.inheritOrganization).toBe(true);
	});

	test("organization and project configs are stored separately", async () => {
		await authed("/guardrails/config/test-org-id", {
			method: "PUT",
			body: JSON.stringify({ enabled: true, maxFileSizeMb: 25 }),
		});
		await authed("/guardrails/projects/test-project-id/config", {
			method: "PUT",
			body: JSON.stringify({
				inheritOrganization: false,
				enabled: true,
				maxFileSizeMb: 5,
			}),
		});

		const orgConfig = await (
			await authed("/guardrails/config/test-org-id")
		).json();
		expect(orgConfig.projectId).toBeNull();
		expect(orgConfig.maxFileSizeMb).toBe(25);

		const projectConfig = await (
			await authed("/guardrails/projects/test-project-id/config")
		).json();
		expect(projectConfig.maxFileSizeMb).toBe(5);
		expect(projectConfig.inheritOrganization).toBe(false);
	});

	test("classifier model defaults to Jev and accepts only decision models", async () => {
		const created = await (
			await authed("/guardrails/config/test-org-id", {
				method: "PUT",
				body: JSON.stringify({ enabled: true }),
			})
		).json();
		expect(created.classifierModel).toBe("jev-1.14.0");

		const rejected = await authed("/guardrails/config/test-org-id", {
			method: "PUT",
			body: JSON.stringify({ classifierModel: "gpt-4o-mini" }),
		});
		expect(rejected.status).toBe(400);

		const updated = await (
			await authed("/guardrails/config/test-org-id", {
				method: "PUT",
				body: JSON.stringify({ classifierModel: "typesafe/jev-1.13.0" }),
			})
		).json();
		expect(updated.classifierModel).toBe("typesafe/jev-1.13.0");
	});

	test("rules are scoped to the level they were created on", async () => {
		const orgRule = await (
			await authed("/guardrails/rules/test-org-id", {
				method: "POST",
				body: JSON.stringify({
					name: "Org rule",
					type: "blocked_terms",
					config: {
						type: "blocked_terms",
						terms: ["org"],
						matchType: "contains",
						caseSensitive: false,
					},
				}),
			})
		).json();
		expect(orgRule.projectId).toBeNull();

		const projectRule = await (
			await authed("/guardrails/projects/test-project-id/rules", {
				method: "POST",
				body: JSON.stringify({
					name: "Project rule",
					type: "blocked_terms",
					config: {
						type: "blocked_terms",
						terms: ["project"],
						matchType: "contains",
						caseSensitive: false,
					},
				}),
			})
		).json();
		expect(projectRule.projectId).toBe("test-project-id");

		const orgRules = await (
			await authed("/guardrails/rules/test-org-id")
		).json();
		expect(orgRules.rules.map((r: { name: string }) => r.name)).toEqual([
			"Org rule",
		]);

		const projectRules = await (
			await authed("/guardrails/projects/test-project-id/rules")
		).json();
		expect(projectRules.rules.map((r: { name: string }) => r.name)).toEqual([
			"Project rule",
		]);

		// A project route must not reach an organization rule, nor another
		// project's rule.
		const crossScope = await authed(
			`/guardrails/projects/test-project-id/rules/${orgRule.id}`,
			{ method: "DELETE" },
		);
		expect(crossScope.status).toBe(404);

		const otherProject = await authed(
			`/guardrails/projects/other-project-id/rules/${projectRule.id}`,
			{ method: "PATCH", body: JSON.stringify({ enabled: false }) },
		);
		expect(otherProject.status).toBe(404);

		const orgRouteOnProjectRule = await authed(
			`/guardrails/rules/test-org-id/${projectRule.id}`,
			{ method: "DELETE" },
		);
		expect(orgRouteOnProjectRule.status).toBe(404);
	});

	test("regex patterns are validated when a rule is saved", async () => {
		// Built at runtime so static analysis does not flag the fixture as ReDoS.
		const nested = ["(a+)", "+$"].join("");
		const regexRule = (pattern: string) => ({
			name: "Regex rule",
			type: "custom_regex",
			config: { type: "custom_regex", pattern },
		});

		const invalid = await authed("/guardrails/rules/test-org-id", {
			method: "POST",
			body: JSON.stringify(regexRule("(unclosed")),
		});
		expect(invalid.status).toBe(400);
		expect(await invalid.text()).toContain("Invalid regular expression");

		const dangerous = await authed(
			"/guardrails/projects/test-project-id/rules",
			{ method: "POST", body: JSON.stringify(regexRule(nested)) },
		);
		expect(dangerous.status).toBe(400);
		expect(await dangerous.text()).toContain("backtrack catastrophically");

		const blockedTerms = await authed("/guardrails/rules/test-org-id", {
			method: "POST",
			body: JSON.stringify({
				name: "Blocked regex terms",
				type: "blocked_terms",
				config: {
					type: "blocked_terms",
					terms: ["secret-\\d+", nested],
					matchType: "regex",
					caseSensitive: false,
				},
			}),
		});
		expect(blockedTerms.status).toBe(400);

		// Blank terms never match, so they do not fail the regex check.
		const blankTerms = await authed("/guardrails/rules/test-org-id", {
			method: "POST",
			body: JSON.stringify({
				name: "Blocked regex terms with blanks",
				type: "blocked_terms",
				config: {
					type: "blocked_terms",
					terms: ["", "   ", "secret-\\d+"],
					matchType: "regex",
					caseSensitive: false,
				},
			}),
		});
		expect(blankTerms.status).toBe(200);

		const card = await authed("/guardrails/rules/test-org-id", {
			method: "POST",
			body: JSON.stringify(regexRule("(?:\\d{4}[- ]?){3}\\d{4}")),
		});
		expect(card.status).toBe(200);
		const { id } = await card.json();

		const update = await authed(`/guardrails/rules/test-org-id/${id}`, {
			method: "PATCH",
			body: JSON.stringify({
				config: { type: "custom_regex", pattern: nested },
			}),
		});
		expect(update.status).toBe(400);

		const stored = await db.query.guardrailRule.findFirst({
			where: { id: { eq: id } },
		});
		expect(stored?.config).toEqual({
			type: "custom_regex",
			pattern: "(?:\\d{4}[- ]?){3}\\d{4}",
		});
	});

	test("project overrides are listed for the organization", async () => {
		const empty = await (
			await authed("/guardrails/config/test-org-id/project-overrides")
		).json();
		expect(empty.projects).toEqual([]);

		await authed("/guardrails/projects/test-project-id/config", {
			method: "PUT",
			body: JSON.stringify({ inheritOrganization: true, enabled: true }),
		});

		const stillInheriting = await (
			await authed("/guardrails/config/test-org-id/project-overrides")
		).json();
		expect(stillInheriting.projects).toEqual([]);

		await authed("/guardrails/projects/test-project-id/config", {
			method: "PUT",
			body: JSON.stringify({ inheritOrganization: false }),
		});

		const overrides = await (
			await authed("/guardrails/config/test-org-id/project-overrides")
		).json();
		expect(overrides.projects).toEqual([
			{ id: "test-project-id", name: "Test Project", enabled: true },
		]);
	});

	test("resetting a project config keeps it project-scoped", async () => {
		await authed("/guardrails/projects/test-project-id/config", {
			method: "PUT",
			body: JSON.stringify({ inheritOrganization: false, maxFileSizeMb: 99 }),
		});

		const reset = await (
			await authed("/guardrails/projects/test-project-id/config/reset", {
				method: "POST",
			})
		).json();

		expect(reset.projectId).toBe("test-project-id");
		expect(reset.inheritOrganization).toBe(true);
		expect(reset.maxFileSizeMb).toBe(10);
	});

	test("resetting keeps exactly one config row for the scope", async () => {
		await authed("/guardrails/config/test-org-id", {
			method: "PUT",
			body: JSON.stringify({ maxFileSizeMb: 42 }),
		});

		const before = await db.query.guardrailConfig.findFirst({
			where: { organizationId: { eq: "test-org-id" } },
		});

		await authed("/guardrails/config/test-org-id/reset", { method: "POST" });

		// Reset updates in place, so the scope is never left without a config and
		// the row keeps its identity.
		const rows = await db.query.guardrailConfig.findMany({
			where: { organizationId: { eq: "test-org-id" } },
		});
		expect(rows).toHaveLength(1);
		expect(rows[0].id).toBe(before!.id);
		expect(rows[0].maxFileSizeMb).toBe(10);
	});
});
