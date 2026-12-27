import { hostname } from "node:os";
import { getHeapStatistics } from "node:v8";

import { redisClient } from "@llmgateway/cache";
import { logger, toError } from "@llmgateway/logger";

/**
 * Lets a process that is nearly out of memory leave in an orderly way: it
 * stops being ready, finishes what it is doing and exits, so that its
 * replacement starts empty. Off unless `MEMORY_DRAIN_PERCENT` is set.
 *
 * Leaving costs capacity, so in doubt it stays. It leaves only when every
 * reading in a window is over the bar, it has run for a while (a process that
 * fills up right away would only restart in a loop), enough others are ready,
 * and it holds the one lease that lets a process leave. Without Redis nobody
 * leaves.
 */

const CHECK_INTERVAL_MS = 15_000;
/** Readings in a row that must be over the bar. */
const READINGS = 4;
/** A process counts as ready this long after it last said so. */
const READY_TTL_MS = 3 * CHECK_INTERVAL_MS;
/** Kept through the drain and this long after it, for the replacement. */
const LEASE_MS = 5 * 60_000;
/** Requests keep arriving until load balancers notice. */
const MIN_NOT_READY_MS = 30_000;

export interface MemoryReading {
	heapUsed: number;
	heapLimit: number;
	resident: number;
	/** 0 when the process has no memory limit. */
	memoryLimit: number;
}

export function readMemory(): MemoryReading {
	const heap = getHeapStatistics();
	return {
		heapUsed: heap.used_heap_size,
		heapLimit: heap.heap_size_limit,
		resident: process.memoryUsage.rss(),
		memoryLimit: process.constrainedMemory(),
	};
}

/**
 * Fuller of heap and container memory, in percent. Null for a reading that
 * cannot be right.
 */
export function memoryPercent(reading: MemoryReading): number | null {
	const { heapUsed, heapLimit, resident, memoryLimit } = reading;
	const valid =
		[heapUsed, heapLimit, resident].every(
			(value) => Number.isFinite(value) && value > 0,
		) &&
		heapUsed <= heapLimit * 1.5 &&
		Number.isFinite(memoryLimit) &&
		memoryLimit >= 0;
	if (!valid) {
		return null;
	}
	const heap = heapUsed / heapLimit;
	// An absent limit reads as 0 or as a number far beyond any machine.
	const container = memoryLimit > 0 ? resident / memoryLimit : 0;
	return Math.max(heap, container) * 100;
}

export interface MemoryDrainConfig {
	percent: number;
	/** Other processes that must be ready before this one leaves. */
	minOthersReady: number;
	minUptimeMs: number;
	/** Longest wait for running requests while not ready. */
	maxDrainMs: number;
	/** Processes that can replace each other share a group. */
	group: string;
}

function positive(value: string | undefined, fallback: number): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Null when the feature is off, which is the default. */
export function getMemoryDrainConfig(
	env: NodeJS.ProcessEnv = process.env,
): MemoryDrainConfig | null {
	const percent = Number(env.MEMORY_DRAIN_PERCENT);
	if (!(percent >= 50 && percent <= 99)) {
		if (env.MEMORY_DRAIN_PERCENT) {
			logger.warn("MEMORY_DRAIN_PERCENT must be 50 to 99, not draining");
		}
		return null;
	}
	return {
		percent,
		minOthersReady: positive(env.MEMORY_DRAIN_MIN_OTHERS_READY, 2),
		minUptimeMs: positive(env.MEMORY_DRAIN_MIN_UPTIME_MS, 30 * 60_000),
		maxDrainMs: positive(env.SHUTDOWN_GRACE_PERIOD_MS, 480_000),
		group: env.MEMORY_DRAIN_GROUP ?? "gateway",
	};
}

export interface MemoryDrainDependencies {
	read: () => MemoryReading;
	uptimeMs: () => number;
	isReady: () => boolean;
	/** Requests and streams still running, their billing tail included. */
	running: () => number;
	/** From here on the readiness probe fails; requests are still served. */
	stopBeingReady: () => void;
	isShuttingDown: () => boolean;
	shutdown: () => Promise<void>;
	wait: (ms: number) => Promise<void>;
	id: string;
}

export class MemoryDrain {
	private over = 0;
	private leaving = false;
	private readonly readyKey: string;
	private readonly leaseKey: string;

