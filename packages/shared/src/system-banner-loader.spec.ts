import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createSystemBannerLoader } from "./system-banner-loader.js";

import type { SystemBanner } from "./system-banner.js";

describe("createSystemBannerLoader", () => {
	const banner = (message: string): SystemBanner => ({
		message,
		severity: "info",
		linkUrl: null,
		linkLabel: null,
	});
	const after = <T>(ms: number, value: T) =>
		new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test("returns the banner of a backend that answers within the budget", async () => {
		const load = createSystemBannerLoader(
			async () => await after(100, banner("up")),
		);
		const result = load();
		await vi.advanceTimersByTimeAsync(100);
		expect(await result).toEqual(banner("up"));
	});

	test("stops waiting at the budget but lets the slow request finish for the next render", async () => {
		const request = vi.fn(async () => await after(2500, banner("incident")));
		const load = createSystemBannerLoader(request, { renderBudgetMs: 1500 });

		const first = load();
		await vi.advanceTimersByTimeAsync(1500);
		expect(await first).toBeNull();

		// A render that starts while the request is still running shares it.
		const second = load();
		await vi.advanceTimersByTimeAsync(1000);
		expect(await second).toEqual(banner("incident"));
		expect(request).toHaveBeenCalledTimes(1);
	});

	test("shows the last banner when a later request is too slow", async () => {
		let delay = 0;
		const load = createSystemBannerLoader(
			async () => await after(delay, banner("first")),
			{ renderBudgetMs: 1500 },
		);
		const warm = load();
		await vi.advanceTimersByTimeAsync(0);
		expect(await warm).toEqual(banner("first"));

		delay = 60_000;
		const slow = load();
		await vi.advanceTimersByTimeAsync(1500);
		expect(await slow).toEqual(banner("first"));
	});

	test("keeps the last banner when the backend gives no answer or fails", async () => {
		const answers: (() => Promise<SystemBanner | null | undefined>)[] = [
			async () => banner("first"),
			async () => undefined,
			async () => {
				throw new Error("connection reset");
			},
			async () => null,
		];
		const onError = vi.fn();
		const load = createSystemBannerLoader(
			async () => await answers.shift()!(),
			{
				onError,
			},
		);

		expect(await load()).toEqual(banner("first"));
		expect(await load()).toEqual(banner("first"));
		expect(await load()).toEqual(banner("first"));
		expect(onError).toHaveBeenCalledTimes(1);
		// An answer of "no banner" clears it.
		expect(await load()).toBeNull();
	});

	test("starts one request for renders that overlap, and a new one afterwards", async () => {
		const request = vi.fn(async () => await after(200, banner("up")));
		const load = createSystemBannerLoader(request);

		const overlapping = [load(), load(), load()];
		await vi.advanceTimersByTimeAsync(200);
		expect(await Promise.all(overlapping)).toEqual([
			banner("up"),
			banner("up"),
			banner("up"),
		]);
		expect(request).toHaveBeenCalledTimes(1);

		const later = load();
		await vi.advanceTimersByTimeAsync(200);
		await later;
		expect(request).toHaveBeenCalledTimes(2);
	});
});
