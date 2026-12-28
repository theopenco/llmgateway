// Sends the same raw requests to two gateways and compares everything they do. See README.md.
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { cases } from "./corpus.mjs";
import { FAULTS } from "./faults.mjs";
import { compare } from "./lib/compare.mjs";
import { MIX_TENANTS } from "./lib/mix-seed.mjs";
import { providerEnvironment } from "./lib/providers.mjs";
import {
	groupFailures,
	judge,
	loadAccepted,
	printFailures,
	printGroups,
	printGroupSummary,
	printHeader,
	printResult,
	summariseGroups,
	writeReport,
} from "./lib/report.mjs";
import { Often } from "./lib/often.mjs";
import { logQueueOf, observe, stageOf } from "./lib/runner.mjs";
import {
	connectDatabase,
	invalidateTables,
	seed,
	SPONSOR_SECRET,
} from "./lib/seed.mjs";
import {
	MAX_SHARDS,
	portsOf,
	prepareScripts,
	privateDatabase,
	Processes,
	runEnvironment,
	SCRATCH,
	SHARED_DATABASE,
	sleep,
	startGateway,
	startRedis,
	versionsUnderTest,
} from "./lib/stack.mjs";
import { Stores } from "./lib/state.mjs";
import { listen, printUntold, untold } from "./lib/told.mjs";
import { Upstream } from "./lib/upstream.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIRROR_SKIP_MS = 5000;
const ATTEMPTS = 8;
const inventoryOf = (environment) =>
	`provider-env-inventory:v1:${stageOf(environment)}`;

const { values: options } = parseArgs({
	options: {
		start: { type: "boolean", default: false },
		sides: { type: "string", default: "ts,blood" },
		a: { type: "string", default: "http://127.0.0.1:14001" },
		b: { type: "string", default: "http://127.0.0.1:14002" },
		"redis-port": { type: "string" },
		"upstream-port": { type: "string" },
		only: { type: "string", multiple: true, default: [] },
		env: { type: "string", multiple: true, default: [] },
		shard: { type: "string" },
		shards: { type: "string" },
		list: { type: "boolean", default: false },
		cold: { type: "boolean", default: false },
		warm: { type: "boolean", default: false },
		cross: { type: "boolean", default: false },
		strict: { type: "boolean", default: false },
		slow: { type: "boolean", default: false },
		explore: { type: "boolean", default: false },
		quiet: { type: "boolean", default: false },
		selftest: { type: "boolean", default: false },
		told: { type: "boolean", default: false },
		times: { type: "string" },
		report: { type: "string", default: path.join(SCRATCH, "report.json") },
		accepted: { type: "string", default: path.join(HERE, "accepted.json") },
		help: { type: "boolean", default: false },
	},
});

// The self-test breaks gateways of its own.
options.start ||= options.selftest;

const often = options.times && new Often();

const environment = runEnvironment(options);

const HELP = `node parity.mjs --start [options]

  --start              start private Redis servers, the upstream and both gateways
  --sides ts,blood     what --start puts in slots A and B: ts, blood or fault:<name>
  --a <url> --b <url>  compare gateways that already run (Redis 15379, upstream 14999)
  --redis-port <n>     Redis of the running gateways; it is flushed
  --upstream-port <n>  port the scripted upstream listens on
  --only <substring>   run matching cases (repeatable)   --list   print the cases
  --env <name>         openai, all or keys: only the cases of these providers (repeatable)
  --shards <n>         split the cases over n processes side by side, up to ${MAX_SHARDS}, and join the reports
  --shard <i>/<n>      run one of those parts
  --cold --warm        run one cache state only (default: both)
  --cross              run every case on the other gateway's caches, not only the marked ones
  --strict             wait out the 5 s mirror skip before every cold run
  --slow               production timeouts, only the cases that need them
  --explore            route exploration on every request instead of never
  --selftest           prove that injected faults are caught
  --told               list what only one side writes to its process log or counts in its metrics; no failure
  --times <n>          run each case n times without second tries; says how often it failed and in how many ways each
                       side sent its commands, so that chance can be told from a bug
  --quiet              print failures only          --report <file>   default ${path.relative(process.cwd(), options.report)}`;

const shard = (() => {
	const [index, total] = (options.shard ?? "1/1").split("/").map(Number);
	if (!(index >= 1 && index <= total && total <= MAX_SHARDS)) {
		throw new Error(`--shard takes i/n with n up to ${MAX_SHARDS}`);
	}
	return { index: index - 1, total, label: `s${index}` };
})();

