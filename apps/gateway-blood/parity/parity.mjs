// Sends the same raw requests to two gateways and compares everything they do. See README.md.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { cases } from "./corpus.mjs";
import { FAULTS } from "./faults.mjs";
import { compare } from "./lib/compare.mjs";
import {
	groupFailures,
	judge,
	loadAccepted,
	printFailures,
	printGroups,
	printHeader,
	printResult,
	writeReport,
} from "./lib/report.mjs";
import { observe } from "./lib/runner.mjs";
import { connectDatabase, invalidateTables, seed } from "./lib/seed.mjs";
import {
	prepareScripts,
	Processes,
	runEnvironment,
	SCRATCH,
	sleep,
	startGateway,
	startRedis,
} from "./lib/stack.mjs";
import { Stores } from "./lib/state.mjs";
import { Upstream } from "./lib/upstream.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIRROR_SKIP_MS = 5000;
const ATTEMPTS = 8;
const INVENTORY = "provider-env-inventory:v1:production";

const { values: options } = parseArgs({
	options: {
		start: { type: "boolean", default: false },
		sides: { type: "string", default: "ts,blood" },
		a: { type: "string", default: "http://127.0.0.1:14001" },
		b: { type: "string", default: "http://127.0.0.1:14002" },
		"redis-port": { type: "string" },
		"upstream-port": { type: "string" },
		only: { type: "string", multiple: true, default: [] },
		list: { type: "boolean", default: false },
		cold: { type: "boolean", default: false },
		warm: { type: "boolean", default: false },
		cross: { type: "boolean", default: false },
		strict: { type: "boolean", default: false },
		slow: { type: "boolean", default: false },
		explore: { type: "boolean", default: false },
		quiet: { type: "boolean", default: false },
		selftest: { type: "boolean", default: false },
		report: { type: "string", default: path.join(SCRATCH, "report.json") },
		accepted: { type: "string", default: path.join(HERE, "accepted.json") },
		help: { type: "boolean", default: false },
	},
});

const environment = runEnvironment(options);

const HELP = `node parity.mjs --start [options]

  --start              start private Redis servers, the upstream and both gateways
  --sides ts,blood     what --start puts in slots A and B: ts, blood or fault:<name>
  --a <url> --b <url>  compare gateways that already run (Redis 15379, upstream 14999)
  --redis-port <n>     Redis of the running gateways; it is flushed
  --upstream-port <n>  port the scripted upstream listens on
  --only <substring>   run matching cases (repeatable)   --list   print the cases
  --cold --warm        run one cache state only (default: both)
  --cross              run every case on the other gateway's caches, not only the marked ones
  --strict             wait out the 5 s mirror skip before every cold run
  --slow               production timeouts, only the cases that need them
  --explore            route exploration on every request instead of never
  --selftest           prove that injected faults are caught
  --quiet              print failures only          --report <file>   default ${path.relative(process.cwd(), options.report)}`;

const selected = cases.filter(
	({ name, slow = false }) =>
		slow === options.slow &&
		(options.only.length === 0 ||
			options.only.some((part) => name.includes(part))),
);

/** A process and everything it spawned: the start scripts may exec or fork the gateway. */
function processTree(pid) {
	let children = [];
	try {
		children = execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" })
			.trim()
			.split("\n");
	} catch {
		// pgrep exits with 1 when there are no children.
	}
	return [
		pid,
		...children.filter(Boolean).flatMap((child) => processTree(Number(child))),
	];
}

/** Everything one run needs: Redis, MONITOR, upstream, database and the two sides. */
class Bench {
	constructor(processes, sides) {
		this.processes = processes;
		this.kinds = sides;
		this.redisPort = Number(
			options["redis-port"] ?? (options.start ? 15381 : 15379),
		);
		this.upstreamPort = Number(
			options["upstream-port"] ?? (options.start ? 15699 : 14999),
		);
		this.started = [];
	}

	async open() {
		if (options.start) {
			await startRedis(this.processes, "redis-main", this.redisPort);
			await startRedis(this.processes, "redis-storage", this.redisPort + 100);
		}
		this.stores = new Stores(this.redisPort, this.redisPort + 100);
		await this.stores.open();
		this.upstream = new Upstream(this.upstreamPort);
		await this.upstream.start();
		this.database = await connectDatabase();
		await seed(this.database, this.upstreamPort);
		await this.startSides();
	}

