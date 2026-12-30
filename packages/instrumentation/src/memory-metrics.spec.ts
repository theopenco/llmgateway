import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { afterEach, describe, expect, it, vi } from "vitest";

import { registerMemoryMetrics } from "./memory-metrics.js";
import { getMetrics } from "./metrics.js";

async function scrape(): Promise<Map<string, number>> {
	const text = await getMetrics();
	return new Map(
		text
			.split("\n")
			.filter((line) => line && !line.startsWith("#"))
			.map((line) => {
				const [name, value] = line.split(" ");
				return [
					name
						.replace(/service="[^"]+",?|,service="[^"]+"/, "")
						.replace("{}", ""),
					Number(value),
				];
			}),
	);
}

describe("registerMemoryMetrics", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("exports the memory of the moment of the scrape", async () => {
		registerMemoryMetrics();
		// Idempotent: a second registration must not throw on duplicate names.
		registerMemoryMetrics();

		const before = await scrape();
		const buffer = Buffer.alloc(32 * 1024 * 1024, 1);
		const after = await scrape();

		for (const name of [
			"process_resident_memory_bytes",
			"nodejs_heap_size_total_bytes",
			"nodejs_heap_size_used_bytes",
			"nodejs_heap_size_limit_bytes",
			'nodejs_heap_space_size_total_bytes{space="large_object"}',
			'nodejs_heap_space_size_used_bytes{space="old"}',
		]) {
			expect(after.get(name), name).toBeGreaterThan(0);
		}
		for (const name of [
			"nodejs_external_memory_bytes",
			"nodejs_array_buffers_bytes",
		]) {
			expect(after.get(name)! - before.get(name)!, name).toBeGreaterThan(
				buffer.length / 2,
			);
		}
	});

	it("keeps the rest of the scrape when the process memory cannot be read", async () => {
		registerMemoryMetrics();
		await scrape();
		vi.spyOn(process, "memoryUsage").mockImplementation(() => {
			throw new Error("EMFILE");
		});

		const failed = await scrape();

		expect(failed.has("process_resident_memory_bytes")).toBe(false);
		expect(failed.has("nodejs_heap_size_used_bytes")).toBe(false);
		expect(failed.get("nodejs_heap_size_limit_bytes")).toBeGreaterThan(0);
	});

	it("counts every collection and what is left after a major one", async () => {
		registerMemoryMetrics();
		setFlagsFromString("--expose-gc");
		const gc = runInNewContext("gc") as () => void;
		const count = 'nodejs_gc_duration_seconds_count{kind="major"}';
		const before = (await scrape()).get(count)!;

		// In one turn of the event loop, so they reach the observer together.
		gc();
		gc();
		gc();

		await vi.waitFor(async () => {
			const metrics = await scrape();
			expect(metrics.get(count)! - before).toBeGreaterThanOrEqual(3);
			expect(
				metrics.get("nodejs_heap_size_used_after_major_gc_bytes"),
			).toBeGreaterThan(0);
		});
	});
});