/**
 * The providers a pair of gateways is started with. `openai` has a base URL on this machine; in the
 * others every provider has a key (two in `keys`) and is called under its real name.
 */
const MIXED = {
	...providerEnvironment(),
	LLM_OPENAI_BASE_URL: undefined,
	ONBOARDING_SPONSOR_SECRET: SPONSOR_SECRET,
	EXA_AI_API_KEY: "parity-exa",
	LLM_CONTENT_FILTER_MODE: "enabled",
	LLM_CONTENT_FILTER_KEYWORDS: "Forbidden",
	LLM_MODERATION_URL: `http://127.0.0.1:${portsOf(shard.index).upstream}/screening/`,
};
const ENVIRONMENTS = {
	openai: {},
	// It gives out secrets for the realtime sessions others serve.
	all: {
		...providerEnvironment(),
		LLM_OPENAI_BASE_URL: undefined,
		REALTIME_ENABLED: "true",
		EXA_AI_API_KEY: "parity-exa",
	},
	keys: {
		...providerEnvironment({ keys: 2 }),
		LLM_OPENAI_BASE_URL: undefined,
	},
	// A request is refused when those that run may cost what is left.
	enforced: {
		...providerEnvironment(),
		LLM_OPENAI_BASE_URL: undefined,
		EXA_AI_API_KEY: "parity-exa",
		GATEWAY_SPEND_HOLD_MODE: "enforce",
	},
	// As in production: hosts that customers name are checked. Nothing is redirected.
	guarded: { ALLOW_INSECURE_PROVIDER_URLS: "false" },
	// Little is held of an answer from a host a customer names.
	bounded: { MAX_STREAMING_BUFFER_MB: 1 },
	// The same of any answer that is translated on its way.
	confined: {
		...providerEnvironment(),
		LLM_OPENAI_BASE_URL: undefined,
		MAX_STREAMING_BUFFER_MB: 1,
	},
	// The same for videos, with a bucket for those of the platform's own Google project.
	filmed: {
		...providerEnvironment({ keys: 2 }),
		LLM_OPENAI_BASE_URL: undefined,
		ALLOW_INSECURE_PROVIDER_URLS: "false",
		LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET: "parity-videos",
		LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_PREFIX: "/made//here/",
		GOOGLE_CLOUD_PROJECT: "parity-project",
		LLM_GOOGLE_VERTEX_PROJECT: "another-project,parity-project",
	},
	free: {
		...providerEnvironment(),
		LLM_OPENAI_BASE_URL: undefined,
		ONBOARDING_SPONSOR_SECRET: SPONSOR_SECRET,
	},
	// A request with all its attempts has little more time than one attempt.
	hurried: {
		...providerEnvironment(),
		LLM_OPENAI_BASE_URL: undefined,
		GATEWAY_TIMEOUT_MS: 5000,
	},
	// Keys of several regions, of which only the default one carries a processing tier.
	zoned: {
		...providerEnvironment({ keys: 2 }),
		LLM_OPENAI_BASE_URL: undefined,
		LLM_GOOGLE_VERTEX_REGION: "global,us-central1",
	},
	away: {
		...providerEnvironment(),
		LLM_OPENAI_BASE_URL: undefined,
		LLM_GOOGLE_VERTEX_REGION: "us-central1",
	},
	// Where the features of enterprises can be had without a licence.
	licensed: {
		...providerEnvironment(),
		LLM_OPENAI_BASE_URL: undefined,
		NODE_ENV: stageOf("licensed"),
	},
	// Where several features meet: a sponsor, and an engine to search with.
	mix: MIXED,
	mix_licensed: { ...MIXED, NODE_ENV: stageOf("mix_licensed") },
	// Inside Google's cloud, without a file that says who the gateway is.
	machine: {
		...providerEnvironment(),
		LLM_OPENAI_BASE_URL: undefined,
		GOOGLE_APPLICATION_CREDENTIALS: undefined,
		HOME: "/nowhere",
	},
	// Stored responses may go to a bucket.
	archive: { RESPONSES_STORAGE_GCS_BUCKET: "parity-responses" },
	// Without what links to videos are signed with.
	unsigned: { LLM_VIDEO_CONTENT_JWT_SECRET: undefined },
	// A service judges videos, and every video is read from the database.
	screened: {
		LLM_MODERATION_URL: "https://moderation.example",
		GATEWAY_VIDEO_JOB_CACHE_SECONDS: "0",
	},
	// Whoever leaves pays nothing.
	unpaid: {
		...providerEnvironment(),
		LLM_OPENAI_BASE_URL: undefined,
		BILL_CANCELLED_REQUESTS: "false",
	},
	// The same service looks at pictures and videos on their way to any provider.
	scanned: {
		...providerEnvironment(),
		LLM_OPENAI_BASE_URL: undefined,
		LLM_MODERATION_URL: `http://127.0.0.1:${portsOf(shard.index).upstream}/screening/`,
	},
	// The content filter for everybody: with keywords, with a classifier for some models, and as it was set up once.
	keywords: {
		LLM_CONTENT_FILTER_MODE: "enabled",
		LLM_CONTENT_FILTER_KEYWORDS: "Forbidden, bad word",
	},
	judged: {
		LLM_CONTENT_FILTER_MODE: "enabled",
		LLM_CONTENT_FILTER_METHOD: "internal",
		LLM_CONTENT_FILTER_MODELS: " GPT-4o-mini ",
	},
	moderated: { LLM_CONTENT_FILTER_MODE: "openai" },
	watched: {
		...providerEnvironment(),
		LLM_OPENAI_BASE_URL: undefined,
		LLM_CONTENT_FILTER_MODE: "monitor",
		LLM_CONTENT_FILTER_METHOD: "internal",
	},
	// Browsers of some sites may ask, and keys may only be tried a few times.
	browsers: {
		GATEWAY_CORS_ORIGINS: "https://app.example.com, https://*.chat.example",
		GATEWAY_KEY_CHECK_LIMITS: "enforce",
		GATEWAY_KEY_STATUS_RPM_PER_KEY: "3",
		GATEWAY_KEY_STATUS_FAILED_PER_IP: "2",
	},
	// Enterprise features need no licence here, and the MCP server has a folder for pictures.
	office: {
		...providerEnvironment(),
		LLM_OPENAI_BASE_URL: undefined,
		NODE_ENV: "development",
		LOG_PRETTY: "false",
		UPLOAD_DIR: path.join(SCRATCH, "uploads"),
	},
	// The tools of the MCP server ask another gateway, whose part the scripted provider plays: it shows the headers of the hop.
	hop: {
		GATEWAY_BACKEND_URL: `http://127.0.0.1:${portsOf(shard.index).upstream}`,
	},
	// In production it refuses to start with a Redis on this machine.
	eu: {
		GATEWAY_REGION: "eu",
		NODE_ENV: "development",
		LOG_PRETTY: "false",
		MCP_GATEWAY_URL: "https://eu.example",
	},
	// The same with every provider, and credentials that stay there.
	europe: {
		...providerEnvironment(),
		LLM_OPENAI_BASE_URL: undefined,
		LLM_GOOGLE_VERTEX_REGION: "europe-west4",
		LLM_VERTEX_ANTHROPIC_REGION: "europe-west1",
		LLM_VERTEX_OPENAI_REGION: "europe-west4",
		GATEWAY_REGION: "eu",
		NODE_ENV: stageOf("europe"),
		LOG_PRETTY: "false",
		MCP_GATEWAY_URL: "https://eu.example",
	},
};
// There, too, pictures and videos may be looked at.
ENVIRONMENTS["scanned-europe"] = {
	...ENVIRONMENTS.europe,
	LLM_MODERATION_URL: ENVIRONMENTS.scanned.LLM_MODERATION_URL,
};
const CALLED_DIRECTLY = new Set([
	"openai",
	"guarded",
	"bounded",
	"browsers",
	"hop",
	"unsigned",
	"screened",
]);
const wantedEnvironments = options.env.length
	? options.env
	: // With several providers a route explored at random is a different one on each side.
		(options.start && !options.explore) || options.list
		? Object.keys(ENVIRONMENTS)
		: ["openai"];

