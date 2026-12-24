import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	apiKey,
	contentFilterHourlyApiKeyStats,
	contentFilterHourlyScoreStats,
	contentFilterScoreBucket,
	contentFilterHourlyLatencyStats,
	contentFilterHourlyModelStats,
	contentFilterHourlyStats,
	db,
	log,
	organization,
	project,
	user,
} from "@llmgateway/db";

import { calculateContentFilterStatsForHour } from "./content-filter-stats-aggregator.js";

import type {
	GatewayContentFilterEvaluation,
	InferInsertModel,
} from "@llmgateway/db";

const HOUR = new Date("2026-08-07T10:00:00.000Z");
const WITHIN_HOUR = new Date("2026-08-07T10:15:00.000Z");

type LogInsert = InferInsertModel<typeof log>;

let logCounter = 0;

function evaluation(
	overrides: Partial<GatewayContentFilterEvaluation> = {},
): GatewayContentFilterEvaluation {
	return {
		sampled: true,
		provider: "openai",
		tier: 0,
		overridden: false,
		level: "strict",
		violation: false,
		action: "passed",
		enforced: false,
		exemptReason: "global_log_only",
		flagged: false,
		matchedCategories: [],
		categoryScores: {},
		moderationFailed: false,
		...overrides,
	};
}

function logRow(overrides: Partial<LogInsert> = {}): LogInsert {
	logCounter += 1;
	return {
		id: `cf-log-${logCounter}`,
		requestId: `cf-req-${logCounter}`,
		organizationId: "cf-org",
		projectId: "cf-proj",
		apiKeyId: "cf-key",
		duration: 100,
		requestedModel: "gpt-5.6-sol",
		usedModel: "openai/gpt-5.6-sol",
		usedProvider: "openai",
		responseSize: 10,
		hasError: false,
		mode: "credits",
		usedMode: "credits",
		createdAt: WITHIN_HOUR,
		...overrides,
	};
}

async function modelStatsRows() {
	return (await db.select().from(contentFilterHourlyModelStats))
		.map((row) => ({
			usedModel: row.usedModel,
			usedProvider: row.usedProvider,
			category: row.category,
			sampledCount: row.sampledCount,
			violationCount: row.violationCount,
			blockedCount: row.blockedCount,
		}))
		.sort(
			(a, b) =>
				a.usedModel.localeCompare(b.usedModel) ||
				a.category.localeCompare(b.category),
		);
}

async function statsRows() {
	return (await db.select().from(contentFilterHourlyStats))
		.map((row) => ({
			organizationId: row.organizationId,
			projectId: row.projectId,
			category: row.category,
			sampledCount: row.sampledCount,
			violationCount: row.violationCount,
			blockedCount: row.blockedCount,
		}))
		.sort((a, b) => a.category.localeCompare(b.category));
}

async function verdictRows(table: "org" | "model") {
	const rows =
		table === "org"
			? (await db.select().from(contentFilterHourlyStats)).map((row) => ({
					...row,
					usedModel: null,
				}))
			: await db.select().from(contentFilterHourlyModelStats);
	return rows
		.map((row) => ({
			usedModel: row.usedModel,
			category: row.category,
			classifier: row.classifier,
			role: row.role,
			sampledCount: row.sampledCount,
			violationCount: row.violationCount,
			blockedCount: row.blockedCount,
			durationSumMs: row.durationSumMs,
			durationCount: row.durationCount,
			durationMaxMs: row.durationMaxMs,
		}))
		.sort(
			(a, b) =>
				(a.usedModel ?? "").localeCompare(b.usedModel ?? "") ||
				a.role.localeCompare(b.role) ||
				a.classifier.localeCompare(b.classifier) ||
				a.category.localeCompare(b.category),
		);
}

async function apiKeyStatsRows() {
	return (await db.select().from(contentFilterHourlyApiKeyStats))
		.map((row) => ({
			projectId: row.projectId,
			apiKeyId: row.apiKeyId,
			category: row.category,
			classifier: row.classifier,
			role: row.role,
			sampledCount: row.sampledCount,
			violationCount: row.violationCount,
			blockedCount: row.blockedCount,
		}))
		.sort(
			(a, b) =>
				a.apiKeyId.localeCompare(b.apiKeyId) ||
				a.classifier.localeCompare(b.classifier) ||
				a.category.localeCompare(b.category),
		);
}

const NO_DURATION = { durationSumMs: 0, durationCount: 0, durationMaxMs: null };

