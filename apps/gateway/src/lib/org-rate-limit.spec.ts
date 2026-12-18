import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getNextSpendTier } from "@llmgateway/shared";

import {
	acquireOrgInflightSlot,
	baseLimitEnvVar,
	checkOrgRateLimit,
	getBaseLimit,
	getMediaInflightClass,
	getOrgInflightLimit,
	getOrgMediaInflightLimit,
	getOrgSpendTier,
	getPlanClass,
	INFLIGHT_LIMITED_KEYS,
	isOrgRateLimitEnabled,
	PATH_RATE_LIMITS,
	resolvePathRateLimit,
	type PathRateLimitConfig,
} from "./org-rate-limit.js";

vi.mock("@llmgateway/cache", () => ({
	redisClient: {
		eval: vi.fn(),
		get: vi.fn(),
		set: vi.fn(),
		pipeline: vi.fn(),
	},
	swrWrap: vi.fn(
		async <T>(_key: string, _tables: string[], fetcher: () => Promise<T>) =>
			await fetcher(),
	),
}));

vi.mock("@llmgateway/logger", () => ({
	logger: {
		info: vi.fn(),
		debug: vi.fn(),
		error: vi.fn(),
	},
}));

vi.mock("@llmgateway/db", () => ({
	and: vi.fn(),
	cdb: {},
	eq: vi.fn(),
	getTableName: vi.fn(() => "mock_table"),
	sql: vi.fn(),
	project: {},
	projectHourlyStats: {},
	transaction: {},
}));

vi.mock("./cached-queries.js", () => ({
	findApiKeyByToken: vi.fn(),
	findProjectById: vi.fn(),
}));

const mockCache = await import("@llmgateway/cache");
const redis = mockCache.redisClient;

const ENV_KEYS = [
	"GATEWAY_RATE_LIMITS_ENABLED",
	"E2E_TEST",
	"GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM",
	"GATEWAY_RATE_LIMIT_DEV_CHAT_COMPLETIONS_RPM",
	"GATEWAY_RATE_LIMIT_CHATPLAN_CHAT_COMPLETIONS_RPM",
	"GATEWAY_SPEND_TIER_1_SPEND_USD",
	"GATEWAY_SPEND_TIER_1_RPM_MULTIPLIER",
	"GATEWAY_SPEND_TIER_1_MIN_AGE_DAYS",
	"GATEWAY_SPEND_TIER_2_MIN_AGE_DAYS",
	"GATEWAY_RATE_LIMIT_WINDOW_SECONDS",
	"GATEWAY_ORG_INFLIGHT_LIMIT_DEV",
	"GATEWAY_ORG_INFLIGHT_LIMIT_CHATPLAN",
	"GATEWAY_ORG_INFLIGHT_LIMIT_ENTERPRISE",
	"GATEWAY_ORG_INFLIGHT_STALE_SECONDS",
	"GATEWAY_SPEND_TIER_0_INFLIGHT_LIMIT",
	"GATEWAY_SPEND_TIER_2_INFLIGHT_LIMIT",
	"GATEWAY_SPEND_TIER_0_IMAGE_INFLIGHT_LIMIT",
	"GATEWAY_SPEND_TIER_3_VIDEO_INFLIGHT_LIMIT",
	"GATEWAY_ORG_IMAGES_INFLIGHT_LIMIT_CHATPLAN",
	"GATEWAY_ORG_VIDEOS_INFLIGHT_LIMIT_ENTERPRISE",
];

beforeEach(() => {
	vi.clearAllMocks();
	// Start each test from a clean, deterministic env for all keys we read.
	for (const key of ENV_KEYS) {
		vi.stubEnv(key, undefined as unknown as string);
	}
});

afterEach(() => {
	vi.unstubAllEnvs();
});

const chatConfig = PATH_RATE_LIMITS.find(
	(c) => c.key === "chat_completions",
) as PathRateLimitConfig;