	public constructor(
		private readonly config: MemoryDrainConfig,
		private readonly deps: MemoryDrainDependencies,
	) {
		this.readyKey = `memory_drain:${config.group}:ready`;
		this.leaseKey = `memory_drain:${config.group}:lease`;
	}

	/** One round: say that this process is ready, read, and leave if it must. */
	public async check(): Promise<void> {
		if (this.leaving || this.deps.isShuttingDown()) {
			return;
		}
		if (this.deps.isReady()) {
			await redisClient
				.pipeline()
				.zadd(this.readyKey, Date.now(), this.deps.id)
				.zremrangebyscore(this.readyKey, 0, Date.now() - READY_TTL_MS)
				.pexpire(this.readyKey, READY_TTL_MS)
				.exec();
		}
		const percent = memoryPercent(this.deps.read());
		this.over =
			percent !== null && percent >= this.config.percent ? this.over + 1 : 0;
		if (this.over < READINGS) {
			return;
		}
		const refusal = await this.takeLease();
		if (refusal) {
			logger.warn("Memory is nearly full, not leaving", { percent, refusal });
			return;
		}
		logger.warn("Memory is nearly full, leaving", { percent });
		await this.leave();
	}

	/** Says why this process has to stay, or null once it holds the lease. */
	private async takeLease(): Promise<string | null> {
		if (this.deps.uptimeMs() < this.config.minUptimeMs) {
			return "started too recently";
		}
		const taken = await redisClient.set(
			this.leaseKey,
			this.deps.id,
			"PX",
			LEASE_MS,
			"NX",
		);
		if (taken !== "OK") {
			return "another process is leaving or left recently";
		}
		// Counted under the lease, so two processes cannot count on each other.
		const ready = await redisClient.zrangebyscore(
			this.readyKey,
			Date.now() - READY_TTL_MS,
			"+inf",
		);
		const others = ready.filter((id) => id !== this.deps.id).length;
		if (others >= this.config.minOthersReady) {
			return null;
		}
		await redisClient.del(this.leaseKey);
		return `only ${others} others are ready`;
	}

	/**
	 * Keeps serving while not ready: the server closes only once nothing runs
	 * or the time is up, so that no request meets a closed port.
	 */
	private async leave(): Promise<void> {
		this.leaving = true;
		this.deps.stopBeingReady();
		await this.keepLease();
		// Until the process ends, however long the rest of the shutdown takes.
		setInterval(() => void this.keepLease(), CHECK_INTERVAL_MS).unref();
		const start = Date.now();
		for (;;) {
			await this.deps.wait(1000);
			// A normal stop took over and does the rest.
			if (this.deps.isShuttingDown()) {
				return;
			}
			const waited = Date.now() - start;
			const idle = waited >= MIN_NOT_READY_MS && this.deps.running() === 0;
			if (idle || waited >= this.config.maxDrainMs) {
				await this.deps.shutdown();
				return;
			}
		}
	}

	private async keepLease(): Promise<void> {
		try {
			await redisClient
				.pipeline()
				.zrem(this.readyKey, this.deps.id)
				.set(this.leaseKey, this.deps.id, "PX", LEASE_MS)
				.exec();
		} catch (error) {
			// Already not ready: turning back would not be safer.
			logger.warn("Could not keep the memory drain lease", {
				error: String(error),
			});
		}
	}
}

/** Starts the checks; returns a function that stops them. */
export function startMemoryDrain(
	deps: Pick<
		MemoryDrainDependencies,
		"isReady" | "running" | "stopBeingReady" | "isShuttingDown" | "shutdown"
	>,
): () => void {
	const config = getMemoryDrainConfig();
	if (!config) {
		return () => {};
	}
	const drain = new MemoryDrain(config, {
		...deps,
		read: readMemory,
		uptimeMs: () => process.uptime() * 1000,
		wait: async (ms) => await new Promise((resolve) => setTimeout(resolve, ms)),
		id: `${hostname()}:${process.pid}`,
	});
	logger.info("Leaving when memory is nearly full", { ...config });
	let checking = false;
	const timer = setInterval(() => {
		if (checking) {
			return;
		}
		checking = true;
		drain
			.check()
			.catch((error: unknown) => {
				logger.error("Memory drain check failed", toError(error));
			})
			.finally(() => {
				checking = false;
			});
	}, CHECK_INTERVAL_MS);
	timer.unref();
	return () => clearInterval(timer);
}