	async startSides() {
		if (!options.start) {
			this.sides = ["a", "b"].map((slot) => {
				const url = new URL(options[slot]);
				return {
					name: slot.toUpperCase(),
					host: url.hostname,
					port: Number(url.port),
					pids: [],
					claims: new Map(),
				};
			});
			return;
		}
		const [a, b] = this.kinds;
		this.sides = [
			await this.startSide("A", a, 15611),
			await this.startSide("B", b, 15612),
		];
	}

	async startSide(name, kind, port) {
		const scripts = prepareScripts(
			this.redisPort,
			this.redisPort + 100,
			environment,
		);
		const common = { scripts, upstreamPort: this.upstreamPort };
		const entries = [];
		const launch = async (settings) => {
			const entry = await startGateway(this.processes, {
				...common,
				...settings,
			});
			entries.push(entry);
			return entry;
		};
		if (kind === "blood") {
			// The fallback starts first and is silent by the time Blood publishes its own inventory.
			await launch({ kind: "ts", label: `${name}-fallback`, port: port + 10 });
			await sleep(500);
			await this.stores.main.del(INVENTORY);
			await launch({
				kind,
				label: name,
				port,
				fallbackUrl: `http://127.0.0.1:${port + 10}`,
			});
		} else if (kind.startsWith("fault:")) {
			const fault = kind.slice("fault:".length);
			const gateways =
				FAULTS[fault].processes === 2 ? [port + 10, port + 20] : [port + 10];
			const redisProxyPort = this.redisPort + 1;
			const upstreamProxyPort = this.upstreamPort - 1;
			entries.push(
				await this.processes.spawn(
					`${name}-faults`,
					process.execPath,
					[
						path.join(HERE, "faults.mjs"),
						fault,
						...[
							port,
							gateways,
							redisProxyPort,
							this.redisPort,
							upstreamProxyPort,
							this.upstreamPort,
						].map(String),
					],
					{ port: redisProxyPort },
				),
			);
			for (const gateway of gateways) {
				await launch({
					kind: "ts",
					label: `${name}-${gateway}`,
					port: gateway,
					// Two gateways talk to Redis directly, so their commands stay tellable apart.
					...(gateways.length === 1 && {
						scripts: prepareScripts(
							redisProxyPort,
							this.redisPort + 100,
							environment,
						),
					}),
					upstreamPort: upstreamProxyPort,
				});
			}
		} else {
			await launch({ kind, label: name, port });
		}
		this.started.push(...entries);
		await sleep(300);
		return {
			name,
			kind,
			host: "127.0.0.1",
			port,
			pids: entries.flatMap(({ child }) => processTree(child.pid)),
			claims: new Map(),
			inventory: await this.stores.main.get(INVENTORY),
		};
	}

	/** A process that ended by itself, crashed or killed: "B (SIGTERM)". */
	ended() {
		return this.started
			.filter(({ exited }) => exited !== undefined)
			.map(({ label, exited }) => `${label} (${exited})`)
			.join(", ");
	}

	/** The gateways keep credential health in memory, so a poisoned process has to go. */
	async restartSides() {
		if (!options.start) {
			console.log(
				"  note: restart both gateways now; they remember the rejected credential",
			);
			return;
		}
		await Promise.all(
			this.started.splice(0).map((entry) => this.processes.stop(entry)),
		);
		await this.startSides();
	}

	async close() {
		this.stores?.close();
		await this.database?.end();
		await this.upstream?.stop();
	}

	/** `filled` is the earlier run whose cache entries this one finds. */
	async run(side, testCase, filled) {
		const { stores, upstream } = this;
		return await observe({ side, testCase, filled, stores, upstream });
	}
}