describe("content filter stats aggregator", () => {
	beforeEach(async () => {
		vi.setSystemTime(new Date("2026-08-08T00:00:00Z"));
		await db.delete(contentFilterHourlyLatencyStats);
		await db.delete(contentFilterHourlyScoreStats);
		await db.delete(contentFilterHourlyApiKeyStats);
		await db.delete(contentFilterHourlyModelStats);
		await db.delete(contentFilterHourlyStats);
		await db.delete(log);
		await db.delete(apiKey);
		await db.delete(project);
		await db.delete(organization);
		await db.delete(user);

		const [testUser] = await db
			.insert(user)
			.values({ email: "content-filter-stats@example.com", name: "CF" })
			.returning();
		if (!testUser) {
			throw new Error("failed to seed the content filter stats test user");
		}
		await db.insert(organization).values({
			id: "cf-org",
			name: "CF Org",
			billingEmail: testUser.email,
		});
		await db
			.insert(project)
			.values({ id: "cf-proj", name: "CF Project", organizationId: "cf-org" });
		await db.insert(apiKey).values({
			id: "cf-key",
			description: "CF key",
			tokenHash: "cf-token",
			tokenMasked: "cf-token",
			projectId: "cf-proj",
			createdBy: testUser.id,
		});
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("keeps partial violations inside the sampled cohort", async () => {
		await db.insert(log).values([
			logRow({ gatewayContentFilterEvaluation: evaluation() }),
			...[1, 2].map(() =>
				logRow({
					gatewayContentFilterEvaluation: evaluation({
						violation: true,
						moderationFailed: true,
						action: "blocked",
						matchedCategories: ["violence"],
					}),
				}),
			),
		]);
		await calculateContentFilterStatsForHour(HOUR);
		for (const rows of [await statsRows(), await modelStatsRows()]) {
			expect(rows.find((row) => row.category === "all")).toMatchObject({
				sampledCount: 3,
				violationCount: 2,
				blockedCount: 2,
			});
			expect(
				rows.find((row) => row.category === "violence")?.violationCount,
			).toBe(2);
		}
	});

	it("rolls sampled evaluations up into totals and per-category rows", async () => {
		await db.insert(log).values([
			logRow({ gatewayContentFilterEvaluation: evaluation() }),
			logRow({
				gatewayContentFilterEvaluation: evaluation({
					violation: true,
					action: "logged",
					matchedCategories: ["violence", "harassment"],
				}),
			}),
			logRow({
				gatewayContentFilterEvaluation: evaluation({
					violation: true,
					action: "blocked",
					enforced: true,
					exemptReason: undefined,
					matchedCategories: ["violence"],
				}),
			}),
			// Moderation failed: nothing was scored, so not sampled.
			logRow({
				gatewayContentFilterEvaluation: evaluation({ moderationFailed: true }),
			}),
			// A partial failure that still flagged a violation is sampled, so the
			// rate cannot exceed 100%.
			logRow({
				gatewayContentFilterEvaluation: evaluation({
					violation: true,
					action: "blocked",
					matchedCategories: ["violence"],
					moderationFailed: true,
				}),
			}),
			// Not sampled: must not count at all.
			logRow(),
			// Outside the hour: ignored.
			logRow({
				gatewayContentFilterEvaluation: evaluation({ violation: true }),
				createdAt: new Date("2026-08-07T11:05:00.000Z"),
			}),
		]);

		expect(await calculateContentFilterStatsForHour(HOUR)).toEqual({
			rows: 3,
			modelRows: 3,
			apiKeyRows: 3,
		});
		expect(await statsRows()).toEqual([
			{
				organizationId: "cf-org",
				projectId: "cf-proj",
				category: "all",
				sampledCount: 4,
				violationCount: 3,
				blockedCount: 2,
			},
			{
				organizationId: "cf-org",
				projectId: "cf-proj",
				category: "harassment",
				sampledCount: 0,
				violationCount: 1,
				blockedCount: 0,
			},
			{
				organizationId: "cf-org",
				projectId: "cf-proj",
				category: "violence",
				sampledCount: 0,
				violationCount: 3,
				blockedCount: 0,
			},
		]);
	});

	it("breaks the rollup down by the model that served the request", async () => {
		await db.insert(log).values([
			logRow({
				gatewayContentFilterEvaluation: evaluation({
					violation: true,
					action: "blocked",
					matchedCategories: ["violence"],
				}),
			}),
			logRow({ gatewayContentFilterEvaluation: evaluation() }),
			logRow({
				usedModel: "anthropic/claude-sonnet-5",
				usedProvider: "anthropic",
				gatewayContentFilterEvaluation: evaluation({
					violation: true,
					action: "logged",
					matchedCategories: ["hate"],
				}),
			}),
		]);

		await calculateContentFilterStatsForHour(HOUR);
		expect(await modelStatsRows()).toEqual([
			{
				usedModel: "anthropic/claude-sonnet-5",
				usedProvider: "anthropic",
				category: "all",
				sampledCount: 1,
				violationCount: 1,
				blockedCount: 0,
			},
			{
				usedModel: "anthropic/claude-sonnet-5",
				usedProvider: "anthropic",
				category: "hate",
				sampledCount: 0,
				violationCount: 1,
				blockedCount: 0,
			},
			{
				usedModel: "openai/gpt-5.6-sol",
				usedProvider: "openai",
				category: "all",
				sampledCount: 2,
				violationCount: 1,
				blockedCount: 1,
			},
			{
				usedModel: "openai/gpt-5.6-sol",
				usedProvider: "openai",
				category: "violence",
				sampledCount: 0,
				violationCount: 1,
				blockedCount: 0,
			},
		]);
	});

	it("breaks the rollup down by the API key that sent the request", async () => {
		await db.insert(log).values([
			logRow({
				gatewayContentFilterEvaluation: evaluation({
					violation: true,
					action: "blocked",
					matchedCategories: ["violence", "hate"],
				}),
			}),
			logRow({ gatewayContentFilterEvaluation: evaluation() }),
			// Failed moderation: not sampled for its key either.
			logRow({
				gatewayContentFilterEvaluation: evaluation({ moderationFailed: true }),
			}),
			logRow({
				projectId: "cf-proj-2",
				apiKeyId: "cf-key-2",
				gatewayContentFilterEvaluation: evaluation({
					violation: true,
					action: "logged",
					matchedCategories: ["hate"],
				}),
			}),
			// A key whose request was never moderated gets no rows.
			logRow({ apiKeyId: "cf-key-3" }),
		]);

		await calculateContentFilterStatsForHour(HOUR);
		const deciding = { classifier: "openai", role: "deciding" } as const;
		expect(await apiKeyStatsRows()).toEqual([
			{
				projectId: "cf-proj",
				apiKeyId: "cf-key",
				category: "all",
				...deciding,
				sampledCount: 2,
				violationCount: 1,
				blockedCount: 1,
			},
			{
				projectId: "cf-proj",
				apiKeyId: "cf-key",
				category: "hate",
				...deciding,
				sampledCount: 0,
				violationCount: 1,
				blockedCount: 0,
			},
			{
				projectId: "cf-proj",
				apiKeyId: "cf-key",
				category: "violence",
				...deciding,
				sampledCount: 0,
				violationCount: 1,
				blockedCount: 0,
			},
			{
				projectId: "cf-proj-2",
				apiKeyId: "cf-key-2",
				category: "all",
				...deciding,
				sampledCount: 1,
				violationCount: 1,
				blockedCount: 0,
			},
			{
				projectId: "cf-proj-2",
				apiKeyId: "cf-key-2",
				category: "hate",
				...deciding,
				sampledCount: 0,
				violationCount: 1,
				blockedCount: 0,
			},
		]);
	});

	it("counts a retried request once per API key, across models", async () => {
		const retried = evaluation({
			violation: true,
			action: "logged",
			matchedCategories: ["violence"],
			classifier: "internal",
		});
		await db.insert(log).values([
			logRow({
				requestId: "cf-req-retried",
				hasError: true,
				gatewayContentFilterEvaluation: retried,
			}),
			logRow({
				requestId: "cf-req-retried",
				usedModel: "anthropic/claude-sonnet-5",
				usedProvider: "anthropic",
				gatewayContentFilterEvaluation: retried,
			}),
		]);

		expect(await calculateContentFilterStatsForHour(HOUR)).toEqual({
			rows: 2,
			modelRows: 4,
			apiKeyRows: 2,
		});
		expect(await apiKeyStatsRows()).toEqual([
			{
				projectId: "cf-proj",
				apiKeyId: "cf-key",
				category: "all",
				classifier: "internal",
				role: "deciding",
				sampledCount: 1,
				violationCount: 1,
				blockedCount: 0,
			},
			{
				projectId: "cf-proj",
				apiKeyId: "cf-key",
				category: "violence",
				classifier: "internal",
				role: "deciding",
				sampledCount: 0,
				violationCount: 1,
				blockedCount: 0,
			},
		]);
	});

	it("counts a retried request once", async () => {
		const retried = evaluation({
			violation: true,
			action: "logged",
			matchedCategories: ["violence"],
		});
		await db.insert(log).values([
			logRow({
				requestId: "cf-req-retried",
				hasError: true,
				gatewayContentFilterEvaluation: retried,
			}),
			logRow({
				requestId: "cf-req-retried",
				gatewayContentFilterEvaluation: retried,
			}),
		]);

		await calculateContentFilterStatsForHour(HOUR);
		expect(await statsRows()).toEqual([
			{
				organizationId: "cf-org",
				projectId: "cf-proj",
				category: "all",
				sampledCount: 1,
				violationCount: 1,
				blockedCount: 0,
			},
			{
				organizationId: "cf-org",
				projectId: "cf-proj",
				category: "violence",
				sampledCount: 0,
				violationCount: 1,
				blockedCount: 0,
			},
		]);
	});

	it("keys rows by classifier, treating evaluations without one as openai", async () => {
		await db.insert(log).values([
			// Predates the classifier selector and duration capture.
			logRow({
				gatewayContentFilterEvaluation: evaluation({
					violation: true,
					action: "logged",
					matchedCategories: ["hate"],
				}),
			}),
			logRow({
				gatewayContentFilterEvaluation: evaluation({
					classifier: "internal",
					durationMs: 40,
				}),
			}),
		]);

		await calculateContentFilterStatsForHour(HOUR);
		expect(await verdictRows("org")).toEqual([
			{
				usedModel: null,
				category: "all",
				classifier: "internal",
				role: "deciding",
				sampledCount: 1,
				violationCount: 0,
				blockedCount: 0,
				durationSumMs: 40,
				durationCount: 1,
				durationMaxMs: 40,
			},
			{
				usedModel: null,
				category: "all",
				classifier: "openai",
				role: "deciding",
				sampledCount: 1,
				violationCount: 1,
				blockedCount: 0,
				...NO_DURATION,
			},
			{
				usedModel: null,
				category: "hate",
				classifier: "openai",
				role: "deciding",
				sampledCount: 0,
				violationCount: 1,
				blockedCount: 0,
				...NO_DURATION,
			},
		]);
	});

	it("rolls up classifier latency by internal scope, once per request", async () => {
		const internal = (
			overrides: Partial<GatewayContentFilterEvaluation>,
		): GatewayContentFilterEvaluation =>
			evaluation({ classifier: "internal", ...overrides });
		const retried = internal({
			internalScope: "full",
			durationMs: 700,
			classifierDurationMs: 300,
			classifierRequests: 4,
			imageDurationMs: 400,
		});
		await db.insert(log).values([
			logRow({
				gatewayContentFilterEvaluation: internal({
					internalScope: "full",
					durationMs: 100,
					classifierDurationMs: 100,
					classifierRequests: 2,
					moderationFailed: true,
				}),
			}),
			logRow({
				requestId: "cf-req-retried",
				hasError: true,
				gatewayContentFilterEvaluation: retried,
			}),
			logRow({
				requestId: "cf-req-retried",
				usedModel: "anthropic/claude-sonnet-5",
				usedProvider: "anthropic",
				gatewayContentFilterEvaluation: retried,
			}),
			logRow({
				gatewayContentFilterEvaluation: internal({
					internalScope: "latest_turn",
					durationMs: 10,
					classifierDurationMs: 10,
					classifierRequests: 1,
				}),
			}),
			// Predates the split timings: left out.
			logRow({
				gatewayContentFilterEvaluation: internal({ durationMs: 50 }),
			}),
		]);

		await calculateContentFilterStatsForHour(HOUR);
		// A recount replaces the hour instead of adding to it.
		await calculateContentFilterStatsForHour(HOUR);

		const rows = (await db.select().from(contentFilterHourlyLatencyStats))
			.map(({ id, createdAt, updatedAt, ...row }) => row)
			.sort((a, b) => a.internalScope.localeCompare(b.internalScope));
		expect(rows).toEqual([
			{
				hourTimestamp: HOUR,
				classifier: "internal",
				internalScope: "full",
				checkCount: 2,
				failedCount: 1,
				classifierDurationSumMs: 400,
				classifierDurationMaxMs: 300,
				classifierDurationP50Ms: 200,
				classifierDurationP95Ms: 290,
				classifierDurationP99Ms: 298,
				classifierRequestSum: 6,
				imageCheckCount: 1,
				imageDurationSumMs: 400,
				imageDurationMaxMs: 400,
				imageDurationP95Ms: 400,
			},
			{
				hourTimestamp: HOUR,
				classifier: "internal",
				internalScope: "latest_turn",
				checkCount: 1,
				failedCount: 0,
				classifierDurationSumMs: 10,
				classifierDurationMaxMs: 10,
				classifierDurationP50Ms: 10,
				classifierDurationP95Ms: 10,
				classifierDurationP99Ms: 10,
				classifierRequestSum: 1,
				imageCheckCount: 0,
				imageDurationSumMs: 0,
				imageDurationMaxMs: null,
				imageDurationP95Ms: null,
			},
		]);
	});

	it("keys verdict rows by the internal classifier's scope", async () => {
		const violation = {
			violation: true,
			matchedCategories: ["violence"],
		};
		await db.insert(log).values([
			logRow({
				gatewayContentFilterEvaluation: evaluation({
					classifier: "internal",
					internalScope: "full",
					...violation,
				}),
			}),
			logRow({
				gatewayContentFilterEvaluation: evaluation({
					classifier: "internal",
					internalScope: "latest_turn",
				}),
			}),
			// Predates the scope field: the whole conversation was read.
			logRow({
				gatewayContentFilterEvaluation: evaluation({
					classifier: "internal",
					...violation,
				}),
			}),
			logRow({
				gatewayContentFilterEvaluation: evaluation({ classifier: "openai" }),
			}),
		]);

		await calculateContentFilterStatsForHour(HOUR);

		const scoped = async (
			table:
				typeof contentFilterHourlyStats | typeof contentFilterHourlyModelStats,
		) =>
			(await db.select().from(table))
				.map((row) => ({
					classifier: row.classifier,
					internalScope: row.internalScope,
					category: row.category,
					sampledCount: row.sampledCount,
					violationCount: row.violationCount,
				}))
				.sort(
					(a, b) =>
						a.classifier.localeCompare(b.classifier) ||
						a.internalScope.localeCompare(b.internalScope) ||
						a.category.localeCompare(b.category),
				);
		const expected = [
			{
				classifier: "internal",
				internalScope: "full",
				category: "all",
				sampledCount: 2,
				violationCount: 2,
			},
			{
				classifier: "internal",
				internalScope: "full",
				category: "violence",
				sampledCount: 0,
				violationCount: 2,
			},
			{
				classifier: "internal",
				internalScope: "latest_turn",
				category: "all",
				sampledCount: 1,
				violationCount: 0,
			},
			{
				classifier: "openai",
				internalScope: "",
				category: "all",
				sampledCount: 1,
				violationCount: 0,
			},
		];
		expect(await scoped(contentFilterHourlyStats)).toEqual(expected);
		expect(await scoped(contentFilterHourlyModelStats)).toEqual(expected);
	});

	it("ignores a legacy shadow verdict on older logs", async () => {
		await db.insert(log).values(
			logRow({
				gatewayContentFilterEvaluation: evaluation({
					classifier: "openai",
					durationMs: 100,
					shadow: {
						classifier: "internal",
						violation: true,
						flagged: true,
						matchedCategories: ["violence"],
						categoryScores: { violence: 0.9 },
						moderationFailed: false,
						disagreed: true,
						durationMs: 30,
					},
				}),
			}),
		);

		await calculateContentFilterStatsForHour(HOUR);
		expect(await verdictRows("org")).toEqual([
			{
				usedModel: null,
				category: "all",
				classifier: "openai",
				role: "deciding",
				sampledCount: 1,
				violationCount: 0,
				blockedCount: 0,
				durationSumMs: 100,
				durationCount: 1,
				durationMaxMs: 100,
			},
		]);
	});

	it("counts each shadow classifier's verdict under its own classifier, once per request", async () => {
		const shadowed = evaluation({
			classifier: "openai",
			violation: true,
			action: "blocked",
			enforced: true,
			matchedCategories: ["violence"],
			durationMs: 100,
			shadows: [
				{
					classifier: "internal",
					violation: true,
					flagged: true,
					matchedCategories: ["blocked"],
					categoryScores: { blocked: 1 },
					moderationFailed: false,
					durationMs: 30,
					classifierDurationMs: 20,
					classifierRequests: 1,
					internalScope: "latest_turn",
				},
				{
					classifier: "jev",
					violation: false,
					flagged: false,
					matchedCategories: [],
					categoryScores: {},
					moderationFailed: true,
					durationMs: 40,
				},
			],
		});
		await db.insert(log).values([
			logRow({
				requestId: "cf-req-shadowed",
				hasError: true,
				gatewayContentFilterEvaluation: shadowed,
			}),
			logRow({
				requestId: "cf-req-shadowed",
				gatewayContentFilterEvaluation: shadowed,
			}),
		]);

		await calculateContentFilterStatsForHour(HOUR);
		expect(await verdictRows("org")).toEqual([
			{
				usedModel: null,
				category: "all",
				classifier: "openai",
				role: "deciding",
				sampledCount: 1,
				violationCount: 1,
				blockedCount: 1,
				durationSumMs: 100,
				durationCount: 1,
				durationMaxMs: 100,
			},
			{
				usedModel: null,
				category: "violence",
				classifier: "openai",
				role: "deciding",
				sampledCount: 0,
				violationCount: 1,
				blockedCount: 0,
				...NO_DURATION,
			},
			{
				usedModel: null,
				category: "all",
				classifier: "internal",
				role: "shadow",
				sampledCount: 1,
				violationCount: 1,
				blockedCount: 0,
				durationSumMs: 30,
				durationCount: 1,
				durationMaxMs: 30,
			},
			{
				usedModel: null,
				category: "blocked",
				classifier: "internal",
				role: "shadow",
				sampledCount: 0,
				violationCount: 1,
				blockedCount: 0,
				...NO_DURATION,
			},
			{
				usedModel: null,
				category: "all",
				classifier: "jev",
				role: "shadow",
				sampledCount: 0,
				violationCount: 0,
				blockedCount: 0,
				durationSumMs: 40,
				durationCount: 1,
				durationMaxMs: 40,
			},
		]);
		const scopes = (await db.select().from(contentFilterHourlyStats))
			.filter((row) => row.category === "all")
			.map((row) => [row.classifier, row.internalScope])
			.sort();
		expect(scopes).toEqual([
			["internal", "latest_turn"],
			["jev", ""],
			["openai", ""],
		]);
		const latency = await db.select().from(contentFilterHourlyLatencyStats);
		expect(latency).toEqual([
			expect.objectContaining({
				classifier: "internal",
				internalScope: "latest_turn",
				checkCount: 1,
				classifierDurationSumMs: 20,
			}),
		]);
		expect(
			(await apiKeyStatsRows()).filter((row) => row.category === "all"),
		).toEqual([
			expect.objectContaining({ classifier: "internal", role: "shadow" }),
			expect.objectContaining({ classifier: "jev", role: "shadow" }),
			expect.objectContaining({ classifier: "openai", role: "deciding" }),
		]);
	});

	it("counts a fallback verdict under its own role and nothing else", async () => {
		const withoutFallback = evaluation({
			classifier: "openai",
			moderationFailed: true,
			durationMs: 100,
			shadows: [
				{
					classifier: "internal",
					violation: true,
					flagged: true,
					matchedCategories: ["blocked"],
					categoryScores: { blocked: 1 },
					moderationFailed: false,
					durationMs: 30,
					classifierDurationMs: 20,
					classifierRequests: 1,
					internalScope: "full",
				},
			],
		});
		const fallback = {
			mode: "enforce" as const,
			moderationFailed: false,
			classifier: "internal" as const,
			violation: true,
			action: "blocked" as const,
			matchedCategories: ["blocked"],
			matchedGroups: ["csam" as const],
			categoryScores: { blocked: 1 },
			internalScope: "full" as const,
			waitMs: 5,
		};
		const rollup = async (
			evaluations: (GatewayContentFilterEvaluation | null)[],
		) => {
			await db.delete(log);
			await db.insert(log).values(
				evaluations.flatMap((gatewayContentFilterEvaluation, index) => {
					const requestId = `cf-req-fallback-${index}`;
					// A retry copies the evaluation onto each attempt: counted once.
					return [
						logRow({ requestId, gatewayContentFilterEvaluation }),
						logRow({ requestId, gatewayContentFilterEvaluation }),
					];
				}),
			);
			await calculateContentFilterStatsForHour(HOUR);
			const latency = await db.select().from(contentFilterHourlyLatencyStats);
			const histogram = await db.select().from(contentFilterHourlyScoreStats);
			return {
				org: await verdictRows("org"),
				model: await verdictRows("model"),
				apiKey: await apiKeyStatsRows(),
				latency: latency.map((row) => [
					row.classifier,
					row.checkCount,
					row.failedCount,
					row.classifierDurationSumMs,
				]),
				histogram: histogram.map((row) => [
					row.classifier,
					row.role,
					row.category,
					row.scoreBuckets,
				]),
			};
		};
		const notFallback = (row: { role: string }) => row.role !== "fallback";

		const before = await rollup([
			withoutFallback,
			withoutFallback,
			withoutFallback,
		]);
		const after = await rollup([
			{ ...withoutFallback, fallback },
			{ ...withoutFallback, fallback: { ...fallback, action: "logged" } },
			// No shadow had a verdict either: no decision to count.
			{
				...withoutFallback,
				fallback: {
					mode: "enforce",
					moderationFailed: true,
					violation: false,
					action: "passed",
					matchedCategories: [],
					matchedGroups: [],
					categoryScores: {},
					waitMs: 2000,
				},
			},
		]);

		expect({
			...after,
			org: after.org.filter(notFallback),
			model: after.model.filter(notFallback),
			apiKey: after.apiKey.filter(notFallback),
		}).toEqual(before);
		const expected = [
			{
				usedModel: null,
				category: "all",
				classifier: "internal",
				role: "fallback",
				sampledCount: 2,
				violationCount: 2,
				blockedCount: 1,
				...NO_DURATION,
			},
			{
				usedModel: null,
				category: "blocked",
				classifier: "internal",
				role: "fallback",
				sampledCount: 0,
				violationCount: 2,
				blockedCount: 0,
				...NO_DURATION,
			},
		];
		expect(after.org.filter((row) => !notFallback(row))).toEqual(expected);
		expect(after.model.filter((row) => !notFallback(row))).toEqual(
			expected.map((row) => ({ ...row, usedModel: "openai/gpt-5.6-sol" })),
		);
	});

	it("sums each request's duration once, and once per model it touched", async () => {
		const retried = evaluation({ classifier: "internal", durationMs: 300 });
		await db.insert(log).values([
			logRow({
				gatewayContentFilterEvaluation: evaluation({
					classifier: "internal",
					durationMs: 100,
				}),
			}),
			logRow({
				requestId: "cf-req-retried",
				hasError: true,
				gatewayContentFilterEvaluation: retried,
			}),
			logRow({
				requestId: "cf-req-retried",
				hasError: true,
				gatewayContentFilterEvaluation: retried,
			}),
			logRow({
				requestId: "cf-req-retried",
				usedModel: "anthropic/claude-sonnet-5",
				usedProvider: "anthropic",
				gatewayContentFilterEvaluation: retried,
			}),
		]);

		await calculateContentFilterStatsForHour(HOUR);
		const durations = (rows: Awaited<ReturnType<typeof verdictRows>>) =>
			rows.map((row) => ({
				usedModel: row.usedModel,
				sampledCount: row.sampledCount,
				durationSumMs: row.durationSumMs,
				durationCount: row.durationCount,
				durationMaxMs: row.durationMaxMs,
			}));
		expect(durations(await verdictRows("org"))).toEqual([
			{
				usedModel: null,
				sampledCount: 2,
				durationSumMs: 400,
				durationCount: 2,
				durationMaxMs: 300,
			},
		]);
		expect(durations(await verdictRows("model"))).toEqual([
			{
				usedModel: "anthropic/claude-sonnet-5",
				sampledCount: 1,
				durationSumMs: 300,
				durationCount: 1,
				durationMaxMs: 300,
			},
			{
				usedModel: "openai/gpt-5.6-sol",
				sampledCount: 2,
				durationSumMs: 400,
				durationCount: 2,
				durationMaxMs: 300,
			},
		]);
	});

	it("replaces a row the pre-classifier rollup left for the hour", async () => {
		// Written before the classifier column existed, so it took the default.
		await db.insert(contentFilterHourlyStats).values({
			hourTimestamp: HOUR,
			organizationId: "cf-org",
			projectId: "cf-proj",
			category: "all",
			sampledCount: 1,
			violationCount: 0,
			blockedCount: 0,
		});
		await db.insert(log).values(
			logRow({
				gatewayContentFilterEvaluation: evaluation({ classifier: "internal" }),
			}),
		);

		await calculateContentFilterStatsForHour(HOUR);
		expect(await verdictRows("org")).toEqual([
			{
				usedModel: null,
				category: "all",
				classifier: "internal",
				role: "deciding",
				sampledCount: 1,
				violationCount: 0,
				blockedCount: 0,
				...NO_DURATION,
			},
		]);
	});

	it("sums one API key's internal scopes into a single row per category", async () => {
		await db.insert(log).values(
			(["full", "latest_turn"] as const).map((internalScope) =>
				logRow({
					gatewayContentFilterEvaluation: evaluation({
						classifier: "internal",
						internalScope,
						violation: true,
						action: "logged",
						matchedCategories: ["violence"],
					}),
				}),
			),
		);

		await calculateContentFilterStatsForHour(HOUR);
		expect(await apiKeyStatsRows()).toEqual([
			{
				projectId: "cf-proj",
				apiKeyId: "cf-key",
				category: "all",
				classifier: "internal",
				role: "deciding",
				sampledCount: 2,
				violationCount: 2,
				blockedCount: 0,
			},
			{
				projectId: "cf-proj",
				apiKeyId: "cf-key",
				category: "violence",
				classifier: "internal",
				role: "deciding",
				sampledCount: 0,
				violationCount: 2,
				blockedCount: 0,
			},
		]);
	});

	it("is idempotent across reruns", async () => {
		await db.insert(log).values([
			logRow({
				gatewayContentFilterEvaluation: evaluation({
					violation: true,
					action: "logged",
					matchedCategories: ["hate"],
				}),
			}),
		]);

		await calculateContentFilterStatsForHour(HOUR);
		await calculateContentFilterStatsForHour(HOUR);

		expect(await modelStatsRows()).toHaveLength(2);
		expect(await apiKeyStatsRows()).toHaveLength(2);
		expect(await statsRows()).toEqual([
			{
				organizationId: "cf-org",
				projectId: "cf-proj",
				category: "all",
				sampledCount: 1,
				violationCount: 1,
				blockedCount: 0,
			},
			{
				organizationId: "cf-org",
				projectId: "cf-proj",
				category: "hate",
				sampledCount: 0,
				violationCount: 1,
				blockedCount: 0,
			},
		]);
	});

	it("buckets scores with upper-inclusive edges", () => {
		expect(contentFilterScoreBucket(0)).toBe(0);
		expect(contentFilterScoreBucket(0.01)).toBe(0);
		expect(contentFilterScoreBucket(0.011)).toBe(1);
		expect(contentFilterScoreBucket(0.05)).toBe(2);
		expect(contentFilterScoreBucket(0.051)).toBe(3);
		expect(contentFilterScoreBucket(0.5)).toBe(6);
		expect(contentFilterScoreBucket(0.95)).toBe(9);
		expect(contentFilterScoreBucket(0.951)).toBe(10);
		expect(contentFilterScoreBucket(1)).toBe(10);
	});

	it("rolls every scored request into per-category score histograms", async () => {
		const retried = evaluation({
			violation: true,
			action: "logged",
			matchedCategories: ["sexual/minors"],
			categoryScores: { "sexual/minors": 0.06, violence: 0.001 },
			shadows: [
				{
					classifier: "internal",
					violation: true,
					flagged: true,
					matchedCategories: ["blocked"],
					categoryScores: { blocked: 1 },
					moderationFailed: false,
					durationMs: 30,
					internalScope: "latest_turn",
				},
			],
		});
		await db.insert(log).values([
			// A retry copies the evaluation onto each attempt: counted once.
			logRow({
				requestId: "cf-retried",
				gatewayContentFilterEvaluation: retried,
			}),
			logRow({
				requestId: "cf-retried",
				usedModel: "anthropic/claude",
				usedProvider: "anthropic",
				gatewayContentFilterEvaluation: retried,
			}),
			logRow({
				gatewayContentFilterEvaluation: evaluation({
					categoryScores: { "sexual/minors": 0.05, violence: 0.92 },
				}),
			}),
			logRow({
				gatewayContentFilterEvaluation: evaluation({
					level: "lenient",
					categoryScores: { "sexual/minors": 0.3 },
				}),
			}),
			// Nothing scored: no histogram entry.
			logRow({
				gatewayContentFilterEvaluation: evaluation({ moderationFailed: true }),
			}),
			// Outside the hour: ignored.
			logRow({
				gatewayContentFilterEvaluation: evaluation({
					categoryScores: { violence: 0.99 },
				}),
				createdAt: new Date("2026-08-07T11:05:00.000Z"),
			}),
		]);

		await calculateContentFilterStatsForHour(HOUR);
		// Recounting replaces the hour rather than adding to it.
		await calculateContentFilterStatsForHour(HOUR);

		const histogram = (...counts: [number, number][]) => {
			const buckets = Array.from({ length: 11 }, () => 0);
			for (const [bucket, count] of counts) {
				buckets[bucket] = count;
			}
			return buckets;
		};
		const rows = (await db.select().from(contentFilterHourlyScoreStats))
			.map((row) => ({
				classifier: row.classifier,
				role: row.role,
				internalScope: row.internalScope,
				level: row.level,
				category: row.category,
				scoreBuckets: row.scoreBuckets,
			}))
			.sort(
				(a, b) =>
					a.classifier.localeCompare(b.classifier) ||
					a.level.localeCompare(b.level) ||
					a.category.localeCompare(b.category),
			);
		expect(rows).toEqual([
			{
				classifier: "internal",
				role: "shadow",
				internalScope: "latest_turn",
				level: "strict",
				category: "blocked",
				scoreBuckets: histogram([10, 1]),
			},
			{
				classifier: "openai",
				role: "deciding",
				internalScope: "",
				level: "lenient",
				category: "sexual/minors",
				scoreBuckets: histogram([5, 1]),
			},
			{
				classifier: "openai",
				role: "deciding",
				internalScope: "",
				level: "strict",
				category: "sexual/minors",
				// 0.05 sits at an edge: it does not exceed a 0.05 threshold.
				scoreBuckets: histogram([2, 1], [3, 1]),
			},
			{
				classifier: "openai",
				role: "deciding",
				internalScope: "",
				level: "strict",
				category: "violence",
				scoreBuckets: histogram([0, 1], [9, 1]),
			},
		]);
	});

	it("skips hours past the retention cutoff", async () => {
		vi.setSystemTime(new Date("2026-09-07T10:00:00Z"));
		expect(await calculateContentFilterStatsForHour(HOUR)).toEqual({
			rows: 0,
			modelRows: 0,
			apiKeyRows: 0,
		});
	});
});
