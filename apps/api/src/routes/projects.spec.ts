import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { projectBudgetUnchanged } from "@/lib/project-budget.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { cdb, db, eq, isCachingEnabled, sql, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

describe("projects route", () => {
	let token: string;

	beforeEach(async () => {
		token = await createTestUser();

		await db.insert(tables.organization).values({
			id: "test-org-id",
			name: "Test Organization",
			billingEmail: "test@example.com",
		});

		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: "test-org-id",
			role: "owner",
		});

		await db.insert(tables.project).values({
			id: "test-project-id",
			name: "Test Project",
			organizationId: "test-org-id",
		});
	});

	afterEach(async () => {
		await deleteAll();
	});

	async function createProject(name: string) {
		return await app.request("/projects", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({ name, organizationId: "test-org-id" }),
		});
	}

	test("POST /projects enforces the org project-limit override", async () => {
		// The seeded org already has one project, so a limit of 1 is reached.
		await db
			.update(tables.organization)
			.set({ projectLimit: 1 })
			.where(eq(tables.organization.id, "test-org-id"));

		const response = await createProject("Second Project");

		expect(response.status).toBe(403);
		const json = await response.json();
		expect(json.message).toContain("limit of 1 projects");
	});

	test("POST /projects allows creation below the override", async () => {
		await db
			.update(tables.organization)
			.set({ projectLimit: 2 })
			.where(eq(tables.organization.id, "test-org-id"));

		const response = await createProject("Second Project");

		expect(response.status).toBe(201);
		const json = await response.json();
		expect(json.project.name).toBe("Second Project");
	});

	test("POST /projects falls back to the plan default without an override", async () => {
		// Free plan default is 10 projects and the org has one, so this succeeds.
		const response = await createProject("Second Project");

		expect(response.status).toBe(201);
	});

	test("POST /projects rejects caching while ZDR is active", async () => {
		await db
			.update(tables.organization)
			.set({
				providerCompliancePolicy: {
					enabled: true,
					zeroDataRetention: true,
				},
			})
			.where(eq(tables.organization.id, "test-org-id"));

		const response = await app.request("/projects", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				name: "Cached Project",
				organizationId: "test-org-id",
				cachingEnabled: true,
			}),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			message: expect.stringContaining("response caching"),
		});
	});

	test("PATCH /projects/{id} with an empty body is a no-op", async () => {
		const response = await app.request("/projects/test-project-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({}),
		});

		expect(response.status).toBe(200);

		const json = await response.json();
		expect(json.project.id).toBe("test-project-id");
		expect(json.project.name).toBe("Test Project");
	});

	test("PATCH /projects/{id} updates provided fields", async () => {
		const response = await app.request("/projects/test-project-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({ name: "Renamed Project" }),
		});

		expect(response.status).toBe(200);

		const json = await response.json();
		expect(json.project.name).toBe("Renamed Project");

		const project = await db.query.project.findFirst({
			where: {
				id: {
					eq: "test-project-id",
				},
			},
		});
		expect(project?.name).toBe("Renamed Project");
	});

	test("PATCH /projects/{id} rejects caching while ZDR is active", async () => {
		await db
			.update(tables.organization)
			.set({
				providerCompliancePolicy: {
					enabled: true,
					zeroDataRetention: true,
				},
			})
			.where(eq(tables.organization.id, "test-org-id"));

		const response = await app.request("/projects/test-project-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({ cachingEnabled: true }),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			message: expect.stringContaining("response caching"),
		});
		expect(
			(
				await db.query.project.findFirst({
					where: { id: { eq: "test-project-id" } },
				})
			)?.cachingEnabled,
		).toBe(false);
	});

	test("PATCH /projects/{id} can disable caching while ZDR is active", async () => {
		await db
			.update(tables.organization)
			.set({
				providerCompliancePolicy: {
					enabled: true,
					zeroDataRetention: true,
				},
			})
			.where(eq(tables.organization.id, "test-org-id"));
		await db
			.update(tables.project)
			.set({ cachingEnabled: true })
			.where(eq(tables.project.id, "test-project-id"));

		const response = await app.request("/projects/test-project-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({ cachingEnabled: false }),
		});

		expect(response.status).toBe(200);
		expect(
			(
				await db.query.project.findFirst({
					where: { id: { eq: "test-project-id" } },
				})
			)?.cachingEnabled,
		).toBe(false);
	});

	test("PATCH /projects/{id} rejects provider caching while ZDR is active", async () => {
		await db
			.update(tables.organization)
			.set({
				providerCompliancePolicy: {
					enabled: true,
					zeroDataRetention: true,
				},
			})
			.where(eq(tables.organization.id, "test-org-id"));
		await db
			.update(tables.project)
			.set({ providerCacheControlMode: "off" })
			.where(eq(tables.project.id, "test-project-id"));

		const response = await app.request("/projects/test-project-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({ providerCacheControlMode: "auto" }),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			message: expect.stringContaining("Provider prompt caching"),
		});
	});
	describe("automatic cache duration", () => {
		async function patch(body: Record<string, unknown>, cookie = token) {
			return await app.request("/projects/test-project-id", {
				method: "PATCH",
				headers: { "Content-Type": "application/json", Cookie: cookie },
				body: JSON.stringify(body),
			});
		}

		test("defaults to 5m and invalidates the gateway cache on changes", async () => {
			expect(
				(await isCachingEnabled("test-project-id")).providerCacheAutoTtl,
			).toBe("5m");
			for (const ttl of ["1h", "5m"] as const) {
				const response = await patch({ providerCacheAutoTtl: ttl });
				expect(response.status).toBe(200);
				expect((await response.json()).project.providerCacheAutoTtl).toBe(ttl);
				expect(
					(await isCachingEnabled("test-project-id")).providerCacheAutoTtl,
				).toBe(ttl);
			}
			const audit = await db.query.auditLog.findMany({
				where: {
					organizationId: { eq: "test-org-id" },
					action: { eq: "project.update" },
				},
			});
			expect(
				audit.some((entry) =>
					JSON.stringify(entry.metadata).includes('"providerCacheAutoTtl"'),
				),
			).toBe(true);
		});

		test.each([undefined, "5m", "1h"])(
			"creates projects with %s duration",
			async (ttl) => {
				const response = await app.request("/projects", {
					method: "POST",
					headers: { "Content-Type": "application/json", Cookie: token },
					body: JSON.stringify({
						name: "Cache Settings",
						organizationId: "test-org-id",
						providerCacheAutoTtl: ttl,
					}),
				});
				expect(response.status).toBe(201);
				expect((await response.json()).project.providerCacheAutoTtl).toBe(
					ttl ?? "5m",
				);
			},
		);

		test("rejects invalid durations and unauthorized writes", async () => {
			for (const value of ["30m", 3600, null]) {
				expect((await patch({ providerCacheAutoTtl: value })).status).toBe(400);
			}
			expect((await patch({ providerCacheAutoTtl: "1h" }, "")).status).toBe(
				401,
			);
			await db
				.update(tables.userOrganization)
				.set({ role: "developer" })
				.where(eq(tables.userOrganization.organizationId, "test-org-id"));
			expect((await patch({ providerCacheAutoTtl: "1h" })).status).not.toBe(
				200,
			);
			expect(
				(await isCachingEnabled("test-project-id")).providerCacheAutoTtl,
			).toBe("5m");
		});

		test("preserves the preference when caching is disabled", async () => {
			expect(
				(
					await patch({
						providerCacheAutoTtl: "1h",
						providerCacheControlMode: "off",
					})
				).status,
			).toBe(200);
			expect((await patch({ name: "Renamed" })).status).toBe(200);
			expect(await isCachingEnabled("test-project-id")).toMatchObject({
				providerCacheAutoTtl: "1h",
				providerCacheControlMode: "off",
			});
		});
	});

	describe("auto routing configuration", () => {
		async function patchSmartRouting(body: unknown) {
			return await app.request("/projects/test-project-id", {
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Cookie: token,
				},
				body: JSON.stringify({ smartRoutingConfig: body }),
			});
		}

		async function storedConfig() {
			return (
				await db.query.project.findFirst({
					where: { id: { eq: "test-project-id" } },
				})
			)?.smartRoutingConfig;
		}

		beforeEach(async () => {
			await db
				.update(tables.organization)
				.set({ plan: "enterprise" })
				.where(eq(tables.organization.id, "test-org-id"));
		});

		test("stores an override and clears it with null", async () => {
			expect(
				(
					await patchSmartRouting({
						classifier: "jev",
						models: ["gpt-4o-mini", "gpt-4o"],
					})
				).status,
			).toBe(200);
			expect(await storedConfig()).toEqual({
				classifier: "jev",
				models: ["gpt-4o-mini", "gpt-4o"],
			});

			expect((await patchSmartRouting(null)).status).toBe(200);
			expect(await storedConfig()).toBeNull();
		});

		test("stores a fallback model only when it is one of the configured models", async () => {
			expect(
				(
					await patchSmartRouting({
						classifier: "jev",
						models: ["gpt-4o-mini", "gpt-4o"],
						fallbackModel: "gpt-4o",
					})
				).status,
			).toBe(200);
			expect(await storedConfig()).toEqual({
				classifier: "jev",
				models: ["gpt-4o-mini", "gpt-4o"],
				fallbackModel: "gpt-4o",
			});

			expect(
				(
					await patchSmartRouting({
						classifier: "jev",
						models: ["gpt-4o-mini"],
						fallbackModel: "gpt-4o",
					})
				).status,
			).toBe(400);

			// Without a classifier there is no verdict to fall back from.
			expect(
				(
					await patchSmartRouting({
						classifier: "none",
						models: ["gpt-4o-mini", "gpt-4o"],
						fallbackModel: "gpt-4o",
					})
				).status,
			).toBe(200);
			expect(await storedConfig()).toEqual({
				classifier: "none",
				models: ["gpt-4o-mini", "gpt-4o"],
			});
		});

		test("rejects unknown models and oversized lists", async () => {
			expect(
				(await patchSmartRouting({ classifier: "none", models: ["nope-9000"] }))
					.status,
			).toBe(400);
			expect(
				(
					await patchSmartRouting({
						classifier: "none",
						models: Array.from({ length: 31 }, () => "gpt-4o-mini"),
					})
				).status,
			).toBe(400);
		});

		test("rejects DevPass organizations, but still lets them clear", async () => {
			await cdb
				.update(tables.organization)
				.set({ kind: "devpass" })
				.where(eq(tables.organization.id, "test-org-id"));
			await db
				.update(tables.project)
				.set({
					smartRoutingConfig: { classifier: "none", models: ["gpt-4o-mini"] },
				})
				.where(eq(tables.project.id, "test-project-id"));

			expect(
				(await patchSmartRouting({ classifier: "none", models: ["gpt-4o"] }))
					.status,
			).toBe(403);
			expect((await patchSmartRouting(null)).status).toBe(200);
			expect(await storedConfig()).toBeNull();
		});

		test("rejects a member who cannot manage the project", async () => {
			await db
				.update(tables.userOrganization)
				.set({ role: "developer" })
				.where(eq(tables.userOrganization.organizationId, "test-org-id"));

			expect(
				(
					await patchSmartRouting({
						classifier: "none",
						models: ["gpt-4o-mini"],
					})
				).status,
			).not.toBe(200);
		});
	});

	describe("project budget", () => {
		async function patch(body: Record<string, unknown>) {
			return await app.request("/projects/test-project-id", {
				method: "PATCH",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify(body),
			});
		}

		async function cachedBudget() {
			const [row] = await cdb
				.select({
					usageLimit: tables.project.usageLimit,
					periodUsageLimit: tables.project.periodUsageLimit,
				})
				.from(tables.project)
				.where(eq(tables.project.id, "test-project-id"));
			return row;
		}

		test("sets, reports and clears the budget with an audit trail", async () => {
			await db.insert(tables.apiKey).values([
				{
					id: "budget-key-1",
					...hashApiKeyForStorage("budget-token-1"),
					description: "Key 1",
					projectId: "test-project-id",
					createdBy: "test-user-id",
					usage: "4.5",
				},
				{
					id: "budget-key-2",
					...hashApiKeyForStorage("budget-token-2"),
					description: "Deleted key",
					status: "deleted",
					projectId: "test-project-id",
					createdBy: "test-user-id",
					usage: "1.5",
				},
			]);
			const currentHour = new Date();
			currentHour.setMinutes(0, 0, 0);
			await db.insert(tables.apiKeyHourlyStats).values({
				apiKeyId: "budget-key-1",
				projectId: "test-project-id",
				hourTimestamp: currentHour,
				cost: 2.25,
			});

			// Warm the cached project read the gateway uses.
			expect(await cachedBudget()).toEqual({
				usageLimit: null,
				periodUsageLimit: null,
			});

			const response = await patch({
				usageLimit: "100",
				periodUsageLimit: "10",
				periodUsageDurationValue: 1,
				periodUsageDurationUnit: "day",
			});
			expect(response.status).toBe(200);
			expect((await response.json()).project).toMatchObject({
				usageLimit: "100",
				periodUsageLimit: "10",
				periodUsageDurationValue: 1,
				periodUsageDurationUnit: "day",
				usage: "6",
				currentPeriodUsage: "2.25",
			});
			// The cached client evicted the stale row.
			expect(await cachedBudget()).toEqual({
				usageLimit: "100",
				periodUsageLimit: "10",
			});

			const get = await app.request("/projects/test-project-id", {
				headers: { Cookie: token },
			});
			expect((await get.json()).project).toMatchObject({
				usage: "6",
				currentPeriodUsage: "2.25",
			});

			// Clearing the period limit drops its duration too.
			const cleared = await patch({
				periodUsageLimit: null,
				periodUsageDurationValue: null,
				periodUsageDurationUnit: null,
			});
			expect((await cleared.json()).project).toMatchObject({
				usageLimit: "100",
				periodUsageLimit: null,
				periodUsageDurationValue: null,
				periodUsageDurationUnit: null,
				currentPeriodUsage: "0",
			});

			const audit = await db.query.auditLog.findMany({
				where: { action: { eq: "project.budget_update" } },
				orderBy: { createdAt: "asc" },
			});
			expect(audit).toHaveLength(2);
			expect(audit[0]).toMatchObject({
				organizationId: "test-org-id",
				userId: "test-user-id",
				resourceType: "project",
				resourceId: "test-project-id",
				metadata: {
					changes: {
						usageLimit: { old: null, new: "100" },
						periodUsageLimit: { old: null, new: "10" },
					},
				},
			});
			expect(
				await db.query.auditLog.findMany({
					where: { action: { eq: "project.update" } },
				}),
			).toHaveLength(0);

			await db
				.delete(tables.apiKeyHourlyStats)
				.where(eq(tables.apiKeyHourlyStats.projectId, "test-project-id"));
		});

		test.each([
			[{ usageLimit: "-1" }, "Usage limit must be a non-negative number."],
			[{ periodUsageLimit: "5" }, "Both a duration value and unit"],
			[
				{
					periodUsageLimit: "5",
					periodUsageDurationValue: 13,
					periodUsageDurationUnit: "month",
				},
				"Duration must be between 1 and 12 months.",
			],
			[
				{ periodUsageDurationValue: 1, periodUsageDurationUnit: "day" },
				"Period usage limit is required",
			],
		])("rejects an invalid budget %j", async (body, message) => {
			const response = await patch(body);
			expect(response.status).toBe(400);
			expect(JSON.stringify(await response.json())).toContain(message);
			expect(await cachedBudget()).toEqual({
				usageLimit: null,
				periodUsageLimit: null,
			});
		});

		test("only organization owners and admins can change it", async () => {
			const [membership] = await db
				.update(tables.userOrganization)
				.set({ role: "project_admin" })
				.where(eq(tables.userOrganization.organizationId, "test-org-id"))
				.returning();
			await db.insert(tables.userProject).values({
				userOrganizationId: membership.id,
				projectId: "test-project-id",
			});

			expect((await patch({ usageLimit: "1" })).status).toBe(403);
			// Permission is checked before validation.
			expect((await patch({ periodUsageLimit: "1" })).status).toBe(403);
			// Other settings stay editable for project admins.
			expect((await patch({ name: "Renamed" })).status).toBe(200);
			expect(await cachedBudget()).toEqual({
				usageLimit: null,
				periodUsageLimit: null,
			});
		});

		test("only organization owners and admins can fund the top-up bonus", async () => {
			await db
				.update(tables.project)
				.set({ paymentsSdkEnabled: true })
				.where(eq(tables.project.id, "test-project-id"));
			expect((await patch({ endUserTopUpBonusPercent: 50 })).status).toBe(200);
			const [membership] = await db
				.update(tables.userOrganization)
				.set({ role: "project_admin" })
				.where(eq(tables.userOrganization.organizationId, "test-org-id"))
				.returning();
			await db.insert(tables.userProject).values({
				userOrganizationId: membership.id,
				projectId: "test-project-id",
			});

			expect((await patch({ endUserTopUpBonusPercent: 60 })).status).toBe(403);
			// Resending the current value or lowering it stays allowed.
			expect((await patch({ endUserTopUpBonusPercent: 50 })).status).toBe(200);
			expect((await patch({ endUserTopUpBonusPercent: 20 })).status).toBe(200);
			expect((await patch({ endUserTopUpBonusPercent: 30 })).status).toBe(403);
			expect((await patch({ endUserTopUpBonusPercent: 0 })).status).toBe(200);
		});

		test("a stale project-admin request cannot restore a lowered top-up bonus", async () => {
			await db
				.update(tables.project)
				.set({ paymentsSdkEnabled: true, endUserTopUpBonusPercent: "50" })
				.where(eq(tables.project.id, "test-project-id"));
			const [membership] = await db
				.update(tables.userOrganization)
				.set({ role: "project_admin" })
				.where(eq(tables.userOrganization.organizationId, "test-org-id"))
				.returning();
			await db.insert(tables.userProject).values({
				userOrganizationId: membership.id,
				projectId: "test-project-id",
			});

			// An owner disables the bonus between the request's read and its write.
			const response = await db.transaction(async (tx) => {
				await tx
					.update(tables.project)
					.set({ endUserTopUpBonusPercent: "0" })
					.where(eq(tables.project.id, "test-project-id"));
				const stale = patch({ endUserTopUpBonusPercent: 50 });
				await vi.waitFor(
					async () => {
						const { rows } = await db.execute<{ count: number }>(
							sql`select count(*)::int as count from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike 'update "project"%'`,
						);
						expect(rows[0]?.count).toBe(1);
					},
					{ timeout: 5000, interval: 10 },
				);
				return { stale };
			});
			expect((await response.stale).status).toBe(409);
			const project = await db.query.project.findFirst({
				where: { id: "test-project-id" },
			});
			expect(Number(project?.endUserTopUpBonusPercent)).toBe(0);
		});

		test("a null recurring limit clears its period too", async () => {
			await db
				.update(tables.project)
				.set({
					periodUsageLimit: "5",
					periodUsageDurationValue: 1,
					periodUsageDurationUnit: "day",
				})
				.where(eq(tables.project.id, "test-project-id"));

			const response = await patch({ periodUsageLimit: null });
			expect(response.status).toBe(200);
			expect((await response.json()).project).toMatchObject({
				periodUsageLimit: null,
				periodUsageDurationValue: null,
				periodUsageDurationUnit: null,
			});
		});

		test("a write based on a stale budget does not apply", async () => {
			const stale = await db.query.project.findFirst({
				where: { id: { eq: "test-project-id" } },
			});
			await db
				.update(tables.project)
				.set({ usageLimit: "50" })
				.where(eq(tables.project.id, "test-project-id"));

			const updated = await cdb
				.update(tables.project)
				.set({ periodUsageLimit: "5" })
				.where(projectBudgetUnchanged(stale!))
				.returning();
			expect(updated).toHaveLength(0);

			const fresh = await db.query.project.findFirst({
				where: { id: { eq: "test-project-id" } },
			});
			expect(
				await cdb
					.update(tables.project)
					.set({ periodUsageLimit: "5" })
					.where(projectBudgetUnchanged(fresh!))
					.returning(),
			).toHaveLength(1);
		});

		test("hides project-wide spend from developers", async () => {
			const [membership] = await db
				.update(tables.userOrganization)
				.set({ role: "developer" })
				.where(eq(tables.userOrganization.organizationId, "test-org-id"))
				.returning();
			await db.insert(tables.userProject).values({
				userOrganizationId: membership.id,
				projectId: "test-project-id",
			});

			const response = await app.request("/projects/test-project-id", {
				headers: { Cookie: token },
			});
			expect(response.status).toBe(200);
			expect((await response.json()).project).toMatchObject({
				usageLimit: null,
				usage: null,
				currentPeriodUsage: null,
			});
		});
	});
});