/** Runs one case on both sides in every requested cache state; yields the pairs to compare. */
async function* pairsOf(bench, testCase) {
	const both = options.cold === options.warm;
	const { stores, sides } = bench;
	const redis = stores.main;
	if (testCase.change || testCase.warmUp) {
		const pair = [];
		for (const side of sides) {
			await stores.flush();
			const filled = await bench.run(side, { ...testCase, before: undefined });
			const { sql, undo, tables, stampOnly } = testCase.change ?? {};
			if (sql) {
				await bench.database.query(sql);
				await invalidateTables(redis, tables);
			}
			for (const table of stampOnly ?? []) {
				await redis.set(`drizzle:tables:${table}`, Date.now().toString());
			}
			await redis.del("log_queue_production");
			try {
				// The change itself belongs to the time before the measured request.
				const earlier = { ...filled, endedAt: Date.now() };
				pair.push(await bench.run(side, testCase, earlier));
			} finally {
				if (undo) {
					await bench.database.query(undo);
				}
			}
		}
		yield ["changed", ...pair];
		return;
	}
	if (testCase.strict || options.strict) {
		const last = Math.max(
			0,
			...sides.flatMap(({ claims }) => [...claims.values()]),
		);
		await sleep(Math.max(0, last + MIRROR_SKIP_MS + 100 - Date.now()));
	}
	const cold = [];
	const caches = [];
	for (const side of sides) {
		await stores.flush();
		cold.push(await bench.run(side, testCase));
		caches.push(await stores.dump());
	}
	if (both || options.cold) {
		yield ["cold", ...cold];
	}
	const onCaches = async (order) => {
		const pair = [];
		for (const [index, side] of sides.entries()) {
			await stores.restore(caches[order[index]]);
			pair.push(await bench.run(side, testCase, cold[order[index]]));
		}
		return pair;
	};
	if (both || options.warm) {
		yield ["warm", ...(await onCaches([0, 1]))];
	}
	if (testCase.cross || options.cross) {
		yield ["cross", ...(await onCaches([1, 0]))];
	}
}

const stripTimes = (text) =>
	text?.replace(
		/"publishedAt":"\d{4}-\d\d-\d\dT[\d:.]+Z"/,
		'"publishedAt":"<iso>"',
	);

/**
 * TypeScript itself is not deterministic everywhere: releasing the in-flight slot races with the
 * billing tail. When nothing but the order of the same Redis commands differs, the case runs again,
 * and the report says on which attempt both sides agreed. Any other difference fails at once.
 */
const onlyOrder = ({ failures }) =>
	failures.length > 0 &&
	failures.every(({ path }) => path.endsWith("command order"));

/** One pass over a case: a result per cache state. */
async function measure(bench, testCase, accepted) {
	const results = [];
	for await (const [state, a, b] of pairsOf(bench, testCase)) {
		const { differences, commandOrder, excusedMirrors } = compare(a, b);
		const { failures, allowed } = judge(
			testCase.name,
			b.path,
			differences,
			accepted,
		);
		results.push({
			case: testCase.name,
			state,
			path: b.path ?? "-",
			status: a.exchange.responses.map(({ status }) => status).join(","),
			upstreamRequests: { a: a.upstream.length, b: b.upstream.length },
			logRows: { a: a.rows.length, b: b.rows.length },
			failures,
			allowed,
			commandOrder,
			excusedMirrors,
			commands: { a: a.commands.length, b: b.commands.length },
			roundTrips: { a: a.roundTrips, b: b.roundTrips },
			verdict: failures.length ? "FAIL" : "ok",
		});
	}
	return results;
}

async function runCases(bench, list, accepted, { print = true } = {}) {
	const width = Math.max(...list.map(({ name }) => name.length), 20);
	const results = [];
	const record = (result) => {
		results.push(result);
		if (print && (!options.quiet || result.verdict === "FAIL")) {
			printResult(result, width);
		}
	};
	if (print) {
		printHeader(width);
	}
	if (options.start && options.only.length === 0) {
		const [a, b] = bench.sides.map(({ inventory }) => stripTimes(inventory));
		const differences =
			a === b
				? []
				: [
						{
							area: "state",
							path: "provider-env-inventory",
							a: String(a),
							b: String(b),
						},
					];
		const { failures, allowed } = judge(
			"startup/env-inventory",
			undefined,
			differences,
			accepted,
		);
		record({
			case: "startup/env-inventory",
			state: "start",
			path: "-",
			failures,
			allowed,
			roundTrips: { a: 0, b: 0 },
			verdict: failures.length ? "FAIL" : "ok",
		});
	}
	for (const testCase of list) {
		// Daily spend keys change at midnight UTC; no case may straddle it.
		const untilMidnight = 86_400_000 - (Date.now() % 86_400_000);
		if (untilMidnight < 60_000) {
			await sleep(untilMidnight + 1000);
		}
		try {
			let measured = await measure(bench, testCase, accepted);
			for (
				let attempt = 2;
				attempt <= ATTEMPTS && measured.some(onlyOrder);
				attempt++
			) {
				const again = await measure(bench, testCase, accepted);
				measured = measured.map((result, index) =>
					onlyOrder(result) && again[index].verdict === "ok"
						? { ...again[index], attempt }
						: result,
				);
			}
			const ended = bench.ended();
			if (ended) {
				await bench.restartSides();
				throw new Error(`a gateway ended during this case: ${ended}`);
			}
			measured.forEach(record);
		} catch (error) {
			record({
				case: testCase.name,
				state: "-",
				path: "-",
				failures: [{ area: "harness", path: "error", a: error.stack, b: "" }],
				allowed: [],
				roundTrips: { a: 0, b: 0 },
				verdict: "FAIL",
				error: error.message,
			});
		}
		if (testCase.poisons) {
			await bench.restartSides();
		}
	}
	return results;
}

