import { Decimal } from "decimal.js";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import {
	changeWalletHolds,
	finishWalletVideo,
	holdUnbilledCost,
	holdWalletVideo,
	settleWalletSpend,
} from "@llmgateway/actions";
import { LOG_QUEUE, redisClient } from "@llmgateway/cache";
import { gatewaySpendHoldsTotal } from "@llmgateway/instrumentation";
import { logger } from "@llmgateway/logger";
import {
	limitHitsKey,
	spendDailyKey,
	spendHoldKey,
	spendMonthlyKey,
	spendUtcDateKey,
	walletHoldKey,
} from "@llmgateway/shared";

import {
	createInflightScope,
	releaseInflightScope,
	runInInflightScope,
} from "./inflight-scope.js";
import { holdWalletCost, holdWalletCostEarly, insertLog } from "./logs.js";
import { requestLogContext } from "./request-log-context.js";
import {
	assertSpendHold,
	renewSpendHoldsForTests,
	resetSpendHoldsForTests,
	spendHoldScripts,
} from "./spend-reservation.js";

import type { HTTPException } from "hono/http-exception";

/**
 * The hold scripts against a real Redis: atomicity across clients, Redis-time
 * leases, renewal and key expiry. The mocked spec covers the TypeScript paths.
 */

type LogData = Parameters<typeof insertLog>[0];

// The wallets of these tests have no row: what a read without the longer cache
// returns, or undefined for the wallet as the request has it.
let current: { balance: string; updatedAt: Date } | undefined;
/** Runs after the wallet was read, before the request goes on. */
let afterRead: (() => Promise<void>) | undefined;
const findWalletByIdFresh = vi.hoisted(() => vi.fn());
vi.mock("./cached-queries.js", async (importOriginal) => ({
	...(await importOriginal<object>()),
	findWalletByIdFresh,
}));

const MICROS = 1_000_000;
const ORG = "org-spend-hold-redis";
const KEY = spendHoldKey(ORG);
const DAILY_KEY = spendDailyKey(ORG, Date.now());
const MONTHLY_KEY = spendMonthlyKey(ORG, Date.now());
const other = redisClient.duplicate();

async function reserve(
	client: typeof redisClient,
	field: string,
	usd: number,
	balanceUsd: number,
	leaseMs = 90_000,
	enforce = true,
	extra: {
		dailyCapUsd?: number;
		monthlyCapUsd?: number;
		admittedBefore?: boolean;
	} = {},
): Promise<number[]> {
	const micros = (value?: number) =>
		value === undefined ? "" : String(value * MICROS);
	const result = (await client.eval(
		spendHoldScripts.reserve,
		3,
		KEY,
		DAILY_KEY,
		MONTHLY_KEY,
		field,
		micros(usd),
		String(leaseMs),
		micros(balanceUsd),
		micros(extra.dailyCapUsd),
		micros(extra.monthlyCapUsd),
		enforce ? "1" : "0",
		extra.admittedBefore ? "1" : "0",
	)) as unknown[];
	return result.map(Number);
}

async function renew(field: string, leaseMs = 90_000): Promise<number> {
	return Number(
		await redisClient.eval(spendHoldScripts.renew, 1, KEY, field, leaseMs),
	);
}

const sleep = async (ms: number) =>
	await new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(async () => {
	resetSpendHoldsForTests();
	vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", "enforce");
	vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "false");
	await redisClient.del(KEY, DAILY_KEY, MONTHLY_KEY);
});

afterEach(() => {
	vi.unstubAllEnvs();
	resetSpendHoldsForTests();
});

afterAll(async () => {
	await redisClient.del(KEY, DAILY_KEY, MONTHLY_KEY);
	other.disconnect();
});

describe("spend hold scripts on Redis", () => {
	it("admits exactly what the balance covers across concurrent clients", async () => {
		const results = await Promise.all(
			Array.from(
				{ length: 20 },
				async (_, i) =>
					await reserve(i % 2 ? other : redisClient, `r${i}`, 1, 5),
			),
		);
		// The first is admitted alone; four more fit $5 next to it.
		expect(results.filter(([admitted]) => admitted === 1)).toHaveLength(5);
		expect(await redisClient.hlen(KEY)).toBe(5);
	});

	it("always admits a lone request and never rejects its own hold", async () => {
		expect((await reserve(redisClient, "a", 50, 20))[0]).toBe(1);
		expect((await reserve(redisClient, "b", 1, 20))[0]).toBe(0);
		// The running request's hop raises its hold instead of being rejected.
		expect((await reserve(redisClient, "a", 80, 20))[0]).toBe(1);
		expect((await redisClient.hget(KEY, "a"))?.split("|")[0]).toBe(
			String(80 * MICROS),
		);
	});

	it("shadow mode admits over the headroom without writing a hold", async () => {
		await reserve(redisClient, "a", 6, 10);
		expect(await reserve(redisClient, "b", 5, 10, 90_000, false)).toEqual([
			1,
			1,
			6 * MICROS,
			1,
			0,
			0,
		]);
		expect(await redisClient.hexists(KEY, "b")).toBe(0);
		// So the next request is judged as under enforce: it fits and is held.
		expect(await reserve(redisClient, "c", 4, 10, 90_000, false)).toEqual([
			1,
			0,
			6 * MICROS,
			1,
			0,
			1,
		]);
		expect(await redisClient.hexists(KEY, "c")).toBe(1);
	});

	it("reads the day's and month's spend next to the holds", async () => {
		await redisClient.set(DAILY_KEY, "7.5");
		await redisClient.set(MONTHLY_KEY, "30");
		const daily = { dailyCapUsd: 10, monthlyCapUsd: 1_000 };
		await reserve(redisClient, "a", 1, 100, 90_000, true, daily);
		// $7.50 spent + $1 held + $2 is over the $10 daily cap.
		expect(
			(await reserve(redisClient, "b", 2, 100, 90_000, true, daily)).slice(
				0,
				2,
			),
		).toEqual([0, 2]);
		expect(
			(await reserve(redisClient, "b", 1, 100, 90_000, true, daily))[0],
		).toBe(1);

		// $30 spent + $2 held + $69 is over the $100 monthly cap.
		const monthly = { dailyCapUsd: 1_000, monthlyCapUsd: 100 };
		expect(
			(await reserve(redisClient, "c", 69, 100, 90_000, true, monthly)).slice(
				0,
				2,
			),
		).toEqual([0, 3]);

		// $0.50 more fits the day exactly, until spend recorded in between
		// takes the room: the script reads the counter, not an earlier copy.
		await redisClient.incrbyfloat(DAILY_KEY, 1);
		expect(
			(await reserve(redisClient, "d", 0.5, 100, 90_000, true, daily)).slice(
				0,
				2,
			),
		).toEqual([0, 2]);
		await redisClient.incrbyfloat(DAILY_KEY, -1);
		expect(
			(await reserve(redisClient, "d", 0.5, 100, 90_000, true, daily))[0],
		).toBe(1);
	});

	it("never rejects a scope admitted before whose hold lapsed", async () => {
		await reserve(redisClient, "other", 10, 10);
		expect((await reserve(redisClient, "a", 5, 10))[0]).toBe(0);
		expect(
			await reserve(redisClient, "a", 5, 10, 90_000, true, {
				admittedBefore: true,
			}),
		).toEqual([1, 0, 10 * MICROS, 1, 0, 1]);
		expect(await redisClient.hexists(KEY, "a")).toBe(1);
	});

	it("prunes holds whose lease lapsed, without touching live ones", async () => {
		await reserve(redisClient, "live", 1, 100);
		await reserve(redisClient, "short", 1, 100, 50);
		await sleep(80);
		const [admitted, , held, others, pruned] = await reserve(
			redisClient,
			"new",
			1,
			100,
		);
		expect([admitted, held, others, pruned]).toEqual([1, MICROS, 1, 1]);
		expect(await redisClient.hexists(KEY, "short")).toBe(0);
		expect(await redisClient.hexists(KEY, "live")).toBe(1);
	});

	it("never shortens the key's expiry for other holds", async () => {
		await reserve(redisClient, "long", 1, 100, 90_000);
		await reserve(redisClient, "short", 1, 100, 50);
		expect(await redisClient.pttl(KEY)).toBeGreaterThan(170_000);
	});

	it("renews a live hold and never recreates a released one", async () => {
		const expiresAt = async () =>
			Number((await redisClient.hget(KEY, "a"))?.split("|")[1]);
		await reserve(redisClient, "a", 1, 100, 50);
		const before = await expiresAt();
		expect(await renew("a")).toBe(1);
		// The renewal rewrote the field's lease (90s), not just left it alone.
		expect((await expiresAt()) - before).toBeGreaterThan(80_000);
		expect(await redisClient.pttl(KEY)).toBeGreaterThan(170_000);
		await sleep(80);
		expect(await redisClient.hexists(KEY, "a")).toBe(1);

		await redisClient.hdel(KEY, "a");
		expect(await renew("a")).toBe(0);
		expect(await redisClient.hexists(KEY, "a")).toBe(0);
	});

	it("lets the whole key expire once every hold is gone", async () => {
		await reserve(redisClient, "a", 1, 100, 20);
		await sleep(80);
		expect(await redisClient.exists(KEY)).toBe(0);
	});
});

