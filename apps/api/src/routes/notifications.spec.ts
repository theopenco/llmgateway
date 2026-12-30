import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, inArray, tables } from "@llmgateway/db";

let token: string;
const headers = () => ({ Cookie: token, "Content-Type": "application/json" });
beforeEach(async () => {
	token = await createTestUser();
	await db.insert(tables.organization).values({
		id: "notification-org",
		name: "Test Organization",
		billingEmail: "admin@example.com",
	});
	await db.insert(tables.userOrganization).values({
		userId: "test-user-id",
		organizationId: "notification-org",
		role: "owner",
	});
	await db.insert(tables.project).values({
		id: "notification-project",
		name: "Test Project",
		organizationId: "notification-org",
	});
});
afterEach(deleteAll);

async function insertRetiringMappings(): Promise<string[]> {
	await db
		.insert(tables.model)
		.values({ id: "retiring-model", family: "test" });
	const mappings = [
		{ id: "retiring-1", providerId: "retiring-a", region: null },
		{ id: "retiring-2", providerId: "retiring-b", region: "eu" },
	];
	await db.insert(tables.provider).values(
		mappings.map(({ providerId }) => ({
			id: providerId,
			name: providerId,
			description: providerId,
		})),
	);
	await db.insert(tables.modelProviderMapping).values(
		mappings.map((mapping) => ({
			...mapping,
			modelId: "retiring-model",
			externalId: "retiring-model",
		})),
	);
	return mappings.map((mapping) => mapping.id);
}