/** Which shard takes a case. Some files of the corpus wait for something before they add theirs, so the order is not that of every process. */
const turnOf = new Map(
	cases
		.map(({ name }) => name)
		.sort()
		.map((name, index) => [name, index % shard.total]),
);

/** One environment after the other, because changing it restarts both gateways. */
const selected = wantedEnvironments
	.flatMap((wanted) =>
		cases.filter(
			({ name, env, slow = false }) =>
				env === wanted &&
				slow === options.slow &&
				(options.only.length === 0 ||
					options.only.some((part) => name.includes(part))),
		),
	)
	.filter(({ name }) => turnOf.get(name) === shard.index);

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
	constructor(processes, sides, { url, client }) {
		this.processes = processes;
		this.kinds = sides;
		this.databaseUrl = url;
		this.database = client;
		this.ports = options.start
			? portsOf(shard.index)
			: {
					redis: {
						main: Number(options["redis-port"] ?? 15379),
						storage: Number(options["redis-port"] ?? 15379) + 100,
					},
					upstream: Number(options["upstream-port"] ?? 14999),
				};
		this.started = [];
	}

	async open() {
		const { redis, upstream } = this.ports;
		if (options.start) {
			await startRedis(this.processes, `${shard.label}-redis`, redis.main);
			await startRedis(
				this.processes,
				`${shard.label}-redis-storage`,
				redis.storage,
			);
		}
		this.stores = new Stores(redis.main, redis.storage);
		await this.stores.open();
		this.upstream = new Upstream(upstream);
		await this.upstream.start();
	}

	/** Makes sure both sides run with the providers a case needs; says whether they were started. */
	async use(environment) {
		if (this.environment === environment) {
			return false;
		}
		this.environment = environment;
		await this.stopSides();
		await this.startSides();
		return true;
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
		const [portA, portB] = this.ports.sides;
		this.sides = [
			await this.startSide("A", a, portA),
			await this.startSide("B", b, portB),
		];
	}

	/** The start scripts for this environment; `redis` differs for a side behind the fault proxy. */
	scriptsFor(redis) {
		return prepareScripts(
			`${this.environment}-${redis.main}`,
			{ redisPort: redis, databaseUrl: this.databaseUrl },
			{ ...environment, ...ENVIRONMENTS[this.environment] },
		);
	}

	async startSide(name, kind, port) {
		const { redis, redisProxy, upstream, upstreamProxy } = this.ports;
		const common = {
			scripts: this.scriptsFor(redis),
			upstreamPort: upstream,
			redirected: !CALLED_DIRECTLY.has(this.environment),
			revives: this.environment === "free",
			shard: shard.label,
		};
		const entries = [];
		const launch = async (label, settings) => {
			const entry = await startGateway(this.processes, {
				...common,
				label: `${shard.label}-${label}`,
				...settings,
			});
			entries.push(entry);
			return entry;
		};
		if (kind === "blood") {
			await this.stores.main.del(inventoryOf(this.environment));
			await launch(name, { kind, port });
		} else if (kind.startsWith("fault:")) {
			const fault = kind.slice("fault:".length);
			const gateway = port + 10;
			entries.push(
				await this.processes.spawn(
					`${shard.label}-${name}-faults`,
					process.execPath,
					[
						path.join(HERE, "faults.mjs"),
						fault,
						...[
							port,
							gateway,
							redisProxy,
							redis.main,
							upstreamProxy,
							upstream,
						].map(String),
					],
					{ port: redisProxy },
				),
			);
			await launch(`${name}-${gateway}`, {
				kind: "ts",
				port: gateway,
				scripts: this.scriptsFor({ ...redis, main: redisProxy }),
				upstreamPort: upstreamProxy,
			});
		} else {
			await launch(name, { kind, port });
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
			inventory: await this.stores.main.get(inventoryOf(this.environment)),
		};
	}

	/** A process that ended by itself, crashed or killed: "B (SIGTERM)". */
	ended() {
		return this.started
			.filter(({ exited }) => exited !== undefined)
			.map(({ label, exited }) => `${label} (${exited})`)
			.join(", ");
	}

	async stopSides() {
		await Promise.all(
			this.started.splice(0).map((entry) => this.processes.stop(entry)),
		);
		this.stores?.forgetOwners();
	}

	/** The gateways keep credential health in memory, so a poisoned process has to go. */
	async restartSides() {
		if (!options.start) {
			console.log(
				"  note: restart both gateways now; they remember the rejected credential",
			);
			return;
		}
		await this.stopSides();
		await this.startSides();
	}

	async close() {
		this.stores?.close();
		await this.upstream?.stop();
	}

	/** `filled` is the earlier run whose cache entries this one finds. */
	async run(side, testCase, filled) {
		const { stores, upstream, database } = this;
		const heard = options.told
			? await listen({
					logPath: path.join(
						SCRATCH,
						"logs",
						`${shard.label}-${side.name}.log`,
					),
					metricsPort: side.port + 100,
				})
			: undefined;
		const seen = await observe({
			side,
			testCase,
			filled,
			stores,
			upstream,
			database,
		});
		return { ...seen, told: await heard?.() };
	}
}