describe("assertSpendHold on Redis", () => {
	function scope() {
		return createInflightScope({
			organizationId: ORG,
			endpointKey: "chat_completions",
			planClass: "regular",
			isEnterprise: false,
			resolveTier: async () => ({
				tier: 0,
				rpmMultiplier: 1,
				inflightLimit: 5,
				imageInflightLimit: 1,
				videoInflightLimit: 1,
				dailyCapUsd: 25,
				monthlyCapUsd: 250,
				topUpDailyCapUsd: 100,
			}),
		});
	}

	async function hold(s: ReturnType<typeof scope>, usd: number) {
		await runInInflightScope(
			s,
			async () =>
				await assertSpendHold(
					{ header: () => undefined },
					{
						org: {
							id: ORG,
							kind: "default",
							plan: "free",
							createdAt: new Date(),
						},
						availableCreditsUsd: 3,
						estimate: async () => usd,
					},
				),
		);
	}

	it("rejects past the balance and admits again once a request ends", async () => {
		const first = scope();
		const second = scope();
		await hold(first, 2);

		const error = await hold(second, 2).catch((e: unknown) => e);
		expect((error as HTTPException).status).toBe(429);
		releaseInflightScope(second);

		releaseInflightScope(first);
		await vi.waitFor(async () => {
			expect(await redisClient.hlen(KEY)).toBe(0);
		});

		const third = scope();
		await hold(third, 2);
		expect(await redisClient.hlen(KEY)).toBe(1);
		releaseInflightScope(third);
		await vi.waitFor(async () => {
			expect(await redisClient.exists(KEY)).toBe(0);
		});
	});

	it("rejects past the daily cap headroom left by recorded spend", async () => {
		vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "true");
		// Tier 0 caps a day at $25; $24 of it is already spent. Today's key,
		// not the one computed at import, so a run across midnight still passes.
		const dailyKey = spendDailyKey(ORG, Date.now());
		await redisClient.set(dailyKey, "24");
		const first = scope();
		const second = scope();
		await hold(first, 0.6);

		const error = await hold(second, 0.6).catch((e: unknown) => e);
		expect((error as HTTPException).status).toBe(429);
		expect((error as HTTPException).message).toContain(
			"remaining daily spend limit",
		);

		releaseInflightScope(second);
		releaseInflightScope(first);
		await vi.waitFor(async () => {
			expect(await redisClient.exists(KEY)).toBe(0);
		});
		await redisClient.del(dailyKey);
	});

	it("shadow mode judges later requests as enforce would", async () => {
		vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", "shadow");
		const scopes = [scope(), scope(), scope()];
		await hold(scopes[0], 2);
		// Over the $3 balance: runs, but holds nothing.
		await hold(scopes[1], 2);
		expect(await redisClient.hlen(KEY)).toBe(1);
		// Fits next to the first, because the second took no room.
		await hold(scopes[2], 1);
		expect(await redisClient.hlen(KEY)).toBe(2);

		scopes.forEach(releaseInflightScope);
		await vi.waitFor(async () => {
			expect(await redisClient.exists(KEY)).toBe(0);
		});
	});
});