describe("resolvePathRateLimit", () => {
	it("matches exact paths", () => {
		expect(resolvePathRateLimit("/v1/chat/completions")?.key).toBe(
			"chat_completions",
		);
		expect(resolvePathRateLimit("/v1/models")?.key).toBe("models");
		expect(resolvePathRateLimit("/v1/messages")?.key).toBe("messages");
		expect(resolvePathRateLimit("/v1/ocr")?.key).toBe("ocr");
		expect(resolvePathRateLimit("/v1/rerank")?.key).toBe("rerank");
		expect(resolvePathRateLimit("/v1/audio/transcriptions")?.key).toBe(
			"audio_transcriptions",
		);
	});

	it("matches sub-paths", () => {
		expect(resolvePathRateLimit("/v1/images/generations")?.key).toBe("images");
		expect(resolvePathRateLimit("/v1/audio/speech")?.key).toBe("audio_speech");
		expect(resolvePathRateLimit("/v1/videos/abc/content")?.key).toBe("videos");
	});

	it("distinguishes the two /v1/audio subpaths", () => {
		expect(resolvePathRateLimit("/v1/audio/speech")?.key).toBe("audio_speech");
		expect(resolvePathRateLimit("/v1/audio/transcriptions")?.key).toBe(
			"audio_transcriptions",
		);
	});

	it("limits fine-tuning creation separately from polling and cancellation", () => {
		const path = "/v1/fine_tuning/jobs";
		expect(resolvePathRateLimit(path, "POST")?.key).toBe("fine_tuning_create");
		expect(resolvePathRateLimit(path, "GET")?.key).toBe("fine_tuning");
		expect(resolvePathRateLimit(`${path}/ftjob-test/cancel`, "POST")?.key).toBe(
			"fine_tuning",
		);
		expect(INFLIGHT_LIMITED_KEYS.has("fine_tuning_create")).toBe(true);
		expect(INFLIGHT_LIMITED_KEYS.has("fine_tuning")).toBe(false);
	});

	it("gives Batch API uploads and creation their own tighter buckets", () => {
		expect(resolvePathRateLimit("/v1/files", "POST")?.key).toBe("files_upload");
		expect(resolvePathRateLimit("/v1/files", "GET")?.key).toBe("files");
		expect(resolvePathRateLimit("/v1/files/file-1/content", "GET")?.key).toBe(
			"files",
		);
		expect(resolvePathRateLimit("/v1/files/file-1", "DELETE")?.key).toBe(
			"files",
		);
		expect(resolvePathRateLimit("/v1/batches", "POST")?.key).toBe(
			"batches_create",
		);
		expect(
			resolvePathRateLimit("/v1/batches/batch_1/cancel", "POST")?.key,
		).toBe("batches_create");
		expect(resolvePathRateLimit("/v1/batches/batch_1", "GET")?.key).toBe(
			"batches",
		);
		expect(resolvePathRateLimit("/v1/batches")?.key).toBe("batches");
		const upload = PATH_RATE_LIMITS.find((c) => c.key === "files_upload");
		const reads = PATH_RATE_LIMITS.find((c) => c.key === "files");
		expect(upload!.defaultRpm).toBeLessThan(reads!.defaultRpm);
		expect(INFLIGHT_LIMITED_KEYS.has("files_upload")).toBe(true);
		expect(INFLIGHT_LIMITED_KEYS.has("batches")).toBe(false);
	});

	it("gives the Conversations API its own bucket outside in-flight limits", () => {
		expect(resolvePathRateLimit("/v1/conversations", "POST")?.key).toBe(
			"conversations",
		);
		expect(
			resolvePathRateLimit("/v1/conversations/conv_1/items/msg_1", "GET")?.key,
		).toBe("conversations");
		expect(INFLIGHT_LIMITED_KEYS.has("conversations")).toBe(false);
	});

	it("counts only creating or compacting a response as Responses inference", () => {
		expect(resolvePathRateLimit("/v1/responses", "POST")?.key).toBe(
			"responses",
		);
		expect(resolvePathRateLimit("/v1/responses/compact", "POST")?.key).toBe(
			"responses",
		);
		for (const [path, method] of [
			["/v1/responses/resp_1", "GET"],
			["/v1/responses/resp_1/input_items", "GET"],
			["/v1/responses/resp_1/cancel", "POST"],
			["/v1/responses/resp_1", "DELETE"],
		]) {
			expect(resolvePathRateLimit(path, method)?.key).toBe("responses_stored");
		}
		expect(INFLIGHT_LIMITED_KEYS.has("responses")).toBe(true);
		expect(INFLIGHT_LIMITED_KEYS.has("responses_stored")).toBe(false);
	});

	it("returns null for non-rate-limited paths", () => {
		expect(resolvePathRateLimit("/")).toBeNull();
		expect(resolvePathRateLimit("/metrics")).toBeNull();
		expect(resolvePathRateLimit("/docs")).toBeNull();
		expect(resolvePathRateLimit("/mcp")).toBeNull();
	});
});

