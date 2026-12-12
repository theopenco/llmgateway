import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@llmgateway/cache", () => ({
	setSwrSchemaVersion: vi.fn(),
	redisClient: { set: vi.fn(), del: vi.fn() },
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
	resetProviderCostBaselinesForTests,
} = await import("./provider-cost-alerts.js");

const config = { multiplier: 4, minUsd: 100 };
const NOW = new Date("2026-03-10T17:12:00Z");
const HOUR = new Date("2026-03-10T17:00:00Z");

function rows<T>(value: T[]) {
	return { rows: value } as unknown as Awaited<ReturnType<typeof db.execute>>;
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(db.execute).mockReset();
	vi.mocked(shared.postDiscordWebhook).mockReset();
	resetProviderCostBaselinesForTests();
	vi.stubEnv("MODEL_ERROR_RATE_DISCORD_URL", "https://discord.test/hook");
	vi.stubEnv("ADMIN_URL", "https://admin.test");
	vi.mocked(redisClient.set).mockResolvedValue("OK");
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("findProviderCostAnomalies", () => {
	it("flags an hour far above the provider's weekly median", () => {
		const hits = findProviderCostAnomalies(
			[
				{ providerId: "google-vertex", costUsd: 1_500 },
				{ providerId: "openai", costUsd: 180 },
			],
			new Map([
				["google-vertex", 60],
				["openai", 150],
			]),
			config,
		);
		expect(hits).toEqual([
			{
				providerId: "google-vertex",
				hourCostUsd: 1_500,
				baselineUsd: 60,
				thresholdUsd: 240,
			},
		]);
	});

	it("never alerts below the minimum, even for a new provider", () => {
		expect(
			findProviderCostAnomalies(
				[{ providerId: "new", costUsd: 99 }],
				new Map(),
				config,
			),
		).toEqual([]);
		expect(
			findProviderCostAnomalies(
				[{ providerId: "new", costUsd: 100 }],
				new Map(),
				config,
			),
		).toHaveLength(1);
	});

	it("sorts by cost", () => {
		const hits = findProviderCostAnomalies(
			[
				{ providerId: "a", costUsd: 500 },
				{ providerId: "b", costUsd: 900 },
			],
			new Map(),
			config,
		);
		expect(hits.map((hit) => hit.providerId)).toEqual(["b", "a"]);
	});
});

describe("buildProviderCostAlertPayload", () => {
	it("lists the driving organizations with their account age", () => {
		const payload = buildProviderCostAlertPayload(
			{
				providerId: "google-vertex",
				hourCostUsd: 1_200.5,
				baselineUsd: 60,
				thresholdUsd: 240,
			},
			[
				{
					organizationId: "org 1",
					name: "Example Org",
					createdAt: new Date("2026-03-10T15:09:00Z"),
					costUsd: 100.25,
					requestCount: 250,
				},
			],
			HOUR,
			"https://admin.test/",
			NOW,
		);
		const embed = payload.embeds?.[0];
		expect(embed?.title).toBe("Unusual upstream cost: google-vertex");
		expect(embed?.description).toContain("$1,200.50 so far");
		expect(embed?.description).toContain("20.0× the weekly median of $60.00/h");
		expect(embed?.fields?.[0]).toEqual({
			name: "Example Org · 2h old",
			value:
				"**$100.25** · 250 requests · [open](https://admin.test/organizations/org%201)",
		});
	});
});

describe("checkProviderCostAlerts", () => {
	function mockQueries() {
		vi.mocked(db.execute)
			.mockResolvedValueOnce(
				rows([{ provider: "google-vertex", cost: "1500.25" }]),
			)
			.mockResolvedValueOnce(
				rows([{ provider: "google-vertex", median: "60" }]),
			)
			.mockResolvedValueOnce(
				rows([
					{
						id: "o1",
						name: "Example Org",
						created_at: "2026-03-10T15:09:00Z",
						cost: "100.25",
						requests: "250",
					},
				]),
			);
	}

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
		vi.mocked(redisClient.set).mockResolvedValue(null);
		await checkProviderCostAlerts(NOW);
		expect(shared.postDiscordWebhook).not.toHaveBeenCalled();
	});

	it("logs the page trigger once, before Discord", async () => {
		mockQueries();
		await checkProviderCostAlerts(NOW);
		expect(logger.warn).toHaveBeenCalledWith(PROVIDER_COST_ANOMALY_LOG, {
			provider: "google-vertex",
			hourStart: HOUR.toISOString(),
			hourCostUsd: 1500.25,
			baselineUsd: 60,
			thresholdUsd: 240,
			topOrganizationIds: ["o1"],
		});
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

	it("does nothing when disabled", async () => {
		vi.stubEnv("PROVIDER_COST_ALERTS_ENABLED", "false");
		await checkProviderCostAlerts(NOW);
		expect(db.execute).not.toHaveBeenCalled();
	});

	it("caches the weekly baseline within an hour", async () => {
		mockQueries();
		await checkProviderCostAlerts(NOW);
		vi.mocked(db.execute).mockResolvedValueOnce(
			rows([{ provider: "google-vertex", cost: "10" }]),
		);
		await checkProviderCostAlerts(new Date("2026-03-10T17:30:00Z"));
		// current, baseline, top orgs, then only the current-hour query.
		expect(db.execute).toHaveBeenCalledTimes(4);
	});
});
