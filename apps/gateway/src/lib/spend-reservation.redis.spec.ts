import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { redisClient } from "@llmgateway/cache";
import { spendDailyKey, spendMonthlyKey } from "@llmgateway/shared";

import {
	createInflightScope,
	releaseInflightScope,
	runInInflightScope,
} from "./inflight-scope.js";
import {
	assertSpendHold,
	resetSpendHoldsForTests,
	spendHoldKey,
	spendHoldScripts,
} from "./spend-reservation.js";

import type { HTTPException } from "hono/http-exception";

/**
 * The hold scripts against a real Redis: atomicity across clients, Redis-time
 * leases, renewal and key expiry. The mocked spec covers the TypeScript paths.
 */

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