describe("isOrgRateLimitEnabled", () => {
	it("is enabled by default", () => {
		expect(isOrgRateLimitEnabled()).toBe(true);
	});

	it("is disabled in the e2e suite by default", () => {
		process.env.E2E_TEST = "true";
		expect(isOrgRateLimitEnabled()).toBe(false);
	});

	it("honors an explicit override even in the e2e suite", () => {
		process.env.E2E_TEST = "true";
		process.env.GATEWAY_RATE_LIMITS_ENABLED = "true";
		expect(isOrgRateLimitEnabled()).toBe(true);
	});

	it("can be explicitly disabled as a global kill switch", () => {
		process.env.GATEWAY_RATE_LIMITS_ENABLED = "false";
		expect(isOrgRateLimitEnabled()).toBe(false);
	});
});

describe("getOrgSpendTier", () => {
	const NOW = Date.UTC(2026, 0, 15);
	const daysAgo = (n: number) => {
		const offsetMs = n * 86_400_000;
		return new Date(NOW - offsetMs);
	};

	it("classifies a brand-new $0 org as T0", () => {
		expect(getOrgSpendTier({ createdAt: daysAgo(0) }, 0, NOW)).toMatchObject({
			tier: 0,
			rpmMultiplier: 1,
			dailyCapUsd: 25,
			monthlyCapUsd: 250,
		});
	});

	it("qualifies by account age alone (spend $0)", () => {
		expect(getOrgSpendTier({ createdAt: daysAgo(8) }, 0, NOW).tier).toBe(1);
		expect(getOrgSpendTier({ createdAt: daysAgo(31) }, 0, NOW).tier).toBe(2);
		expect(getOrgSpendTier({ createdAt: daysAgo(61) }, 0, NOW).tier).toBe(3);
		expect(getOrgSpendTier({ createdAt: daysAgo(90) }, 0, NOW).tier).toBe(4);
	});

	it("never promotes a brand-new org on spend alone (min-age floors)", () => {
		const org = { createdAt: daysAgo(0) };
		expect(getOrgSpendTier(org, 10, NOW).tier).toBe(0);
		expect(getOrgSpendTier(org, 100, NOW).tier).toBe(0);
		expect(getOrgSpendTier(org, 1_000, NOW).tier).toBe(0);
		expect(getOrgSpendTier(org, 5_000, NOW).tier).toBe(0);
		expect(getOrgSpendTier(org, 1_000_000, NOW).tier).toBe(0);
	});

	it("qualifies by spend once the tier's minimum age is met", () => {
		expect(getOrgSpendTier({ createdAt: daysAgo(1) }, 10, NOW).tier).toBe(1);
		expect(getOrgSpendTier({ createdAt: daysAgo(3) }, 100, NOW).tier).toBe(2);
		expect(getOrgSpendTier({ createdAt: daysAgo(7) }, 1_000, NOW).tier).toBe(3);
		expect(getOrgSpendTier({ createdAt: daysAgo(14) }, 5_000, NOW).tier).toBe(
			4,
		);
		// High spend but young account: capped by the floor, not the spend.
		expect(
			getOrgSpendTier({ createdAt: daysAgo(3) }, 1_000_000, NOW).tier,
		).toBe(2);
	});

	it("takes the highest of the age-or-spend qualifiers", () => {
		// 31 days old (age → T2) but $1,000 lifetime spend (spend → T3) => T3
		expect(getOrgSpendTier({ createdAt: daysAgo(31) }, 1_000, NOW).tier).toBe(
			3,
		);
	});

	it("treats thresholds as inclusive", () => {
		expect(getOrgSpendTier({ createdAt: daysAgo(7) }, 0, NOW).tier).toBe(1);
		expect(getOrgSpendTier({ createdAt: daysAgo(6) }, 9, NOW).tier).toBe(0);
	});

	it("exposes the caps and multiplier for the resolved tier", () => {
		expect(
			getOrgSpendTier({ createdAt: daysAgo(14) }, 5_000, NOW),
		).toMatchObject({
			tier: 4,
			rpmMultiplier: 20,
			dailyCapUsd: 15_000,
			monthlyCapUsd: 200_000,
		});
	});

	it("respects env overrides for tier thresholds and values", () => {
		process.env.GATEWAY_SPEND_TIER_1_SPEND_USD = "5";
		process.env.GATEWAY_SPEND_TIER_1_RPM_MULTIPLIER = "3";
		expect(getOrgSpendTier({ createdAt: daysAgo(1) }, 5, NOW)).toMatchObject({
			tier: 1,
			rpmMultiplier: 3,
		});
	});

	it("admin trustTierOverride takes precedence in both directions", () => {
		// Pin UP: brand-new $0 org lifted straight to T4 (past the age floors).
		expect(
			getOrgSpendTier({ createdAt: daysAgo(0), trustTierOverride: 4 }, 0, NOW),
		).toMatchObject({ tier: 4, topUpDailyCapUsd: 20_000 });

		// Pin DOWN: an aged, high-spend org held at T0 regardless.
		expect(
			getOrgSpendTier(
				{ createdAt: daysAgo(365), trustTierOverride: 0 },
				50_000,
				NOW,
			).tier,
		).toBe(0);

		// Out-of-range pins clamp to the ladder.
		expect(
			getOrgSpendTier({ createdAt: daysAgo(0), trustTierOverride: 99 }, 0, NOW)
				.tier,
		).toBe(4);

		// Null/undefined = automatic ladder.
		expect(
			getOrgSpendTier(
				{ createdAt: daysAgo(31), trustTierOverride: null },
				0,
				NOW,
			).tier,
		).toBe(2);

		// A pinned org has no next-tier progression to advertise.
		expect(
			getNextSpendTier({ createdAt: daysAgo(0), trustTierOverride: 1 }, 0, NOW),
		).toBeNull();
	});

	it("respects env overrides of the min-age floors", () => {
		// Floor lowered to 0: day-one spend promotion restored for that tier.
		process.env.GATEWAY_SPEND_TIER_1_MIN_AGE_DAYS = "0";
		expect(getOrgSpendTier({ createdAt: daysAgo(0) }, 10, NOW).tier).toBe(1);

		// Floor raised: a 10-day-old $100 org is held below T2.
		process.env.GATEWAY_SPEND_TIER_2_MIN_AGE_DAYS = "30";
		expect(getOrgSpendTier({ createdAt: daysAgo(10) }, 100, NOW).tier).toBe(1);
	});
});

