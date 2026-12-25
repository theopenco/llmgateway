// Runs one case on one gateway and records everything it did.
import { connect, exchange } from "./client.mjs";
import { accessToken } from "./formats.mjs";
import { headerValue } from "./normalise.mjs";
import { sleep } from "./stack.mjs";
import { isBackgroundKey } from "./state.mjs";

const QUIET_MS = 120;
const SETTLE_LIMIT_MS = 5000;
const LOG_QUEUE = "log_queue_production";

/** Waits until the gateway stopped talking to Redis and, when it called the provider, logged it. */
async function settle(stores, upstream, { logsNothing, settleMs = 0 }) {
	await sleep(settleMs);
	const deadline = Date.now() + SETTLE_LIMIT_MS;
	while (Date.now() < deadline) {
		const owesRow = !logsNothing && upstream.requests.length > 0;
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
 * `filled` is the earlier run whose cache entries this one finds. `hasToken` is kept on the side: a
 * process that exchanged its service account for an access token uses it for the next hour.
 */
export async function observe(run) {
	try {
		return await record(run);
	} finally {
		await run.testCase.after?.(run.stores.main, run.database);
	}
}

async function record({ side, testCase, filled, stores, upstream, database }) {
	upstream.dropConnections();
	upstream.begin(testCase.upstream, testCase.token ?? accessToken);
	if (testCase.refuseUpstream) {
		await upstream.refuse();
	}
	await testCase.before?.(stores.main, database, upstream.ports[0]);
	await sleep(10);
	const socket = await connect(side);
	await stores.begin();
	const startedAt = Date.now();
	const reopened = testCase.refuseUpstream?.forMs
		? sleep(testCase.refuseUpstream.forMs).then(() => upstream.start())
		: undefined;
	const result = await exchange({
		socket,
		steps: testCase.steps,
		methods: testCase.methods,
		timeoutMs: testCase.timeoutMs,
	});
	await settle(stores, upstream, testCase);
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
		await (reopened ?? upstream.start());
	}
	const changed = await testCase.inspect?.(database);
	const { requests, tokens } = upstream.take();
	const hadToken = side.hasToken;
	// `blood`, or `deferred; <why Blood left it to TypeScript>`.
	const [servedBy, why] =
		headerValue(
			result.responses.at(-1)?.headers ?? [],
			"x-gateway-path",
		)?.split("; ") ?? [];
	side.hasToken ||= tokens.length > 0;
	return {
		side: side.name,
		startedAt,
		endedAt,
		filled,
		exchange: result,
		path: servedBy,
		why,
		upstream: requests,
		tokens,
		hadToken,
		commands,
		roundTrips,
		rows,
		changed,
		state,
		earlierClaims,
		strict: testCase.strict ?? false,
		callerIds: testCase.callerIds ?? [],
		providerPorts: upstream.ports,
		expectHeld: testCase.leavesHeld ?? false,
	};
}
