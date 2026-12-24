import { afterEach, describe, expect, it, vi } from "vitest";

import { logger } from "@llmgateway/logger";
import { DEFAULT_CONTENT_FILTER_SETTINGS } from "@llmgateway/shared";

import { getContentFilterSettings } from "./cached-queries.js";
import {
	readModerationSettings,
	resetModerationSettingsWarning,
} from "./moderation-settings.js";

import type * as CachedQueries from "./cached-queries.js";

vi.mock("./cached-queries.js", async (importOriginal) => ({
	...(await importOriginal<typeof CachedQueries>()),
	getContentFilterSettings: vi.fn(),
}));

const OFF = { spreadKeys: false, stopWhenRateLimited: false };

afterEach(() => {
	resetModerationSettingsWarning();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("readModerationSettings", () => {
	it("is off by default and for a cached value without the fields", async () => {
		const settings = vi.mocked(getContentFilterSettings);
		settings.mockResolvedValue(DEFAULT_CONTENT_FILTER_SETTINGS);
		expect(await readModerationSettings()).toEqual(OFF);

		const old: Partial<typeof DEFAULT_CONTENT_FILTER_SETTINGS> = {
			...DEFAULT_CONTENT_FILTER_SETTINGS,
		};
		delete old.spreadModerationKeys;
		delete old.stopRateLimitedModeration;
		settings.mockResolvedValue(old as typeof DEFAULT_CONTENT_FILTER_SETTINGS);
		expect(await readModerationSettings()).toEqual(OFF);
	});

	it("reads each setting on its own", async () => {
		const settings = vi.mocked(getContentFilterSettings);
		settings.mockResolvedValue({
			...DEFAULT_CONTENT_FILTER_SETTINGS,
			spreadModerationKeys: true,
		});
		expect(await readModerationSettings()).toEqual({
			...OFF,
			spreadKeys: true,
		});
		settings.mockResolvedValue({
			...DEFAULT_CONTENT_FILTER_SETTINGS,
			stopRateLimitedModeration: true,
		});
		expect(await readModerationSettings()).toEqual({
			...OFF,
			stopWhenRateLimited: true,
		});
	});

	it("is off, with one warning, when the settings cannot be read", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.mocked(getContentFilterSettings).mockRejectedValue(new Error("down"));
		expect(await readModerationSettings()).toEqual(OFF);
		expect(await readModerationSettings()).toEqual(OFF);
		expect(warn).toHaveBeenCalledOnce();
	});

	it("is off when the settings do not answer in time", async () => {
		vi.useFakeTimers();
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.mocked(getContentFilterSettings).mockReturnValue(new Promise(() => {}));
		const settled = vi.fn();
		void readModerationSettings().then(settled);
		await vi.advanceTimersByTimeAsync(100);
		expect(settled).toHaveBeenCalledExactlyOnceWith(OFF);
	});
});
