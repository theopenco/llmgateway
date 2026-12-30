import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@llmgateway/cache", () => ({
	setSwrSchemaVersion: vi.fn(),
	redisClient: { set: vi.fn(), exists: vi.fn(), del: vi.fn() },
}));

vi.mock("@llmgateway/db", () => ({
	db: { execute: vi.fn() },
	sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
		strings,
		values,
	}),
}));

vi.mock("@llmgateway/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@llmgateway/shared", () => ({
	postDiscordWebhook: vi.fn(),
}));

const { redisClient } = await import("@llmgateway/cache");
const { logger } = await import("@llmgateway/logger");
const { db } = await import("@llmgateway/db");
const shared = await import("@llmgateway/shared");
const {
	buildProviderCostAlertPayload,
	checkProviderCostAlerts,
	findProviderCostAnomalies,
	PROVIDER_COST_ANOMALY_LOG,
	providerCostCooldownKey,
	resetProviderCostAlertsForTests,
	summarizeHourlyCosts,
} = await import("./provider-cost-alerts.js");

const config = { multiplier: 4, peakMultiplier: 2, minUsd: 100 };
const NOW = new Date("2026-03-10T17:12:00Z");
const HOUR = new Date("2026-03-10T17:00:00Z");
const PREVIOUS_HOUR = new Date("2026-03-10T16:00:00Z");
const WEEK_HOURS = 168;

/** Baseline of a provider that costs the same every hour. */
function steady(costUsd: number) {
	return { medianUsd: costUsd, peakUsd: costUsd };
}