function count(list, key) {
	const totals = {};
	for (const item of list) {
		totals[key(item)] = (totals[key(item)] ?? 0) + 1;
	}
	return totals;
}

async function compareGateways(processes) {
	const accepted = loadAccepted(options.accepted);
	const bench = new Bench(processes, options.sides.split(","));
	const startedAt = new Date();
	try {
		await bench.open();
		const results = await runCases(bench, selected, accepted);
		printFailures(results);
		const groups = groupFailures(results);
		printGroups(groups);
		const failed = results.filter(({ verdict }) => verdict === "FAIL");
		const unused = accepted.filter(({ used }) => used === 0);
		const summary = {
			cases: new Set(results.map((result) => result.case)).size,
			comparisons: results.length,
			failedCases: new Set(failed.map((result) => result.case)).size,
			failed: failed.length,
			paths: count(results, (result) => result.path),
			acceptedDifferences: results.reduce(
				(sum, { allowed }) => sum + allowed.length,
				0,
			),
			reorderedCacheTraffic: results.filter(
				({ commandOrder }) => commandOrder === "reordered",
			).length,
			passedAfterRetry: results.filter(({ attempt }) => attempt).length,
			roundTrips: {
				a: results.reduce((sum, { roundTrips }) => sum + roundTrips.a, 0),
				b: results.reduce((sum, { roundTrips }) => sum + roundTrips.b, 0),
			},
			seconds: Math.round((Date.now() - startedAt) / 1000),
		};
		writeReport(options.report, {
			startedAt: startedAt.toISOString(),
			sides: options.start ? options.sides.split(",") : [options.a, options.b],
			environment,
			summary,
			unusedAcceptedRules: unused.map(({ matches, used, ...rule }) => rule),
			groups,
			results,
		});
		console.log(
			`\n${JSON.stringify(summary, null, 2)}\nreport: ${options.report}`,
		);
		for (const rule of unused) {
			console.log(
				`accepted.json rule matched nothing: ${rule.case} ${rule.area} ${rule.path}`,
			);
		}
		return failed.length === 0;
	} finally {
		await bench.close();
	}
}

/** Every fault must fail the comparison in the area it breaks, and no fault must pass. */
async function selftest(processes) {
	options.start = true;
	const list = cases.filter(({ name }) =>
		["chat/user-only", "chat/stream"].includes(name),
	);
	let good = true;
	for (const [fault, { area }] of Object.entries(FAULTS)) {
		const bench = new Bench(processes, ["ts", `fault:${fault}`]);
		try {
			await bench.open();
			const results = await runCases(bench, list, [], { print: false });
			const failures = results.flatMap((result) => result.failures);
			const caught = failures.filter((difference) => difference.area === area);
			const passed = area ? caught.length > 0 : failures.length === 0;
			good &&= passed;
			const [first] = area ? caught : failures;
			console.log(
				`${passed ? "ok  " : "FAIL"} ${fault.padEnd(26)} ${area ? `caught ${caught.length}x in ${area}` : `${failures.length} differences`}${first ? `: ${first.path}  A: ${first.a?.slice(0, 90)}  B: ${first.b?.slice(0, 90)}` : ""}`,
			);
		} finally {
			await bench.close();
			await processes.stopAll();
		}
	}
	return good;
}

if (
	options.help ||
	(!options.start &&
		!options.selftest &&
		!options.list &&
		process.argv.length === 2)
) {
	console.log(HELP);
} else if (options.list) {
	for (const { name, tenant } of selected) {
		console.log(`${name.padEnd(48)} ${tenant}`);
	}
	console.log(`${selected.length} cases`);
} else {
	mkdirSync(SCRATCH, { recursive: true });
	const processes = new Processes();
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
		process.on(signal, () => {
			processes.killNow();
			process.exit(130);
		});
	}
	process.on("exit", () => processes.killNow());
	try {
		const passed = options.selftest
			? await selftest(processes)
			: await compareGateways(processes);
		process.exitCode = passed ? 0 : 1;
	} catch (error) {
		console.error(error);
		process.exitCode = 1;
	} finally {
		await processes.stopAll();
	}
	process.exit();
}
