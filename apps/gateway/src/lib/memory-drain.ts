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
/** Requests keep arriving until load balancers notice: three failed probes. */
const MIN_NOT_READY_MS = 60_000;
/** For the billing and logging tail once the server has closed. */
const SHUTDOWN_TAIL_MS = 120_000;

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
	// An absent limit reads as 0 or as a number far beyond any machine. One that
	// the process is well past does not hold it, such as a reservation.
	const held = memoryLimit > 0 && resident <= memoryLimit * 1.1;
	return Math.max(heap, held ? resident / memoryLimit : 0) * 100;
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

function atLeastZero(
	env: NodeJS.ProcessEnv,
	name: string,
	fallback: number,
): number {
	const value = env[name];
	if (!value) {
		return fallback;
	}
	const parsed = Number(value);
	if (Number.isFinite(parsed) && parsed >= 0) {
		return parsed;
	}
	logger.warn(`${name} must be a number from 0, using ${fallback}`);
	return fallback;
}

/** Null when the feature is off, which is the default. */
export function getMemoryDrainConfig(
	env: NodeJS.ProcessEnv = process.env,
): MemoryDrainConfig | null {
	const percent = Number(env.MEMORY_DRAIN_PERCENT);
	// V8 gives up before its heap reaches the limit, so more would never happen.
	if (!(percent >= 50 && percent <= 90)) {
		if (env.MEMORY_DRAIN_PERCENT) {
			logger.warn("MEMORY_DRAIN_PERCENT must be 50 to 90, not draining");
		}
		return null;
	}
	return {
		percent,
		minOthersReady: atLeastZero(env, "MEMORY_DRAIN_MIN_OTHERS_READY", 2),
		minUptimeMs: atLeastZero(env, "MEMORY_DRAIN_MIN_UPTIME_MS", 30 * 60_000),
		maxDrainMs: Number(env.SHUTDOWN_GRACE_PERIOD_MS) || 480_000,
		group: env.MEMORY_DRAIN_GROUP?.trim() ? env.MEMORY_DRAIN_GROUP : "gateway",
	};
}

export interface MemoryDrainDependencies {
	read: () => MemoryReading;
	uptimeMs: () => number;
	isReady: () => boolean;
	/** Inference requests still running, their billing tail included. */
	running: () => number;
	/** From here on the readiness probe fails; requests are still served. */
	stopBeingReady: () => void;
	isShuttingDown: () => boolean;
	/** Closes the server within `graceMs`, then everything else, and exits. */
	shutdown: (graceMs: number) => Promise<void>;
	/** How long a shutdown lets realtime sessions go on. */
	realtimeGraceMs: number;
	/** Ends the process at once. */
	exit: () => void;
	wait: (ms: number) => Promise<void>;
	id: string;
}

/** ioredis puts a failed command into the result instead of throwing it. */
async function run(
	commands: Pick<ReturnType<typeof redisClient.pipeline>, "exec">,
): Promise<unknown[]> {
	const results = await commands.exec();
	if (!results) {
		throw new Error("Redis dropped the transaction");
	}
	return results.map(([error, value]) => {
		if (error) {
			throw error;
		}
		return value;
	});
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
			await run(
				redisClient
					.pipeline()
					.zadd(this.readyKey, Date.now(), this.deps.id)
					.zremrangebyscore(this.readyKey, 0, Date.now() - READY_TTL_MS)
					.pexpire(this.readyKey, READY_TTL_MS),
			);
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
		// Together, so that a lost answer cannot leave a lease without a count, and
		// counted under the lease, so two processes cannot count on each other.
		const [taken, ready] = await run(
			redisClient
				.multi()
				.set(this.leaseKey, this.deps.id, "PX", LEASE_MS, "NX")
				.zrangebyscore(this.readyKey, Date.now() - READY_TTL_MS, "+inf"),
		);
		if (taken !== "OK") {
			return "another process is leaving or left recently";
		}
		const others = (ready as string[]).filter(
			(id) => id !== this.deps.id,
		).length;
		if (others >= this.config.minOthersReady) {
			return null;
		}
		await redisClient.del(this.leaseKey);
		return `only ${others} others are ready`;
	}

	/**
	 * Keeps serving while not ready: the server closes only once nothing runs
	 * or the time is up, so that no request meets a closed port. Nobody else
	 * ends a process that leaves by itself, so it also ends a stuck shutdown.
	 */
	private async leave(): Promise<void> {
		this.leaving = true;
		this.deps.stopBeingReady();
		const start = Date.now();
		// Not awaited: a silent Redis must not hold up the exit.
		void this.keepLease();
		// Until the process ends, however long the rest of the shutdown takes.
		setInterval(() => void this.keepLease(), CHECK_INTERVAL_MS).unref();
		const maxDrainMs = Math.max(this.config.maxDrainMs, MIN_NOT_READY_MS);
		let waited = 0;
		do {
			await this.deps.wait(1000);
			// A normal stop took over and does the rest.
			if (this.deps.isShuttingDown()) {
				return;
			}
			waited = Date.now() - start;
		} while (
			waited < maxDrainMs &&
			(waited < MIN_NOT_READY_MS || this.deps.running() > 0)
		);
		const graceMs = Math.max(0, maxDrainMs - waited);
		const limitMs =
			Math.max(graceMs, this.deps.realtimeGraceMs) + SHUTDOWN_TAIL_MS;
		const finished = await Promise.race([
			this.deps.shutdown(graceMs).then(() => true),
			this.deps.wait(limitMs).then(() => false),
		]);
		if (!finished) {
			logger.error("Shutdown is stuck, exiting", { limitMs });
			this.deps.exit();
		}
	}

	private async keepLease(): Promise<void> {
		try {
			await run(
				redisClient
					.pipeline()
					.zrem(this.readyKey, this.deps.id)
					.set(this.leaseKey, this.deps.id, "PX", LEASE_MS),
			);
		} catch (error) {
			// Already not ready: turning back would not be safer.
			logger.warn("Could not keep the memory drain lease", {
				error: String(error),
			});
		}
	}

	/** This process stops for another reason: others must not count on it. */
	public async stop(): Promise<void> {
		try {
			await redisClient.zrem(this.readyKey, this.deps.id);
		} catch (error) {
			logger.warn("Could not withdraw from the memory drain group", {
				error: String(error),
			});
		}
	}
}

/** Starts the checks; returns a function that stops them. */
export function startMemoryDrain(
	deps: Pick<
		MemoryDrainDependencies,
		| "isReady"
		| "running"
		| "stopBeingReady"
		| "isShuttingDown"
		| "shutdown"
		| "realtimeGraceMs"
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
		exit: () => process.exit(1),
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
	return () => {
		clearInterval(timer);
		void drain.stop();
	};
}
