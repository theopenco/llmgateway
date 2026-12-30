import {
	constants,
	PerformanceObserver,
	type PerformanceNodeEntry,
} from "node:perf_hooks";
import { getHeapSpaceStatistics, getHeapStatistics } from "node:v8";

import { Gauge, Histogram } from "prom-client";

import { logger, toError } from "@llmgateway/logger";

import { metricsRegistry } from "./metrics.js";

const GC_KINDS = new Map<number, string>([
	[constants.NODE_PERFORMANCE_GC_MAJOR, "major"],
	[constants.NODE_PERFORMANCE_GC_MINOR, "minor"],
	[constants.NODE_PERFORMANCE_GC_INCREMENTAL, "incremental"],
	[constants.NODE_PERFORMANCE_GC_WEAKCB, "weakcb"],
]);

let registered = false;

/**
 * Exports what this process holds in memory, read at scrape time, and every
 * garbage collection. Names match prom-client's default metrics where it has
 * one. Those are not used themselves: they come only as a whole set, which
 * samples the event loop on a timer and counts one collection per batch.
 */
export function registerMemoryMetrics(): void {
	if (registered) {
		return;
	}
	registered = true;
	registerMemoryGauges();
	registerGcMetrics();
}

function memoryGauge(name: string, help: string): Gauge {
	return new Gauge({ name, help, registers: [metricsRegistry] });
}

function registerMemoryGauges(): void {
	const rss = new Gauge({
		name: "process_resident_memory_bytes",
		help: "Resident memory size in bytes",
		registers: [metricsRegistry],
		// Reads for all gauges below, so that they describe the same moment.
		collect: readMemory,
	});
	const heapTotal = memoryGauge(
		"nodejs_heap_size_total_bytes",
		"V8 heap reserved from the system in bytes",
	);
	const heapUsed = memoryGauge(
		"nodejs_heap_size_used_bytes",
		"V8 heap in use in bytes, garbage not collected yet included",
	);
	const heapLimit = memoryGauge(
		"nodejs_heap_size_limit_bytes",
		"Size the V8 heap may grow to in bytes",
	);
	const external = memoryGauge(
		"nodejs_external_memory_bytes",
		"Memory outside the V8 heap that heap objects own, array buffers included; V8 subtracts a freed buffer only at its next collection",
	);
	const arrayBuffers = memoryGauge(
		"nodejs_array_buffers_bytes",
		"Memory of array buffers and Node.js buffers in bytes",
	);
	const spaceTotal = new Gauge({
		name: "nodejs_heap_space_size_total_bytes",
		help: "Size of each V8 heap space in bytes",
		labelNames: ["space"] as const,
		registers: [metricsRegistry],
	});
	const spaceUsed = new Gauge({
		name: "nodejs_heap_space_size_used_bytes",
		help: "Memory in use in each V8 heap space in bytes",
		labelNames: ["space"] as const,
		registers: [metricsRegistry],
	});

	function readMemory(): void {
		heapLimit.set(getHeapStatistics().heap_size_limit);
		for (const space of getHeapSpaceStatistics()) {
			const label = { space: space.space_name.replace(/_space$/, "") };
			spaceTotal.set(label, space.space_size);
			spaceUsed.set(label, space.space_used_size);
		}
		try {
			const usage = process.memoryUsage();
			rss.set(usage.rss);
			heapTotal.set(usage.heapTotal);
			heapUsed.set(usage.heapUsed);
			external.set(usage.external);
			arrayBuffers.set(usage.arrayBuffers);
		} catch (error) {
			// Reads /proc, so it fails when the process is out of file descriptors.
			// Leave a gap rather than old values, and keep the rest of the scrape.
			logger.warn("Failed to read process memory", toError(error));
			for (const gauge of [rss, heapTotal, heapUsed, external, arrayBuffers]) {
				gauge.remove();
			}
		}
	}
}

function registerGcMetrics(): void {
	const duration = new Histogram({
		name: "nodejs_gc_duration_seconds",
		help: "Garbage collection duration by kind (major, minor, incremental, weakcb)",
		labelNames: ["kind"] as const,
		buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
		registers: [metricsRegistry],
	});
	// From the start, so that `increase()` sees the first collection.
	for (const kind of GC_KINDS.values()) {
		duration.zero({ kind });
	}
	const heapAfterMajor = memoryGauge(
		"nodejs_heap_size_used_after_major_gc_bytes",
		"V8 heap in use just after the last major garbage collection",
	);
	// Absent until the first one: a 0 would read as an empty heap.
	heapAfterMajor.remove();

	new PerformanceObserver((list) => {
		let major = false;
		for (const entry of list.getEntries() as PerformanceNodeEntry[]) {
			const { kind } = entry.detail as { kind: number };
			major ||= kind === constants.NODE_PERFORMANCE_GC_MAJOR;
			duration.observe(
				{ kind: GC_KINDS.get(kind) ?? "other" },
				entry.duration / 1000,
			);
		}
		if (major) {
			heapAfterMajor.set(getHeapStatistics().used_heap_size);
		}
	}).observe({ entryTypes: ["gc"] });
}
