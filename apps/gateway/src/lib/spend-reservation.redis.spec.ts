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
	holdUnbilledCost,
	holdWalletVideo,
	settleWalletSpend,
} from "@llmgateway/actions";
import { LOG_QUEUE, redisClient } from "@llmgateway/cache";
import {
	spendDailyKey,
	spendHoldKey,
	spendMonthlyKey,
	walletHoldKey,
} from "@llmgateway/shared";

import {
	createInflightScope,
	releaseInflightScope,
	runInInflightScope,
} from "./inflight-scope.js";
import { insertLog } from "./logs.js";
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
	const scopes: ReturnType<typeof createInflightScope>[] = [];

	beforeEach(async () => {
		vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "true");
		current = undefined;
		await redisClient.del(...keys);
	});

	afterEach(async () => {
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
		} = {},
	) {
		const wallet = {
			id: options.id ?? WALLET,
			balance,
			updatedAt: options.updatedAt ?? readAt,
		};
		findWalletByIdFresh.mockImplementation(async (id: string) => ({
			...wallet,
			id,
			...current,
		}));
		const scope = createInflightScope({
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
		scopes.push(scope);
		const headers: Record<string, string> = {};
		const refusal = await runInInflightScope(
			scope,
			async () =>
				await assertSpendHold(
					{
						header: (name: string, value?: string) => {
							headers[name] = value ?? "";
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
				),
		);
		return { refusal, headers, scope };
	}

	async function heldUsd(key: string): Promise<number> {
		const entries = Object.entries(await redisClient.hgetall(key));
		return entries
			.filter(([field]) => field !== "balance")
			.map(([, value]) => Number(value.split("|")[0]) / MICROS)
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
			const holds = [KEY, ...WALLETS.map(walletHoldKey)];
			expect(await redisClient.exists(...holds)).toBe(0);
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

	it.each(["enforce", "shadow", "off"])(
		"refuses only a shortfall once a cap is reached with holds in mode %s",
		async (mode) => {
			vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", mode);
			await redisClient.set(DAILY_KEY, "25");

			expect((await request(2, "2")).refusal).toBeUndefined();
			expect(await redisClient.exists(KEY)).toBe(0);

			const { refusal, headers } = await request(2, "1", { id: WALLETS[1] });
			expect(refusal?.status).toBe(429);
			expect(refusal?.message).not.toMatch(/\d|organi[sz]ation/i);
			expect(Object.keys(headers)).toEqual(["Retry-After"]);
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

	it.each([
		["switched off", "off", 0],
		["above the hold ceiling", "enforce", 3],
	])(
		"judges the current balance at a reached cap with holds %s",
		async (_, mode, tier) => {
			vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", mode);
			await redisClient.set(DAILY_KEY, "1000000");
			expect((await request(2, "2", { tier })).refusal).toBeUndefined();
			current = { balance: "0", updatedAt: new Date(readAt.getTime() + 1) };
			expect((await request(2, "2", { tier })).refusal?.status).toBe(429);
			current = { balance: "5", updatedAt: new Date(readAt.getTime() + 1) };
			expect((await request(2, "0.5", { tier })).refusal).toBeUndefined();
			// $4 of the $5 wait for a video.
			await holdWalletVideo(WALLET, "video-1", 4, 60_000);
			expect((await request(2, "5", { tier })).refusal?.status).toBe(429);
			expect((await request(1, "5", { tier })).refusal).toBeUndefined();
		},
	);

	it("leaves the estimate of a running video in the wallet", async () => {
		await holdWalletVideo(WALLET, "video-1", 3.2, 60_000);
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
		expect(await redisClient.hlen(WALLET_KEY)).toBe(1);
		expect(await heldUsd(WALLET_KEY)).toBe(5);
		expect(await heldUsd(KEY)).toBe(2);
		// Topped up in between: the wallet covers it all again.
		await hop("5", new Date(readAt.getTime() + 1));
		expect(await heldUsd(WALLET_KEY)).toBe(5);
		expect(await redisClient.exists(KEY)).toBe(0);
	});

	it("does not count an expired balance as an expired hold", async () => {
		await redisClient.hset(WALLET_KEY, { balance: "0|1|1", gone: "1|1" });
		const result = (await redisClient.eval(
			spendHoldScripts.reserve,
			4,
			...[KEY, DAILY_KEY, MONTHLY_KEY, WALLET_KEY],
			...["a", "1", "90000", "", "", "", "1", "0", "5", "0"],
		)) as unknown[];
		// Pruned, written, not covered, left in the wallet.
		expect(result.slice(4).map(Number)).toEqual([1, 1, 0, 5]);
		expect(await redisClient.hkeys(WALLET_KEY)).toEqual(["a"]);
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
		expect(await redisClient.hexists(KEY, "log:log-1")).toBe(0);
		expect(await micros(KEY, "log-2")).toBe(MICROS);
	});

	it("renews both holds, and both expire when nobody does", async () => {
		await request(2, "1");
		const read = async () => [
			...(await redisClient.hvals(KEY)),
			...(await redisClient.hvals(WALLET_KEY)),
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
			const [value] = await redisClient.hvals(key);
			const left = Number(value.split("|")[1]) - Date.now();
			expect(left).toBeGreaterThan(80_000);
			expect(left).toBeLessThanOrEqual(90_000);
			expect(await redisClient.pttl(key)).toBeLessThanOrEqual(180_000);
		}
	});

	it("keeps a finished request's cost until the worker has billed it", async () => {
		await holdUnbilledCost(owner, "log-1", 4, 1);
		// $3 was in the wallet, so nothing is left for the next request.
		await request(2, "3");
		expect(await heldUsd(KEY)).toBe(3);
		for (const key of [KEY, WALLET_KEY]) {
			const value = await redisClient.hget(key, "log:log-1");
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
		expect(await heldUsd(KEY)).toBe(3);
	});
});
