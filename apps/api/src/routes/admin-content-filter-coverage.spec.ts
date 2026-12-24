import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, tables } from "@llmgateway/db";

const originalAdminEmails = process.env.ADMIN_FULL_ACCESS_EMAILS;
const PROVIDER = "test-provider";
const MODEL = "test-provider/test-model";

interface Verdicts {
	classifier?: string;
	role?: "deciding" | "shadow" | "fallback";
	internalScope?: string;
	hours?: number;
	projectId?: string;
	usedModel?: string;
	/** Requests checked: durationCount in the rollup. */
	checked: number;
	scored: number;
	violations?: number;
	blocked?: number;
	categories?: Record<string, number>;
}

function hoursAgo(hours: number): Date {
	const date = new Date();
	date.setUTCMinutes(0, 0, 0);
	const offsetMs = hours * 3_600_000;
	date.setTime(date.getTime() - offsetMs);
	return date;
}

async function createOrg(organizationId: string) {
	await db.insert(tables.organization).values({
		id: organizationId,
		name: organizationId,
		billingEmail: `${organizationId}@test.example`,
	});
}

/** The rows the worker writes for one classifier run in one hour. */
async function seedVerdicts(organizationId: string, verdicts: Verdicts) {
	const row = {
		hourTimestamp: hoursAgo(verdicts.hours ?? 1),
		organizationId,
		projectId: verdicts.projectId ?? `proj-${organizationId}`,
		classifier: verdicts.classifier ?? "openai",
		role: verdicts.role ?? ("deciding" as const),
		internalScope: verdicts.internalScope ?? "",
	};
	const rows = [
		{
			...row,
			category: "all",
			sampledCount: verdicts.scored,
			violationCount: verdicts.violations ?? 0,
			blockedCount: verdicts.blocked ?? 0,
			durationCount: verdicts.checked,
			durationSumMs: verdicts.checked * 10,
		},
		...Object.entries(verdicts.categories ?? {}).map(
			([category, violationCount]) => ({ ...row, category, violationCount }),
		),
	];
	await db.insert(tables.contentFilterHourlyStats).values(rows);
	await db.insert(tables.contentFilterHourlyModelStats).values(
		rows.map((r) => ({
			...r,
			usedModel: verdicts.usedModel ?? MODEL,
			usedProvider: PROVIDER,
		})),
	);
}

async function seedErrors(
	organizationId: string,
	errors: {
		classifier?: string;
		source?: string;
		kind?: string;
		status?: number;
		hours?: number;
		projectId?: string;
		errorCount: number;
	},
) {
	const classifier = errors.classifier ?? "openai";
	await db.insert(tables.contentFilterHourlyErrorStats).values({
		hourTimestamp: hoursAgo(errors.hours ?? 1),
		organizationId,
		projectId: errors.projectId ?? `proj-${organizationId}`,
		classifier,
		source: errors.source ?? classifier,
		kind: errors.kind ?? "upstream_4xx",
		status: errors.status ?? 429,
		errorCount: errors.errorCount,
		lastSeenAt: hoursAgo(errors.hours ?? 1),
	});
}

