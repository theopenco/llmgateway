// The two Redis servers a gateway uses: caches, limits and the log queue in one, stored responses
// (response caching, the Responses API) in the other. Reads, saves and restores their contents.
import { Monitor } from "./monitor.mjs";
import { unpacked } from "./packed.mjs";
import { connectRedis } from "./stack.mjs";

/** Keys that belong to one request rather than to a cache; a warm run starts without them. */
const PER_REQUEST = [
	/^rate_limit:/,
	/^spend_/,
	/^org_activity:/,
	/^log_queue_/,
	/limit_hits/,
	/^reasoning_credential:/,
];

/** Written on a timer by every gateway process, not by a request. */
export const isBackgroundKey = (key) =>
	key.startsWith("provider-env-inventory:") ||
	// Whether anybody is held back at all: Blood looks once in a while, and only TypeScript with every request.
	key.endsWith("system-setting:sign_in_protection");

const READERS = {
	string: async (redis, key) => {
		const bytes = await redis.getBuffer(key);
		return bytes && unpacked(bytes).toString("utf8");
	},
	set: async (redis, key) => (await redis.smembers(key)).sort(),
	hash: async (redis, key) => Object.entries(await redis.hgetall(key)).sort(),
	list: (redis, key) => redis.lrange(key, 0, -1),
	zset: (redis, key) => redis.zrange(key, 0, -1, "WITHSCORES"),
};

async function keysOf(redis) {
	const keys = new Set();
	let cursor = "0";
	do {
		const [next, page] = await redis.scan(cursor, "COUNT", 1000);
		cursor = next;
		page.forEach((key) => keys.add(key));
	} while (cursor !== "0");
	return [...keys].sort();
}

class Store {
	constructor(name, port) {
		this.name = name;
		this.port = port;
	}

	async open() {
		this.redis = connectRedis(this.port);
		await this.redis.ping();
		this.monitor = new Monitor(this.port);
		await this.monitor.start();
		this.monitor.ignore(this.redis.stream.localPort);
	}

	/** Every key with its type, value and remaining life in seconds (-1: never expires). */
	async read() {
		const keys = await keysOf(this.redis);
		const entries = await Promise.all(
			keys.map(async (key) => {
				const [type, pttl] = await Promise.all([
					this.redis.type(key),
					this.redis.pttl(key),
				]);
				const value = READERS[type]
					? await READERS[type](this.redis, key)
					: null;
				return [key, { type, value, ttl: pttl < 0 ? pttl : pttl / 1000 }];
			}),
		);
		return entries.filter(([, { type }]) => type !== "none");
	}

	async dump() {
		const keys = await keysOf(this.redis);
		const entries = await Promise.all(
			keys.map(async (key) => {
				const [payload, pttl] = await Promise.all([
					this.redis.dumpBuffer(key),
					this.redis.pttl(key),
				]);
				return { key, payload, pttl };
			}),
		);
		return entries.filter(({ payload }) => payload !== null);
	}

	/** Replaces the whole contents with the caches of a dump, without the per-request keys. */
	async restore(entries) {
		await this.redis.flushall();
		await Promise.all(
			entries
				.filter(({ key }) => !PER_REQUEST.some((pattern) => pattern.test(key)))
				.map(({ key, payload, pttl }) =>
					this.redis.restore(key, Math.max(pttl, 0), payload, "REPLACE"),
				),
		);
	}

	async readsProcessed() {
		const text = await this.redis.info("stats");
		return Number(/total_reads_processed:(\d+)/.exec(text)[1]);
	}
}

export class Stores {
	constructor(mainPort, storagePort) {
		this.list = [
			new Store("main", mainPort),
			new Store("storage", storagePort),
		];
	}

	/** The connection the harness itself uses for the main Redis. */
	get main() {
		return this.list[0].redis;
	}

	/** The same for the storage Redis. */
	get storage() {
		return this.list[1].redis;
	}

	each(action) {
		return Promise.all(this.list.map(action));
	}

	async open() {
		await this.each((store) => store.open());
	}

	async flush() {
		await this.each((store) => store.redis.flushall());
	}

	async dump() {
		return await this.each((store) => store.dump());
	}

	async restore(dumps) {
		await this.each((store, index) => store.restore(dumps[index]));
	}

	/** Contents of both servers; keys of the storage Redis are prefixed with "storage ". */
	async read() {
		const [main, storage] = await this.each((store) => store.read());
		return new Map([
			...main,
			...storage.map(([key, entry]) => [`storage ${key}`, entry]),
		]);
	}

	/** Starts a measured window: forgets earlier commands and counts network reads from here. */
	async begin() {
		this.list.forEach(({ monitor }) => monitor.take());
		this.readsBefore = await this.each((store) => store.readsProcessed());
		this.list.forEach(({ monitor }) => (monitor.lastAt = Date.now()));
	}

	get lastAt() {
		return Math.max(...this.list.map(({ monitor }) => monitor.lastAt));
	}

	/** Reads of the sockets since `begin`: how often the gateway came to Redis, batches count once. */
	async roundTrips() {
		const after = await this.each((store) => store.readsProcessed());
		return after.reduce(
			(sum, reads, index) => sum + reads - this.readsBefore[index] - 1,
			0,
		);
	}

	/** For when the gateways are started again. */
	forgetOwners() {
		this.list.forEach(({ monitor }) => monitor.forgetOwners());
	}

	/** Commands since `begin`, each with its store's name and the process that sent it. */
	async takeCommands() {
		await this.each((store) => store.monitor.resolveOwners());
		return this.list.flatMap(({ name, monitor }) =>
			monitor.take().map((command) => ({
				...command,
				store: name,
				pid: monitor.owners.get(command.client),
			})),
		);
	}

	hasPushedTo(queue) {
		return this.list[0].monitor.commands.some(
			({ args }) => args[0].toLowerCase() === "lpush" && args[1] === queue,
		);
	}

	close() {
		for (const { redis, monitor } of this.list) {
			monitor?.stop();
			redis?.disconnect();
		}
	}
}
