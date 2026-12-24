// Runs one case on one gateway and records everything it did.
import { connect, exchange } from "./client.mjs";
import { headerValue } from "./normalise.mjs";
import { sleep } from "./stack.mjs";
import { isBackgroundKey } from "./state.mjs";

const QUIET_MS = 120;
const SETTLE_LIMIT_MS = 5000;
const LOG_QUEUE = "log_queue_production";

/** Waits until the gateway stopped talking to Redis and, when it called the provider, logged it. */
async function settle(stores, upstream) {
	const deadline = Date.now() + SETTLE_LIMIT_MS;
	while (Date.now() < deadline) {
		const owesRow = upstream.requests.length > 0;
		if (
			Date.now() - stores.lastAt >= QUIET_MS &&
			(!owesRow || stores.hasPushedTo(LOG_QUEUE))
		) {
			return;
		}
		await sleep(15);
	}
}

/**
 * `side`: { name, host, port, pids, claims }. `pids` are the processes whose Redis traffic belongs to
 * this side (the Blood gateway and its TypeScript fallback); empty means everything counts.
 * `filled` is the earlier run whose cache entries this one finds.
 */
export async function observe({ side, testCase, filled, stores, upstream }) {
	upstream.dropConnections();
	upstream.begin(testCase.upstream);
	if (testCase.refuseUpstream) {
		await upstream.refuse();
	}
	await testCase.before?.(stores.main);
	await sleep(10);
	const socket = await connect(side);
	await stores.begin();
	const startedAt = Date.now();
	const result = await exchange({
		socket,
		steps: testCase.steps,
		methods: testCase.methods,
		timeoutMs: testCase.timeoutMs,
	});
	await settle(stores, upstream);
	const endedAt = Date.now();
	const roundTrips = await stores.roundTrips();
	const commands = (await stores.takeCommands()).filter(
		({ pid, args }) =>
			(side.pids.length === 0 || !pid || side.pids.includes(pid)) &&
			!isBackgroundKey(args[1] ?? ""),
	);
	const earlierClaims = new Map(side.claims);
	for (const { args, at, pid } of commands) {
		if (
			args[0].toLowerCase() === "set" &&
			args[1].startsWith("swr:v2:throttle:")
		) {
			side.claims.set(`${pid} ${args[1]}`, at);
		}
	}
	const rows = (await stores.main.lrange(LOG_QUEUE, 0, -1)).reverse();
	const state = await stores.read();
	if (testCase.refuseUpstream) {
		await upstream.start();
	}
	return {
		side: side.name,
		startedAt,
		endedAt,
		filled,
		exchange: result,
		path: headerValue(result.responses.at(-1)?.headers ?? [], "x-gateway-path"),
		upstream: upstream.take(),
		commands,
		roundTrips,
		rows,
		state,
		earlierClaims,
		strict: testCase.strict ?? false,
		callerIds: testCase.callerIds ?? [],
		expectHeld: testCase.leavesHeld ?? false,
	};
}
