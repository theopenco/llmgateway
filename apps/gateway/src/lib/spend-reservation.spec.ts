import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pipeline = {
	hdel: vi.fn().mockReturnThis(),
	eval: vi.fn().mockReturnThis(),
	exec: vi.fn(),
};

vi.mock("@llmgateway/cache", () => ({
	setSwrSchemaVersion: vi.fn(),
	redisClient: {
		eval: vi.fn(),
		pipeline: vi.fn(() => pipeline),
	},
}));

vi.mock("@llmgateway/logger", () => ({
	logger: { info: vi.fn(), debug: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

vi.mock("@llmgateway/instrumentation", () => ({
	gatewayRequestsShedTotal: { inc: vi.fn() },
	gatewaySpendHoldsTotal: { inc: vi.fn() },
	gatewaySpendHoldReleasesTotal: { inc: vi.fn() },
	gatewaySpendHoldsExpiredTotal: { inc: vi.fn() },
	gatewaySpendHoldsActive: { set: vi.fn() },
}));

vi.mock("@llmgateway/actions", async (importOriginal) => ({
	...(await importOriginal<object>()),
	calculateCosts: vi.fn(),
	recordLimitHit: vi.fn(),
}));

const { redisClient } = await import("@llmgateway/cache");
const actions = await import("@llmgateway/actions");
const instrumentation = await import("@llmgateway/instrumentation");
const { createInflightScope, releaseInflightScope, runInInflightScope } =
	await import("./inflight-scope.js");
const {
	assertSpendHold,
	estimateMaxRequestCostUsd,
	getSpendHoldMode,
	preparedMaxOutputTokens,
	renewSpendHoldsForTests,
	resetSpendHoldsForTests,
	resolveMaxOutputTokens,
	UNKNOWN_MAX_OUTPUT_TOKENS,
} = await import("./spend-reservation.js");
const { spendHoldKey } = await import("@llmgateway/shared");

function tier(n: number) {
	return {
		tier: n,
		rpmMultiplier: 1,
		inflightLimit: 5,
		imageInflightLimit: 1,
		videoInflightLimit: 1,
		dailyCapUsd: 25,
		monthlyCapUsd: 250,
		topUpDailyCapUsd: 100,
	};
}

const org = {
	id: "org-1",
	kind: "default",
	plan: "free",
	createdAt: new Date("2026-01-01T00:00:00Z"),
};

function makeScope(
	trustTier = 0,
	planClass: "regular" | "dev" | "chat" = "regular",
) {
	return createInflightScope({
		organizationId: org.id,
		endpointKey: "chat_completions",
		planClass,
		isEnterprise: false,
		resolveTier: vi.fn(async () => tier(trustTier)),
	});
}

type Scope = ReturnType<typeof makeScope>;

function hold(
	scope: Scope | undefined,
	estimateUsd: number | null,
	options: { availableCreditsUsd?: number; plan?: string } = {},
) {
	const headers: Record<string, string> = {};
	const c = {
		header: (name: string, value?: string) => {
			if (value !== undefined) {
				headers[name] = value;
			}
		},
	};
	const estimate = vi.fn(async () => estimateUsd);
	const run = async () =>
		await assertSpendHold(c, {
			org: { ...org, plan: options.plan ?? org.plan },
			availableCreditsUsd: options.availableCreditsUsd ?? 20,
			estimate,
		});
	const promise = scope ? runInInflightScope(scope, run) : run();
	return { promise, headers, estimate };
}

/**
 * Args of the nth reserve EVAL: [script, 3, hold key, daily key, monthly key,
 * field, amount, lease, balance, daily cap, monthly cap, enforce, admitted].
 */
function reserveArgs(n = 0) {
	return vi.mocked(redisClient.eval).mock.calls[n];
}

/** Let queued promise callbacks (release chains) run. */
async function flush() {
	for (let i = 0; i < 5; i++) {
		await Promise.resolve();
	}
}

beforeEach(() => {
	vi.clearAllMocks();
	resetSpendHoldsForTests();
	vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", "enforce");
	vi.stubEnv("GATEWAY_SPEND_HOLD_LEASE_SECONDS", "90");
	vi.stubEnv("GATEWAY_SPEND_HOLD_MAX_TIER", "2");
	vi.stubEnv("GATEWAY_ORG_INFLIGHT_STALE_SECONDS", "1800");
	vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "true");
	vi.mocked(redisClient.eval).mockResolvedValue([1, 0, 0, 0, 0, 1]);
	pipeline.exec.mockResolvedValue([[null, 1]]);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	resetSpendHoldsForTests();
});

describe("resolveMaxOutputTokens", () => {
	it("bounds the requested max_tokens by the mapping maximum", () => {
		expect(
			resolveMaxOutputTokens({
				requestedMaxTokens: 200_000,
				mappingMaxOutput: 65_536,
			}),
		).toBe(65_536);
		expect(
			resolveMaxOutputTokens({
				requestedMaxTokens: 1_000,
				mappingMaxOutput: 65_536,
			}),
		).toBe(1_000);
	});

	it("falls back to the mapping maximum, then a fixed budget", () => {
		expect(resolveMaxOutputTokens({ mappingMaxOutput: 8_192 })).toBe(8_192);
		expect(resolveMaxOutputTokens({})).toBe(UNKNOWN_MAX_OUTPUT_TOKENS);
		expect(resolveMaxOutputTokens({ requestedMaxTokens: 50_000 })).toBe(50_000);
	});

	it("never exceeds the context window left after the prompt", () => {
		expect(
			resolveMaxOutputTokens({
				mappingMaxOutput: 1_048_576,
				contextSize: 1_048_576,
				promptTokens: 1_000_000,
			}),
		).toBe(48_576);
		expect(
			resolveMaxOutputTokens({
				requestedMaxTokens: 1_000,
				contextSize: 128_000,
				promptTokens: 2_000,
			}),
		).toBe(1_000);
		expect(
			resolveMaxOutputTokens({ contextSize: 8_192, promptTokens: 10_000 }),
		).toBe(1);
	});

	it("multiplies by the number of choices", () => {
		expect(
			resolveMaxOutputTokens({
				requestedMaxTokens: 1_000,
				mappingMaxOutput: 8_192,
				choices: 3,
			}),
		).toBe(3_000);
	});
});

describe("getSpendHoldMode", () => {
	it("defaults to shadow in production and off under test runners", () => {
		vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", undefined as unknown as string);
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("E2E_TEST", undefined as unknown as string);
		expect(getSpendHoldMode()).toBe("shadow");
		vi.stubEnv("NODE_ENV", "test");
		expect(getSpendHoldMode()).toBe("off");
		vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", "enforce");
		expect(getSpendHoldMode()).toBe("enforce");
	});
});

describe("preparedMaxOutputTokens", () => {
	it.each([
		[{ max_tokens: 2_024 }, 2_024],
		[{ max_completion_tokens: 4_000 }, 4_000],
		[{ max_output_tokens: 8_000 }, 8_000],
		[{ generationConfig: { maxOutputTokens: 65_536 } }, 65_536],
		[{ inferenceConfig: { maxTokens: 1_000 } }, 1_000],
		[{ max_tokens: 10, max_completion_tokens: 500 }, 500],
		[{ messages: [] }, undefined],
		[{ max_tokens: 0 }, undefined],
		[null, undefined],
	])("reads %j as %s", (body, expected) => {
		expect(preparedMaxOutputTokens(body)).toBe(expected);
	});

	it("ignores multipart bodies", () => {
		expect(preparedMaxOutputTokens(new FormData())).toBeUndefined();
	});
});

describe("estimateMaxRequestCostUsd", () => {
	it("prices the prompt plus the full output budget without estimating", async () => {
		vi.mocked(actions.calculateCosts).mockResolvedValue({
			totalCost: 1.64,
		} as Awaited<ReturnType<typeof actions.calculateCosts>>);
		await expect(
			estimateMaxRequestCostUsd({
				model: "gemini-4-carbon",
				provider: "google-vertex",
				region: "global",
				organizationId: org.id,
				promptTokens: 1_200.4,
				maxOutputTokens: 65_536,
			}),
		).resolves.toBe(1.64);
		const args = vi.mocked(actions.calculateCosts).mock.calls[0];
		expect(args.slice(0, 5)).toEqual([
			"gemini-4-carbon",
			"google-vertex",
			"global",
			1_200,
			65_536,
		]);
		expect(args[12]).toBe(org.id);
		expect(args[16]).toMatchObject({
			allowOutputEstimate: false,
			servedServiceTier: null,
		});
	});

	it("prices the service tier and generated and reference images", async () => {
		vi.mocked(actions.calculateCosts).mockResolvedValue({
			totalCost: 0.4,
		} as Awaited<ReturnType<typeof actions.calculateCosts>>);
		await estimateMaxRequestCostUsd({
			model: "gpt-image-2",
			provider: "openai",
			region: null,
			organizationId: org.id,
			promptTokens: 100,
			maxOutputTokens: 1_000,
			serviceTier: "priority",
			outputImageCount: 4,
			inputImageCount: 2,
			imageSize: "1024x1024",
			imageQuality: "high",
		});
		const args = vi.mocked(actions.calculateCosts).mock.calls[0];
		expect(args[8]).toBe(4);
		expect(args[9]).toBe("1024x1024");
		expect(args[10]).toBe(2);
		expect(args[13]).toBe("high");
		expect(args[16]).toMatchObject({ servedServiceTier: "priority" });
	});

	it("returns null for unpriced models", async () => {
		vi.mocked(actions.calculateCosts).mockResolvedValue({
			totalCost: null,
		} as Awaited<ReturnType<typeof actions.calculateCosts>>);
		await expect(
			estimateMaxRequestCostUsd({
				model: "x",
				provider: "y",
				region: null,
				organizationId: org.id,
				promptTokens: 1,
				maxOutputTokens: 1,
			}),
		).resolves.toBeNull();
	});
});

describe("assertSpendHold scope", () => {
	it.each([0, 1, 2])("holds for trust tier %i", async (trustTier) => {
		await hold(makeScope(trustTier), 1).promise;
		expect(redisClient.eval).toHaveBeenCalledTimes(1);
	});

	it.each([3, 4])(
		"never estimates or calls Redis for trust tier %i",
		async (trustTier) => {
			const { promise, estimate } = hold(makeScope(trustTier), 1);
			await promise;
			expect(estimate).not.toHaveBeenCalled();
			expect(redisClient.eval).not.toHaveBeenCalled();
		},
	);

	it("follows GATEWAY_SPEND_HOLD_MAX_TIER", async () => {
		vi.stubEnv("GATEWAY_SPEND_HOLD_MAX_TIER", "1");
		await hold(makeScope(2), 1).promise;
		expect(redisClient.eval).not.toHaveBeenCalled();
	});

	it.each(["dev", "chat"] as const)(
		"never holds for %s plan orgs",
		async (planClass) => {
			const scope = makeScope(0, planClass);
			await hold(scope, 1).promise;
			expect(scope.resolveTier).not.toHaveBeenCalled();
			expect(redisClient.eval).not.toHaveBeenCalled();
		},
	);

	it("takes no hold when the response closes while estimating", async () => {
		const scope = makeScope(0);
		const headers = { header: () => undefined };
		await runInInflightScope(scope, async () => {
			await assertSpendHold(headers, {
				org,
				availableCreditsUsd: 20,
				estimate: async () => {
					// The client disconnects mid-request.
					releaseInflightScope(scope);
					return 1;
				},
			});
		});
		expect(redisClient.eval).not.toHaveBeenCalled();
		expect(scope.spendHold).toBeUndefined();
	});

	it("never resolves the tier for enterprise orgs", async () => {
		const scope = makeScope(0);
		await hold(scope, 1, { plan: "enterprise" }).promise;
		expect(scope.resolveTier).not.toHaveBeenCalled();
		expect(redisClient.eval).not.toHaveBeenCalled();
	});

	it.each([
		["without an in-flight scope", undefined],
		["when the response already closed", "closed"],
	])("is a no-op %s", async (_label, variant) => {
		const scope = variant ? makeScope(0) : undefined;
		if (scope) {
			scope.closed = true;
		}
		await hold(scope, 1).promise;
		expect(redisClient.eval).not.toHaveBeenCalled();
	});

	it("is a no-op when off and skips unpriced models", async () => {
		await hold(makeScope(0), null).promise;
		vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", "off");
		await hold(makeScope(0), 1).promise;
		expect(redisClient.eval).not.toHaveBeenCalled();
		expect(instrumentation.gatewaySpendHoldsTotal.inc).toHaveBeenCalledWith({
			result: "skipped",
			reason: "",
		});
	});
});

describe("assertSpendHold admission", () => {
	it("reserves micro-USD against the balance and the spend caps", async () => {
		const scope = makeScope(0);
		await hold(scope, 1.5).promise;

		const args = reserveArgs();
		expect(args.slice(1, 5)).toEqual([
			3,
			spendHoldKey(org.id),
			expect.stringMatching(/^spend_cap:daily:org-1:\d{4}-\d{2}-\d{2}$/),
			expect.stringMatching(/^spend_cap:monthly:org-1:\d{4}-\d{2}$/),
		]);
		expect(args[5]).toBe(scope.spendHold?.field);
		expect(args.slice(6)).toEqual([
			"1500000", // estimate
			"90000", // lease
			"20000000", // balance
			"25000000", // daily cap; the script subtracts the day's spend
			"250000000", // monthly cap
			"1", // enforce
			"0", // not admitted before
		]);
		expect(scope.spendHold?.state).toBe("held");
		expect(scope.releases).toHaveLength(1);
	});

	it("leaves the caps unchecked when spend caps are off", async () => {
		vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "false");
		await hold(makeScope(0), 1).promise;
		expect(reserveArgs().slice(9, 11)).toEqual(["", ""]);
	});

	it("rejects with a retryable 429 when running requests use the balance", async () => {
		vi.mocked(redisClient.eval).mockResolvedValue([0, 1, 19_500_000, 4, 0, 0]);
		const scope = makeScope(0);
		const { promise, headers } = hold(scope, 1.64);

		const error = await promise.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(HTTPException);
		expect((error as HTTPException).status).toBe(429);
		expect((error as HTTPException).message).toContain("4 running request");
		expect((error as HTTPException).message).toContain("$19.50");
		expect(headers["Retry-After"]).toBe("5");
		expect(actions.recordLimitHit).toHaveBeenCalledWith({
			organizationId: org.id,
			limitType: "inflight_spend",
		});
		expect(scope.spendHold?.state).toBe("reserving");
	});

	it("records cap rejections as spend cap hits", async () => {
		vi.mocked(redisClient.eval).mockResolvedValue([0, 2, 20_000_000, 3, 0, 0]);
		const { promise } = hold(makeScope(0), 3);
		await expect(promise).rejects.toThrow("remaining daily spend limit");
		expect(actions.recordLimitHit).toHaveBeenCalledWith(
			expect.objectContaining({ limitType: "spend_cap_daily" }),
		);
	});

	it("admits in shadow mode without a hold and reports the would-be rejection", async () => {
		vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", "shadow");
		vi.mocked(redisClient.eval).mockResolvedValue([1, 1, 19_500_000, 4, 0, 0]);
		const scope = makeScope(0);
		await expect(hold(scope, 1).promise).resolves.toBeUndefined();
		expect(reserveArgs().at(-2)).toBe("0");
		expect(instrumentation.gatewaySpendHoldsTotal.inc).toHaveBeenCalledWith({
			result: "shadow_rejected",
			reason: "balance",
		});
		expect(actions.recordLimitHit).not.toHaveBeenCalled();
		// Nothing was written, as under enforce, so there is nothing to renew.
		expect(scope.spendHold?.state).toBe("reserving");
		renewSpendHoldsForTests();
		expect(pipeline.eval).not.toHaveBeenCalled();
	});

	it("counts holds pruned after their lease expired", async () => {
		vi.mocked(redisClient.eval).mockResolvedValue([1, 0, 0, 0, 2, 1]);
		await hold(makeScope(0), 1).promise;
		expect(
			instrumentation.gatewaySpendHoldsExpiredTotal.inc,
		).toHaveBeenCalledWith(2);
	});

	it("fails open on Redis errors", async () => {
		vi.mocked(redisClient.eval).mockRejectedValue(new Error("down"));
		await expect(hold(makeScope(0), 1).promise).resolves.toBeUndefined();
		expect(instrumentation.gatewaySpendHoldsTotal.inc).toHaveBeenCalledWith({
			result: "fail_open",
			reason: "",
		});
	});

	it("fails open on a tier lookup error", async () => {
		const scope = makeScope(0);
		scope.resolveTier = vi.fn().mockRejectedValue(new Error("db"));
		await expect(hold(scope, 1).promise).resolves.toBeUndefined();
		expect(redisClient.eval).not.toHaveBeenCalled();
	});

	it("fails open without a reservation when the tier lookup is slow", async () => {
		vi.useFakeTimers();
		const scope = makeScope(0);
		scope.resolveTier = vi.fn(
			async () => await new Promise<ReturnType<typeof tier>>(() => {}),
		);
		const estimate = vi.fn(async () => 1);
		const pending = runInInflightScope(
			scope,
			async () =>
				await assertSpendHold(
					{ header: vi.fn() },
					{ org, availableCreditsUsd: 20, estimate },
				),
		);
		await vi.advanceTimersByTimeAsync(300);
		await expect(pending).resolves.toBeUndefined();
		expect(estimate).not.toHaveBeenCalled();
		expect(redisClient.eval).not.toHaveBeenCalled();
	});

	it("fails open without a reservation when the estimate is slow", async () => {
		vi.useFakeTimers();
		const c = { header: vi.fn() };
		const scope = makeScope(0);
		const pending = runInInflightScope(
			scope,
			async () =>
				await assertSpendHold(c, {
					org,
					availableCreditsUsd: 20,
					estimate: async () => await new Promise<number>(() => {}),
				}),
		);
		await vi.advanceTimersByTimeAsync(300);
		await expect(pending).resolves.toBeUndefined();
		expect(redisClient.eval).not.toHaveBeenCalled();
		expect(instrumentation.gatewaySpendHoldsTotal.inc).toHaveBeenCalledWith({
			result: "fail_open",
			reason: "",
		});
	});
});

describe("assertSpendHold release", () => {
	it("deletes the hold once when the scope closes", async () => {
		const scope = makeScope(0);
		await hold(scope, 1).promise;
		const field = scope.spendHold?.field;

		releaseInflightScope(scope);
		releaseInflightScope(scope);
		await flush();

		expect(pipeline.hdel).toHaveBeenCalledTimes(1);
		expect(pipeline.hdel).toHaveBeenCalledWith(spendHoldKey(org.id), field);
		expect(scope.spendHold?.state).toBe("released");
	});

	it("releases a rejected request's (unwritten) hold harmlessly", async () => {
		vi.mocked(redisClient.eval).mockResolvedValue([0, 1, 30_000_000, 2, 0, 0]);
		const scope = makeScope(0);
		await hold(scope, 1).promise.catch(() => undefined);
		releaseInflightScope(scope);
		await flush();
		expect(pipeline.hdel).toHaveBeenCalledTimes(1);
	});

	it("reuses one hold across internal hops and never rejects the second", async () => {
		const scope = makeScope(0);
		await hold(scope, 1).promise;
		await hold(scope, 2).promise;

		expect(reserveArgs(1)[5]).toBe(reserveArgs(0)[5]);
		// The second hop tells the script the scope was admitted before.
		expect(reserveArgs(0).at(-1)).toBe("0");
		expect(reserveArgs(1).at(-1)).toBe("1");
		expect(scope.releases).toHaveLength(1);
	});

	it("deletes a hold that lands after the response closed", async () => {
		let resolveEval!: (value: unknown) => void;
		vi.mocked(redisClient.eval).mockReturnValue(
			new Promise((resolve) => {
				resolveEval = resolve;
			}) as ReturnType<typeof redisClient.eval>,
		);
		const scope = makeScope(0);
		const { promise } = hold(scope, 1);
		await flush();

		// The client disconnects while the reservation is in flight.
		releaseInflightScope(scope);
		await flush();
		expect(pipeline.hdel).not.toHaveBeenCalled();

		resolveEval([1, 0, 0, 0, 0, 1]);
		await promise;
		await flush();
		expect(pipeline.hdel).toHaveBeenCalledTimes(1);
		expect(scope.spendHold?.state).toBe("released");
	});

	it("fails open on a slow reservation and still releases it", async () => {
		vi.useFakeTimers();
		let resolveEval!: (value: unknown) => void;
		vi.mocked(redisClient.eval).mockReturnValue(
			new Promise((resolve) => {
				resolveEval = resolve;
			}) as ReturnType<typeof redisClient.eval>,
		);
		const scope = makeScope(0);
		const { promise } = hold(scope, 1);
		await vi.advanceTimersByTimeAsync(300);
		await expect(promise).resolves.toBeUndefined();

		resolveEval([1, 0, 0, 0, 0, 1]);
		await flush();
		expect(scope.spendHold?.state).toBe("held");

		releaseInflightScope(scope);
		await flush();
		expect(pipeline.hdel).toHaveBeenCalledTimes(1);
	});

	it("waits for every round trip of the scope before deleting", async () => {
		vi.useFakeTimers();
		let resolveFirst!: (value: unknown) => void;
		vi.mocked(redisClient.eval)
			.mockReturnValueOnce(
				new Promise((resolve) => {
					resolveFirst = resolve;
				}) as ReturnType<typeof redisClient.eval>,
			)
			.mockResolvedValueOnce([1, 0, 0, 0, 0, 1]);
		const scope = makeScope(0);
		const first = hold(scope, 1).promise;
		await vi.advanceTimersByTimeAsync(300);
		await first; // timed out, failed open
		await hold(scope, 2).promise; // a later hop in the same request

		releaseInflightScope(scope);
		await flush();
		expect(pipeline.hdel).not.toHaveBeenCalled();

		resolveFirst([1, 0, 0, 0, 0, 1]);
		await flush();
		expect(pipeline.hdel).toHaveBeenCalledTimes(1);
	});

	it("retries a failed delete, then leaves it to the lease", async () => {
		vi.useFakeTimers();
		pipeline.exec.mockRejectedValue(new Error("down"));
		const scope = makeScope(0);
		await hold(scope, 1).promise;

		releaseInflightScope(scope);
		await vi.advanceTimersByTimeAsync(10_000);

		expect(pipeline.hdel).toHaveBeenCalledTimes(4);
		expect(
			instrumentation.gatewaySpendHoldReleasesTotal.inc,
		).toHaveBeenCalledWith({ result: "gave_up" });
	});

	it("succeeds on a retry", async () => {
		vi.useFakeTimers();
		pipeline.exec
			.mockRejectedValueOnce(new Error("blip"))
			.mockResolvedValue([[null, 1]]);
		const scope = makeScope(0);
		await hold(scope, 1).promise;

		releaseInflightScope(scope);
		await vi.advanceTimersByTimeAsync(500);

		expect(pipeline.hdel).toHaveBeenCalledTimes(2);
		expect(
			instrumentation.gatewaySpendHoldReleasesTotal.inc,
		).toHaveBeenCalledWith({ result: "retried" });
	});
});

describe("lease renewal", () => {
	it("sends whole milliseconds for fractional lease seconds", async () => {
		vi.stubEnv("GATEWAY_SPEND_HOLD_LEASE_SECONDS", "15.1251");
		await hold(makeScope(0), 1).promise;
		expect(reserveArgs()[7]).toBe("15125");
	});

	it("drops a hold whose scope never released it after the maximum age", async () => {
		vi.useFakeTimers();
		vi.stubEnv("GATEWAY_ORG_INFLIGHT_STALE_SECONDS", "60");
		const scope = makeScope(0);
		await hold(scope, 1).promise;
		expect(scope.spendHold?.state).toBe("held");

		await vi.advanceTimersByTimeAsync(61_000);
		renewSpendHoldsForTests();
		await flush();

		expect(scope.spendHold?.state).toBe("released");
		expect(pipeline.hdel).toHaveBeenCalledTimes(1);
		expect(
			instrumentation.gatewaySpendHoldsExpiredTotal.inc,
		).toHaveBeenCalled();
	});

	it("writes nothing for a hop still pending when the hold aged out", async () => {
		vi.useFakeTimers();
		vi.stubEnv("GATEWAY_ORG_INFLIGHT_STALE_SECONDS", "60");
		const scope = makeScope(0);
		await hold(scope, 1).promise;
		await vi.advanceTimersByTimeAsync(61_000);

		await runInInflightScope(scope, async () => {
			await assertSpendHold(
				{ header: () => undefined },
				{
					org,
					availableCreditsUsd: 20,
					estimate: async () => {
						// The renewal timer ages the hold out while this hop estimates.
						renewSpendHoldsForTests();
						return 1;
					},
				},
			);
		});

		expect(scope.spendHold?.state).toBe("released");
		expect(redisClient.eval).toHaveBeenCalledTimes(1);
	});

	it("renews running holds and stops renewing released ones", async () => {
		const scope = makeScope(0);
		await hold(scope, 1).promise;

		renewSpendHoldsForTests();
		expect(pipeline.eval).toHaveBeenCalledTimes(1);
		expect(pipeline.eval.mock.calls[0].slice(2, 5)).toEqual([
			spendHoldKey(org.id),
			scope.spendHold?.field,
			"90000",
		]);

		releaseInflightScope(scope);
		await flush();
		pipeline.eval.mockClear();
		renewSpendHoldsForTests();
		expect(pipeline.eval).not.toHaveBeenCalled();
	});

	it("drops a hold Redis no longer has", async () => {
		const scope = makeScope(0);
		await hold(scope, 1).promise;

		pipeline.exec.mockResolvedValueOnce([[null, 0]]);
		renewSpendHoldsForTests();
		await flush();
		pipeline.eval.mockClear();
		renewSpendHoldsForTests();
		expect(pipeline.eval).not.toHaveBeenCalled();
	});

	it("rewrites and renews a lost hold on the request's next hop", async () => {
		const scope = makeScope(0);
		await hold(scope, 1).promise;
		pipeline.exec.mockResolvedValueOnce([[null, 0]]);
		renewSpendHoldsForTests();
		await flush();

		await hold(scope, 1).promise;
		// Admitted before, so the script cannot reject the running request.
		expect(reserveArgs(1).at(-1)).toBe("1");
		pipeline.eval.mockClear();
		renewSpendHoldsForTests();
		expect(pipeline.eval).toHaveBeenCalledTimes(1);
	});

	it("renews on a timer a third of the lease apart", async () => {
		vi.useFakeTimers();
		const scope = makeScope(0);
		await hold(scope, 1).promise;

		await vi.advanceTimersByTimeAsync(30_000);
		expect(pipeline.eval).toHaveBeenCalledTimes(1);

		releaseInflightScope(scope);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(pipeline.eval).toHaveBeenCalledTimes(1);
	});
});