describe("getPlanClass", () => {
	it("classifies regular orgs", () => {
		expect(getPlanClass({ devPlan: "none", chatPlan: "none" })).toBe("regular");
		expect(getPlanClass({})).toBe("regular");
		expect(getPlanClass({ devPlan: null, chatPlan: null })).toBe("regular");
	});

	it("classifies dev (devpass) plan orgs", () => {
		expect(getPlanClass({ devPlan: "lite", chatPlan: "none" })).toBe("dev");
		expect(getPlanClass({ devPlan: "max", chatPlan: "none" })).toBe("dev");
	});

	it("classifies chat plan orgs", () => {
		expect(getPlanClass({ devPlan: "none", chatPlan: "plus" })).toBe("chat");
	});

	it("classifies product orgs by immutable kind even when the plan lapsed", () => {
		// A canceled DevPass/Chat org keeps kind but drops its entitlement to
		// "none" — it must keep flat product limits, never regular PAYG bases.
		expect(getPlanClass({ kind: "devpass", devPlan: "none" })).toBe("dev");
		expect(getPlanClass({ kind: "chat", chatPlan: "none" })).toBe("chat");
		// A default-kind org still classifies by entitlements.
		expect(getPlanClass({ kind: "default", devPlan: "lite" })).toBe("dev");
		expect(
			getPlanClass({ kind: "default", devPlan: "none", chatPlan: "none" }),
		).toBe("regular");
	});

	it("prefers dev over chat when both are set", () => {
		expect(getPlanClass({ devPlan: "pro", chatPlan: "pro" })).toBe("dev");
	});
});

describe("baseLimitEnvVar", () => {
	it("derives the env var name per plan class", () => {
		expect(baseLimitEnvVar("regular", chatConfig)).toBe(
			"GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM",
		);
		expect(baseLimitEnvVar("dev", chatConfig)).toBe(
			"GATEWAY_RATE_LIMIT_DEV_CHAT_COMPLETIONS_RPM",
		);
		expect(baseLimitEnvVar("chat", chatConfig)).toBe(
			"GATEWAY_RATE_LIMIT_CHATPLAN_CHAT_COMPLETIONS_RPM",
		);
	});
});

