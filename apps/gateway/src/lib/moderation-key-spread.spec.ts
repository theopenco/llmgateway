import { afterEach, describe, expect, it } from "vitest";

import {
	getRateLimitedModerationKeyIds,
	markModerationKeyRateLimited,
	resetModerationKeySpread,
} from "./moderation-key-spread.js";

const DAY_MS = 24 * 60 * 60 * 1000;

afterEach(() => {
	resetModerationKeySpread();
});

describe("rate-limited moderation keys", () => {
	it("are held until their retry-after ends", () => {
		markModerationKeyRateLimited("a", 5_000, 1_000);
		markModerationKeyRateLimited("none", undefined, 1_000);
		markModerationKeyRateLimited("zero", 0, 1_000);
		expect([...getRateLimitedModerationKeyIds(5_999)]).toEqual(["a"]);
		expect([...getRateLimitedModerationKeyIds(6_000)]).toEqual([]);
	});

	it("keep the longest of several retry-afters", () => {
		markModerationKeyRateLimited("a", 60_000, 0);
		markModerationKeyRateLimited("a", 1_000, 500);
		expect(getRateLimitedModerationKeyIds(59_999).size).toBe(1);
		expect(getRateLimitedModerationKeyIds(60_000).size).toBe(0);
	});

	it("are never held for more than a day", () => {
		markModerationKeyRateLimited("a", 1e15, 0);
		expect(getRateLimitedModerationKeyIds(DAY_MS - 1).size).toBe(1);
		expect(getRateLimitedModerationKeyIds(DAY_MS).size).toBe(0);
	});
});