describe("admin content filter coverage", () => {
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

	const get = async (path: string) => {
		const res = await app.request(`/admin${path}`, {
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(200);
		return await res.json();
	};
	const card = async (organizationId: string, window = "1d") =>
		await get(
			`/organizations/${organizationId}/content-filter?window=${window}`,
		);
	const ranked = async (sort = "violations", minSampled = 0) =>
		await get(
			`/content-filter/violations?window=24h&sort=${sort}&minSampled=${minSampled}`,
		);
	const focused = async (sort = "rate") =>
		await get(
			`/content-filter/violations/organizations?window=24h&usedProvider=${PROVIDER}&sort=${sort}`,
		);
	const ids = (body: { organizations: { organizationId: string }[] }) =>
		body.organizations.map((org) => org.organizationId);

	/** The same figures as the card, the ranked table and the drill-down see them. */
	const everywhere = async (organizationId: string) => {
		const find = (body: { organizations: { organizationId: string }[] }) =>
			body.organizations.find((org) => org.organizationId === organizationId);
		const activity = await card(organizationId);
		return [
			{ ...activity.totals, shadows: activity.shadows },
			find(await ranked()),
			find(await focused()),
		];
	};

	test("all scored: the rate stands on every checked request", async () => {
		await createOrg("scored");
		await seedVerdicts("scored", { checked: 30, scored: 30, violations: 3 });
		await seedVerdicts("scored", {
			hours: 2,
			checked: 20,
			scored: 20,
			violations: 2,
		});

		for (const figures of await everywhere("scored")) {
			expect(figures).toMatchObject({
				sampledCount: 50,
				violationCount: 5,
				violationRate: 0.1,
				coverage: {
					checkedCount: 50,
					checkedCountExact: true,
					failedCount: 0,
					rateStatus: "ok",
				},
				shadows: [],
			});
		}
		expect((await card("scored")).totals.mainFailure).toBeNull();
		expect((await ranked()).organizations[0].mainFailure).toBeNull();
	});

	test("mostly failed: the failures and their main reason are reported", async () => {
		await createOrg("mostly");
		await seedVerdicts("mostly", { checked: 200, scored: 25 });
		await seedErrors("mostly", { errorCount: 170 });
		await seedErrors("mostly", {
			kind: "upstream_5xx",
			status: 503,
			errorCount: 5,
		});

		for (const figures of await everywhere("mostly")) {
			expect(figures).toMatchObject({
				sampledCount: 25,
				coverage: {
					checkedCount: 200,
					failedCount: 175,
					// Above the floor of 20, but most checks have no verdict.
					rateStatus: "mostly_failed",
				},
			});
		}
		const mainFailure = {
			source: "openai",
			kind: "upstream_4xx",
			status: 429,
			errorCount: 170,
		};
		const body = await ranked();
		expect((await card("mostly")).totals.mainFailure).toEqual(mainFailure);
		expect(body.organizations[0].mainFailure).toEqual(mainFailure);
		expect(body.totals.coverage).toMatchObject({
			checkedCount: 200,
			failedCount: 175,
		});
		expect(body.models[0].coverage.failedCount).toBe(175);
		expect(body.providers[0].coverage.failedCount).toBe(175);
	});

	test("scored below the floor: the rate is not usable", async () => {
		await createOrg("few");
		await seedVerdicts("few", { checked: 40, scored: 4 });
		await createOrg("at-floor");
		await seedVerdicts("at-floor", { checked: 40, scored: 20 });

		for (const figures of await everywhere("few")) {
			expect(figures.coverage.rateStatus).toBe("not_enough_scored");
		}
		for (const figures of await everywhere("at-floor")) {
			expect(figures.coverage.rateStatus).toBe("ok");
		}
	});

	test("none scored: the card shows the failures over time", async () => {
		await createOrg("unscored");
		await seedVerdicts("unscored", { checked: 12, scored: 0 });
		await seedErrors("unscored", {
			kind: "timeout",
			status: 0,
			errorCount: 12,
		});

		for (const figures of await everywhere("unscored")) {
			expect(figures).toMatchObject({
				sampledCount: 0,
				violationRate: 0,
				coverage: {
					checkedCount: 12,
					failedCount: 12,
					rateStatus: "not_enough_scored",
				},
			});
		}
		const body = await card("unscored");
		expect(body.totals.mainFailure).toMatchObject({
			kind: "timeout",
			status: 0,
		});
		expect(
			body.data.find(
				(point: { timestamp: string }) =>
					point.timestamp === hoursAgo(1).toISOString(),
			),
		).toMatchObject({ sampledCount: 0, failedCount: 12 });
	});

	test("shadow flags without deciding flags: reported per classifier, never summed", async () => {
		await createOrg("shadowed");
		await seedVerdicts("shadowed", { checked: 60, scored: 60 });
		const internal = { classifier: "internal", role: "shadow" as const };
		await seedVerdicts("shadowed", {
			...internal,
			internalScope: "full",
			checked: 50,
			scored: 40,
			violations: 30,
			categories: { "rule-a": 30, "rule-b": 4 },
		});
		await seedVerdicts("shadowed", {
			...internal,
			internalScope: "latest_turn",
			checked: 10,
			scored: 10,
			violations: 2,
			categories: { "rule-b": 2 },
		});
		await seedVerdicts("shadowed", {
			classifier: "jev",
			role: "shadow",
			checked: 60,
			scored: 60,
			violations: 6,
			categories: { hate: 6 },
		});

		for (const figures of await everywhere("shadowed")) {
			expect(figures).toMatchObject({
				violationCount: 0,
				coverage: { checkedCount: 60, failedCount: 0, rateStatus: "ok" },
			});
			expect(figures.shadows).toEqual([
				{
					classifier: "internal",
					internalScope: "full",
					sampledCount: 40,
					violationCount: 30,
					violationRate: 0.75,
					coverage: {
						checkedCount: 50,
						checkedCountExact: true,
						failedCount: 10,
						rateStatus: "ok",
					},
					topCategories: [
						{ category: "rule-a", violationCount: 30 },
						{ category: "rule-b", violationCount: 4 },
					],
				},
				expect.objectContaining({
					classifier: "jev",
					violationCount: 6,
					topCategories: [{ category: "hate", violationCount: 6 }],
				}),
				expect.objectContaining({
					classifier: "internal",
					internalScope: "latest_turn",
					violationCount: 2,
					coverage: expect.objectContaining({
						rateStatus: "not_enough_scored",
					}),
				}),
			]);
		}
		// The shadow's rules never show up as deciding categories.
		expect((await card("shadowed")).topCategories).toEqual([]);
		expect((await ranked()).organizations[0].topCategories).toEqual([]);
	});

	test("fallback rows repeat a shadow verdict and change no figure", async () => {
		await createOrg("fallback");
		await seedVerdicts("fallback", { checked: 40, scored: 25 });
		await seedErrors("fallback", { errorCount: 15 });
		const internal = { classifier: "internal", internalScope: "full" };
		await seedVerdicts("fallback", {
			...internal,
			role: "shadow",
			checked: 40,
			scored: 40,
			violations: 12,
			categories: { "rule-a": 12, "rule-b": 4 },
		});
		const read = async () => [
			await everywhere("fallback"),
			(await card("fallback")).data,
			await ranked("failed"),
			await ranked("shadow"),
			await focused("shadow"),
		];
		const before = await read();

		// As the worker writes them: counts only, no durations.
		await seedVerdicts("fallback", {
			...internal,
			role: "fallback",
			checked: 0,
			scored: 15,
			violations: 5,
			blocked: 3,
			categories: { "rule-a": 5 },
		});
		expect(await read()).toEqual(before);
	});

	test("one check with several errors is one failed check", async () => {
		await createOrg("retried");
		await seedVerdicts("retried", { checked: 25, scored: 24 });
		await seedErrors("retried", { errorCount: 7 });

		for (const figures of await everywhere("retried")) {
			expect(figures.coverage).toMatchObject({
				checkedCount: 25,
				failedCount: 1,
				rateStatus: "ok",
			});
		}
	});

	test("a shadow classifier's errors are not failed deciding checks", async () => {
		await createOrg("shadow-errors");
		await seedVerdicts("shadow-errors", { checked: 30, scored: 30 });
		await seedVerdicts("shadow-errors", {
			classifier: "internal",
			role: "shadow",
			checked: 30,
			scored: 0,
		});
		await seedErrors("shadow-errors", {
			classifier: "internal",
			kind: "timeout",
			status: 0,
			errorCount: 30,
		});
		// The deciding classifier switched to the internal one, whose single
		// failure came from the image it delegated to OpenAI.
		await seedVerdicts("shadow-errors", {
			classifier: "internal",
			hours: 3,
			checked: 10,
			scored: 9,
		});
		await seedErrors("shadow-errors", {
			classifier: "internal",
			source: "openai",
			hours: 3,
			errorCount: 1,
		});

		for (const figures of await everywhere("shadow-errors")) {
			expect(figures.coverage).toMatchObject({
				checkedCount: 40,
				failedCount: 1,
			});
			expect(figures.shadows[0].coverage.failedCount).toBe(30);
		}
		const mainFailure = {
			source: "openai",
			kind: "upstream_4xx",
			status: 429,
			errorCount: 1,
		};
		expect((await card("shadow-errors")).totals.mainFailure).toEqual(
			mainFailure,
		);
		expect((await ranked()).organizations[0].mainFailure).toEqual(mainFailure);
	});

	// A shadow check can flag, and so count as scored, and still record an error.
	test.each([
		["failed", 5],
		["scored everything", 10],
	])(
		"gives no main reason when the failing classifier also ran as a shadow that %s",
		async (_name, scored) => {
			await createOrg("ambiguous");
			await seedVerdicts("ambiguous", { checked: 10, scored: 5 });
			await seedVerdicts("ambiguous", {
				role: "shadow",
				checked: 10,
				scored,
			});
			await seedErrors("ambiguous", { errorCount: 10 });

			const { totals } = await card("ambiguous");
			expect(totals.coverage.failedCount).toBe(5);
			expect(totals.mainFailure).toBeNull();
		},
	);

	test("hours without recorded durations give a lower bound, never less than scored", async () => {
		await createOrg("legacy");
		await seedVerdicts("legacy", { checked: 0, scored: 30, violations: 3 });
		// Every check of this hour failed, but the row does not say how many.
		await seedVerdicts("legacy", { hours: 2, checked: 0, scored: 0 });
		await seedVerdicts("legacy", { hours: 3, checked: 12, scored: 10 });

		for (const figures of await everywhere("legacy")) {
			expect(figures).toMatchObject({
				sampledCount: 40,
				coverage: {
					checkedCount: 43,
					checkedCountExact: false,
					failedCount: 3,
				},
			});
		}
	});

	test("keeps the figures inside the window and the organization", async () => {
		await createOrg("inside");
		await createOrg("other");
		await seedVerdicts("inside", { checked: 30, scored: 29 });
		await seedVerdicts("inside", { hours: 60, checked: 90, scored: 0 });
		await seedVerdicts("other", { checked: 80, scored: 0 });
		await seedErrors("inside", { errorCount: 1, status: 500 });
		await seedErrors("inside", { hours: 60, errorCount: 90 });
		await seedErrors("other", { errorCount: 80 });

		for (const figures of await everywhere("inside")) {
			expect(figures.coverage.failedCount).toBe(1);
		}
		expect((await card("inside")).totals.mainFailure.status).toBe(500);
		expect((await card("inside", "7d")).totals).toMatchObject({
			coverage: { checkedCount: 120, failedCount: 91 },
			mainFailure: { status: 429 },
		});
	});

	describe("ranked tables", () => {
		beforeEach(async () => {
			// More organizations with a violation than the tables have rows, so
			// neither gap can be found by scrolling.
			for (let i = 0; i < 51; i++) {
				const organizationId = `busy-${String(i).padStart(2, "0")}`;
				await createOrg(organizationId);
				await seedVerdicts(organizationId, {
					checked: 500,
					scored: 400,
					violations: 10,
				});
				await seedVerdicts(organizationId, {
					classifier: "internal",
					role: "shadow",
					checked: 500,
					scored: 500,
					violations: 100,
				});
			}
			await createOrg("unscored");
			await seedVerdicts("unscored", { checked: 5, scored: 0 });
			await createOrg("shadow-only");
			await seedVerdicts("shadow-only", { checked: 40, scored: 40 });
			await seedVerdicts("shadow-only", {
				classifier: "internal",
				role: "shadow",
				checked: 40,
				scored: 40,
				violations: 3,
			});
			await createOrg("clean");
			await seedVerdicts("clean", { checked: 40, scored: 40 });
		});

		test.each([
			["organizations", ranked],
			["organizations on one provider", focused],
		])(
			"%s: gaps cut off by the default ranking lead their own",
			async (_name, load) => {
				const byDefault = ids(await load());
				expect(byDefault).toHaveLength(50);
				expect(byDefault).not.toContain("unscored");
				expect(byDefault).not.toContain("shadow-only");

				const failed = await load("failed");
				expect(failed.sort).toBe("failed");
				expect(ids(failed)[0]).toBe("unscored");
				expect(ids(failed)).not.toContain("shadow-only");

				const shadow = await load("shadow");
				expect(shadow.sort).toBe("shadow");
				expect(ids(shadow)[0]).toBe("shadow-only");
				expect(ids(shadow)).not.toContain("unscored");
			},
		);

		test("an organization nobody scored leads the ones scored a little", async () => {
			for (let i = 0; i < 51; i++) {
				const organizationId = `partly-${String(i).padStart(2, "0")}`;
				await createOrg(organizationId);
				await seedVerdicts(organizationId, { checked: 30, scored: 10 });
			}
			for (const load of [ranked, focused]) {
				expect(ids(await load("failed"))[0]).toBe("unscored");
			}
		});

		test("only organizations with the gap are listed", async () => {
			await db.delete(tables.contentFilterHourlyStats);
			await seedVerdicts("clean", {
				hours: 2,
				checked: 40,
				scored: 40,
				violations: 4,
			});
			expect(ids(await ranked("failed"))).toEqual([]);
			expect(ids(await ranked("shadow"))).toEqual([]);
		});
	});

	test("the model list leads with the models that have the gap", async () => {
		// More models with a violation than the list has rows.
		for (let i = 0; i < 26; i++) {
			await seedVerdicts("busy", {
				projectId: `proj-${i}`,
				usedModel: `test-provider/busy-${i}`,
				checked: 400,
				scored: 400,
				violations: 10,
			});
		}
		await seedVerdicts("gaps", {
			usedModel: "test-provider/unscored",
			checked: 5,
			scored: 0,
		});
		await seedVerdicts("gaps", {
			projectId: "proj-shadow",
			usedModel: "test-provider/shadow-only",
			checked: 40,
			scored: 40,
		});
		await seedVerdicts("gaps", {
			projectId: "proj-shadow",
			usedModel: "test-provider/shadow-only",
			classifier: "internal",
			role: "shadow",
			checked: 40,
			scored: 40,
			violations: 3,
		});
		const models = async (sort?: string) =>
			(await ranked(sort)).models.map(
				(model: { usedModel: string }) => model.usedModel,
			);

		const byDefault = await models();
		expect(byDefault).toHaveLength(25);
		expect(byDefault).not.toContain("test-provider/unscored");
		expect(byDefault).not.toContain("test-provider/shadow-only");

		// The others still follow: the list is where a model gets selected.
		for (const [sort, model] of [
			["failed", "test-provider/unscored"],
			["shadow", "test-provider/shadow-only"],
		]) {
			const listed = await models(sort);
			expect(listed).toHaveLength(25);
			expect(listed[0]).toBe(model);
		}
	});

	test("ranks by the strongest shadow classifier, not their sum", async () => {
		await createOrg("two-shadows");
		await createOrg("one-shadow");
		for (const classifier of ["internal", "jev"]) {
			await seedVerdicts("two-shadows", {
				classifier,
				role: "shadow",
				checked: 30,
				scored: 30,
				violations: 10,
			});
		}
		await seedVerdicts("two-shadows", { checked: 30, scored: 30 });
		await seedVerdicts("one-shadow", { checked: 30, scored: 30 });
		await seedVerdicts("one-shadow", {
			classifier: "internal",
			role: "shadow",
			checked: 30,
			scored: 30,
			violations: 15,
		});

		for (const load of [ranked, focused]) {
			expect(ids(await load("shadow"))).toEqual(["one-shadow", "two-shadows"]);
		}
	});
});