describe("getBaseLimit", () => {
	it("uses the regular default for regular orgs", () => {
		expect(getBaseLimit(chatConfig, "regular")).toBe(chatConfig.defaultRpm);
	});

	it("uses the tighter per-plan defaults for dev and chat plans", () => {
		expect(getBaseLimit(chatConfig, "dev")).toBe(chatConfig.devDefaultRpm);
		expect(getBaseLimit(chatConfig, "chat")).toBe(chatConfig.chatDefaultRpm);
		expect(chatConfig.devDefaultRpm).toBeLessThan(chatConfig.defaultRpm);
		expect(chatConfig.chatDefaultRpm).toBeLessThan(chatConfig.defaultRpm);
		// Dev (devpass) is relaxed relative to the chat plan: it's an anti-abuse
		// backstop, not a product cap.
		expect(chatConfig.devDefaultRpm).toBeGreaterThanOrEqual(
			chatConfig.chatDefaultRpm,
		);
	});

	it("honors a per-plan-class env override", () => {
		process.env.GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM = "500";
		process.env.GATEWAY_RATE_LIMIT_DEV_CHAT_COMPLETIONS_RPM = "20";
		process.env.GATEWAY_RATE_LIMIT_CHATPLAN_CHAT_COMPLETIONS_RPM = "10";
		expect(getBaseLimit(chatConfig, "regular")).toBe(500);
		expect(getBaseLimit(chatConfig, "dev")).toBe(20);
		expect(getBaseLimit(chatConfig, "chat")).toBe(10);
	});
});

describe("checkOrgRateLimit", () => {
	const orgId = "org-1";
	const multiplierOf = (value: number) => vi.fn().mockResolvedValue(value);

	it("allows requests under the limit and records them", async () => {
		process.env.GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM = "10";
		vi.mocked(redis.eval).mockResolvedValue([1, 3]);

		const getMultiplier = multiplierOf(1);
		const result = await checkOrgRateLimit(
			orgId,
			chatConfig,
			"regular",
			getMultiplier,
		);

		expect(result.allowed).toBe(true);
		expect(result.limit).toBe(10);
		expect(result.remaining).toBe(6);
		expect(redis.eval).toHaveBeenCalledOnce();
		const [, , key, , limit, , member] = vi.mocked(redis.eval).mock.calls[0];
		expect(key).toBe(`rate_limit:org_path:${orgId}:chat_completions`);
		expect(limit).toBe(10);
		expect(member).toEqual(expect.any(String));
	});

	it("advertises the tier-scaled limit even under the base limit", async () => {
		process.env.GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM = "10";
		vi.mocked(redis.eval).mockResolvedValue([1, 3]);

		const result = await checkOrgRateLimit(
			orgId,
			chatConfig,
			"regular",
			multiplierOf(20),
		);

		expect(result).toEqual({ allowed: true, limit: 200, remaining: 196 });
	});

	it("fails open as unenforced (limit 0) on a Redis error", async () => {
		process.env.GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM = "10";
		vi.mocked(redis.eval).mockRejectedValueOnce(new Error("redis down"));

		const result = await checkOrgRateLimit(
			orgId,
			chatConfig,
			"regular",
			multiplierOf(1),
		);

		// limit 0 marks the result as unenforced so the middleware emits no
		// budget headers for a limit that was never actually checked.
		expect(result).toEqual({ allowed: true, remaining: 0, limit: 0 });
	});

	it("blocks requests at the limit with a retryAfter", async () => {
		process.env.GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM = "5";
		const future = Date.now() + 30_000;
		vi.mocked(redis.eval).mockResolvedValue([0, 5, future.toString()]);

		const result = await checkOrgRateLimit(
			orgId,
			chatConfig,
			"regular",
			multiplierOf(1),
		);

		expect(result.allowed).toBe(false);
		expect(result.limit).toBe(5);
		expect(result.remaining).toBe(0);
		expect(result.retryAfter).toBeGreaterThan(0);
		expect(result.retryAfter).toBeLessThanOrEqual(90);
	});

	it("applies the tighter base limit for dev (devpass) plans", async () => {
		// No env override: dev plan falls back to its default, which is below the
		// regular default.
		const future = Date.now() + 30_000;
		vi.mocked(redis.eval).mockResolvedValue([
			0,
			chatConfig.devDefaultRpm,
			future.toString(),
		]);

		const getMultiplier = multiplierOf(1);
		const result = await checkOrgRateLimit(
			orgId,
			chatConfig,
			"dev",
			getMultiplier,
		);

		expect(result.allowed).toBe(false);
		expect(result.limit).toBe(chatConfig.devDefaultRpm);
	});

	it("admits past the base limit when the spend tier raises it", async () => {
		process.env.GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM = "10";
		vi.mocked(redis.eval).mockResolvedValue([1, 15]);

		// At base limit 10 a 16th request would block, but with multiplier 4 the
		// effective limit is 40 so the request is allowed.
		const getMultiplier = multiplierOf(4);
		const result = await checkOrgRateLimit(
			orgId,
			chatConfig,
			"regular",
			getMultiplier,
		);

		expect(result.allowed).toBe(true);
		expect(result.limit).toBe(40);
		expect(getMultiplier).toHaveBeenCalledOnce();
		expect(vi.mocked(redis.eval).mock.calls[0][4]).toBe(40);
	});

	it("treats a zero limit as unlimited without touching Redis", async () => {
		process.env.GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM = "0";

		const getMultiplier = multiplierOf(1);
		const result = await checkOrgRateLimit(
			orgId,
			chatConfig,
			"regular",
			getMultiplier,
		);

		expect(result.allowed).toBe(true);
		expect(redis.eval).not.toHaveBeenCalled();
		expect(getMultiplier).not.toHaveBeenCalled();
	});

	it("fails open on Redis errors", async () => {
		process.env.GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM = "5";
		vi.mocked(redis.eval).mockRejectedValue(new Error("Redis down"));

		const result = await checkOrgRateLimit(
			orgId,
			chatConfig,
			"regular",
			multiplierOf(1),
		);

		expect(result.allowed).toBe(true);
	});
});