describe("assertSpendHold with an end-user wallet", () => {
	const WALLETS = ["wallet-0", "wallet-1", "wallet-2", "wallet-3", "wallet-4"];
	const WALLET = WALLETS[0];
	const WALLET_KEY = walletHoldKey(WALLET);
	const owner = { walletId: WALLET, organizationId: ORG };
	const readAt = new Date("2026-01-01T00:00:00Z");
	const keys = [KEY, DAILY_KEY, MONTHLY_KEY, ...WALLETS.map(walletHoldKey)];
	const HITS_KEY = limitHitsKey(spendUtcDateKey(Date.now()));
	const scopes: ReturnType<typeof createInflightScope>[] = [];

	beforeEach(async () => {
		vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "true");
		current = undefined;
		afterRead = undefined;
		gatewaySpendHoldsTotal.reset();
		await redisClient.del(...keys, HITS_KEY);
	});

	/** The counts since the test began, by result and reason. */
	async function counts() {
		const { values } = await gatewaySpendHoldsTotal.get();
		return Object.fromEntries(
			values.map(({ labels, value }) => [
				`${labels.result} ${labels.reason}`.trim(),
				value,
			]),
		);
	}

	afterEach(async () => {
		vi.restoreAllMocks();
		scopes.splice(0).forEach(releaseInflightScope);
		await redisClient.del(...keys);
	});

	/** One request; resolves to the refusal, or to undefined when admitted. */
	async function request(
		usd: number,
		balance: string,
		options: {
			id?: string;
			updatedAt?: Date;
			tier?: number;
			org?: { kind?: string; plan?: string };
			/** `null` runs without an in-flight scope. */
			scope?: ReturnType<typeof createInflightScope> | null;
			readError?: Error;
		} = {},
	) {
		const wallet = {
			id: options.id ?? WALLET,
			balance,
			updatedAt: options.updatedAt ?? readAt,
		};
		findWalletByIdFresh.mockImplementation(async (id: string) => {
			if (options.readError) {
				throw options.readError;
			}
			const row = { ...wallet, id, ...current };
			await afterRead?.();
			return row;
		});
		const newScope = createInflightScope({
			organizationId: ORG,
			endpointKey: "chat_completions",
			planClass: "regular",
			isEnterprise: false,
			resolveTier: async () => ({
				tier: options.tier ?? 0,
				rpmMultiplier: 1,
				inflightLimit: 5,
				imageInflightLimit: 1,
				videoInflightLimit: 1,
				dailyCapUsd: 25,
				monthlyCapUsd: 250,
				topUpDailyCapUsd: 100,
			}),
		});
		const scope = options.scope ?? newScope;
		scopes.push(scope);
		const headers: Record<string, string> = {};
		const run = async () =>
			await assertSpendHold(
				{
					header: (name: string, value?: string) => {
						if (value === undefined) {
							Reflect.deleteProperty(headers, name);
						} else {
							headers[name] = value;
						}
					},
				},
				{
					org: {
						id: ORG,
						kind: "default",
						plan: "free",
						createdAt: new Date(),
						...options.org,
					},
					wallet,
					estimate: async () => usd,
				},
			).then(
				() => undefined,
				(error: unknown) => error as HTTPException,
			);
		const refusal = await (options.scope === null
			? run()
			: runInInflightScope(scope, run));
		return { refusal, headers, scope };
	}

	async function heldUsd(key: string): Promise<number> {
		const entries = Object.entries(await redisClient.hgetall(key));
		return entries
			.filter(([field]) => field !== "balance")
			.flatMap(([, value]) => value.split(",").map((part) => part.split("|")))
			.filter(([, expiresAt]) => Number(expiresAt) > Date.now())
			.map(([micros]) => Number(micros) / MICROS)
			.reduce((sum, amount) => sum + amount, 0);
	}

	it("holds for the organization only what the wallet cannot cover", async () => {
		// The wallet covers 10 of 50, the $25 cap 25 more.
		const results = await Promise.all(
			Array.from({ length: 50 }, async () => await request(1, "10")),
		);
		const refused = results.filter(({ refusal }) => refusal);
		expect(refused).toHaveLength(15);
		for (const { refusal, headers } of refused) {
			expect(refusal?.status).toBe(429);
			expect(refusal?.message).toBe(
				"This request would exceed a spend limit. Try again later.",
			);
			expect(headers).toEqual({ "Retry-After": "5" });
		}
		expect(await heldUsd(WALLET_KEY)).toBe(35);
		expect(await heldUsd(KEY)).toBe(25);
		// A wallet that covers its request needs no room below the cap.
		await redisClient.set(DAILY_KEY, "1");
		const covered = await request(2, "2", { id: WALLETS[1] });
		expect(covered.refusal).toBeUndefined();

		scopes.splice(0).forEach(releaseInflightScope);
		await vi.waitFor(async () => {
			expect(await redisClient.exists(KEY)).toBe(0);
			for (const id of WALLETS.slice(0, 2)) {
				const key = walletHoldKey(id);
				expect(await redisClient.hkeys(key)).toEqual(["balance"]);
				expect(await redisClient.pttl(key)).toBeGreaterThan(0);
			}
		});
	});

	it("shares the cap between several empty wallets", async () => {
		const results = await Promise.all(
			Array.from(
				{ length: 50 },
				async (_, i) => await request(1, "0", { id: WALLETS[i % 5] }),
			),
		);
		expect(results.filter(({ refusal }) => !refusal)).toHaveLength(25);
		expect(await heldUsd(KEY)).toBe(25);
	});

	it("shadow mode admits requests past the cap without holding them", async () => {
		vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", "shadow");
		const results = await Promise.all(
			Array.from({ length: 50 }, async () => await request(1, "10")),
		);
		expect(results.filter(({ refusal }) => refusal)).toHaveLength(0);
		expect(await heldUsd(WALLET_KEY)).toBe(35);
		expect(await heldUsd(KEY)).toBe(25);
	});

	it("refuses only a shortfall once a cap is reached", async () => {
		await redisClient.set(DAILY_KEY, "25");

		expect((await request(2, "2")).refusal).toBeUndefined();
		expect(await redisClient.exists(KEY)).toBe(0);

		const { refusal, headers } = await request(2, "1", { id: WALLETS[1] });
		expect(refusal?.status).toBe(429);
		expect(refusal?.message).toBe(
			"This request would exceed a spend limit. Try again later.",
		);
		expect(Object.keys(headers)).toEqual(["Retry-After"]);
		expect(await redisClient.exists(HITS_KEY)).toBe(1);
		expect(await counts()).toEqual({ admitted: 2 });
	});

	describe("at a reached cap in shadow mode", () => {
		beforeEach(async () => {
			vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", "shadow");
			await redisClient.set(DAILY_KEY, "1000000");
		});

		const held = { tier: 0 };
		const ways = [
			["with a hold", held],
			["above the hold ceiling", { tier: 3 }],
			["without an in-flight scope", { scope: null }],
		] as const;

		it.each(ways)("runs and counts a shortfall once %s", async (_, options) => {
			const log = vi.spyOn(logger, "info");
			const { refusal, headers } = await request(2, "1", options);
			expect(refusal).toBeUndefined();
			expect(headers).toEqual({});
			expect(await counts()).toEqual({ "shadow_cap_reached daily": 1 });
			expect(await redisClient.exists(HITS_KEY)).toBe(0);
			expect(log.mock.calls).toEqual([
				[
					"Reached org spend cap would reject (shadow)",
					{ organizationId: ORG, mode: "shadow", limit: "daily" },
				],
			]);
			log.mockRestore();
			await request(2, "1", { ...options, id: WALLETS[1] });
			expect(await counts()).toEqual({ "shadow_cap_reached daily": 2 });
		});

		it("names the monthly cap", async () => {
			await redisClient.del(DAILY_KEY);
			await redisClient.set(MONTHLY_KEY, "250");
			expect((await request(2, "1")).refusal).toBeUndefined();
			expect(await counts()).toEqual({ "shadow_cap_reached monthly": 1 });
		});

		it.each(ways)(
			"judges the current balance before it counts %s",
			async (_, options) => {
				const admitted = options === held ? { admitted: 1 } : {};
				current = { balance: "5", updatedAt: new Date(readAt.getTime() + 1) };
				expect((await request(2, "1", options)).headers).toEqual({});
				expect(await counts()).toEqual(admitted);
				// Changed, and still too small.
				current = { balance: "1", updatedAt: new Date(readAt.getTime() + 1) };
				await request(2, "0", { ...options, id: WALLETS[1] });
				expect(await counts()).toEqual({
					...admitted,
					"shadow_cap_reached daily": 1,
				});
			},
		);

		it("counts a request that does not fit next to others once", async () => {
			await redisClient.set(DAILY_KEY, "24");
			await request(1, "0");
			await request(1, "0");
			expect(await counts()).toEqual({
				admitted: 1,
				"shadow_rejected daily": 1,
			});
			await redisClient.set(DAILY_KEY, "25");
			await request(1, "0");
			expect(await counts()).toEqual({
				admitted: 1,
				"shadow_rejected daily": 1,
				"shadow_cap_reached daily": 1,
			});
		});

		it("counts a request with several hops once", async () => {
			await redisClient.set(DAILY_KEY, "24");
			await request(1, "0");
			const { scope } = await request(1, "0");
			await redisClient.set(DAILY_KEY, "25");
			await request(1, "0", { scope });
			await request(1, "0", { scope });
			expect(await counts()).toEqual({
				admitted: 1,
				"shadow_rejected daily": 1,
			});

			gatewaySpendHoldsTotal.reset();
			await requestLogContext.run({ logged: false }, async () => {
				await request(1, "0", { scope: null });
				await request(1, "0", { scope: null });
			});
			expect(await counts()).toEqual({ "shadow_cap_reached daily": 1 });
		});
	});

	it.each([{ tier: 0 }, { tier: 3 }, { scope: null }])(
		"neither refuses nor counts a shortfall with holds off (%o)",
		async (options) => {
			vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", "off");
			await redisClient.set(DAILY_KEY, "1000000");
			const { refusal, headers } = await request(2, "1", options);
			expect(refusal).toBeUndefined();
			expect(headers).toEqual({});
			expect(await counts()).toEqual({});
			expect(await redisClient.exists(HITS_KEY, KEY, WALLET_KEY)).toBe(0);
		},
	);

	it.each(
		["enforce", "shadow", "off"].flatMap((mode) =>
			[0, 3].map((tier) => ({ mode, tier })),
		),
	)(
		"leaves a wallet that covers its request alone ($mode, tier $tier)",
		async ({ mode, tier }) => {
			vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", mode);
			await redisClient.set(DAILY_KEY, "1000000");
			await redisClient.set(MONTHLY_KEY, "1000000");
			const { refusal, headers } = await request(2, "2", { tier });
			expect(refusal).toBeUndefined();
			expect(headers).toEqual({});
			expect(await counts()).toEqual(
				mode !== "off" && tier === 0 ? { admitted: 1 } : {},
			);
			expect(await redisClient.exists(HITS_KEY, KEY)).toBe(0);
		},
	);

	it("refuses a shortfall above the hold ceiling once a cap is reached", async () => {
		await redisClient.set(DAILY_KEY, "1000000");
		await redisClient.set(MONTHLY_KEY, "1000000");
		expect((await request(2, "1", { tier: 3 })).refusal?.status).toBe(429);
		expect((await request(2, "2", { tier: 3 })).refusal).toBeUndefined();
	});

	it.each([
		["caps switched off", "false", {}],
		["another kind", "true", { kind: "devpass" }],
		["an enterprise plan", "true", { plan: "enterprise" }],
	])(
		"runs every shortfall without a hold with %s",
		async (_, capsEnabled, org) => {
			vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", capsEnabled);
			await redisClient.set(DAILY_KEY, "1000000");
			const run = vi.spyOn(redisClient, "eval");
			const get = vi.spyOn(redisClient, "mget");
			const results = await Promise.all(
				Array.from({ length: 30 }, async () => await request(1, "0", { org })),
			);
			expect(results.filter(({ refusal }) => refusal)).toHaveLength(0);
			expect(run).not.toHaveBeenCalled();
			expect(get).not.toHaveBeenCalled();
			expect(await redisClient.exists(KEY, WALLET_KEY)).toBe(0);
			run.mockRestore();
			get.mockRestore();
		},
	);

	it.each(["enforce", "shadow"])(
		"holds nothing for a wallet that was topped up with holds in mode %s",
		async (mode) => {
			vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", mode);
			current = { balance: "50", updatedAt: new Date(readAt.getTime() + 1) };
			for (let i = 0; i < 3; i++) {
				expect((await request(1, "0.5")).refusal).toBeUndefined();
			}
			expect(await redisClient.exists(KEY)).toBe(0);
			expect(await heldUsd(WALLET_KEY)).toBe(3);
		},
	);

	it.each(["enforce", "shadow"])(
		"judges a covered request by the current balance at a reached cap (%s)",
		async (mode) => {
			vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", mode);
			const enforce = mode === "enforce";
			current = { balance: "1", updatedAt: new Date(readAt.getTime() + 1) };
			// Below the cap the organization may pay what is missing.
			expect((await request(3, "5")).refusal).toBeUndefined();
			await redisClient.set(DAILY_KEY, "25");
			const { refusal } = await request(3, "5", { id: WALLETS[1] });
			expect(refusal?.status).toBe(enforce ? 429 : undefined);
			current = { balance: "3", updatedAt: new Date(readAt.getTime() + 1) };
			expect(
				(await request(3, "5", { id: WALLETS[2] })).refusal,
			).toBeUndefined();
			expect((await counts())["shadow_cap_reached daily"]).toBe(
				enforce ? undefined : 1,
			);
		},
	);

	it.each(["enforce", "shadow"])(
		"judges the current balance at a reached cap above the hold ceiling (%s)",
		async (mode) => {
			vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", mode);
			const tier = 3;
			const status = mode === "enforce" ? 429 : undefined;
			await redisClient.set(DAILY_KEY, "1000000");
			expect((await request(2, "2", { tier })).refusal).toBeUndefined();
			current = { balance: "0", updatedAt: new Date(readAt.getTime() + 1) };
			expect((await request(2, "2", { tier })).refusal?.status).toBe(status);
			current = { balance: "5", updatedAt: new Date(readAt.getTime() + 1) };
			expect((await request(2, "0.5", { tier })).refusal).toBeUndefined();
			// $4 of the $5 wait for a video.
			await holdWalletVideo(owner, current, "video-1", 4, 60_000);
			expect((await request(2, "5", { tier })).refusal?.status).toBe(status);
			expect((await request(1, "5", { tier })).refusal).toBeUndefined();
			expect(await counts()).toEqual(
				mode === "enforce" ? {} : { "shadow_cap_reached daily": 2 },
			);
		},
	);

	it("covers an exact fit without a hold at a reached cap", async () => {
		await redisClient.set(DAILY_KEY, "1000000");
		const wallet = { balance: "0.3", updatedAt: readAt };
		await holdWalletVideo(owner, wallet, "video-1", 0.1, 60_000);
		// In floats, 0.3 - 0.1 is less than 0.2.
		expect((await request(0.2, "0.3", { tier: 3 })).refusal).toBeUndefined();
		expect((await request(0.200001, "0.3", { tier: 3 })).refusal?.status).toBe(
			429,
		);
		// And 0.1 + 0.2 is more than 0.3, in the holds and in an estimate.
		await holdWalletVideo(owner, wallet, "video-2", 0.2, 60_000);
		current = { balance: "0.6", updatedAt: new Date(readAt.getTime() + 1) };
		for (const usd of [0.3, 0.1 + 0.2]) {
			expect((await request(usd, "0.6", { tier: 3 })).refusal).toBeUndefined();
		}
	});

	describe("without a hold, while the worker bills another request", () => {
		const debited = { balance: "1", updatedAt: new Date(readAt.getTime() + 1) };
		const settle = async () =>
			await settleWalletSpend(
				owner,
				{ logIds: ["log-1"] },
				new Decimal(0),
				debited,
			);
		const judge = async (mode: string, usd: number, fits: boolean) => {
			gatewaySpendHoldsTotal.reset();
			await redisClient.del(HITS_KEY);
			const { refusal } = await request(usd, "5", { tier: 3 });
			const refused = !fits && mode === "enforce";
			expect(refusal?.status).toBe(refused ? 429 : undefined);
			expect(await redisClient.exists(HITS_KEY)).toBe(refused ? 1 : 0);
			expect(await counts()).toEqual(
				!fits && mode === "shadow" ? { "shadow_cap_reached daily": 1 } : {},
			);
		};
		const slowReads = (ms: number) => {
			const read = redisClient.hgetall.bind(redisClient);
			return vi.spyOn(redisClient, "hgetall").mockImplementation((async (
				key: string,
			) => {
				await new Promise((resolve) => setTimeout(resolve, ms));
				return await read(key);
			}) as typeof redisClient.hgetall);
		};
		const cases = ["enforce", "shadow"].flatMap((mode) => [
			{ mode, usd: 1, fits: true },
			{ mode, usd: 1.01, fits: false },
		]);

		// $4 of the wallet's $5 wait for the worker.
		beforeEach(async () => {
			await redisClient.set(DAILY_KEY, "1000000");
			const wallet = { balance: "5", updatedAt: readAt };
			await changeWalletHolds(owner, { wallet });
			await holdUnbilledCost(owner, "log-1", 4);
		});

		it.each(cases)(
			"counts the cost once when billed between the two reads ($mode, $usd)",
			async ({ mode, usd, fits }) => {
				vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", mode);
				let billed = false;
				afterRead = async () => {
					if (!billed) {
						billed = true;
						await settle();
						current = debited;
					}
				};
				const read = redisClient.hgetall.bind(redisClient);
				const holds = vi
					.spyOn(redisClient, "hgetall")
					.mockImplementation((async (key: string) => {
						const before = await read(key);
						await afterRead?.();
						return before;
					}) as typeof redisClient.hgetall);
				await judge(mode, usd, fits);
				holds.mockRestore();
				expect(billed).toBe(true);
			},
		);

		it.each(cases)(
			"counts the cost once before and after its hold ends ($mode, $usd)",
			async ({ mode, usd, fits }) => {
				vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", mode);
				current = debited;
				await judge(mode, usd, fits);
				await settle();
				await judge(mode, usd, fits);
			},
		);

		it("has no more left than a refund leaves", async () => {
			current = { ...debited, balance: "0.5" };
			await judge("enforce", 0.51, false);
			// Once the refund reached the holds, nothing is left.
			await changeWalletHolds(owner, { wallet: current });
			await judge("enforce", 0.01, false);
		});

		it.each(["enforce", "shadow"])(
			"does not take a refund for the cost that is held (%s)",
			async (mode) => {
				vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", mode);
				current = { ...debited, balance: "4.5" };
				// The API writes the balance to the holds after its commit, here
				// after the two reads of a request that does not wait for it.
				let reads = 0;
				const read = redisClient.hgetall.bind(redisClient);
				const holds = vi
					.spyOn(redisClient, "hgetall")
					.mockImplementation((async (key: string) => {
						const before = await read(key);
						if (++reads === 2) {
							await changeWalletHolds(owner, { wallet: current });
						}
						return before;
					}) as typeof redisClient.hgetall);
				await judge(mode, 1, false);
				await judge(mode, 0.5, true);
				holds.mockRestore();
			},
		);

		it.each(
			["enforce", "shadow"].flatMap((mode) => [
				{ mode, readMs: 0 },
				{ mode, readMs: 150 },
				{ mode, readMs: 240 },
			]),
		)(
			"waits 250 ms at most for the holds, judged twice ($mode, reads of $readMs ms)",
			async ({ mode, readMs }) => {
				vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", mode);
				current = debited;
				const holds = slowReads(readMs);
				const start = Date.now();
				await judge(mode, 1, true);
				expect(Date.now() - start).toBeLessThan(400);
				expect(holds.mock.calls.length).toBeGreaterThan(1);
			},
		);

		it.each([
			{ about: "a slow read of the wallet", settled: true, readMs: 20 },
			{ about: "a wait in vain", settled: false, readMs: 5 },
		])("reads the holds again after $about", async ({ settled, readMs }) => {
			if (settled) {
				await settle();
			}
			current = debited;
			slowReads(readMs);
			// Another request takes the last $1 between the two judgements.
			let reads = 0;
			afterRead = async () => {
				if (++reads === 2) {
					await holdUnbilledCost(owner, "log-2", 1);
					await new Promise((resolve) => setTimeout(resolve, 300));
				}
			};
			await judge("enforce", 1, false);
		});

		it("judges by the last holds when a further read takes too long", async () => {
			// $4 of the $5 are held, and the second read has 100 ms left.
			current = { ...debited, balance: "5" };
			slowReads(150);
			await judge("enforce", 2, false);
		});
	});

	describe("when the read of the current wallet fails", () => {
		const down = new Error("The database is down");
		const ways = [
			["with a hold", 0],
			["without a hold", 3],
		] as const;

		it.each(ways)("runs and logs it in shadow mode %s", async (_, tier) => {
			vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", "shadow");
			const log = vi.spyOn(logger, "error").mockReturnValue(undefined);
			await redisClient.set(DAILY_KEY, "1000000");
			for (const [id, balance] of [
				[WALLETS[0], "1"],
				[WALLETS[1], "2"],
			]) {
				const { refusal } = await request(2, balance, {
					id,
					tier,
					readError: down,
				});
				expect(refusal).toBeUndefined();
			}
			expect(log).toHaveBeenCalledWith(expect.any(String), down);
			log.mockRestore();
			// Judged by the wallet as the request has it.
			expect(await counts()).toEqual({
				"shadow_cap_reached daily": 1,
				...(tier === 0 && { admitted: 1 }),
			});
		});

		it("runs a shortfall below the caps in shadow mode", async () => {
			vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", "shadow");
			const log = vi.spyOn(logger, "error").mockReturnValue(undefined);
			const { refusal } = await request(2, "1", { readError: down });
			log.mockRestore();
			expect(refusal).toBeUndefined();
			expect(await counts()).toEqual({ admitted: 1 });
		});

		it.each(ways)("fails with enforce %s", async (_, tier) => {
			await redisClient.set(DAILY_KEY, "1000000");
			const { refusal } = await request(2, "2", { tier, readError: down });
			expect(refusal).toBe(down);
		});
	});

	it.each([
		["the reservation and the cap check", 0, ["eval", "mget"]],
		["the cap check", 3, ["mget"]],
		["the read of the holds", 3, ["hgetall"]],
	] as const)(
		"runs when Redis does not answer %s",
		async (_, tier, commands) => {
			await redisClient.set(DAILY_KEY, "1000000");
			const spies = commands.map((command) =>
				vi
					.spyOn(redisClient, command)
					.mockImplementation((() => new Promise(() => undefined)) as never),
			);
			const { refusal } = await request(2, "2", { tier });
			spies.forEach((spy) => spy.mockRestore());
			expect(refusal).toBeUndefined();
		},
		5_000,
	);

	it("refuses a shortfall although Redis stops answering after the cap check", async () => {
		await redisClient.set(DAILY_KEY, "1000000");
		const read = redisClient.mget.bind(redisClient);
		const caps = vi
			.spyOn(redisClient, "mget")
			.mockImplementation((() => new Promise(() => undefined)) as never)
			.mockImplementationOnce(read as never);
		const { refusal } = await request(2, "1", { tier: 3 });
		caps.mockRestore();
		expect(refusal?.status).toBe(429);
	});

	it.each([
		{ about: "at a reached cap without a hold", spent: "25", tier: 3 },
		{ about: "at a reached cap with a hold", spent: "25", tier: 0 },
		{ about: "that does not fit next to others", spent: "24", tier: 0 },
	])(
		"counts a refusal once, and only when it stands, $about",
		async ({ spent, tier }) => {
			await redisClient.set(DAILY_KEY, "24");
			await request(1, "0", { id: WALLETS[2] });
			await redisClient.set(DAILY_KEY, spent);
			const hits = async () =>
				Object.values(await redisClient.hgetall(HITS_KEY));
			// Refused by the balance the request has, and by the current one.
			current = { balance: "1", updatedAt: new Date(readAt.getTime() + 1) };
			expect((await request(3, "0", { tier })).refusal?.status).toBe(429);
			expect(await hits()).toEqual(["1"]);
			// The current balance covers it.
			current = { ...current, balance: "3" };
			const covered = await request(3, "0", { tier, id: WALLETS[1] });
			expect(covered.refusal).toBeUndefined();
			expect(await hits()).toEqual(["1"]);
		},
	);

	it("refuses a shortfall without waiting for the count of refusals", async () => {
		await redisClient.set(DAILY_KEY, "1000000");
		// Only this count; ioredis itself sends other commands in pipelines.
		let counting = 0;
		const pipeline = redisClient.pipeline.bind(redisClient);
		vi.spyOn(redisClient, "pipeline").mockImplementation(() => {
			const commands = pipeline();
			const hincrby = commands.hincrby.bind(commands);
			commands.hincrby = (...args) => {
				if (args[0] === HITS_KEY) {
					counting++;
					commands.exec = async () => await new Promise(() => undefined);
				}
				return hincrby(...args);
			};
			return commands;
		});
		const { refusal } = await request(2, "1", { tier: 3 });
		expect(counting).toBe(1);
		expect(refusal?.status).toBe(429);
	});

	it.each(["before", "after"])(
		"holds a cost once when its first write fails %s it is done",
		async (moment) => {
			const { scope } = await request(5, "3");
			const row = {
				id: "log-1",
				organizationId: ORG,
				endCustomerWalletId: WALLET,
				usedMode: "credits",
				cost: 2,
			} as LogData;
			const evaluate = redisClient.eval.bind(redisClient);
			const log = vi.spyOn(logger, "error").mockReturnValue(undefined);
			const run = vi.spyOn(redisClient, "eval").mockImplementationOnce((async (
				...args: Parameters<typeof evaluate>
			) => {
				if (moment === "after") {
					await evaluate(...args);
				}
				throw new Error("Connection lost");
			}) as never);
			await runInInflightScope(scope, async () => {
				await holdWalletCostEarly(row, "log-1");
				expect(await redisClient.hexists(WALLET_KEY, "log:log-1")).toBe(
					moment === "after" ? 1 : 0,
				);
				await insertLog(row);
				await holdWalletCost(row, "log-1");
			});
			// The confirmed write is the last one.
			expect(
				run.mock.calls.filter((args) => String(args).includes("log:log-1")),
			).toHaveLength(2);
			run.mockRestore();
			log.mockRestore();
			await redisClient.ltrim(LOG_QUEUE, 1, -1);
			expect(await redisClient.hget(WALLET_KEY, "log:log-1")).toMatch(
				/^2000000\|/,
			);
			// The estimate of $5 holds the cost and what may still follow.
			expect(await heldUsd(WALLET_KEY)).toBe(5);
			expect(await heldUsd(KEY)).toBe(2);
		},
	);

	it("leaves the estimate of a running video in the wallet", async () => {
		await holdWalletVideo(
			owner,
			{ balance: "4", updatedAt: readAt },
			"video-1",
			3.2,
			60_000,
		);
		// $4 less the video leaves $0.80.
		for (let i = 0; i < 4; i++) {
			await request(0.96, "4");
		}
		expect(await heldUsd(KEY)).toBeCloseTo(3.04, 6);

		await settleWalletSpend(
			owner,
			{ logIds: ["log-1"], videoIds: ["video-1"] },
			new Decimal(0),
			{ balance: "0.8", updatedAt: new Date(readAt.getTime() + 1) },
		);
		expect(await redisClient.hkeys(WALLET_KEY)).not.toContain("video:video-1");
		expect((await request(0.96, "4")).refusal).toBeUndefined();
		expect(await heldUsd(KEY)).toBeCloseTo(4, 6);
	});

	it("keeps one hold per request and raises it on a later hop", async () => {
		const { scope } = await request(1, "3");
		const hop = async (balance: string, updatedAt: Date) =>
			await runInInflightScope(
				scope,
				async () =>
					await assertSpendHold(
						{ header: () => undefined },
						{
							org: { id: ORG, kind: "default", createdAt: new Date() },
							wallet: { id: WALLET, balance, updatedAt },
							estimate: async () => 5,
						},
					),
			);
		await hop("3", readAt);
		expect(await redisClient.hlen(WALLET_KEY)).toBe(2);
		expect(await heldUsd(WALLET_KEY)).toBe(5);
		expect(await heldUsd(KEY)).toBe(2);
		// Topped up in between: the wallet covers it all again.
		await hop("5", new Date(readAt.getTime() + 1));
		expect(await heldUsd(WALLET_KEY)).toBe(5);
		expect(await redisClient.exists(KEY)).toBe(0);
	});

	it("takes any balance once the stored one is old", async () => {
		await redisClient.hset(WALLET_KEY, { balance: "0|1|1", gone: "1|1" });
		const result = (await redisClient.eval(
			spendHoldScripts.reserve,
			4,
			...[KEY, DAILY_KEY, MONTHLY_KEY, WALLET_KEY],
			...["a", "1", "90000", "", "", "", "1", "0", "5", "0"],
		)) as unknown[];
		// Pruned (the hold, not the balance), written, not covered.
		expect(result.slice(4).map(Number)).toEqual([1, 1, 0]);
		expect((await redisClient.hkeys(WALLET_KEY)).sort()).toEqual([
			"a",
			"balance",
		]);
		expect(await redisClient.hget(WALLET_KEY, "balance")).toMatch(/^5\|.*\|0$/);
	});

	it("uses the balance once for several logs", async () => {
		// Two logs of $2 cost more than estimated, and more than the wallet has.
		const { scope } = await request(1, "3");
		for (const id of ["log-1", "log-2"]) {
			await runInInflightScope(
				scope,
				async () =>
					await insertLog({
						id,
						organizationId: ORG,
						endCustomerWalletId: WALLET,
						usedMode: "credits",
						cost: 2,
					} as LogData),
			);
		}
		await redisClient.ltrim(LOG_QUEUE, 2, -1);
		const micros = async (key: string, id: string) =>
			Number((await redisClient.hget(key, `log:${id}`))?.split("|")[0]);
		expect(await micros(WALLET_KEY, "log-1")).toBe(2 * MICROS);
		expect(await micros(WALLET_KEY, "log-2")).toBe(2 * MICROS);
		expect(await heldUsd(KEY)).toBe(1);
	});

	it("counts a finished log and its running request once", async () => {
		const { scope } = await request(5, "3");
		const write = async (id: string, cost: number) =>
			await runInInflightScope(scope, async () => {
				const row = {
					id,
					organizationId: ORG,
					endCustomerWalletId: WALLET,
					usedMode: "credits",
					cost,
				} as LogData;
				await holdWalletCost(row, id);
				// The row itself follows later.
				await insertLog(row);
			});
		await write("log-1", 4);
		await redisClient.ltrim(LOG_QUEUE, 1, -1);
		expect(await heldUsd(WALLET_KEY)).toBe(5);
		expect(await heldUsd(KEY)).toBe(2);
		expect(await redisClient.hlen(WALLET_KEY)).toBe(3);
		renewSpendHoldsForTests();
		// More than estimated.
		await write("log-2", 3);
		await redisClient.ltrim(LOG_QUEUE, 1, -1);
		expect(await heldUsd(WALLET_KEY)).toBe(7);
		expect(await heldUsd(KEY)).toBe(4);

		releaseInflightScope(scope);
		await vi.waitFor(async () => {
			expect((await redisClient.hkeys(WALLET_KEY)).sort()).toEqual([
				"balance",
				"log:log-1",
				"log:log-2",
			]);
		});
		expect(await heldUsd(WALLET_KEY)).toBe(7);
		expect(await heldUsd(KEY)).toBe(4);
	});

	it("holds the cost of a finished video in place of its estimate", async () => {
		const wallet = { balance: "4", updatedAt: readAt };
		await holdWalletVideo(owner, wallet, "video-1", 4, 60_000);
		const read = async () =>
			await redisClient.hget(WALLET_KEY, "video:video-1");
		const [, expiresAt] = String(await read()).split("|");
		await finishWalletVideo(owner, "video-1", 2.5);
		expect(await read()).toBe(`2500000|${expiresAt}`);
		// Nothing comes back once it is billed.
		await finishWalletVideo(owner, "video-2", 2.5);
		expect(await heldUsd(WALLET_KEY)).toBe(2.5);
		await finishWalletVideo(owner, "video-1", 0);
		expect(await redisClient.hkeys(WALLET_KEY)).toEqual(["balance"]);
	});

	it("renews both holds, and both expire when nobody does", async () => {
		await request(2, "1");
		const holds = async (key: string) => {
			const { balance: _, ...fields } = await redisClient.hgetall(key);
			return Object.values(fields);
		};
		const read = async () => [
			...(await holds(KEY)),
			...(await holds(WALLET_KEY)),
		];
		const before = await read();
		await sleep(5);
		renewSpendHoldsForTests();
		await vi.waitFor(async () => {
			const after = await read();
			expect(after).toHaveLength(2);
			expect(after.some((value) => before.includes(value))).toBe(false);
		});
		for (const key of [KEY, WALLET_KEY]) {
			const [value] = await holds(key);
			const left = Number(value.split("|")[1]) - Date.now();
			expect(left).toBeGreaterThan(80_000);
			expect(left).toBeLessThanOrEqual(90_000);
			expect(await redisClient.pttl(key)).toBeLessThanOrEqual(180_000);
		}
	});

	it("keeps a finished request's cost until the worker has billed it", async () => {
		await changeWalletHolds(owner, {
			wallet: { balance: "3", updatedAt: readAt },
		});
		await holdUnbilledCost(owner, "log-1", 4);
		// $3 was in the wallet, so nothing is left for the next request.
		await request(2, "3");
		expect(await heldUsd(KEY)).toBe(3);
		const held = await redisClient.hget(WALLET_KEY, "log:log-1");
		// The next request's hold ends before the log's.
		const covered = (await redisClient.hget(KEY, WALLET_KEY))?.split(",");
		expect(covered).toHaveLength(2);
		for (const value of [held, covered?.[1]]) {
			const left = Number(value?.split("|")[1]) - Date.now();
			expect(left).toBeGreaterThan(590_000);
			expect(left).toBeLessThanOrEqual(600_000);
		}

		const updatedAt = new Date(readAt.getTime() + 1000);
		await settleWalletSpend(owner, { logIds: ["log-1"] }, new Decimal(1), {
			balance: "0",
			updatedAt,
		});
		expect(await heldUsd(WALLET_KEY)).toBe(2);
		expect(await heldUsd(KEY)).toBe(2);
		expect(Number(await redisClient.get(DAILY_KEY))).toBe(1);
		expect(Number(await redisClient.get(MONTHLY_KEY))).toBe(1);
		// The debited balance replaces a cached one, a later top-up replaces it.
		await request(1, "3");
		expect(await heldUsd(KEY)).toBe(3);
		await request(1, "10", { updatedAt: new Date(updatedAt.getTime() + 1) });
		expect(await redisClient.exists(KEY)).toBe(0);
	});

	describe("the part of the organization", () => {
		type Scope = ReturnType<typeof createInflightScope>;
		const ownerOf = (walletId: string) => ({ walletId, organizationId: ORG });
		/** Ends a request, with the log of its cost if it has one. */
		const finish = async (scope: Scope, id: string, log?: string, cost = 0) => {
			await runInInflightScope(
				scope,
				async () =>
					await holdWalletCost(
						{
							organizationId: ORG,
							endCustomerWalletId: id,
							usedMode: "credits",
							cost,
						} as LogData,
						log ?? "",
					),
			);
			releaseInflightScope(scope);
			const { field } = scope.spendHold!;
			await vi.waitFor(
				async () =>
					expect(await redisClient.hexists(walletHoldKey(id), field)).toBe(0),
				{ interval: 1 },
			);
		};
		const spent = async () => Number(await redisClient.get(DAILY_KEY));

		it.each([
			["2 wallets, a video each", 2, 20, true],
			["4 wallets, a video each", 4, 20, true],
			["4 wallets, a long request each", 4, 24, false],
			["1 wallet, a video", 1, 24, true],
		])(
			"stays below the cap with requests in turn: %s",
			async (_, count, start, withVideo) => {
				await redisClient.set(DAILY_KEY, String(start));
				const wallets = WALLETS.slice(0, count).map((id) => ({
					id,
					usd: 4,
					updatedAt: readAt,
					long: undefined as Scope | undefined,
				}));
				const bill = async (
					wallet: (typeof wallets)[number],
					cost: number,
					billed: { logIds: string[]; videoIds?: string[] },
				) => {
					const paid = Math.min(cost, wallet.usd);
					wallet.usd -= paid;
					wallet.updatedAt = new Date(wallet.updatedAt.getTime() + 1);
					await settleWalletSpend(
						ownerOf(wallet.id),
						billed,
						new Decimal(cost).minus(paid),
						{ balance: String(wallet.usd), updatedAt: wallet.updatedAt },
					);
				};
				for (const wallet of wallets) {
					if (withVideo) {
						const row = { balance: "4", updatedAt: readAt };
						await holdWalletVideo(
							ownerOf(wallet.id),
							row,
							wallet.id,
							3.2,
							60_000,
						);
					} else {
						const { scope, refusal } = await request(3.2, "4", wallet);
						expect(refusal).toBeUndefined();
						wallet.long = scope;
					}
				}
				for (let n = 0, refused = 0; refused < count; n++) {
					refused = 0;
					for (const wallet of wallets) {
						const { scope, refusal } = await request(
							0.96,
							String(wallet.usd),
							wallet,
						);
						if (refusal) {
							refused++;
							continue;
						}
						const id = `log-${n}-${wallet.id}`;
						await finish(scope, wallet.id, id, 0.96);
						await bill(wallet, 0.96, { logIds: [id] });
					}
				}
				for (const wallet of wallets) {
					if (wallet.long) {
						await finish(wallet.long, wallet.id, "long", 3.2);
					}
					await bill(wallet, 3.2, {
						logIds: ["long"],
						videoIds: [wallet.id],
					});
				}
				expect(await spent()).toBeGreaterThan(24);
				expect(await spent()).toBeLessThanOrEqual(25);
				expect(await redisClient.exists(KEY)).toBe(0);
			},
		);

		it("follows a top-up, a refund and a video that costs nothing", async () => {
			const change = async (balance: string, ms: number) =>
				await changeWalletHolds(owner, {
					wallet: { balance, updatedAt: new Date(readAt.getTime() + ms) },
				});
			await change("4", 0);
			await holdWalletVideo(
				owner,
				{ balance: "4", updatedAt: readAt },
				"video-1",
				3.2,
				60_000,
			);
			const { scope } = await request(2, "4");
			expect(await heldUsd(KEY)).toBeCloseTo(1.2, 6);
			await change("5", 1);
			expect(await heldUsd(KEY)).toBeCloseTo(0.2, 6);
			await change("1", 2);
			expect(await heldUsd(KEY)).toBeCloseTo(4.2, 6);
			// Without a cost.
			await finish(scope, WALLET);
			expect(await heldUsd(KEY)).toBeCloseTo(2.2, 6);
			await finishWalletVideo(owner, "video-1", 0);
			expect(await redisClient.exists(KEY)).toBe(0);
		});

		it("ends with the hold of a video that nobody bills", async () => {
			const wallet = { balance: "1", updatedAt: readAt };
			await holdWalletVideo(owner, wallet, "video-1", 3, 60_000);
			await holdWalletVideo(owner, wallet, "video-2", 2, 100);
			// What ends first is what the balance does not cover first.
			const end = async (id: string) =>
				(await redisClient.hget(WALLET_KEY, `video:${id}`))?.split("|")[1];
			expect(await redisClient.hgetall(KEY)).toEqual({
				[WALLET_KEY]: [
					`${2 * MICROS}|${await end("video-2")}`,
					`${2 * MICROS}|${await end("video-1")}`,
				].join(),
			});
			await sleep(120);
			// Another wallet's request finds only what is still owed.
			await redisClient.set(DAILY_KEY, "20");
			const { refusal } = await request(3, "0", { id: WALLETS[1] });
			expect(refusal).toBeUndefined();
			expect(await heldUsd(KEY)).toBe(5);
		});

		it.each([1, 2, 3, 4])(
			"is what the wallets cannot cover, in any order (%s)",
			async (seed) => {
				let state = seed;
				const random = (limit: number) => {
					state = (state * 48_271) % 2_147_483_647;
					return state % limit;
				};
				const pick = <T>(list: T[]) => list[random(list.length)];
				interface Row {
					balance: string;
					updatedAt: Date;
				}
				// The model, in cents.
				const cap = 2_500;
				let counter = 0;
				let overrun = 0;
				let version = readAt.getTime();
				const wallets = WALLETS.map((id) => ({
					id,
					cents: 500,
					row: { balance: "5", updatedAt: readAt } as Row,
					cached: { balance: "5", updatedAt: readAt } as Row,
					chats: new Map<Scope, number>(),
					logs: new Map<string, number>(),
					videos: new Map<string, { cents: number; done: boolean }>(),
				}));
				type Wallet = (typeof wallets)[number];
				const sum = (list: Iterable<number>) =>
					[...list].reduce((total, cents) => total + cents, 0);
				const held = ({ chats, logs, videos }: Wallet) =>
					sum(chats.values()) +
					sum(logs.values()) +
					sum([...videos.values()].map(({ cents }) => cents));
				const owed = (wallet: Wallet) =>
					Math.max(0, held(wallet) - wallet.cents);
				const setBalance = (wallet: Wallet, cents: number) => {
					wallet.cents = cents;
					wallet.cached = wallet.row;
					wallet.row = {
						balance: String(cents / 100),
						updatedAt: new Date(++version),
					};
				};
				const refusals = { yes: 0, no: 0 };

				const actions: Record<
					string,
					(wallet: Wallet, id: string) => Promise<void>
				> = {
					start: async (wallet) => {
						const cents = 20 + random(300);
						const others = sum(wallets.map(owed));
						const part =
							Math.max(0, held(wallet) + cents - wallet.cents) - owed(wallet);
						// The first one is only judged by what is spent already.
						const alone = others === 0 && counter < cap;
						const fits = alone || counter + others + part <= cap;
						current = wallet.row;
						const { balance, updatedAt } = pick([wallet.row, wallet.cached]);
						const { scope, refusal } = await request(cents / 100, balance, {
							id: wallet.id,
							updatedAt,
						});
						expect(refusal?.status).toBe(part === 0 || fits ? undefined : 429);
						if (refusal) {
							refusals.yes++;
							return;
						}
						refusals.no++;
						overrun = Math.max(overrun, counter + others + part - cap);
						wallet.chats.set(scope, cents);
					},
					finish: async (wallet, id) => {
						const [scope, cents] = pick([...wallet.chats]) ?? [];
						if (!scope || cents === undefined) {
							return;
						}
						// Some end without a cost.
						const cost = pick([0, cents, random(cents) + 1]);
						await finish(scope, wallet.id, id, cost / 100);
						wallet.chats.delete(scope);
						if (cost > 0) {
							wallet.logs.set(id, cost);
						}
					},
					video: async (wallet, id) => {
						// Only what the wallet covers is accepted.
						const left = wallet.cents - held(wallet);
						if (left > 0) {
							const cents = 1 + random(left);
							wallet.videos.set(id, { cents, done: false });
							await holdWalletVideo(
								ownerOf(wallet.id),
								wallet.row,
								id,
								cents / 100,
								60_000,
							);
						}
					},
					videoEnds: async (wallet) => {
						const [id, video] =
							pick([...wallet.videos].filter(([, { done }]) => !done)) ?? [];
						if (!id || !video) {
							return;
						}
						const cost = pick([0, video.cents, random(video.cents) + 1]);
						await finishWalletVideo(ownerOf(wallet.id), id, cost / 100);
						if (cost > 0) {
							wallet.videos.set(id, { cents: cost, done: true });
						} else {
							wallet.videos.delete(id);
						}
					},
					bill: async (wallet) => {
						const logIds = [...wallet.logs.keys()].filter(() => random(3) > 0);
						const videoIds = [...wallet.videos]
							.filter(([, { done }]) => done)
							.map(([id]) => id);
						const cost =
							sum(logIds.map((id) => wallet.logs.get(id) ?? 0)) +
							sum(videoIds.map((id) => wallet.videos.get(id)?.cents ?? 0));
						if (cost === 0) {
							return;
						}
						const paid = Math.min(cost, wallet.cents);
						setBalance(wallet, wallet.cents - paid);
						counter += cost - paid;
						await settleWalletSpend(
							ownerOf(wallet.id),
							{ logIds, videoIds },
							new Decimal(cost - paid).div(100),
							wallet.row,
						);
						logIds.forEach((id) => wallet.logs.delete(id));
						videoIds.forEach((id) => wallet.videos.delete(id));
					},
					balance: async (wallet) => {
						const taken = random(wallet.cents + 1);
						setBalance(
							wallet,
							random(3) === 0 ? wallet.cents - taken : wallet.cents + 100,
						);
						await changeWalletHolds(ownerOf(wallet.id), { wallet: wallet.row });
						overrun = Math.max(overrun, counter + sum(wallets.map(owed)) - cap);
					},
				};
				const check = async () => {
					expect(Math.round((await heldUsd(KEY)) * 100)).toBe(
						sum(wallets.map(owed)),
					);
					for (const wallet of wallets) {
						const key = walletHoldKey(wallet.id);
						expect(Math.round((await heldUsd(key)) * 100)).toBe(held(wallet));
					}
					expect(Math.round((await spent()) * 100)).toBe(counter);
				};
				const names = Object.keys(actions);
				for (let step = 0; step < 400; step++) {
					const name = pick([...names, "start", "start", "finish", "bill"]);
					await actions[name](pick(wallets), `id-${step}`);
					await check();
				}
				expect(refusals.yes).toBeGreaterThan(10);
				expect(refusals.no).toBeGreaterThan(10);

				for (const wallet of wallets) {
					while (held(wallet) > 0) {
						for (const name of ["finish", "videoEnds", "bill"]) {
							await actions[name](wallet, `end-${random(1_000_000)}`);
							await check();
						}
					}
				}
				expect(counter).toBeLessThanOrEqual(cap + Math.max(0, overrun));
				expect(await redisClient.exists(KEY)).toBe(0);
			},
			30_000,
		);
	});
});
