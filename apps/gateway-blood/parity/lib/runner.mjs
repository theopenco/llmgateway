// Runs one case on one gateway and records everything it did.
import { connect, exchange } from "./client.mjs";
import { accessToken } from "./formats.mjs";
import { sleep } from "./stack.mjs";
import { isBackgroundKey } from "./state.mjs";

const QUIET_MS = 120;
const SETTLE_LIMIT_MS = 5000;
/**
 * `NODE_ENV` of the gateways. No test can have a licence, which only counts in production, so those with
 * the features of enterprises run outside of it.
 */
export const stageOf = (environment) =>
	({
		licensed: "staging",
		mix_licensed: "staging",
		eu: "development",
		europe: "development",
		"scanned-europe": "development",
	})[environment] ?? "production";
export const logQueueOf = (environment) => `log_queue_${stageOf(environment)}`;

/** Waits until the gateway stopped talking to Redis and, when it called the provider, logged it. */
async function settle(stores, upstream, { env, logsNothing, settleMs = 0 }) {
	await sleep(settleMs);
	const deadline = Date.now() + SETTLE_LIMIT_MS;
	while (Date.now() < deadline) {
		const owesRow = !logsNothing && upstream.requests.length > 0;
		if (
			Date.now() - stores.lastAt >= QUIET_MS &&
			(!owesRow || stores.hasPushedTo(logQueueOf(env)))
		) {
			return;
		}
		await sleep(15);
	}
}

/**
 * `side`: { name, host, port, pids, claims }. `pids` are the processes whose Redis traffic belongs to
 * this side; empty means everything counts.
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
	await testCase.before?.(
		stores.main,
		database,
		upstream.ports[0],
		stores.storage,
	);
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
		open: () => connect(side),
		asked: () => upstream.requests.length,
	});
	await settle(stores, upstream, testCase);
	const endedAt = Date.now();
	const roundTrips = await stores.roundTrips();
	const commands = (await stores.takeCommands()).filter(
		({ pid, args }) =>
			(side.pids.length === 0 || !pid || side.pids.includes(pid)) &&
			// Whether Redis is still there, which both ask every few seconds.
			args[0].toLowerCase() !== "ping" &&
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
	const queued = (
		await stores.main.lrange(logQueueOf(testCase.env), 0, -1)
	).reverse();
	// Nobody waits for the row of the classifier of `smart`, so it may be the second.
	const isClassifier = (row) => row.includes('"usedProvider":"typesafe"');
	const rows = [
		...queued.filter(isClassifier),
		...queued.filter((row) => !isClassifier(row)),
	];
	const state = await stores.read();
	if (testCase.refuseUpstream) {
		await (reopened ?? upstream.start());
	}
	const changed = await testCase.inspect?.(database);
	const { requests, tokens } = upstream.take();
	const hadToken = side.hasToken;
	side.hasToken ||= tokens.length > 0;
	return {
		side: side.name,
		startedAt,
		endedAt,
		filled,
		exchange: result,
		// A client that leaves early hears nothing.
		answered: result.responses.length > 0,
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