function rows<T>(value: T[]) {
	return { rows: value } as unknown as Awaited<ReturnType<typeof db.execute>>;
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(db.execute).mockReset();
	vi.mocked(shared.postDiscordWebhook).mockReset();
	vi.mocked(redisClient.set).mockReset();
	vi.mocked(redisClient.exists).mockReset();
	resetProviderCostAlertsForTests();
	vi.stubEnv("MODEL_ERROR_RATE_DISCORD_URL", "https://discord.test/hook");
	vi.stubEnv("ADMIN_URL", "https://admin.test");
	vi.mocked(redisClient.set).mockResolvedValue("OK");
	vi.mocked(redisClient.exists).mockResolvedValue(0);
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("summarizeHourlyCosts", () => {
	it("matches percentile_cont over a full week", () => {
		const costs = Array.from({ length: WEEK_HOURS }, (_, hour) => hour + 1);
		const { medianUsd, peakUsd } = summarizeHourlyCosts(costs.reverse());
		expect(medianUsd).toBe(84.5);
		expect(peakUsd).toBeCloseTo(159.65, 6);
	});

	it("counts hours without a stats row as zero", () => {
		// One past spike on an otherwise idle provider must not become the
		// baseline that hides the next one.
		expect(summarizeHourlyCosts([200])).toEqual({ medianUsd: 0, peakUsd: 0 });
		// Active 20 of 168 hours: idle at the median, busy at the peak.
		expect(summarizeHourlyCosts(new Array<number>(20).fill(100))).toEqual({
			medianUsd: 0,
			peakUsd: 100,
		});
		// Active exactly half the week: the median falls between 0 and 10.
		expect(summarizeHourlyCosts(new Array<number>(84).fill(10)).medianUsd).toBe(
			5,
		);
	});
});

describe("findProviderCostAnomalies", () => {
	it("flags an hour far above the provider's weekly median", () => {
		const hits = findProviderCostAnomalies(
			[
				{
					providerId: "google-vertex",
					hourCostUsd: 1_500,
					previousHourCostUsd: 0,
				},
				{ providerId: "openai", hourCostUsd: 180, previousHourCostUsd: 150 },
			],
			new Map([
				["google-vertex", steady(60)],
				["openai", steady(150)],
			]),
			config,
			0.2,
		);
		expect(hits).toEqual([
			{
				providerId: "google-vertex",
				hourCostUsd: 1_500,
				windowCostUsd: 1_500,
				baselineUsd: 60,
				peakUsd: 60,
				thresholdUsd: 240,
				hourAloneAnomalous: true,
			},
		]);
	});

	it("never alerts below the minimum, even for a new provider", () => {
		const cost = (hourCostUsd: number) => [
			{ providerId: "new", hourCostUsd, previousHourCostUsd: 0 },
		];
		expect(findProviderCostAnomalies(cost(99), new Map(), config, 0.5)).toEqual(
			[],
		);
		expect(
			findProviderCostAnomalies(cost(100), new Map(), config, 0.5),
		).toHaveLength(1);
	});

	it("does not flag an ordinary daily peak", () => {
		// 4× the median is 200, but busy hours of this provider reach 180.
		const baselines = new Map([["peaky", { medianUsd: 50, peakUsd: 180 }]]);
		const cost = (hourCostUsd: number) => [
			{ providerId: "peaky", hourCostUsd, previousHourCostUsd: 0 },
		];
		expect(findProviderCostAnomalies(cost(300), baselines, config, 1)).toEqual(
			[],
		);
		expect(
			findProviderCostAnomalies(cost(360), baselines, config, 1)[0],
		).toMatchObject({ thresholdUsd: 360, hourAloneAnomalous: true });
	});

	it("counts a burst that straddles the hour boundary", () => {
		// Neither hour reaches the 240 threshold; ten minutes in, the last 60
		// minutes do: 120 + 170 × 50/60.
		const current = [
			{ providerId: "openai", hourCostUsd: 120, previousHourCostUsd: 170 },
		];
		const baselines = new Map([["openai", steady(60)]]);
		const [hit] = findProviderCostAnomalies(current, baselines, config, 1 / 6);
		expect(hit.windowCostUsd).toBeCloseTo(261.67, 2);
		expect(hit.hourAloneAnomalous).toBe(false);
		// Late in the hour the previous hour has left the window.
		expect(findProviderCostAnomalies(current, baselines, config, 0.9)).toEqual(
			[],
		);
	});

	it("compares exactly at the threshold", () => {
		// 175 × 1.1 is 192.50000000000003 in floating point.
		const hits = findProviderCostAnomalies(
			[{ providerId: "openai", hourCostUsd: 192.5, previousHourCostUsd: 0 }],
			new Map([["openai", steady(175)]]),
			{ multiplier: 1.1, peakMultiplier: 1, minUsd: 100 },
			1,
		);
		expect(hits).toHaveLength(1);
		expect(hits[0].thresholdUsd).toBe(192.5);
	});

	it("sorts by cost", () => {
		const hits = findProviderCostAnomalies(
			[
				{ providerId: "a", hourCostUsd: 500, previousHourCostUsd: 0 },
				{ providerId: "b", hourCostUsd: 900, previousHourCostUsd: 0 },
			],
			new Map(),
			config,
			0.5,
		);
		expect(hits.map((hit) => hit.providerId)).toEqual(["b", "a"]);
	});
});

describe("buildProviderCostAlertPayload", () => {
	const anomaly = {
		providerId: "google-vertex",
		hourCostUsd: 1_100.5,
		windowCostUsd: 1_200.5,
		baselineUsd: 60,
		peakUsd: 90,
		thresholdUsd: 240,
		hourAloneAnomalous: true,
	};
	const org = {
		organizationId: "org 1",
		name: "Example Org",
		createdAt: new Date("2026-03-10T15:09:00Z"),
		costUsd: 100.25,
		requestCount: 250,
	};

	it("lists the driving organizations with their account age", () => {
		const payload = buildProviderCostAlertPayload(
			anomaly,
			[org],
			HOUR,
			"https://admin.test/",
			NOW,
		);
		const embed = payload.embeds?.[0];
		expect(embed?.title).toBe("Unusual upstream cost: google-vertex");
		expect(embed?.url).toBe(
			"https://admin.test/provider-credentials?dedicated=1",
		);
		expect(embed?.description).toContain(
			"$1,200.50 over the last 60 minutes ($1,100.50 since 17:00 UTC)",
		);
		expect(embed?.description).toContain("20.0× the weekly median of $60.00/h");
		expect(embed?.description).toContain("typical daily peak is $90.00/h");
		expect(embed?.fields?.[0]).toEqual({
			name: "Example Org · 2h old",
			value:
				"**$100.25** · 250 requests · [open](https://admin.test/organizations/org%201)",
		});
	});

	it("keeps field names within Discord's limits", () => {
		const payload = buildProviderCostAlertPayload(
			anomaly,
			[
				{ ...org, name: "x".repeat(400) },
				{ ...org, name: " " },
			],
			HOUR,
			undefined,
			NOW,
		);
		const [long, unnamed] = payload.embeds?.[0].fields ?? [];
		expect(long.name).toHaveLength(256);
		expect(long.name.endsWith("… · 2h old")).toBe(true);
		expect(unnamed.name).toBe("org 1 · 2h old");
	});
});

describe("checkProviderCostAlerts", () => {
	function mockQueries(
		recent = { cost: "1500.25", previous_cost: "40" } as {
			cost: string | null;
			previous_cost: string | null;
		},
	) {
		vi.mocked(db.execute)
			.mockResolvedValueOnce(rows([{ provider: "google-vertex", ...recent }]))
			.mockResolvedValueOnce(
				rows(
					Array.from({ length: WEEK_HOURS }, () => ({
						provider: "google-vertex",
						cost: "60",
					})),
				),
			)
			.mockResolvedValueOnce(
				rows([
					{
						id: "o1",
						name: "Example Org",
						created_at: "2026-03-10T15:09:00Z",
						org_cost: "100.25",
						requests: "250",
					},
				]),
			);
	}

	interface MockedSql {
		strings: string[];
		values: unknown[];
	}

	/** The n-th query as the `sql` mock built it. */
	function query(call: number): MockedSql {
		return vi.mocked(db.execute).mock.calls[call][0] as unknown as MockedSql;
	}

	/** Bound scalar values of the n-th query, nested fragments included. */
	function queryValues(call: number): unknown[] {
		const flatten = (fragment: MockedSql): unknown[] =>
			fragment.values.flatMap((value) =>
				typeof value === "object" ? flatten(value as MockedSql) : [value],
			);
		return flatten(query(call));
	}

	it("measures credits cost before customer discounts", async () => {
		mockQueries();
		await checkProviderCostAlerts(NOW);
		for (const call of [0, 1, 2]) {
			const cost = query(call).values.find(
				(value) => typeof value === "object",
			) as MockedSql;
			const text = cost.strings.join("");
			expect(text).toContain("s.credits_cost");
			expect(text).toContain("s.discount_savings");
		}
	});

	it("posts once per provider and hour", async () => {
		mockQueries();
		await checkProviderCostAlerts(NOW);

		expect(redisClient.set).toHaveBeenCalledWith(
			providerCostCooldownKey("google-vertex", HOUR),
			"1",
			"EX",
			7200,
			"NX",
		);
		expect(shared.postDiscordWebhook).toHaveBeenCalledTimes(1);
		expect(vi.mocked(shared.postDiscordWebhook).mock.calls[0][0]).toBe(
			"https://discord.test/hook",
		);
	});

	it("skips a provider already alerted this hour", async () => {
		mockQueries();
		vi.mocked(redisClient.exists).mockResolvedValue(1);
		await checkProviderCostAlerts(NOW);
		expect(logger.warn).not.toHaveBeenCalled();
		expect(shared.postDiscordWebhook).not.toHaveBeenCalled();
		// No organization lookup for an alert that is not going out.
		expect(db.execute).toHaveBeenCalledTimes(2);
	});

	it("stays quiet when another worker took the slot", async () => {
		mockQueries();
		vi.mocked(redisClient.set).mockResolvedValue(null);
		await checkProviderCostAlerts(NOW);
		expect(logger.warn).not.toHaveBeenCalled();
		expect(shared.postDiscordWebhook).not.toHaveBeenCalled();
	});

	it("logs the page trigger once, before Discord", async () => {
		mockQueries();
		await checkProviderCostAlerts(NOW);
		expect(logger.warn).toHaveBeenCalledWith(PROVIDER_COST_ANOMALY_LOG, {
			provider: "google-vertex",
			hourStart: HOUR.toISOString(),
			hourCostUsd: 1500.25,
			// 1500.25 + 40 × 48/60 of the previous hour.
			windowCostUsd: 1532.25,
			baselineUsd: 60,
			peakUsd: 60,
			thresholdUsd: 240,
			topOrganizationIds: ["o1"],
		});
		// The organizations are ranked over the same window: both hours, the
		// previous one weighted by its 48 minutes.
		expect(queryValues(2)).toEqual(
			expect.arrayContaining([
				PREVIOUS_HOUR.toISOString(),
				0.8,
				HOUR.toISOString(),
				"google-vertex",
			]),
		);
	});

	it("alerts on a burst split across the hour boundary", async () => {
		mockQueries({ cost: "120", previous_cost: "170" });
		await checkProviderCostAlerts(new Date("2026-03-10T17:10:00Z"));
		expect(logger.warn).toHaveBeenCalledWith(
			PROVIDER_COST_ANOMALY_LOG,
			expect.objectContaining({ hourCostUsd: 120, windowCostUsd: 261.67 }),
		);
	});

	it("alerts on cost that landed after its hour closed", async () => {
		mockQueries({ cost: null, previous_cost: "500" });
		await checkProviderCostAlerts(new Date("2026-03-10T17:01:00Z"));
		expect(logger.warn).toHaveBeenCalledWith(
			PROVIDER_COST_ANOMALY_LOG,
			expect.objectContaining({ hourCostUsd: 0, windowCostUsd: 491.67 }),
		);
	});

	it("does not repeat the previous hour's alert in a quiet hour", async () => {
		mockQueries({ cost: "5", previous_cost: "1500" });
		const previousKey = providerCostCooldownKey("google-vertex", PREVIOUS_HOUR);
		vi.mocked(redisClient.exists).mockImplementation((async (key: string) =>
			key === previousKey ? 1 : 0) as never);
		await checkProviderCostAlerts(new Date("2026-03-10T17:01:00Z"));
		expect(logger.warn).not.toHaveBeenCalled();
		expect(redisClient.set).not.toHaveBeenCalled();
	});

	it("keeps the page when Discord fails, without repeating it", async () => {
		mockQueries();
		vi.mocked(shared.postDiscordWebhook).mockRejectedValue(new Error("503"));
		await expect(checkProviderCostAlerts(NOW)).resolves.toBeUndefined();
		expect(logger.warn).toHaveBeenCalledTimes(1);
		expect(redisClient.del).not.toHaveBeenCalled();
	});

	it("still pages without a Discord webhook", async () => {
		vi.stubEnv("MODEL_ERROR_RATE_DISCORD_URL", "");
		mockQueries();
		await checkProviderCostAlerts(NOW);
		expect(logger.warn).toHaveBeenCalledWith(
			PROVIDER_COST_ANOMALY_LOG,
			expect.objectContaining({ provider: "google-vertex" }),
		);
		expect(shared.postDiscordWebhook).not.toHaveBeenCalled();
	});

	it("pages once per worker while Redis is down", async () => {
		vi.mocked(redisClient.exists).mockRejectedValue(new Error("down"));
		vi.mocked(redisClient.set).mockRejectedValue(new Error("down"));
		mockQueries();
		await checkProviderCostAlerts(NOW);
		vi.mocked(db.execute).mockResolvedValueOnce(
			rows([{ provider: "google-vertex", cost: "1600", previous_cost: "40" }]),
		);
		await checkProviderCostAlerts(new Date("2026-03-10T17:13:00Z"));

		expect(logger.warn).toHaveBeenCalledTimes(1);
		expect(shared.postDiscordWebhook).toHaveBeenCalledTimes(1);
		expect(logger.error).toHaveBeenCalledWith(
			"Provider cost alert cooldown unavailable",
			expect.any(Error),
		);
	});

	it("pages when Redis hangs instead of stalling the loop", async () => {
		vi.useFakeTimers();
		try {
			const never = new Promise<never>(() => undefined);
			vi.mocked(redisClient.exists).mockReturnValue(never);
			vi.mocked(redisClient.set).mockReturnValue(never);
			mockQueries();
			const check = checkProviderCostAlerts(NOW);
			await vi.advanceTimersByTimeAsync(10_000);
			await check;
			expect(logger.warn).toHaveBeenCalledTimes(1);
			expect(shared.postDiscordWebhook).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("defers anomalies past the pass budget to the next pass", async () => {
		vi.useFakeTimers();
		try {
			const never = new Promise<never>(() => undefined);
			vi.mocked(redisClient.exists).mockReturnValue(never);
			vi.mocked(redisClient.set).mockReturnValue(never);
			const providers = Array.from({ length: 20 }, (_, i) => ({
				provider: `p${i}`,
				cost: "1000",
				previous_cost: "0",
			}));
			vi.mocked(db.execute)
				.mockResolvedValueOnce(rows(providers))
				.mockResolvedValueOnce(rows([]))
				.mockResolvedValue(rows([]));
			const pages = () =>
				vi
					.mocked(logger.warn)
					.mock.calls.filter(
						([message]) => message === PROVIDER_COST_ANOMALY_LOG,
					).length;

			// Two hung 2s Redis calls per anomaly: 15 fit in the 60s budget.
			const first = checkProviderCostAlerts(NOW);
			await vi.advanceTimersByTimeAsync(120_000);
			await first;
			expect(pages()).toBe(15);
			expect(logger.warn).toHaveBeenCalledWith(
				"Provider cost alerts deferred to the next pass",
				{ deferred: 5 },
			);

			vi.mocked(db.execute).mockResolvedValueOnce(rows(providers));
			const second = checkProviderCostAlerts(new Date("2026-03-10T17:13:00Z"));
			await vi.advanceTimersByTimeAsync(120_000);
			await second;
			expect(pages()).toBe(20);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does nothing when disabled", async () => {
		vi.stubEnv("PROVIDER_COST_ALERTS_ENABLED", "false");
		await checkProviderCostAlerts(NOW);
		expect(db.execute).not.toHaveBeenCalled();
	});

	it("caches the weekly baseline within an hour", async () => {
		mockQueries();
		await checkProviderCostAlerts(NOW);
		vi.mocked(db.execute).mockResolvedValueOnce(
			rows([{ provider: "google-vertex", cost: "10", previous_cost: "0" }]),
		);
		await checkProviderCostAlerts(new Date("2026-03-10T17:30:00Z"));
		// recent, baseline, top orgs, then only the recent-costs query.
		expect(db.execute).toHaveBeenCalledTimes(4);
	});
});