describe("getOrgInflightLimit", () => {
	it("uses the per-plan-class defaults (regular = tier-0 base)", () => {
		expect(getOrgInflightLimit("regular", false)).toBe(5);
		expect(getOrgInflightLimit("dev", false)).toBe(50);
		expect(getOrgInflightLimit("chat", false)).toBe(10);
	});

	it("elevates enterprise orgs regardless of plan class", () => {
		expect(getOrgInflightLimit("regular", true)).toBe(2000);
		expect(getOrgInflightLimit("dev", true)).toBe(2000);
	});

	it("honors env overrides per class", () => {
		process.env.GATEWAY_SPEND_TIER_0_INFLIGHT_LIMIT = "7";
		process.env.GATEWAY_ORG_INFLIGHT_LIMIT_DEV = "3";
		process.env.GATEWAY_ORG_INFLIGHT_LIMIT_CHATPLAN = "2";
		process.env.GATEWAY_ORG_INFLIGHT_LIMIT_ENTERPRISE = "9000";
		expect(getOrgInflightLimit("regular", false)).toBe(7);
		expect(getOrgInflightLimit("dev", false)).toBe(3);
		expect(getOrgInflightLimit("chat", false)).toBe(2);
		expect(getOrgInflightLimit("chat", true)).toBe(9000);
	});
});

describe("spend tier inflight limits", () => {
	it("scales the concurrency ceiling with the tier ladder", () => {
		const org = { createdAt: new Date(0) }; // ancient account → top tier by age
		expect(getOrgSpendTier(org, 0).inflightLimit).toBe(2000);
		const fresh = { createdAt: new Date() };
		expect(getOrgSpendTier(fresh, 0).inflightLimit).toBe(5);
	});

	it("keeps image and video ceilings far below the general one", () => {
		const fresh = getOrgSpendTier({ createdAt: new Date() }, 0);
		expect(fresh.imageInflightLimit).toBe(1);
		expect(fresh.videoInflightLimit).toBe(1);
		const top = getOrgSpendTier({ createdAt: new Date(0) }, 0);
		expect(top.imageInflightLimit).toBe(50);
		expect(top.videoInflightLimit).toBe(10);
		for (const trustTierOverride of [0, 1, 2, 3, 4]) {
			const tier = getOrgSpendTier(
				{ createdAt: new Date(), trustTierOverride },
				0,
			);
			expect(tier.videoInflightLimit).toBeLessThanOrEqual(
				tier.imageInflightLimit,
			);
			expect(tier.imageInflightLimit).toBeLessThan(tier.inflightLimit);
		}
	});

	it("honors the per-tier media env overrides", () => {
		vi.stubEnv("GATEWAY_SPEND_TIER_0_IMAGE_INFLIGHT_LIMIT", "3");
		vi.stubEnv("GATEWAY_SPEND_TIER_3_VIDEO_INFLIGHT_LIMIT", "9");
		expect(
			getOrgSpendTier({ createdAt: new Date() }, 0).imageInflightLimit,
		).toBe(3);
		expect(
			getOrgSpendTier({ createdAt: new Date(), trustTierOverride: 3 }, 0)
				.videoInflightLimit,
		).toBe(9);
	});
});

