import { afterEach, describe, expect, it, vi } from "vitest";

import { logger } from "@llmgateway/logger";
import { DEFAULT_CONTENT_FILTER_SETTINGS } from "@llmgateway/shared";

import { getContentFilterSettings } from "./cached-queries.js";
import {
	getRateLimitedModerationKeyIds,
	isModerationKeySpreadEnabled,
	markModerationKeyRateLimited,
	resetModerationKeySpread,
} from "./moderation-key-spread.js";

import type * as CachedQueries from "./cached-queries.js";

vi.mock("./cached-queries.js", async (importOriginal) => ({
	...(await importOriginal<typeof CachedQueries>()),
	getContentFilterSettings: vi.fn(),
}));

const DAY_MS = 24 * 60 * 60 * 1000;

afterEach(() => {
	resetModerationKeySpread();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("isModerationKeySpreadEnabled", () => {
	it("is off by default and for a cached value without the field", async () => {
		const settings = vi.mocked(getContentFilterSettings);
		settings.mockResolvedValue(DEFAULT_CONTENT_FILTER_SETTINGS);
		expect(await isModerationKeySpreadEnabled()).toBe(false);

		const old: Partial<typeof DEFAULT_CONTENT_FILTER_SETTINGS> = {
			...DEFAULT_CONTENT_FILTER_SETTINGS,
		};
		delete old.spreadModerationKeys;
		settings.mockResolvedValue(old as typeof DEFAULT_CONTENT_FILTER_SETTINGS);
		expect(await isModerationKeySpreadEnabled()).toBe(false);
	});

	it("is off, with a warning, when the setting cannot be read", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.mocked(getContentFilterSettings).mockRejectedValue(new Error("down"));
		expect(await isModerationKeySpreadEnabled()).toBe(false);
		expect(await isModerationKeySpreadEnabled()).toBe(false);
		expect(warn).toHaveBeenCalledOnce();
	});

	it("is off when the setting does not answer in time", async () => {
		vi.useFakeTimers();
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.mocked(getContentFilterSettings).mockReturnValue(new Promise(() => {}));
		const settled = vi.fn();
		void isModerationKeySpreadEnabled().then(settled);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(settled).toHaveBeenCalledExactlyOnceWith(false);
	});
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