/** Runs one case on both sides in every requested cache state; yields the pairs to compare. */
async function* pairsOf(bench, testCase) {
	const { coldOnly = false } = testCase;
	const both = options.cold === options.warm && !coldOnly;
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
			await redis.del(logQueueOf(testCase.env));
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
	if (both || options.cold || coldOnly) {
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
	if (both || (options.warm && !coldOnly)) {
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
 * billing tail, and the seconds until a limit ends depend on the moment of asking. When nothing but the
 * order of the same Redis commands or one such second differs, the case runs again, and the report says
 * on which attempt both sides agreed. So it does when a client that leaves right behind the last event has
 * seen the end of the stream on one side only. Any other difference fails at once.
 */
const onlyChance = ({ case: name, failures }) =>
	failures.length > 0 &&
	failures.every(
		({ path, a, b }) =>
			path.endsWith("command order") ||
			path.endsWith("place of the slot") ||
			(path === "complete" && name === "disconnect/after-last-event") ||
			// Seconds until a window ends, rounded up on both sides of a tick.
			(/(?:ratelimit-reset|retry-after)$/i.test(path) &&
				Math.abs(Number(a) - Number(b)) === 1),
	);

/** One pass over a case: a result per cache state. */
async function measure(bench, testCase, accepted) {
	const results = [];
	for await (const [state, a, b] of pairsOf(bench, testCase)) {
		const { differences, commandOrder, excusedMirrors, sent } = compare(a, b);
		// For worker.mjs. A run of its own tells whether the rows are the same.
		if (process.env.PARITY_ROWS && a.rows.length + b.rows.length > 0) {
			appendFileSync(
				process.env.PARITY_ROWS,
				`${JSON.stringify({ name: `${testCase.name} ${state}`, a: a.rows, b: b.rows })}\n`,
			);
		}
		if (process.env.PARITY_SHOW) {
			const shown = ({ exchange, upstream, rows, commands }) => ({
				answers: exchange.responses.map(({ status: code, body }) => ({
					status: code,
					body: body.toString("utf8"),
				})),
				asked: upstream.map(({ url, body }) => ({
					url,
					body: body.toString("utf8"),
				})),
				rows: rows.map((row) => JSON.parse(row)),
				commands: commands.map(({ args }) => args.join(" ").slice(0, 300)),
			});
			appendFileSync(
				process.env.PARITY_SHOW,
				`${JSON.stringify({ name: testCase.name, state, a: shown(a), b: shown(b) })}\n`,
			);
		}
		const status = a.exchange.responses.map((one) => one.status).join(",");
		// Two gateways that refuse a request alike prove little about the answer it was meant to get.
		if (testCase.expect !== undefined && status !== String(testCase.expect)) {
			differences.push({
				area: "harness",
				path: "the case does not test what it says",
				a: `${status} ${a.exchange.responses[0]?.body.toString("utf8").slice(0, 300)}`,
				b: `expected ${testCase.expect}`,
			});
		}
		const { failures, allowed } = judge(
			testCase.like ?? testCase.name,
			{
				answered: b.answered,
				bytes: Math.max(
					...testCase.steps.map(({ write }) => write?.length ?? 0),
				),
			},
			differences,
			accepted,
		);
		often?.add({ case: testCase.name, state, failures, sent });
		results.push({
			case: testCase.name,
			mutations: testCase.mutations,
			state,
			status,
			upstreamRequests: { a: a.upstream.length, b: b.upstream.length },
			asked: a.upstream.map(({ url }) => url),
			logRows: { a: a.rows.length, b: b.rows.length },
			failures,
			allowed,
			commandOrder,
			excusedMirrors,
			commands: { a: a.commands.length, b: b.commands.length },
			roundTrips: { a: a.roundTrips, b: b.roundTrips },
			told: a.told && untold(a.told, b.told),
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
		if (result.told?.length > 0) {
			// A long run can be read before its end.
			appendFileSync(
				path.join(SCRATCH, `told-${shard.label}.jsonl`),
				`${JSON.stringify({ name: result.case, texts: result.told })}\n`,
			);
		}
		if (print && (!options.quiet || result.verdict === "FAIL")) {
			printResult(result, width);
		}
	};
	if (print) {
		printHeader(width);
	}
	const compareInventories = () => {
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
		const name = `startup/env-inventory-${bench.environment}`;
		const { failures, allowed } = judge(name, {}, differences, accepted);
		record({
			case: name,
			state: "start",
			failures,
			allowed,
			roundTrips: { a: 0, b: 0 },
			verdict: failures.length ? "FAIL" : "ok",
		});
	};
	for (const testCase of list) {
		if (await bench.use(testCase.env)) {
			if (print && options.start && options.only.length === 0) {
				compareInventories();
			}
		} else if (testCase.fresh) {
			await bench.restartSides();
		}
		// Daily spend keys change at midnight UTC; no case may straddle it.
		const untilMidnight = 86_400_000 - (Date.now() % 86_400_000);
		if (untilMidnight < 60_000) {
			await sleep(untilMidnight + 1000);
		}
		try {
			let measured = await measure(bench, testCase, accepted);
			for (let time = 1; often && time < Number(options.times); time++) {
				if (testCase.poisons) {
					await bench.restartSides();
				}
				measured = await measure(bench, testCase, accepted);
			}
			for (
				let attempt = 2;
				!often && attempt <= ATTEMPTS && measured.some(onlyChance);
				attempt++
			) {
				const again = await measure(bench, testCase, accepted);
				measured = measured.map((result, index) =>
					onlyChance(result) && again[index].verdict === "ok"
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

/** The database this run works on, seeded, and what has to be closed afterwards. */
async function openDatabase() {
	const own = options.start ? await privateDatabase(shard.index) : undefined;
	const url = own?.url ?? SHARED_DATABASE;
	const client = await connectDatabase(url);
	await seed(
		client,
		options.start
			? portsOf(shard.index).upstream
			: Number(options["upstream-port"] ?? 14999),
		{
			isPrivate: options.start,
			more: selected.some(({ env }) => env.startsWith("mix"))
				? MIX_TENANTS
				: {},
		},
	);
	return {
		url,
		client,
		close: async () => {
			await client.end();
			await own?.lock.end();
		},
	};
}

/** Prints and writes what a run found; true when nothing differs. */
function conclude(results, { startedAt, unused, versions }) {
	often?.print();
	printFailures(results);
	const groups = groupFailures(results);
	printGroups(groups);
	const byGroup = summariseGroups(results);
	printGroupSummary(byGroup);
	const failed = results.filter(({ verdict }) => verdict === "FAIL");
	const sum = (pick) =>
		results.reduce((total, result) => total + pick(result), 0);
	const summary = {
		cases: new Set(results.map((result) => result.case)).size,
		comparisons: results.length,
		failedCases: new Set(failed.map((result) => result.case)).size,
		failed: failed.length,
		acceptedDifferences: sum(({ allowed }) => allowed.length),
		reorderedCacheTraffic: results.filter(
			({ commandOrder }) => commandOrder === "reordered",
		).length,
		passedAfterRetry: results.filter(({ attempt }) => attempt).length,
		roundTrips: {
			a: sum(({ roundTrips }) => roundTrips.a),
			b: sum(({ roundTrips }) => roundTrips.b),
		},
		seconds: Math.round((Date.now() - startedAt) / 1000),
	};
	writeReport(options.report, {
		startedAt: startedAt.toISOString(),
		sides: options.start ? options.sides.split(",") : [options.a, options.b],
		versions,
		environment,
		summary,
		byGroup,
		unusedAcceptedRules: unused,
		groups,
		results,
	});
	if (options.told) {
		printUntold(
			results
				.filter(({ told }) => told)
				.map((result) => ({ name: result.case, texts: result.told })),
		);
	}
	console.log(
		`\n${JSON.stringify(summary, null, 2)}\nreport: ${options.report}`,
	);
	for (const rule of unused) {
		console.log(
			`accepted.json rule matched nothing: ${rule.case} ${rule.area} ${rule.path}`,
		);
	}
	return failed.length === 0;
}

async function compareGateways(processes) {
	// What Blood answers otherwise excuses nothing when TypeScript runs against itself.
	const accepted = loadAccepted(options.accepted).filter(
		(rule) => rule.answered !== true || options.sides !== "ts,ts",
	);
	const startedAt = new Date();
	const database = await openDatabase();
	const bench = new Bench(processes, options.sides.split(","), database);
	try {
		await bench.open();
		const results = await runCases(bench, selected, accepted);
		return conclude(results, {
			startedAt,
			versions: versionsUnderTest(),
			unused: accepted
				.filter(({ used }) => used === 0)
				.map(({ matches, used, ...rule }) => rule),
		});
	} finally {
		await bench.close();
		await database.close();
	}
}

/** Runs every shard as a process of its own, side by side, and joins their reports. */
async function runShards(processes) {
	const startedAt = new Date();
	const total = Number(options.shards);
	if (!(total >= 1 && total <= MAX_SHARDS)) {
		throw new Error(`--shards takes 1 to ${MAX_SHARDS}`);
	}
	const passedOn = process.argv
		.slice(2)
		.filter(
			(argument, index, all) =>
				!/^--(?:shards|report)\b/.test(argument) &&
				!/^--(?:shards|report)$/.test(all[index - 1] ?? ""),
		);
	const reports = await Promise.all(
		Array.from({ length: total }, async (_, index) => {
			const part = `${index + 1}/${total}`;
			const report = path.join(SCRATCH, `report-shard-${index + 1}.json`);
			rmSync(report, { force: true });
			await processes.runToEnd(
				process.execPath,
				[
					fileURLToPath(import.meta.url),
					...passedOn,
					"--shard",
					part,
					"--report",
					report,
				],
				path.join(SCRATCH, "logs", `shard-${index + 1}.txt`),
				(line) => {
					if (/^\S+\/\S+ .*\bFAIL$/.test(line)) {
						console.log(`${part} ${line}`);
					}
				},
			);
			if (!existsSync(report)) {
				throw new Error(
					`shard ${part} ended without a report; see ${SCRATCH}/logs/shard-${index + 1}.txt`,
				);
			}
			return JSON.parse(readFileSync(report, "utf8"));
		}),
	);
	const [first, ...others] = reports.map(
		({ unusedAcceptedRules }) => unusedAcceptedRules,
	);
	const same = (a) => (b) => JSON.stringify(a) === JSON.stringify(b);
	const [versions, ...otherVersions] = reports.map((report) => report.versions);
	if (!otherVersions.every(same(versions))) {
		console.log("the shards did not all run the same binary and catalogue");
	}
	return conclude(
		reports.flatMap(({ results }) => results),
		{
			startedAt,
			versions: otherVersions.every(same(versions))
				? versions
				: { shards: [versions, ...otherVersions] },
			unused: first.filter((rule) =>
				others.every((list) => list.some(same(rule))),
			),
		},
	);
}

/** Every fault must fail the comparison in the area it breaks, and no fault must pass. */
async function selftest(processes) {
	let good = true;
	const database = await openDatabase();
	const wanted = ([name]) =>
		options.only.length === 0 ||
		options.only.some((part) => name.includes(part));
	for (const [fault, { area, cases: names, swapsReads }] of Object.entries(
		FAULTS,
	).filter(wanted)) {
		const list = (names ?? ["chat/user-only", "chat/stream"]).map((name) => {
			const found = cases.find((testCase) => testCase.name === name);
			if (!found) {
				throw new Error(`fault ${fault} names an unknown case ${name}`);
			}
			return found;
		});
		const bench = new Bench(processes, ["ts", `fault:${fault}`], database);
		try {
			await bench.open();
			const results = await runCases(bench, list, [], { print: false });
			const failures = results.flatMap((result) => result.failures);
			const caught = failures.filter((difference) => difference.area === area);
			const wasSwapped = results.some(
				({ state, commandOrder }) =>
					state === "warm" && commandOrder === "reordered",
			);
			const passed = area
				? caught.length > 0
				: failures.length === 0 && (!swapsReads || wasSwapped);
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
	await database.close();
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
			: await (options.shards ? runShards : compareGateways)(processes);
		process.exitCode = passed ? 0 : 1;
	} catch (error) {
		console.error(error);
		process.exitCode = 1;
	} finally {
		await processes.stopAll();
	}
	process.exit();
}