describe("media inflight limits", () => {
	it("maps only image and video endpoints to a media budget", () => {
		expect(getMediaInflightClass("images")).toBe("images");
		expect(getMediaInflightClass("videos")).toBe("videos");
		expect(getMediaInflightClass("chat_completions")).toBeNull();
	});

	it("uses flat per-plan-class bases, with regular at tier 0", () => {
		expect(getOrgMediaInflightLimit("images", "regular", false)).toBe(1);
		expect(getOrgMediaInflightLimit("videos", "regular", false)).toBe(1);
		expect(getOrgMediaInflightLimit("images", "chat", false)).toBe(2);
		expect(getOrgMediaInflightLimit("images", "regular", true)).toBe(500);
		expect(getOrgMediaInflightLimit("videos", "dev", true)).toBe(200);
	});

	it("honors env overrides per class", () => {
		vi.stubEnv("GATEWAY_ORG_IMAGES_INFLIGHT_LIMIT_CHATPLAN", "4");
		vi.stubEnv("GATEWAY_ORG_VIDEOS_INFLIGHT_LIMIT_ENTERPRISE", "7");
		expect(getOrgMediaInflightLimit("images", "chat", false)).toBe(4);
		expect(getOrgMediaInflightLimit("videos", "chat", true)).toBe(7);
	});

	it("honors the per-tier env override", () => {
		process.env.GATEWAY_SPEND_TIER_2_INFLIGHT_LIMIT = "555";
		const org = { createdAt: new Date(), trustTierOverride: 2 };
		expect(getOrgSpendTier(org, 0).inflightLimit).toBe(555);
	});
});