describe("notifications API", () => {
	it("requires authentication", async () => {
		expect((await app.request("/notifications")).status).toBe(401);
	});
	it("starts opted out and persists independent channel preferences", async () => {
		const response = await app.request("/notifications/preferences", {
			headers: headers(),
		});
		expect(response.status).toBe(200);
		const { email, preferences } = await response.json();
		expect(email).toBe("admin@example.com");
		expect(preferences).toHaveLength(10);
		expect(
			preferences
				.filter((p: { inApp: boolean | null }) => p.inApp)
				.map((p: { category: string }) => p.category),
		).toEqual([
			"model_available",
			"compliance_downgrade",
			"org_limit",
			"data_stream",
		]);
		// The two email-only categories are on by default; the notification ones
		// stay opt-in apart from the org alerts.
		expect(
			preferences
				.filter((p: { email: boolean }) => p.email)
				.map((p: { category: string }) => p.category),
		).toEqual([
			"model_available",
			"compliance_downgrade",
			"org_limit",
			"data_stream",
			"marketing",
			"credit_alerts",
		]);
		expect(
			preferences
				.filter((p: { inApp: boolean | null }) => p.inApp === null)
				.map((p: { category: string }) => p.category),
		).toEqual(["marketing", "credit_alerts"]);
		const value = {
			category: "budget",
			inApp: true,
			email: false,
			budgetThreshold: 90,
		};
		const saved = await app.request("/notifications/preferences", {
			method: "PUT",
			headers: headers(),
			body: JSON.stringify(value),
		});
		expect(saved.status).toBe(200);
		expect(await saved.json()).toEqual(value);
		expect(
			preferences.find(
				(p: { category: string }) => p.category === "model_price_change",
			),
		).toEqual({
			category: "model_price_change",
			inApp: false,
			email: false,
			budgetThreshold: null,
			modelScope: "used",
			modelIds: [],
			issueWindowMinutes: null,
			issueErrorRatePercent: null,
			issueUsageHours: null,
		});
		expect(
			preferences.find(
				(p: { category: string }) => p.category === "provider_issue",
			),
		).toMatchObject({
			issueWindowMinutes: 15,
			issueErrorRatePercent: 30,
			issueUsageHours: 4,
		});
		const invalid = await app.request("/notifications/preferences", {
			method: "PUT",
			headers: headers(),
			body: JSON.stringify({ ...value, budgetThreshold: 101 }),
		});
		expect(invalid.status).toBe(400);
	});
	it("saves provider issue settings and rejects unlisted values", async () => {
		const value = {
			category: "provider_issue",
			inApp: true,
			email: false,
			budgetThreshold: null,
			issueWindowMinutes: 5,
			issueErrorRatePercent: 50,
			issueUsageHours: 1,
		};
		const saved = await app.request("/notifications/preferences", {
			method: "PUT",
			headers: headers(),
			body: JSON.stringify(value),
		});
		expect(saved.status).toBe(200);
		expect(
			await db.query.notificationPreference.findFirst({
				where: { type: "provider_issue" },
			}),
		).toMatchObject({
			issueWindowMinutes: 5,
			issueErrorRatePercent: 50,
			issueUsageHours: 1,
		});
		const invalid = await app.request("/notifications/preferences", {
			method: "PUT",
			headers: headers(),
			body: JSON.stringify({ ...value, issueWindowMinutes: 7 }),
		});
		expect(invalid.status).toBe(400);
	});
	it("records an email-only opt-out on the suppression list and clears it", async () => {
		const off = await app.request("/notifications/preferences", {
			method: "PUT",
			headers: headers(),
			body: JSON.stringify({
				category: "marketing",
				inApp: null,
				email: false,
				budgetThreshold: null,
			}),
		});
		expect(off.status).toBe(200);
		expect(
			await db.query.emailUnsubscribe.findFirst({
				where: { email: "admin@example.com", category: "marketing" },
			}),
		).toMatchObject({ source: "dashboard" });
		// No preference row: email-only categories live solely on the list.
		expect(await db.select().from(tables.notificationPreference)).toHaveLength(
			0,
		);

		const { preferences } = await (
			await app.request("/notifications/preferences", { headers: headers() })
		).json();
		expect(
			preferences.find((p: { category: string }) => p.category === "marketing"),
		).toMatchObject({ email: false });

		const on = await app.request("/notifications/preferences", {
			method: "PUT",
			headers: headers(),
			body: JSON.stringify({
				category: "marketing",
				inApp: null,
				email: true,
				budgetThreshold: null,
			}),
		});
		expect(on.status).toBe(200);
		expect(await db.select().from(tables.emailUnsubscribe)).toHaveLength(0);
	});
	it("reports a suppressed notification category as off and re-enabling clears it", async () => {
		await db.insert(tables.emailUnsubscribe).values({
			email: "admin@example.com",
			category: "budget",
			source: "one_click",
		});
		await db.insert(tables.notificationPreference).values({
			userId: "test-user-id",
			type: "budget",
			inApp: true,
			email: true,
			budgetThreshold: 80,
		});

		const { preferences } = await (
			await app.request("/notifications/preferences", { headers: headers() })
		).json();
		// The preference still says yes; the suppression list overrides it.
		expect(
			preferences.find((p: { category: string }) => p.category === "budget"),
		).toMatchObject({ inApp: true, email: false });

		const saved = await app.request("/notifications/preferences", {
			method: "PUT",
			headers: headers(),
			body: JSON.stringify({
				category: "budget",
				inApp: true,
				email: true,
				budgetThreshold: 80,
			}),
		});
		expect(saved.status).toBe(200);
		expect(await db.select().from(tables.emailUnsubscribe)).toHaveLength(0);
	});
	it("enforces verified email on the server", async () => {
		await db
			.update(tables.user)
			.set({ emailVerified: false })
			.where(eq(tables.user.id, "test-user-id"));
		const response = await app.request("/notifications/preferences", {
			method: "PUT",
			headers: headers(),
			body: JSON.stringify({
				category: "budget",
				inApp: true,
				email: true,
				budgetThreshold: 80,
			}),
		});
		expect(response.status).toBe(403);
	});
	it("defaults compliance email off for unverified users so in-app toggles save", async () => {
		await db
			.update(tables.user)
			.set({ emailVerified: false })
			.where(eq(tables.user.id, "test-user-id"));
		const { preferences } = await (
			await app.request("/notifications/preferences", { headers: headers() })
		).json();
		const preference = preferences.find(
			(p: { category: string }) => p.category === "model_available",
		);
		expect(preference).toMatchObject({ inApp: true, email: false });
		const saved = await app.request("/notifications/preferences", {
			method: "PUT",
			headers: headers(),
			body: JSON.stringify({ ...preference, inApp: false }),
		});
		expect(saved.status).toBe(200);
	});
	it("scopes the inbox and read mutations to the recipient and current project access", async () => {
		await db
			.insert(tables.user)
			.values({ id: "another-user", email: "another@example.com" });
		await db.insert(tables.notification).values(
			["test-user-id", "another-user"].map((userId) => ({
				id: `notice-${userId}`,
				userId,
				projectId: "notification-project",
				eventKey: "event",
				type: "budget" as const,
				title: "Budget alert",
				message: "Review your usage",
				href: "/models",
				inApp: true,
				email: false,
			})),
		);
		const response = await app.request("/notifications", {
			headers: headers(),
		});
		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data.unreadCount).toBe(1);
		expect(data.notifications).toHaveLength(1);
		await app.request("/notifications/read", {
			method: "POST",
			headers: headers(),
			body: JSON.stringify({
				ids: ["notice-test-user-id", "notice-another-user"],
			}),
		});
		expect(
			(
				await db.query.notification.findFirst({
					where: { id: "notice-test-user-id" },
				})
			)?.readAt,
		).not.toBeNull();
		expect(
			(
				await db.query.notification.findFirst({
					where: { id: "notice-another-user" },
				})
			)?.readAt,
		).toBeNull();
		await db.delete(tables.userOrganization);
		const removed = await app.request("/notifications", { headers: headers() });
		expect((await removed.json()).notifications).toHaveLength(0);
	});
	it("merges one model's retirement into a single alert", async () => {
		const mapping = await insertRetiringMappings();
		await db.insert(tables.project).values({
			id: "notification-project-2",
			name: "Another Project",
			organizationId: "notification-org",
		});
		await db.insert(tables.notification).values(
			["notification-project", "notification-project-2"].flatMap((projectId) =>
				mapping.map((id) => ({
					userId: "test-user-id",
					projectId,
					eventKey: `retirement:${projectId}:${id}:deactivated:2027-01-21T00:00:00.000Z`,
					type: "model_retirement" as const,
					title: "Model deactivation approaching",
					message: "Stored per project",
					href: "/models",
					inApp: true,
					email: false,
				})),
			),
		);
		const inbox = async () =>
			await (
				await app.request("/notifications", { headers: headers() })
			).json();
		const { notifications, unreadCount } = await inbox();
		expect(unreadCount).toBe(1);
		expect(notifications).toHaveLength(1);
		expect(notifications[0].ids).toHaveLength(4);
		expect(notifications[0].message).toBe(
			"retiring-model is scheduled to be deactivated on 2027-01-21 on retiring-a and retiring-b (eu).\nUsed in the last 30 days by: Another Project, Test Project",
		);
		await app.request("/notifications/read", {
			method: "POST",
			headers: headers(),
			body: JSON.stringify({ ids: notifications[0].ids }),
		});
		const read = await inbox();
		expect(read.unreadCount).toBe(0);
		expect(read.notifications[0].readAt).not.toBeNull();
		await db.delete(tables.model).where(eq(tables.model.id, "retiring-model"));
		await db
			.delete(tables.provider)
			.where(inArray(tables.provider.id, ["retiring-a", "retiring-b"]));
	});
	it("shows organization limit alerts to admins without compliance settings", async () => {
		await db.insert(tables.notification).values({
			userId: "test-user-id",
			organizationId: "notification-org",
			eventKey: "notification-org:org_limit:seats:scim:2026-09-30",
			type: "org_limit",
			title: "Seat limit reached",
			message: "Contact us to add seats",
			href: "/dashboard/notification-org/org/audit-logs",
			inApp: true,
			email: false,
		});
		const visible = await app.request("/notifications", { headers: headers() });
		expect((await visible.json()).notifications).toHaveLength(1);

		await db
			.update(tables.userOrganization)
			.set({ role: "developer" })
			.where(eq(tables.userOrganization.userId, "test-user-id"));
		const hidden = await app.request("/notifications", { headers: headers() });
		expect((await hidden.json()).notifications).toHaveLength(0);
	});
	it("saves the model scope of price change alerts and drops unknown models", async () => {
		await db
			.insert(tables.model)
			.values({ id: "notification-model", family: "test" })
			.onConflictDoNothing();
		const value = {
			category: "model_price_change",
			inApp: true,
			email: true,
			budgetThreshold: null,
			modelScope: "selected",
			modelIds: ["notification-model", "notification-model"],
		};
		const saved = await app.request("/notifications/preferences", {
			method: "PUT",
			headers: headers(),
			body: JSON.stringify(value),
		});
		expect(saved.status).toBe(200);
		expect(await saved.json()).toEqual({
			...value,
			modelIds: ["notification-model"],
		});
		const { preferences } = await (
			await app.request("/notifications/preferences", { headers: headers() })
		).json();
		expect(
			preferences.find(
				(p: { category: string }) => p.category === "model_price_change",
			),
		).toMatchObject({
			inApp: true,
			email: true,
			modelScope: "selected",
			modelIds: ["notification-model"],
		});

		// Toggling a channel from an older client keeps the saved scope.
		await app.request("/notifications/preferences", {
			method: "PUT",
			headers: headers(),
			body: JSON.stringify({
				category: "model_price_change",
				inApp: false,
				email: true,
				budgetThreshold: null,
			}),
		});
		expect(
			await db.query.notificationPreference.findFirst({
				where: { userId: "test-user-id", type: "model_price_change" },
			}),
		).toMatchObject({
			inApp: false,
			modelScope: "selected",
			modelIds: ["notification-model"],
		});

		// A model removed from the catalogue never blocks saving the row.
		const unknown = await app.request("/notifications/preferences", {
			method: "PUT",
			headers: headers(),
			body: JSON.stringify({
				...value,
				modelIds: ["missing-model", "notification-model"],
			}),
		});
		expect(unknown.status).toBe(200);
		expect((await unknown.json()).modelIds).toEqual(["notification-model"]);
		await db
			.delete(tables.model)
			.where(eq(tables.model.id, "notification-model"));
	});
	it("shows price change alerts without project access, but only to their recipient", async () => {
		await db.delete(tables.userOrganization);
		await db
			.insert(tables.user)
			.values({ id: "another-user", email: "another@example.com" });
		await db.insert(tables.notification).values(
			["test-user-id", "another-user"].map((userId) => ({
				userId,
				eventKey: "price:model:abc",
				type: "model_price_change" as const,
				title: "Price change for Model",
				message: "New prices are in effect.",
				href: "/models/model",
				inApp: true,
				email: false,
			})),
		);
		const response = await app.request("/notifications", {
			headers: headers(),
		});
		const data = await response.json();
		expect(data.unreadCount).toBe(1);
		expect(data.notifications).toHaveLength(1);
		expect(data.notifications[0].type).toBe("model_price_change");
	});
	it("marks older alerts read without changing another recipient's inbox", async () => {
		await db
			.insert(tables.user)
			.values({ id: "another-recipient", email: "recipient@example.com" });
		await db.insert(tables.notification).values(
			Array.from({ length: 52 }, (_, i) => ({
				id: `bulk-${i}`,
				userId: i === 51 ? "another-recipient" : "test-user-id",
				projectId: "notification-project",
				eventKey: `bulk-${i}`,
				type: "budget" as const,
				title: "Budget alert",
				message: "Review usage",
				href: "/models",
				inApp: true,
				email: false,
			})),
		);
		const response = await app.request("/notifications/read", {
			method: "POST",
			headers: headers(),
			body: JSON.stringify({ all: true }),
		});
		expect(response.status).toBe(200);
		const unread = await db.query.notification.findMany({
			where: { readAt: { isNull: true } },
		});
		expect(unread.map((row) => row.userId)).toEqual(["another-recipient"]);
	});
});
