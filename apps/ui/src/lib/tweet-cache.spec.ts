import { describe, expect, test, vi } from "vitest";

import { createLoadCache } from "./tweet-cache.js";

const TTL_MS = 60_000;
const ERROR_TTL_MS = 5_000;

function setup(load: (key: string) => Promise<string | undefined>) {
	let time = 0;
	const onLoadError = vi.fn();
	const loader = vi.fn(load);
	const get = createLoadCache<string>({
		load: loader,
		ttlMs: TTL_MS,
		errorTtlMs: ERROR_TTL_MS,
		maxEntries: 2,
		onLoadError,
		now: () => time,
	});
	return {
		get,
		loader,
		onLoadError,
		advance: (ms: number) => {
			time += ms;
		},
	};
}

// Shape of react-tweet's TwitterApiError for a 403 from the syndication API.
function forbidden() {
	return Object.assign(new Error("Forbidden."), {
		status: 403,
		data: { error: "Forbidden." },
	});
}

describe("createLoadCache", () => {
	test("shares one load between concurrent and repeated reads", async () => {
		const { get, loader } = setup(async (id) => `tweet ${id}`);

		const results = await Promise.all([get("1"), get("1"), get("1")]);
		await get("1");

		expect(results.map((r) => r.value)).toEqual([
			"tweet 1",
			"tweet 1",
			"tweet 1",
		]);
		expect(loader).toHaveBeenCalledTimes(1);
	});

	test("reloads after the ttl", async () => {
		const { get, loader, advance } = setup(async (id) => `tweet ${id}`);

		await get("1");
		advance(TTL_MS);
		await get("1");

		expect(loader).toHaveBeenCalledTimes(2);
	});

	test("caches a failed load and reports it once", async () => {
		const error = forbidden();
		const { get, loader, onLoadError, advance } = setup(async () => {
			throw error;
		});

		const reads = await Promise.all(Array.from({ length: 9 }, () => get("1")));
		advance(ERROR_TTL_MS - 1);
		const later = await get("1");

		for (const result of [...reads, later]) {
			expect(result).toEqual({ value: undefined, error });
		}
		expect(loader).toHaveBeenCalledTimes(1);
		expect(onLoadError).toHaveBeenCalledTimes(1);
		expect(onLoadError).toHaveBeenCalledWith(error, "1");

		advance(1);
		await get("1");
		expect(loader).toHaveBeenCalledTimes(2);
	});

	test("keeps serving the last value when a refresh fails", async () => {
		let fail = false;
		const { get, advance } = setup(async (id) => {
			if (fail) {
				throw forbidden();
			}
			return `tweet ${id}`;
		});

		await get("1");
		fail = true;
		advance(TTL_MS);

		expect(await get("1")).toEqual({ value: "tweet 1", error: undefined });
	});

	test("caches a not-found result without an error", async () => {
		const { get, loader } = setup(async () => undefined);

		expect(await get("1")).toEqual({ value: undefined, error: undefined });
		await get("1");
		expect(loader).toHaveBeenCalledTimes(1);
	});

	test("evicts the oldest entry past maxEntries", async () => {
		const { get, loader } = setup(async (id) => `tweet ${id}`);

		await get("1");
		await get("2");
		await get("3");
		await get("2");
		await get("1");

		expect(loader.mock.calls.map(([id]) => id)).toEqual(["1", "2", "3", "1"]);
	});
});