describe("acquireOrgInflightSlot", () => {
	const orgId = "org-1";
	const maxOf = (value: number) => vi.fn().mockResolvedValue(value);

	// Acquisition is one atomic eval; release uses an explicit pipeline()
	// (never a bare auto-pipelined command — see acquireOrgInflightSlot).
	function stubPipeline() {
		const pipeline = {
			zrem: vi.fn(() => pipeline),
			exec: vi.fn().mockResolvedValue([[null, 1]]),
		};
		vi.mocked(redis.pipeline).mockReturnValue(pipeline as never);
		return pipeline;
	}

	it("acquires a slot under the base limit and releases it via zrem", async () => {
		const pipeline = stubPipeline();
		vi.mocked(redis.eval).mockResolvedValue([1, 3]);

		const getMax = maxOf(100);
		const acquisition = await acquireOrgInflightSlot(
			orgId,
			5,
			getMax,
			"messages",
		);

		expect(acquisition.allowed).toBe(true);
		expect(acquisition.release).toBeDefined();
		expect(redis.eval).toHaveBeenCalledOnce();
		// Under the base limit the tier ceiling must not be resolved.
		expect(getMax).not.toHaveBeenCalled();

		const [, , key, , limit, , member] = vi.mocked(redis.eval).mock.calls[0];
		expect(key).toBe(`rate_limit:org_inflight:${orgId}`);
		expect(limit).toBe(5);
		acquisition.release!();
		expect(pipeline.zrem).toHaveBeenCalledWith(
			`rate_limit:org_inflight:${orgId}`,
			member,
		);
	});

	it("reaps stale slots from crashed holders before counting", async () => {
		vi.stubEnv("GATEWAY_ORG_INFLIGHT_STALE_SECONDS", "600");
		vi.mocked(redis.eval).mockResolvedValue([1, 0]);

		const before = Date.now();
		await acquireOrgInflightSlot(orgId, 5, maxOf(5), "chat_completions");

		const [, , , staleBefore, , , , ttl] = vi.mocked(redis.eval).mock.calls[0];
		expect(Number(staleBefore)).toBeGreaterThanOrEqual(before - 600_000 - 50);
		expect(Number(staleBefore)).toBeLessThanOrEqual(Date.now() - 600_000 + 50);
		expect(ttl).toBe(600);
	});

	it("resolves the tier ceiling only at the base and admits when it raises the limit", async () => {
		vi.mocked(redis.eval)
			.mockResolvedValueOnce([0, 7])
			.mockResolvedValueOnce([1, 7]);

		const getMax = maxOf(20);
		const acquisition = await acquireOrgInflightSlot(
			orgId,
			5,
			getMax,
			"chat_completions",
		);

		expect(getMax).toHaveBeenCalledOnce();
		expect(acquisition.allowed).toBe(true);
		expect(acquisition.limit).toBe(20);
		expect(redis.eval).toHaveBeenCalledTimes(2);
		expect(vi.mocked(redis.eval).mock.calls[1][4]).toBe(20);
	});

	it("denies at the tier ceiling without taking a slot", async () => {
		vi.mocked(redis.eval).mockResolvedValue([0, 20]);

		const acquisition = await acquireOrgInflightSlot(
			orgId,
			5,
			maxOf(20),
			"videos",
		);

		expect(acquisition.allowed).toBe(false);
		expect(acquisition.limit).toBe(20);
		expect(acquisition.release).toBeUndefined();
	});

	it("never lets the resolved ceiling drop below the base", async () => {
		vi.mocked(redis.eval).mockResolvedValue([0, 5]);

		// A flat-plan resolver returns the base itself; a buggy lower value must
		// not tighten the limit mid-flight.
		const acquisition = await acquireOrgInflightSlot(orgId, 5, maxOf(1), "ocr");

		expect(acquisition.allowed).toBe(false);
		expect(acquisition.limit).toBe(5);
		expect(redis.eval).toHaveBeenCalledOnce();
	});

	it("treats a zero base limit as unlimited without touching Redis", async () => {
		const acquisition = await acquireOrgInflightSlot(
			orgId,
			0,
			maxOf(0),
			"images",
		);

		expect(acquisition.allowed).toBe(true);
		expect(acquisition.release).toBeUndefined();
		expect(redis.eval).not.toHaveBeenCalled();
		expect(redis.pipeline).not.toHaveBeenCalled();
	});

	it("uses the media budget's own key", async () => {
		const pipeline = stubPipeline();
		vi.mocked(redis.eval).mockResolvedValue([1, 0]);

		const acquisition = await acquireOrgInflightSlot(
			orgId,
			2,
			maxOf(2),
			"images",
			{ mediaClass: "images" },
		);

		const [, , key, , limit, , member, ttl] = vi.mocked(redis.eval).mock
			.calls[0];
		expect(key).toBe(`rate_limit:org_inflight_images:${orgId}`);
		expect(limit).toBe(2);
		expect(ttl).toBe(1800);
		acquisition.release!();
		expect(pipeline.zrem).toHaveBeenCalledWith(
			`rate_limit:org_inflight_images:${orgId}`,
			member,
		);
	});

	it("reads occupied work after taking the slot and gives the slot back when over", async () => {
		const pipeline = stubPipeline();
		vi.mocked(redis.eval).mockResolvedValue([1, 0]);
		const getOccupied = vi.fn(async () => {
			// The slot is already held when running work is counted.
			expect(redis.eval).toHaveBeenCalledOnce();
			return 2;
		});

		const acquisition = await acquireOrgInflightSlot(
			orgId,
			1,
			maxOf(2),
			"videos",
			{ mediaClass: "videos", getOccupied },
		);

		// Base 1, then tier 2: two running jobs plus this one is still over.
		expect(acquisition.allowed).toBe(false);
		expect(acquisition.limit).toBe(2);
		expect(acquisition.release).toBeUndefined();
		expect(pipeline.zrem).toHaveBeenCalledOnce();
	});

	it("admits next to occupied work that fits the tier ceiling", async () => {
		stubPipeline();
		vi.mocked(redis.eval).mockResolvedValue([1, 0]);

		const acquisition = await acquireOrgInflightSlot(
			orgId,
			1,
			maxOf(5),
			"videos",
			{ mediaClass: "videos", getOccupied: async () => 3 },
		);

		expect(acquisition.allowed).toBe(true);
		expect(acquisition.limit).toBe(5);
		expect(acquisition.release).toBeDefined();
	});

	it("treats a tier ceiling of 0 as disabled", async () => {
		vi.mocked(redis.eval).mockResolvedValue([0, 1]);

		const acquisition = await acquireOrgInflightSlot(
			orgId,
			1,
			maxOf(0),
			"images",
			{ mediaClass: "images" },
		);

		expect(acquisition.allowed).toBe(true);
		expect(acquisition.limit).toBe(0);
		expect(redis.eval).toHaveBeenCalledOnce();
	});

	it("fails open on Redis errors", async () => {
		vi.mocked(redis.eval).mockRejectedValue(new Error("Redis down"));

		const acquisition = await acquireOrgInflightSlot(orgId, 5, maxOf(5), "ocr");

		expect(acquisition.allowed).toBe(true);
		expect(acquisition.release).toBeUndefined();
	});

	it("fails open on a malformed script reply", async () => {
		vi.mocked(redis.eval).mockResolvedValue(null);

		const acquisition = await acquireOrgInflightSlot(orgId, 5, maxOf(5), "ocr");

		expect(acquisition.allowed).toBe(true);
		expect(acquisition.release).toBeUndefined();
	});
});
