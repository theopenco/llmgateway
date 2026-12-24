import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import {
	getContentFilterSettings,
	getEuContentFilterSettings,
} from "@/lib/content-filter-settings.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, sql, tables } from "@llmgateway/db";
import { providers } from "@llmgateway/models";
import {
	CONTENT_FILTER_SETTING_ID,
	DEFAULT_IMAGE_SAFETY_SETTINGS,
	DEFAULT_VIDEO_SAFETY_SETTINGS,
	defaultChildSafetyReviewSettings,
	defaultLowTrustSexualImagesSettings,
	EU_CONTENT_FILTER_SETTING_ID,
} from "@llmgateway/shared";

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
			decidingFailureFallback: "off",
			decidingFailureFallbackGroups: ["csam", "cyber"],
			internalScope: "full",
			openaiScope: "full",
			spreadModerationKeys: false,
			stopRateLimitedModeration: false,
			moderateImages: true,
			moderateEmbeddings: false,
			blockGroups: null,
			additionalBlockGroups: [],
			csamScoreThreshold: 0.01,
			preserveFlaggedPayloads: true,
			preserveFlaggedPayloadsEnterprise: false,
			preserveFlaggedGroups: ["csam", "sexual"],
			preserveFlaggedImages: false,
			preserveImagesMinorsThreshold: 0.9,
			hashFlaggedPayloadImages: false,
			storeImageHashes: false,
			storeVideoHashes: false,
			childSafetyReview: defaultChildSafetyReviewSettings(),
			imageSafety: DEFAULT_IMAGE_SAFETY_SETTINGS,
			videoSafety: DEFAULT_VIDEO_SAFETY_SETTINGS,
			lowTrustSexualImages: defaultLowTrustSexualImagesSettings(),
		});
	});

	test("keeps the flagged image settings when a save omits them", async () => {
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
			(
				await save({
					preserveFlaggedImages: false,
					preserveImagesMinorsThreshold: 0.6,
				})
			).status,
		).toBe(200);
		expect((await save({})).status).toBe(200);
		expect(await getContentFilterSettings()).toMatchObject({
			preserveFlaggedImages: false,
			preserveImagesMinorsThreshold: 0.6,
		});
		const imageSafety = {
			...DEFAULT_IMAGE_SAFETY_SETTINGS,
			enabled: true,
			failMode: "closed_low_trust",
		};
		expect((await save({ imageSafety })).status).toBe(200);
		expect((await save({})).status).toBe(200);
		expect((await getContentFilterSettings()).imageSafety).toEqual(imageSafety);
		// Video safety is saved on its own; image safety is untouched.
		const videoSafety = {
			...DEFAULT_VIDEO_SAFETY_SETTINGS,
			enabled: true,
			failMode: "closed",
		};
		expect((await save({ videoSafety })).status).toBe(200);
		expect((await save({})).status).toBe(200);
		expect(await getContentFilterSettings()).toMatchObject({
			videoSafety,
			imageSafety,
		});
		// Floored like the child-safety thresholds.
		expect((await save({ preserveImagesMinorsThreshold: 0.1 })).status).toBe(
			400,
		);
	});

	test("stores the fallback setting and keeps it when a save omits it", async () => {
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
					shadowClassifiers: ["internal"],
					...extra,
				}),
			});
		const fallback = {
			decidingFailureFallback: "enforce",
			decidingFailureFallbackGroups: ["csam"],
		};

		const initial = await save({});
		expect(await initial.json()).toMatchObject({
			decidingFailureFallback: "off",
			decidingFailureFallbackGroups: ["csam", "cyber"],
		});
		const saved = await save(fallback);
		expect(saved.status).toBe(200);
		expect(await saved.json()).toMatchObject(fallback);
		expect((await save({})).status).toBe(200);
		expect(await getContentFilterSettings()).toMatchObject(fallback);
		expect((await save({ decidingFailureFallback: "on" })).status).toBe(400);
	});

	test("spreads moderation keys only once saved, and keeps it when a save omits it", async () => {
		const save = (extra: Record<string, unknown>) =>
			app.request("/admin/settings/content-filter", {
				method: "PUT",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({
					enabled: false,
					providerIds: [],
					sampleRatePercent: 100,
					enforce: false,
					enforceEnterprise: false,
					...extra,
				}),
			});

		expect((await (await save({})).json()).spreadModerationKeys).toBe(false);
		const saved = await save({ spreadModerationKeys: true });
		expect(saved.status).toBe(200);
		expect((await saved.json()).spreadModerationKeys).toBe(true);
		expect((await (await save({})).json()).spreadModerationKeys).toBe(true);
		expect((await getContentFilterSettings()).spreadModerationKeys).toBe(true);
		await save({ spreadModerationKeys: false });
		expect((await getContentFilterSettings()).spreadModerationKeys).toBe(false);
		expect((await save({ spreadModerationKeys: "on" })).status).toBe(400);
	});

	test("stops rate-limited moderation only once saved, and keeps it when a save omits it", async () => {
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
		const stored = async () =>
			(await getContentFilterSettings()).stopRateLimitedModeration;

		expect((await (await save({})).json()).stopRateLimitedModeration).toBe(
			false,
		);
		const saved = await save({ stopRateLimitedModeration: true });
		expect(saved.status).toBe(200);
		expect((await saved.json()).stopRateLimitedModeration).toBe(true);
		expect((await save({})).status).toBe(200);
		expect(await stored()).toBe(true);
		await save({ stopRateLimitedModeration: false });
		expect(await stored()).toBe(false);
		expect((await save({ stopRateLimitedModeration: "on" })).status).toBe(400);
	});

	test("a save waits for the one before it, so it cannot revert its fields", async () => {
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
		expect((await save({})).status).toBe(200);

		// Another save, written but not committed while this one arrives.
		const pending = await db.transaction(async (tx) => {
			await tx.execute(
				sql`SELECT pg_advisory_xact_lock(hashtext(${`system-setting:${CONTENT_FILTER_SETTING_ID}`}))`,
			);
			const value = {
				...(await getContentFilterSettings()),
				stopRateLimitedModeration: true,
			};
			await tx
				.update(tables.systemSetting)
				.set({ value: JSON.stringify(value) })
				.where(eq(tables.systemSetting.id, CONTENT_FILTER_SETTING_ID));
			const saving = Promise.resolve(save({ spreadModerationKeys: true }));
			await new Promise((resolve) => setTimeout(resolve, 300));
			return { saving };
		});
		expect((await pending.saving).status).toBe(200);

		expect(await getContentFilterSettings()).toMatchObject({
			stopRateLimitedModeration: true,
			spreadModerationKeys: true,
		});
	});

	test("sets, keeps and clears the child-safety block and image gate bars", async () => {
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

		const unset = await save({});
		expect(await unset.json()).toMatchObject({
			csamBlockScoreThreshold: null,
			lowTrustImageMinorsThreshold: null,
		});
		const set = await save({
			csamBlockScoreThreshold: 0.2,
			lowTrustImageMinorsThreshold: 0.3,
		});
		expect(await set.json()).toMatchObject({
			csamBlockScoreThreshold: 0.2,
			lowTrustImageMinorsThreshold: 0.3,
		});
		expect((await save({})).status).toBe(200);
		expect(await getContentFilterSettings()).toMatchObject({
			csamBlockScoreThreshold: 0.2,
			lowTrustImageMinorsThreshold: 0.3,
		});
		expect((await save({ csamBlockScoreThreshold: null })).status).toBe(200);
		const cleared = await getContentFilterSettings();
		expect(cleared.csamBlockScoreThreshold).toBeUndefined();
		expect(cleared.lowTrustImageMinorsThreshold).toBe(0.3);
		expect((await save({ csamBlockScoreThreshold: 1.5 })).status).toBe(400);
	});

	test("stores the low-trust sexual image policy and keeps it when a save omits it", async () => {
		const save = (extra: Record<string, unknown>) =>
			app.request("/admin/settings/content-filter", {
				method: "PUT",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({
					enabled: true,
					providerIds: [],
					sampleRatePercent: 100,
					enforce: false,
					enforceProviderIds: [],
					enforceSampleRatePercent: 100,
					enforceEnterprise: false,
					...extra,
				}),
			});
		const policy = {
			enabled: true,
			maxOrgAgeDays: 14,
			minLifetimeSpend: 250,
			sexualThreshold: 0.7,
		};
		const res = await save({ lowTrustSexualImages: policy });
		expect(res.status).toBe(200);
		expect((await res.json()).lowTrustSexualImages).toEqual(policy);

		expect((await save({})).status).toBe(200);
		expect((await getContentFilterSettings()).lowTrustSexualImages).toEqual(
			policy,
		);

		const invalid = await save({
			lowTrustSexualImages: { ...policy, sexualThreshold: 0.05 },
		});
		expect(invalid.status).toBe(400);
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

	test("stores additional block groups apart from the original ones", async () => {
		const base = {
			enabled: true,
			providerIds: [],
			sampleRatePercent: 100,
			enforce: true,
			enforceEnterprise: false,
			blockGroups: ["csam"],
		};
		const save = (extra: Record<string, unknown>, path = "") =>
			app.request(`/admin/settings/content-filter${path}`, {
				method: "PUT",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ ...base, ...extra }),
			});
		const additionalBlockGroups = ["violence", "general_harm"];

		for (const path of ["", "/eu"]) {
			const saved = await save(
				{ additionalBlockGroups: [...additionalBlockGroups, "violence"] },
				path,
			);
			expect(saved.status).toBe(200);
			expect(await saved.json()).toMatchObject({
				blockGroups: ["csam"],
				additionalBlockGroups,
			});
			// An older admin build omits the field.
			expect(await (await save({}, path)).json()).toMatchObject({
				additionalBlockGroups,
			});
			expect(
				await (await save({ blockGroups: null }, path)).json(),
			).toMatchObject({ blockGroups: null, additionalBlockGroups: [] });
			expect(
				(await save({ additionalBlockGroups: ["unknown"] }, path)).status,
			).toBe(400);
			expect((await save({ blockGroups: ["violence"] }, path)).status).toBe(
				400,
			);
		}
		// Preservation and the fallback keep their own choices.
		for (const field of [
			"preserveFlaggedGroups",
			"decidingFailureFallbackGroups",
		]) {
			expect((await save({ [field]: ["violence"] })).status).toBe(400);
		}
	});

	describe("EU settings", () => {
		const saveEu = (body: Record<string, unknown>) =>
			app.request("/admin/settings/content-filter/eu", {
				method: "PUT",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});

		test("default to off with the internal classifier only", async () => {
			const res = await app.request("/admin/settings/content-filter/eu", {
				headers: { Cookie: cookie },
			});
			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body).toMatchObject({
				enabled: false,
				classifier: "internal",
				shadowClassifiers: [],
				moderateImages: false,
				preserveFlaggedPayloads: false,
				preserveFlaggedPayloadsEnterprise: false,
			});
			expect(body.providers).toHaveLength(providers.length);
		});

		test("requires authentication", async () => {
			const res = await app.request("/admin/settings/content-filter/eu");
			expect(res.status).toBe(401);
		});

		test("round-trip, normalized, without touching the US settings", async () => {
			const res = await saveEu({
				enabled: true,
				providerIds: ["mistral", "mistral"],
				sampleRatePercent: 40,
				enforce: true,
				enforceProviderIds: ["mistral"],
				internalScope: "latest_turn",
				moderateEmbeddings: true,
				blockGroups: ["csam"],
				// Not accepted for the EU: dropped, then forced.
				classifier: "openai",
				shadowClassifiers: ["jev"],
				moderateImages: true,
				preserveFlaggedPayloads: true,
			});
			expect(res.status).toBe(200);
			expect(await res.json()).toMatchObject({
				enabled: true,
				sampleRatePercent: 40,
				enforce: true,
				internalScope: "latest_turn",
				moderateEmbeddings: true,
				blockGroups: ["csam"],
				classifier: "internal",
				shadowClassifiers: [],
				moderateImages: false,
				preserveFlaggedPayloads: false,
			});

			const stored = await db.query.systemSetting.findFirst({
				where: { id: EU_CONTENT_FILTER_SETTING_ID },
			});
			expect(stored?.enabled).toBe(true);
			expect(JSON.parse(stored!.value!)).toMatchObject({
				providerIds: ["mistral"],
				enforceProviderIds: ["mistral"],
				classifier: "internal",
				shadowClassifiers: [],
				moderateImages: false,
				preserveFlaggedPayloads: false,
				preserveFlaggedPayloadsEnterprise: false,
			});
			expect(await getEuContentFilterSettings()).toMatchObject({
				providerIds: ["mistral"],
				sampleRatePercent: 40,
			});
			// The US row is separate.
			expect(await getContentFilterSettings()).toMatchObject({
				enabled: true,
				providerIds: [],
				classifier: "openai",
			});

			// Omitted fields keep the stored value.
			expect((await saveEu({ sampleRatePercent: 10 })).status).toBe(200);
			expect(await getEuContentFilterSettings()).toMatchObject({
				enabled: true,
				providerIds: ["mistral"],
				sampleRatePercent: 10,
			});
		});

		test("concurrent saves of different fields both persist", async () => {
			const results = await Promise.all([
				saveEu({ enabled: true }),
				saveEu({ sampleRatePercent: 10 }),
				saveEu({ moderateEmbeddings: true }),
			]);
			expect(results.map((res) => res.status)).toEqual([200, 200, 200]);
			expect(await getEuContentFilterSettings()).toMatchObject({
				enabled: true,
				sampleRatePercent: 10,
				moderateEmbeddings: true,
			});
		});

		test("rejects unknown providers and out-of-range rates", async () => {
			expect((await saveEu({ providerIds: ["not-a-provider"] })).status).toBe(
				400,
			);
			expect((await saveEu({ sampleRatePercent: 101 })).status).toBe(400);
			expect((await getEuContentFilterSettings()).providerIds).toEqual([]);
		});
	});
});
