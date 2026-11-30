import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { getContentFilterSettings } from "@/lib/content-filter-settings.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { providers } from "@llmgateway/models";

const originalAdminEmails = process.env.ADMIN_FULL_ACCESS_EMAILS;

describe("admin content filter settings", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
	});

	afterEach(async () => {
		if (originalAdminEmails === undefined) {
			delete process.env.ADMIN_FULL_ACCESS_EMAILS;
		} else {
			process.env.ADMIN_FULL_ACCESS_EMAILS = originalAdminEmails;
		}
		await deleteAll();
	});

	test("returns log-only defaults with every provider disabled", async () => {
		const res = await app.request("/admin/settings/content-filter", {
			headers: { Cookie: cookie },
		});

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toMatchObject({
			enabled: true,
			sampleRatePercent: 100,
			enforce: false,
			enforceEnterprise: false,
		});
		expect(body.providers).toHaveLength(providers.length);
		expect(body.providers.every((p: { enabled: boolean }) => !p.enabled)).toBe(
			true,
		);
	});

	test("requires authentication", async () => {
		const res = await app.request("/admin/settings/content-filter");
		expect(res.status).toBe(401);
	});

	test("stores settings and enabled providers", async () => {
		const res = await app.request("/admin/settings/content-filter", {
			method: "PUT",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({
				enabled: true,
				providerIds: ["openai", "anthropic", "openai"],
				sampleRatePercent: 25,
				enforce: true,
				enforceProviderIds: ["openai", "openai"],
				devPassEnforceProviderIds: ["anthropic", "anthropic"],
				enforceSampleRatePercent: 10,
				enforceEnterprise: false,
				openaiScope: "full",
			}),
		});

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toMatchObject({
			sampleRatePercent: 25,
			enforce: true,
			openaiScope: "full",
		});
		expect(
			body.providers
				.filter((p: { enabled: boolean }) => p.enabled)
				.map((p: { id: string }) => p.id)
				.sort(),
		).toEqual(["anthropic", "openai"]);
		expect(
			body.providers
				.filter((p: { enforced: boolean }) => p.enforced)
				.map((p: { id: string }) => p.id),
		).toEqual(["openai"]);
		expect(
			body.providers
				.filter((p: { devPassEnforced: boolean }) => p.devPassEnforced)
				.map((p: { id: string }) => p.id),
		).toEqual(["anthropic"]);
		expect(body.enforceSampleRatePercent).toBe(10);
		expect(await getContentFilterSettings()).toEqual({
			enabled: true,
			providerIds: ["openai", "anthropic"],
			sampleRatePercent: 25,
			enforce: true,
			enforceProviderIds: ["openai"],
			devPassEnforceProviderIds: ["anthropic"],
			enforceSampleRatePercent: 10,
			enforceEnterprise: false,
			classifier: "openai",
			shadowClassifiers: [],
			internalScope: "full",
			openaiScope: "full",
			moderateImages: true,
			moderateEmbeddings: false,
			blockGroups: null,
			csamScoreThreshold: 0.01,
			preserveFlaggedPayloads: true,
			preserveFlaggedPayloadsEnterprise: false,
			preserveFlaggedGroups: ["csam", "sexual"],
		});
	});

	test("keeps the DevPass providers when a save omits them", async () => {
		const save = (extra: Record<string, unknown>) =>
			app.request("/admin/settings/content-filter", {
				method: "PUT",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({
					enabled: true,
					providerIds: [],
					sampleRatePercent: 100,
					enforce: false,
					enforceEnterprise: false,
					...extra,
				}),
			});

		expect(
			(await save({ devPassEnforceProviderIds: ["anthropic"] })).status,
		).toBe(200);
		expect((await save({})).status).toBe(200);
		expect(
			(await getContentFilterSettings()).devPassEnforceProviderIds,
		).toEqual(["anthropic"]);
		expect((await save({ devPassEnforceProviderIds: [] })).status).toBe(200);
		expect(
			(await getContentFilterSettings()).devPassEnforceProviderIds,
		).toEqual([]);
	});

	test("keeps embeddings moderation when a save omits it", async () => {
		const save = (extra: Record<string, unknown>) =>
			app.request("/admin/settings/content-filter", {
				method: "PUT",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({
					enabled: true,
					providerIds: [],
					sampleRatePercent: 100,
					enforce: false,
					enforceEnterprise: false,
					...extra,
				}),
			});

		const res = await save({ moderateEmbeddings: true });
		expect(res.status).toBe(200);
		expect((await res.json()).moderateEmbeddings).toBe(true);
		expect((await save({})).status).toBe(200);
		expect((await getContentFilterSettings()).moderateEmbeddings).toBe(true);
		expect((await save({ moderateEmbeddings: false })).status).toBe(200);
		expect((await getContentFilterSettings()).moderateEmbeddings).toBe(false);
	});

	test("stores shadow classifiers without the deciding one", async () => {
		const res = await app.request("/admin/settings/content-filter", {
			method: "PUT",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({
				enabled: true,
				providerIds: ["openai"],
				sampleRatePercent: 100,
				enforce: false,
				enforceEnterprise: false,
				classifier: "internal",
				shadowClassifiers: ["openai", "internal", "openai"],
			}),
		});

		expect(res.status).toBe(200);
		expect((await res.json()).shadowClassifiers).toEqual(["openai"]);
		expect((await getContentFilterSettings()).shadowClassifiers).toEqual([
			"openai",
		]);
	});

	test("rejects unknown providers and out-of-range sample rates", async () => {
		const unknown = await app.request("/admin/settings/content-filter", {
			method: "PUT",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({
				enabled: true,
				providerIds: ["not-a-provider"],
				sampleRatePercent: 100,
				enforce: false,
				enforceEnterprise: false,
			}),
		});
		expect(unknown.status).toBe(400);

		const unknownEnforced = await app.request(
			"/admin/settings/content-filter",
			{
				method: "PUT",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({
					enabled: true,
					providerIds: [],
					sampleRatePercent: 100,
					enforce: false,
					enforceProviderIds: ["not-a-provider"],
					enforceEnterprise: false,
				}),
			},
		);
		expect(unknownEnforced.status).toBe(400);

		const unknownDevPass = await app.request("/admin/settings/content-filter", {
			method: "PUT",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({
				enabled: true,
				providerIds: [],
				sampleRatePercent: 100,
				enforce: false,
				devPassEnforceProviderIds: ["not-a-provider"],
				enforceEnterprise: false,
			}),
		});
		expect(unknownDevPass.status).toBe(400);

		const rate = await app.request("/admin/settings/content-filter", {
			method: "PUT",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({
				enabled: true,
				providerIds: [],
				sampleRatePercent: 101,
				enforce: false,
				enforceEnterprise: false,
			}),
		});
		expect(rate.status).toBe(400);

		expect((await getContentFilterSettings()).providerIds).toEqual([]);
	});
});
