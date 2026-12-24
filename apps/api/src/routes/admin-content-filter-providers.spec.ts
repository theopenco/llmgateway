import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, inArray, tables } from "@llmgateway/db";
import { providers as catalogue } from "@llmgateway/models";
import {
	CONTENT_FILTER_SETTING_ID,
	contentFilterSettingsSchema,
	EU_CONTENT_FILTER_SETTING_ID,
} from "@llmgateway/shared";

const CARRIER = "example-carrier";
const SECOND_CARRIER = "example-second-carrier";
const RETIRED = "example-retired";
const GONE = "example-gone";

const LISTS = [
	["providerIds", "enabled"],
	["enforceProviderIds", "enforced"],
	["devPassEnforceProviderIds", "devPassEnforced"],
] as const;

type List = (typeof LISTS)[number][0];

interface ListedProvider {
	id: string;
	name: string;
	source: string;
	status: string;
	recentRequestShare: number | null;
	enabled: boolean;
	enforced: boolean;
	devPassEnforced: boolean;
}

describe("admin content filter providers", () => {
	const originalAdminEmails = process.env.ADMIN_FULL_ACCESS_EMAILS;
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
		await db.insert(tables.provider).values([
			{ id: CARRIER, name: "Example Carrier", description: "", logsCount: 30 },
			{ id: SECOND_CARRIER, name: "Example Second Carrier", description: "" },
			// A count left from when it was active is not recent traffic.
			{
				id: RETIRED,
				name: "Example Retired",
				description: "",
				status: "inactive",
				logsCount: 500,
			},
		]);
	});

	afterEach(async () => {
		if (originalAdminEmails === undefined) {
			delete process.env.ADMIN_FULL_ACCESS_EMAILS;
		} else {
			process.env.ADMIN_FULL_ACCESS_EMAILS = originalAdminEmails;
		}
		await db
			.delete(tables.provider)
			.where(
				inArray(tables.provider.id, [CARRIER, SECOND_CARRIER, RETIRED, GONE]),
			);
		await deleteAll();
	});

	describe.each([
		{
			region: "standard",
			path: "/admin/settings/content-filter",
			settingId: CONTENT_FILTER_SETTING_ID,
		},
		{
			region: "EU",
			path: "/admin/settings/content-filter/eu",
			settingId: EU_CONTENT_FILTER_SETTING_ID,
		},
	])("$region settings", ({ path, settingId }) => {
		const load = async (): Promise<ListedProvider[]> => {
			const res = await app.request(path, { headers: { Cookie: cookie } });
			expect(res.status).toBe(200);
			return (await res.json()).providers;
		};
		const save = async (body: Record<string, unknown>) =>
			await app.request(path, {
				method: "PUT",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({
					enabled: true,
					sampleRatePercent: 100,
					enforce: false,
					enforceEnterprise: false,
					...body,
				}),
			});
		const readRow = async () =>
			await db.query.systemSetting.findFirst({ where: { id: settingId } });
		const readLists = async (): Promise<Record<List, string[]>> => {
			const value = JSON.parse((await readRow())!.value!);
			return {
				providerIds: value.providerIds,
				enforceProviderIds: value.enforceProviderIds,
				devPassEnforceProviderIds: value.devPassEnforceProviderIds,
			};
		};
		const store = async (settings: Record<string, unknown>) => {
			const value = JSON.stringify(contentFilterSettingsSchema.parse(settings));
			await db
				.insert(tables.systemSetting)
				.values({ id: settingId, enabled: true, value });
			return value;
		};
		const readAudit = async () =>
			await db.query.platformAuditLog.findMany({
				where: { resourceType: "system_setting" },
				orderBy: { createdAt: "asc" },
			});

		test("lists catalogue and database-only providers, marked apart", async () => {
			const listed = await load();
			const byId = new Map(listed.map((provider) => [provider.id, provider]));

			expect(byId.size).toBe(listed.length);
			for (const { id } of catalogue) {
				expect(byId.get(id)).toMatchObject({
					source: "catalogue",
					status: "active",
				});
			}
			expect(byId.get(CARRIER)).toMatchObject({
				name: "Example Carrier",
				source: "database",
				status: "active",
				enabled: false,
				enforced: false,
				devPassEnforced: false,
			});
			expect(byId.get(RETIRED)).toMatchObject({
				source: "database",
				status: "inactive",
			});
		});

		test("reports each active provider's share of recent requests", async () => {
			const listed = await load();
			const share = (id: string) =>
				listed.find((provider) => provider.id === id)?.recentRequestShare;
			expect(share(CARRIER)).toBeGreaterThan(0);
			expect(share(SECOND_CARRIER)).toBe(0);
			expect(share(RETIRED)).toBeNull();
			expect(
				listed.reduce((sum, p) => sum + (p.recentRequestShare ?? 0), 0),
			).toBeCloseTo(1, 6);
		});

		test.each(LISTS)(
			"saves a database-only provider in %s and reads it back",
			async (list, flag) => {
				const res = await save({
					providerEdits: { [list]: { add: [CARRIER] } },
				});
				expect(res.status).toBe(200);
				const flags = (provider?: ListedProvider) =>
					LISTS.map(([, key]) => provider?.[key]);
				const expected = LISTS.map(([, key]) => key === flag);
				const saved: ListedProvider[] = (await res.json()).providers;
				expect(flags(saved.find((p) => p.id === CARRIER))).toEqual(expected);
				expect(flags((await load()).find((p) => p.id === CARRIER))).toEqual(
					expected,
				);
				expect((await readLists())[list]).toEqual([CARRIER]);

				// A list sent whole takes it too.
				const whole = await save({ [list]: [CARRIER, "openai"] });
				expect(whole.status).toBe(200);
				expect((await readLists())[list]).toEqual([CARRIER, "openai"]);
			},
		);

		test("keeps an id neither source knows until it is removed on purpose", async () => {
			const lists = {
				providerIds: [GONE, "openai"],
				enforceProviderIds: [GONE],
				devPassEnforceProviderIds: ["anthropic", GONE],
			};
			await store(lists);

			expect((await load()).find((p) => p.id === GONE)).toMatchObject({
				name: GONE,
				source: "unknown",
				enabled: true,
				enforced: true,
				devPassEnforced: true,
			});

			expect((await save({ sampleRatePercent: 40 })).status).toBe(200);
			expect(await readLists()).toEqual(lists);
			// Another edit to the same list keeps it too.
			const edited = await save({
				providerEdits: { providerIds: { add: [CARRIER], remove: ["openai"] } },
			});
			expect(edited.status).toBe(200);
			expect(await readLists()).toEqual({
				...lists,
				providerIds: [GONE, CARRIER],
			});

			for (const [list] of LISTS) {
				const before = await readLists();
				expect(before[list]).toContain(GONE);
				const removed = await save({
					providerEdits: { [list]: { remove: [GONE] } },
				});
				expect(removed.status).toBe(200);
				expect(await readLists()).toEqual({
					...before,
					[list]: before[list].filter((id) => id !== GONE),
				});
			}
			expect((await load()).some((p) => p.id === GONE)).toBe(false);
			// Once removed it is a new, unknown id.
			const again = await save({
				providerEdits: { providerIds: { add: [GONE] } },
			});
			expect(again.status).toBe(400);
		});

		test.each(LISTS)(
			"refuses a new unknown id in %s and names it",
			async (list) => {
				await store({ [list]: ["openai"] });
				for (const body of [
					{ providerEdits: { [list]: { add: [CARRIER, "not-a-provider"] } } },
					{ [list]: ["openai", CARRIER, "not-a-provider"] },
				]) {
					const res = await save(body);
					expect(res.status).toBe(400);
					const { message } = await res.json();
					expect(message).toContain("not-a-provider");
					expect(message).not.toContain(CARRIER);
				}
				expect((await readLists())[list]).toEqual(["openai"]);
				expect(await readAudit()).toEqual([]);
			},
		);

		test("rejects an edit to a list that does not exist", async () => {
			const res = await save({
				providerEdits: { providerId: { add: ["openai"] } },
			});
			expect(res.status).toBe(400);
		});

		test("merges saves from pages loaded at different times", async () => {
			await store({ providerIds: ["openai", "anthropic"] });
			// Both pages show the same two providers before either saves.
			await load();
			await load();

			const first = await save({
				providerEdits: {
					providerIds: { add: [CARRIER], remove: ["anthropic"] },
					enforceProviderIds: { add: [CARRIER] },
				},
			});
			expect(first.status).toBe(200);
			const second = await save({
				providerEdits: { providerIds: { add: ["mistral"] } },
			});
			expect(second.status).toBe(200);

			expect(await readLists()).toEqual({
				providerIds: ["openai", CARRIER, "mistral"],
				enforceProviderIds: [CARRIER],
				devPassEnforceProviderIds: [],
			});
			// The second page learns what the first one saved.
			expect(
				((await second.json()).providers as ListedProvider[])
					.filter((p) => p.enabled)
					.map((p) => p.id)
					.sort(),
			).toEqual([CARRIER, "mistral", "openai"]);
		});

		test("keeps every edit of saves that arrive at the same time", async () => {
			const added = [CARRIER, SECOND_CARRIER, "openai", "anthropic", "mistral"];
			const results = await Promise.all(
				added.map(
					async (id) =>
						await save({ providerEdits: { providerIds: { add: [id] } } }),
				),
			);
			expect(results.map((res) => res.status)).toEqual(added.map(() => 200));
			expect((await readLists()).providerIds.sort()).toEqual(added.sort());
		});

		test("refuses a whole list that lacks a stored id, and names it", async () => {
			await store({ providerIds: ["openai", CARRIER, GONE] });
			const res = await save({ providerIds: ["openai", "mistral"] });
			expect(res.status).toBe(409);
			const { message } = await res.json();
			expect(message).toContain(CARRIER);
			expect(message).toContain(GONE);
			expect((await readLists()).providerIds).toEqual([
				"openai",
				CARRIER,
				GONE,
			]);
			expect(await readAudit()).toEqual([]);
		});

		test("applies edits to the stored lists, not to the lists sent along", async () => {
			await store({ providerIds: ["openai", CARRIER, GONE] });
			// Sent by a page that loaded before the last two ids were added.
			const stale = { providerIds: ["openai", "anthropic"] };
			const untouched = await save({ ...stale, providerEdits: {} });
			expect(untouched.status).toBe(200);
			expect((await readLists()).providerIds).toEqual([
				"openai",
				CARRIER,
				GONE,
			]);
			const edited = await save({
				...stale,
				providerEdits: { providerIds: { add: ["mistral"] } },
			});
			expect(edited.status).toBe(200);
			expect((await readLists()).providerIds).toEqual([
				"openai",
				CARRIER,
				GONE,
				"mistral",
			]);
		});

		test("selects nothing by itself", async () => {
			const lists = {
				providerIds: ["openai", GONE],
				enforceProviderIds: ["anthropic"],
				devPassEnforceProviderIds: [],
			};
			const value = await store(lists);
			const row = await readRow();

			const selected = (await load()).filter(
				(p) => p.enabled || p.enforced || p.devPassEnforced,
			);
			expect(selected.map((p) => p.id).sort()).toEqual([
				"anthropic",
				GONE,
				"openai",
			]);
			// Loading the page writes nothing.
			expect(await readRow()).toEqual(row);
			expect(row?.value).toBe(value);

			expect((await save({})).status).toBe(200);
			expect(await readLists()).toEqual(lists);
		});

		test("audits every save with the settings and ids it changed", async () => {
			const secret = ["sk", "live", "example"].join("_");
			await store({
				providerIds: ["openai", GONE],
				enforceProviderIds: ["openai"],
				sampleRatePercent: 100,
			});
			const res = await save({
				sampleRatePercent: 25,
				providerEdits: {
					// Already stored, so not added again.
					providerIds: { add: [CARRIER, "openai"], remove: [GONE] },
					enforceProviderIds: { remove: ["openai"] },
				},
				// Not a setting: neither stored nor audited.
				apiKey: secret,
			});
			expect(res.status).toBe(200);

			const [entry, ...others] = await readAudit();
			expect(others).toEqual([]);
			expect(entry).toMatchObject({
				userId: "test-user-id",
				action: "content_filter_settings.update",
				resourceId: settingId,
				metadata: {
					actorEmail: "admin@example.com",
					changes: { sampleRatePercent: { old: 100, new: 25 } },
					providers: {
						providerIds: {
							old: ["openai", GONE],
							new: ["openai", CARRIER],
							added: [CARRIER],
							removed: [GONE],
						},
						enforceProviderIds: {
							old: ["openai"],
							new: [],
							added: [],
							removed: ["openai"],
						},
					},
				},
			});
			expect(entry.createdAt).toBeInstanceOf(Date);
			const metadata = entry.metadata as unknown as {
				changes: Record<string, unknown>;
				providers: Record<string, unknown>;
			};
			expect(Object.keys(metadata.changes)).toContain("sampleRatePercent");
			for (const key of Object.keys(metadata.changes)) {
				expect(Object.keys(contentFilterSettingsSchema.shape)).toContain(key);
			}
			expect(metadata.providers).not.toHaveProperty(
				"devPassEnforceProviderIds",
			);
			expect(JSON.stringify(entry).includes(secret)).toBe(false);

			// A save that changes nothing is still a save.
			expect((await save({ sampleRatePercent: 25 })).status).toBe(200);
			const entries = await readAudit();
			expect(entries).toHaveLength(2);
			expect(entries[1].metadata).toEqual({
				actorEmail: "admin@example.com",
				changes: {},
				providers: {},
			});
		});
	});
});
