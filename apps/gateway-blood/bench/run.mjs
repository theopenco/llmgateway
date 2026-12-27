#!/usr/bin/env node
// Benchmarks two gateways against each other. See README.md.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
	buildTools,
	capture,
	gatewayEnv,
	keysFile,
	killAllNow,
	logsDir,
	median,
	options,
	readJson,
	Redis,
	request,
	root,
	round,
	run,
	scratch,
	sleep,
	start,
	stop,
	stopAll,
	watch,
	devDir,
} from "./lib.mjs";
import { renderMarkdown, summarize } from "./report.mjs";
import { countDownloads, seed, seedCustomers, seedVideos } from "./seed.mjs";

const quick = process.argv.includes("--quick");
const opts = options({
	a: "ts",
	b: "blood",
	quick: false,
	only: "json,endpoints,stream,paced,long,cpu,memory,cold,overhead,size,redis",
	rounds: quick ? 3 : 5,
	duration: quick ? 2 : 10,
	reps: quick ? 3 : 10,
	conns: "1,16,64,256",
	streams: "500,1000",
	answers: 100,
	shapes: "text,image,video",
	long_seconds: quick ? 20 : 90,
	long_rounds: quick ? 1 : 3,
	rate: quick ? 100 : 200,
	tenants: quick ? 500 : 2000,
	warmup: quick ? 1500 : 20000,
	env: "",
	env_a: "",
	env_b: "",
	keys: "",
	json_tool: "loadgen",
	port_base: 26100,
	wait_quiet: 0,
	refresh_size: false,
	out: "",
	repair: "",
});
const selected = new Set(opts.only.split(","));
const cores = os.cpus().length;
const BUSY_CORES = 1.5;
const UPSTREAM_PORT = opts.port_base + 20;
const PINNED_TTL = 3600;

const pairs = (text) =>
	Object.fromEntries(
		text
			.split(",")
			.filter(Boolean)
			.map((entry) => entry.split(/=(.*)/s).slice(0, 2)),
	);

const packageDir = join(root, "apps/gateway-blood");
const bloodCatalogue = ["bin/catalogue.json", "catalogue.json"]
	.map((path) => join(packageDir, path))
	.find((path, index) => index === 1 || existsSync(path));

// Identical for both sides, on top of gateway-env.sh.
const sharedEnv = {
	// Neither should pay for spans nobody collects here.
	OTEL_SAMPLE_RATE: "0",
	// The default sheds the 1,001st request of a process; 1,000 held streams sit right on it.
	GATEWAY_MAX_INFLIGHT_REQUESTS: "5000",
	// The catalogue copied beside the binary, or else the exported one; TypeScript ignores this.
	GATEWAY_CATALOGUE: bloodCatalogue,
	// The same provider speaks Google's API for the images.
	LLM_GOOGLE_AI_STUDIO_API_KEY: "bench-google",
	LLM_GOOGLE_AI_STUDIO_BASE_URL: `http://127.0.0.1:${UPSTREAM_PORT}`,
	...pairs(opts.env),
};

const sides = [
	{
		kind: opts.a,
		label: opts.a,
		port: opts.port_base + 1,
		metrics: opts.port_base + 11,
	},
	{
		kind: opts.b,
		label: opts.a === opts.b ? `${opts.b}_b` : opts.b,
		port: opts.port_base + 2,
		metrics: opts.port_base + 12,
	},
];
sides[0].env = pairs(opts.env_a);
sides[1].env = pairs(opts.env_b);
const direct = { label: "direct", port: UPSTREAM_PORT };

const SYSTEM = { role: "system", content: "You are concise." };
const chat = (prompt, stream, model = "openai/gpt-4o-mini") =>
	JSON.stringify({
		model,
		messages: [SYSTEM, { role: "user", content: prompt }],
		stream,
	});
const jsonBody = chat("Say hello in one sentence.", false);
const burstBody = chat("Say hello in one sentence. [bench tokens=100]", true);
const PACED = { tokens: 100, intervalMs: 20, ttftMs: 200 };
const pacedBody = chat(
	`Say hello in one sentence. [bench tokens=${PACED.tokens} interval=${PACED.intervalMs} ttft=${PACED.ttftMs}]`,
	true,
);
const pacedSeconds = (PACED.ttftMs + PACED.tokens * PACED.intervalMs) / 1000;
const EXPECT =
	"The quick brown fox jumps over the lazy dog while the gateway counts every single token";

/** Requests to other endpoints. They run on a thread each in the Blood gateway, and chats do not. */
const ENDPOINTS = {
	messages: {
		body: JSON.stringify({
			model: "gpt-4o-mini",
			max_tokens: 100,
			system: SYSTEM.content,
			messages: [{ role: "user", content: "Say hello in one sentence." }],
		}),
		tokens: 16,
		args: ["-path", "/v1/messages", "-finish", '"stop_reason":"end_turn"'],
	},
	responses: {
		body: JSON.stringify({
			model: "openai/gpt-4o-mini",
			instructions: SYSTEM.content,
			input: "Say hello in one sentence.",
			store: false,
		}),
		tokens: 16,
		args: ["-path", "/v1/responses", "-finish", '"status":"completed"'],
	},
	embeddings: {
		body: JSON.stringify({
			model: "openai/text-embedding-3-small",
			input: "Say hello in one sentence.",
		}),
		// Only prompts are counted.
		tokens: "",
		args: [
			"-path",
			"/v1/embeddings",
			"-expect",
			'"embedding"',
			"-finish",
			'"usage"',
		],
	},
};

const kinds = {
	json: { body: jsonBody, tokens: 16, args: ["-expect", EXPECT] },
	...Object.fromEntries(
		Object.entries(ENDPOINTS).map(([name, kind]) => [
			name,
			{
				...kind,
				args: [
					...(name === "embeddings" ? [] : ["-expect", EXPECT]),
					...kind.args,
				],
			},
		]),
	),
	stream: { body: burstBody, tokens: 100, args: ["-stream", "-tokens", "100"] },
	paced: {
		body: pacedBody,
		tokens: PACED.tokens,
		args: ["-stream", "-paced", "-tokens", String(PACED.tokens)],
	},
};

/**
 * Answers that stay open for a minute or two. `unit` is what arrives at once, every `every` ms: a token, a picture
 * in base64, or a block of a file. `before` is what precedes one in the body, for the gateways and for the provider.
 */
const LONG = {
	text: {
		unit: 29,
		every: 40,
		body: (hint) => chat(`Tell me everything. ${hint}`, true),
		before: ['"content":" ', '"content":" '],
		done: ["[DONE]", "[DONE]"],
	},
	image: {
		unit: 2 * 2 ** 20,
		every: 10_000,
		body: (hint) =>
			chat(
				`Draw a cat. ${hint}`,
				true,
				"google-ai-studio/gemini-3.1-flash-image",
			),
		before: [";base64,", '"data":"'],
		done: ["[DONE]", '"responseId"'],
		directPath: "/v1beta/models/bench:streamGenerateContent?alt=sse",
	},
	video: { unit: 256 * 2 ** 10, every: 250, before: ["", ""], done: ["", ""] },
};

const tools = buildTools();
const env = gatewayEnv();
const keys = opts.keys ? resolve(opts.keys) : keysFile;
const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "");
const outDir = resolve(
	opts.repair ||
		opts.out ||
		join(scratch, "results", `${stamp}-${opts.a}-vs-${opts.b}`),
);
mkdirSync(outDir, { recursive: true });

const results = {
	machine: machine(),
	date: new Date().toISOString(),
	versions: versions(),
	options: opts,
	sides: sides.map((side) => ({
		kind: side.kind,
		label: side.label,
		...hashes(side),
	})),
	shared_env: sharedEnv,
	notes: [],
	summary: {},
	runs: [],
	details: {},
};

if (opts.repair) {
	const before = readJson(join(outDir, "results.json"));
	if (!isDeepStrictEqual(before.sides, results.sides)) {
		throw new Error(`${opts.repair} is a benchmark of other builds`);
	}
	Object.assign(results, before);
}

function log(message) {
	process.stderr.write(
		`${new Date().toISOString().slice(11, 19)} ${message}\n`,
	);
}

function note(message) {
	results.notes.push(message);
	log(`note: ${message}`);
}

function machine() {
	const sysctl = (name) => capture("sysctl", ["-n", name]);
	return {
		cpu: sysctl("machdep.cpu.brand_string"),
		performance_cores: Number(sysctl("hw.perflevel0.physicalcpu")),
		efficiency_cores: Number(sysctl("hw.perflevel1.physicalcpu")),
		memory_gb: Math.round(os.totalmem() / 2 ** 30),
		os: `${capture("sw_vers", ["-productName"])} ${capture("sw_vers", ["-productVersion"])}`,
		power: capture("pmset", ["-g", "batt"]).split("\n")[0],
		low_power_mode: / lowpowermode\s+1/.test(capture("pmset", ["-g"])),
		nice: os.getPriority(),
		load_at_start: os.loadavg().map(round),
	};
}

function versions() {
	const first = (text) => text.split("\n")[0];
	return {
		commit: capture("git", ["rev-parse", "HEAD"], { cwd: root }),
		dirty: capture("git", ["status", "--short"], { cwd: root }) !== "",
		node: process.version,
		blood: first(
			capture(join(os.homedir(), ".blood/bin/blood"), ["--version"]),
		),
		go: first(capture("go", ["version"])),
		wrk: first(
			execFileSync("/bin/sh", ["-c", "wrk -v 2>&1 || true"], {
				encoding: "utf8",
			}),
		),
		redis: first(capture("redis-server", ["--version"])),
		postgres: first(capture("postgres", ["--version"], { env })),
	};
}

/** What the Blood gateway of a side is made of, so that a parity report can be matched to this one. */
function hashes({ kind, env: own }) {
	if (kind !== "blood") {
		return {};
	}
	const { GATEWAY_BLOOD_BIN, GATEWAY_CATALOGUE } = { ...sharedEnv, ...own };
	const sha1 = (path) =>
		existsSync(path)
			? createHash("sha1").update(readFileSync(path)).digest("hex")
			: null;
	return {
		binary_sha1: sha1(GATEWAY_BLOOD_BIN ?? join(packageDir, "bin/gateway")),
		catalogue_sha1: sha1(GATEWAY_CATALOGUE),
	};
}

const procstat = (pid) =>
	JSON.parse(execFileSync(tools.procstat, [String(pid)], { encoding: "utf8" }));

function listenerPid(port) {
	return Number(
		capture("lsof", ["-nP", `-tiTCP:${port}`, "-sTCP:LISTEN"]).split("\n")[0],
	);
}

function gatewayScript(kind) {
	const script = join(devDir, `${kind}-gateway.sh`);
	if (!existsSync(script)) {
		throw new Error(`${script} does not exist`);
	}
	return script;
}

/** Starts a gateway and times the wait for the first 200 on GET /livez, which both serve themselves. */
async function startGateway(side) {
	if (listenerPid(side.port) || listenerPid(side.metrics)) {
		throw new Error(`port ${side.port} or ${side.metrics} is already in use`);
	}
	const script = gatewayScript(side.kind);
	const spawnedAt = performance.now();
	side.child = start("/bin/bash", [script], {
		log: `${side.label}.log`,
		env: {
			// The Node that runs this file is the Node that runs the TypeScript gateway.
			PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
			HOME: os.homedir(),
			TMPDIR: os.tmpdir(),
			...sharedEnv,
			...side.env,
			GATEWAY_PORT: String(side.port),
			METRICS_PORT: String(side.metrics),
			UPSTREAM_PORT: String(UPSTREAM_PORT),
		},
	});
	for (;;) {
		const status = await request(side.port, { path: "/livez" }).then(
			(reply) => reply.status,
			() => 0,
		);
		if (status === 200) {
			break;
		}
		if (side.child.exitCode !== null) {
			throw new Error(`${side.label} exited; see logs/${side.label}.log`);
		}
		if (performance.now() - spawnedAt > 60_000) {
			throw new Error(`${side.label} not ready after 60 s`);
		}
		await sleep(2);
	}
	side.readyMs = performance.now() - spawnedAt;
	side.spawnedAt = spawnedAt;
	side.pid = listenerPid(side.port);
	return side;
}

const hasExited = ({ child }) =>
	child && (child.exitCode !== null || child.signalCode !== null);

/** What the process said last, without the backtrace. */
const logTail = (side) =>
	readFileSync(join(logsDir, `${side.label}.log`), "utf8")
		.split("\n")
		.filter((line) => line && !/^\s+(#|at )|^backtrace/.test(line))
		.at(-1)
		?.slice(0, 300);

async function stopGateway(side) {
	if (side.pid && side.pid !== side.child?.pid) {
		try {
			process.kill(side.pid, "SIGTERM");
		} catch {
			// Already gone.
		}
	}
	if (side.child) {
		await stop(side.child);
	}
	side.pid = undefined;
}

let upstream;
let cache;
let storage;
let redisPids;

async function upstreamServed() {
	const reply = await request(UPSTREAM_PORT, { path: "/__stats" });
	return JSON.parse(reply.text).served;
}

// Counts the new rows of the log queue, checks each one and removes only the benchmark's own.
const COLLECT_ROWS = `
local added = tonumber(ARGV[1])
local bench, good, foreign = 0, 0, {}
for from = 0, added - 1, 500 do
	for _, row in ipairs(redis.call('LRANGE', KEYS[1], from, math.min(from + 499, added - 1))) do
		if string.find(row, '"organizationId":"bench-org-', 1, true) then
			bench = bench + 1
			if string.find(row, '"unifiedFinishReason":"completed"', 1, true)
				and (ARGV[2] == '' or string.find(row, '"completionTokens":"' .. ARGV[2] .. '"', 1, true))
				and string.find(row, '"hasError":false', 1, true)
				and string.find(row, '"canceled":false', 1, true) then
				good = good + 1
			end
		else
			foreign[#foreign + 1] = row
		end
	end
end
redis.call('LTRIM', KEYS[1], added, -1)
for index = #foreign, 1, -1 do redis.call('LPUSH', KEYS[1], foreign[index]) end
return {bench, good, #foreign}`;

const DELETE_KEYS = `
local count = 0
for _, pattern in ipairs(ARGV) do
	for _, key in ipairs(redis.call('KEYS', pattern)) do
		count = count + redis.call('UNLINK', key)
	end
end
return count`;

const SET_TTL = `
local count = 0
for _, key in ipairs(redis.call('KEYS', 'drizzle:*')) do
	if redis.call('TTL', key) > 0 then
		count = count + redis.call('EXPIRE', key, ARGV[1])
	end
end
return count`;

const QUEUE = "log_queue_production";
// Only the harness sends these.
const HARNESS_COMMANDS = new Set(["llen", "lrange", "ltrim", "info"]);

async function collectRows(before, expected, tokens) {
	const deadline = Date.now() + 15_000;
	let after = await cache.call("LLEN", QUEUE);
	while (after - before < expected && Date.now() < deadline) {
		await sleep(20);
		after = await cache.call("LLEN", QUEUE);
	}
	// Leave time for rows that should not exist to show up as well.
	await sleep(150);
	after = await cache.call("LLEN", QUEUE);
	if (after < before) {
		// Something else emptied the queue: nothing of ours is left to count or trim.
		return { rows: 0, good: 0, foreign: 0 };
	}
	const [rows, good, foreign] = await cache.call(
		"EVAL",
		COLLECT_ROWS,
		1,
		QUEUE,
		after - before,
		tokens,
	);
	return { rows, good, foreign };
}

async function commandCounts() {
	const stats = await cache.info("commandstats");
	const counts = {};
	for (const [name, text] of Object.entries(stats)) {
		const command = name.replace("cmdstat_", "");
		if (!HARNESS_COMMANDS.has(command)) {
			counts[command] = Number(/calls=(\d+)/.exec(text)[1]);
		}
	}
	return counts;
}

function cpuBusyMs() {
	return os
		.cpus()
		.reduce(
			(sum, { times }) => sum + times.user + times.nice + times.sys + times.irq,
			0,
		);
}

/**
 * Few tenants at low rates, many at high ones. TypeScript refreshes each tenant's fallback
 * copies on a 30 s timer, so spreading a slow run over 2,000 tenants would add timer work to
 * every request, and more of it to the slower gateway.
 */
const tenantsFor = ({ conns, rate }) =>
	Math.min(opts.tenants, conns === 1 || rate ? 100 : Math.max(500, conns * 8));

function loadArgs(side, spec) {
	const kind = kinds[spec.kind];
	const args = [
		"load",
		...["-addr", `127.0.0.1:${side.port}`],
		...["-keys", keys],
		...[
			"-tenants",
			String(spec.first ? opts.tenants : (spec.tenants ?? tenantsFor(spec))),
		],
		...["-tenant-offset", String(spec.first ?? 0)],
		...["-c", String(spec.conns)],
		...["-body", kind.body],
		...kind.args,
	];
	if (spec.requests) {
		args.push("-n", String(spec.requests));
	} else {
		args.push("-d", `${spec.seconds}s`);
	}
	if (spec.rate) {
		args.push("-rate", String(spec.rate));
	}
	if (spec.stagger) {
		args.push("-stagger", `${spec.stagger}s`, "-discard", `${spec.stagger}s`);
	}
	return args;
}

async function runWrk(side, spec) {
	const threads = Math.min(4, spec.conns);
	const stdout = await run(
		"wrk",
		[
			`-t${threads}`,
			`-c${spec.conns}`,
			`-d${spec.seconds}s`,
			...[
				"--timeout",
				"30s",
				"-s",
				join(root, "apps/gateway-blood/bench/wrk.lua"),
			],
			`http://127.0.0.1:${side.port}`,
		],
		{
			env: {
				...process.env,
				BENCH_KEYS: keys,
				BENCH_TENANTS: String(tenantsFor(spec)),
				BENCH_BODY: kinds.json.body,
				BENCH_EXPECT: EXPECT,
			},
		},
	);
	return JSON.parse(/^JSON (.*)$/m.exec(stdout)[1]);
}

/** Sends a fixed number of requests and checks them, without recording a measurement. */
async function send(side, spec, isRetry = false) {
	const before = await cache.call("LLEN", QUEUE);
	const load = JSON.parse(await run(tools.benchtool, loadArgs(side, spec)));
	const { rows, good } = await collectRows(
		before,
		load.requests,
		kinds[spec.kind].tokens,
	);
	if (!load.failed && rows === load.requests && good === rows) {
		return load;
	}
	const problem = `${side.label}: ${load.requests} requests, ${load.failed} failed, ${rows} log rows (${good} good): ${load.failures[0] ?? "no HTTP failure"}`;
	// Every answer was right, only the queue was not: another user of this Redis may have touched
	// it. Say so and try once more; a gateway that loses rows fails again.
	if (!load.failed && !isRetry) {
		note(`${problem}; sent again`);
		return await send(side, spec, true);
	}
	throw new Error(problem);
}

/**
 * Puts both sides in the same state before every run: each tenant used once through this
 * gateway (its caches are filled), empty rate-limit windows, and no cache entry that can expire
 * mid-run. Without the last point the slower gateway sees more misses per request.
 */
async function prepare(side, spec) {
	const tenants = spec.tenants ?? tenantsFor(spec);
	await resetLimits();
	await send(side, {
		kind: spec.kind in ENDPOINTS ? spec.kind : "json",
		conns: 32,
		requests: tenants,
		tenants,
		first: spec.first,
	});
	await resetLimits();
	await cache.call("EVAL", SET_TTL, 0, PINNED_TTL);
}

const resetLimits = () =>
	cache.call(
		"EVAL",
		DELETE_KEYS,
		0,
		"rate_limit:org_path:bench-org-*",
		"rate_limit:org_inflight:bench-org-*",
		"spend_hold:bench-org-*",
	);

/** Another program can use up the machine's local ports; they come back after 30 s. */
async function waitForPorts() {
	for (let waited = 0; waited < 60; waited++) {
		const error = await upstreamServed().then(
			() => null,
			(cause) => cause,
		);
		if (error?.code !== "EADDRNOTAVAIL") {
			return;
		}
		if (waited === 0) {
			note("no free local ports, waiting for them");
		}
		await sleep(1000);
	}
}

async function waitForQuiet() {
	const deadline = Date.now() + opts.wait_quiet * 1000;
	while (Date.now() < deadline) {
		const before = cpuBusyMs();
		await sleep(1000);
		if ((cpuBusyMs() - before) / 1000 < BUSY_CORES) {
			return;
		}
	}
}

/** One measured run. Failed checks mark it invalid; it stays in the results either way. */
async function measure(cell, side, roundIndex) {
	try {
		await waitForPorts();
		for (const gateway of sides.filter(hasExited)) {
			log(`restarting ${gateway.label}`);
			await startGateway(gateway);
			await warmUp(gateway);
		}
		await measureOnce(cell, side, roundIndex);
	} catch (cause) {
		const error = hasExited(side)
			? new Error(
					`the gateway died (exit ${side.child.exitCode ?? side.child.signalCode}): ${logTail(side)}`,
				)
			: cause;
		results.runs.push({
			cell: cell.id,
			round: roundIndex,
			side: side.label,
			valid: false,
			problems: [error.message],
		});
		log(
			`round ${roundIndex + 1} ${cell.id} ${side.label}  INVALID: ${error.message}`,
		);
	}
}

/** Runs a load and watches what the gateway and the rest of the machine do meanwhile. */
async function observe(side, runLoad) {
	const isGateway = side !== direct;
	await waitForQuiet();
	const others = sides.filter(({ pid }) => pid && pid !== side.pid);
	const ownPids = [upstream.pid, ...redisPids, ...others.map(({ pid }) => pid)];
	const ownCpu = () =>
		ownPids.reduce((sum, pid) => sum + procstat(pid).cpu_us / 1000, 0);
	const loadBefore = os.loadavg()[0];
	const ownBefore = ownCpu();
	const redisBefore = procstat(redisPids[0]).cpu_us / 1000;
	const gatewayBefore = isGateway ? procstat(side.pid) : null;
	const stopWatching = isGateway ? watch(tools.procstat, side.pid, 100) : null;
	const busyBefore = cpuBusyMs();
	const startedAt = Date.now();
	const load = await runLoad();
	const wallMs = Date.now() - startedAt;
	const busyMs = cpuBusyMs() - busyBefore;
	const gatewayMs = isGateway
		? (procstat(side.pid).cpu_us - gatewayBefore.cpu_us) / 1000
		: 0;
	const redisMs = procstat(redisPids[0]).cpu_us / 1000 - redisBefore;
	const ownMs = ownCpu() - ownBefore + gatewayMs + (load.client_cpu_ms ?? 0);
	const foreignCores = Math.max(0, (busyMs - ownMs) / wallMs);
	return {
		load,
		startedAt,
		samples: stopWatching ? await stopWatching() : [],
		gatewayBefore,
		gatewayMs,
		redisMs,
		conditions: {
			busy: foreignCores > BUSY_CORES || loadBefore > cores,
			foreign_cores: round(foreignCores),
			load_before: round(loadBefore),
			load_after: round(os.loadavg()[0]),
		},
	};
}

async function measureOnce(cell, side, roundIndex) {
	const isGateway = side !== direct;
	if (isGateway) {
		await prepare(side, cell.spec);
	}
	const spec = cell.spec;
	const useWrk = opts.json_tool === "wrk" && spec.kind === "json" && !spec.rate;
	const queueBefore = await cache.call("LLEN", QUEUE);
	const servedBefore = await upstreamServed();
	const commandsBefore = await commandCounts();
	const seen = await observe(side, async () =>
		useWrk
			? await runWrk(side, spec)
			: JSON.parse(await run(tools.benchtool, loadArgs(side, spec))),
	);
	const { load, startedAt, samples, gatewayBefore, gatewayMs, redisMs } = seen;

	const problems = [];
	if (load.failed) {
		problems.push(
			`${load.failed} of ${load.requests} requests failed: ${load.failures?.[0] ?? "see wrk"}`,
		);
	}
	if (spec.rate && load.late > load.requests * 0.05) {
		problems.push(
			`${load.late} of ${load.requests} requests started late: ${spec.rate}/s is more than this side sustains`,
		);
	}
	// wrk drops its in-flight requests at the deadline; the gateway still logs those.
	const slack = useWrk ? spec.conns : 0;
	const expected = (count, name) => {
		if (count < load.requests || count > load.requests + slack) {
			problems.push(`${name}: ${count} for ${load.requests} requests`);
		}
	};
	const result = { cell: cell.id, round: roundIndex, side: side.label };
	if (isGateway) {
		const collected = await collectRows(
			queueBefore,
			load.requests,
			kinds[spec.kind].tokens,
		);
		expected(collected.rows, "log rows");
		if (collected.good < collected.rows - slack) {
			problems.push(
				`${collected.rows - collected.good} log rows are not completed with ${kinds[spec.kind].tokens} tokens`,
			);
		}
		const after = procstat(side.pid);
		const commandsAfter = await commandCounts();
		const commands = Object.fromEntries(
			Object.entries(commandsAfter)
				.map(([name, count]) => [name, count - (commandsBefore[name] ?? 0)])
				.filter(([, count]) => count > 0),
		);
		result.log_rows = collected.rows;
		// CPU seconds per second of load: 1 is one core kept fully busy.
		result.cores = {
			gateway: round(gatewayMs / (load.elapsed_s * 1000)),
			redis: round(redisMs / (load.elapsed_s * 1000)),
		};
		result.gateway = {
			cpu_us_per_request: round(
				(after.cpu_us - gatewayBefore.cpu_us) / load.requests,
			),
			instructions_per_request: Math.round(
				(after.instructions - gatewayBefore.instructions) / load.requests,
			),
			performance_core_share: round(
				(after.p_core_us - gatewayBefore.p_core_us) /
					(after.cpu_us - gatewayBefore.cpu_us),
			),
			...steadyState(samples, startedAt + (spec.stagger ?? 0) * 1000),
		};
		// Includes commands run inside Lua scripts; the redis scenario counts round trips.
		result.redis = {
			commands_per_request: round(
				Object.values(commands).reduce((sum, count) => sum + count, 0) /
					load.requests,
			),
			cache_misses_per_request: round((commands.setex ?? 0) / load.requests),
			commands,
		};
	}
	const servedAfter = await upstreamServed();
	expected(servedAfter - servedBefore, "upstream requests");

	Object.assign(result, {
		valid: problems.length === 0,
		problems,
		...seen.conditions,
		load,
	});
	results.runs.push(result);
	log(
		`round ${roundIndex + 1} ${cell.id.padEnd(12)} ${side.label.padEnd(8)} ${load.rps.toFixed(0).padStart(6)}/s p50 ${load.latency?.p50_ms.toFixed(2)} ms${result.busy ? `  busy (${result.foreign_cores} foreign cores)` : ""}${problems.length ? `  INVALID: ${problems.join("; ")}` : ""}`,
	);
	return result;
}

/** The long answers go to the last tenants, which no scenario with a low rate uses. */
const firstLongTenant = () => opts.tenants - opts.answers - 1;

/** Holds many long answers open on a process that has done little else, and asks it small questions meanwhile. */
async function measureLong(name, side, roundIndex) {
	const isGateway = side !== direct;
	const { unit, every, body, before, done, directPath } = LONG[name];
	const units = Math.max(2, Math.round((opts.long_seconds * 1000) / every));
	const first = firstLongTenant();
	const isVideo = name === "video";
	const at = isGateway ? 0 : 1;
	const args = [
		"hold",
		...["-addr", `127.0.0.1:${side.port}`],
		...["-keys", keys],
		...["-first", String(first), "-c", String(opts.answers)],
		...["-units", String(units), "-size", String(unit)],
		...["-before", before[at], "-done", done[at]],
		...["-question", jsonBody],
	];
	if (isVideo) {
		const upstreamId = `bench-${units}-${every}-${unit}`;
		seedVideos(first, opts.answers, upstreamId);
		const id = isGateway ? "bench-video-{n}" : upstreamId;
		args.push("-method", "GET", "-path", `/v1/videos/${id}/content`);
	} else {
		args.push(
			"-body",
			body(`[bench units=${units} every=${every} size=${unit}]`),
		);
		if (!isGateway && directPath) {
			args.push("-path", directPath);
		}
	}
	if (isGateway) {
		await startGateway(side);
		await send(side, {
			kind: "json",
			conns: 32,
			requests: Math.ceil(opts.warmup / 10),
		});
		await send(side, { kind: "stream", conns: 16, requests: 200 });
		await prepare(side, { kind: "json", tenants: opts.answers + 1, first });
	}
	const queueBefore = await cache.call("LLEN", QUEUE);
	const servedBefore = await upstreamServed();
	const seen = await observe(side, async () =>
		JSON.parse(await run(tools.benchtool, args)),
	);
	const { load } = seen;
	const problems = [];
	if (load.failed) {
		problems.push(`${load.failed} failed: ${load.failures[0]}`);
	}
	const asked = load.answers + load.questions;
	const served = (await upstreamServed()) - servedBefore;
	if (served !== asked) {
		problems.push(`upstream requests: ${served} for ${asked}`);
	}
	const result = { cell: `long.${name}`, round: roundIndex, side: side.label };
	if (isGateway) {
		// A download has its row from the time the video was made.
		const expected = isVideo ? load.questions : asked;
		const { rows, good } = await collectRows(queueBefore, expected, "");
		if (rows !== expected || good !== rows) {
			problems.push(`log rows: ${rows} (${good} good) for ${expected}`);
		}
		if (isVideo && countDownloads() !== load.answers) {
			problems.push(`${countDownloads()} of ${load.answers} downloads noted`);
		}
		result.gateway = steadyState(
			seen.samples,
			load.steady_from_ms,
			load.steady_to_ms,
		);
		await stopGateway(side);
	}
	results.runs.push({
		...result,
		valid: problems.length === 0,
		problems,
		...seen.conditions,
		load,
	});
	log(
		`round ${roundIndex + 1} ${result.cell.padEnd(12)} ${side.label.padEnd(8)} CPU ${result.gateway?.cpu_pct ?? "-"} % RSS ${result.gateway?.rss_mb ?? "-"} MB, delay p99 ${load.delay?.p99_ms.toFixed(2)} ms, question p99 ${load.question?.p99_ms.toFixed(2)} ms${problems.length ? `  INVALID: ${problems.join("; ")}` : ""}`,
	);
}

async function long() {
	results.details.long = {
		answers: opts.answers,
		seconds: opts.long_seconds,
		units: Object.fromEntries(
			Object.entries(LONG).map(([name, { unit, every }]) => [
				name,
				{ bytes: unit, every_ms: every },
			]),
		),
	};
	seedCustomers(firstLongTenant(), opts.answers + 1);
	await cache.call("EVAL", DELETE_KEYS, 0, "drizzle:*");
	for (let index = 0; index < opts.long_rounds; index++) {
		for (const name of opts.shapes.split(",")) {
			for (const side of index % 2 ? sides.toReversed() : sides) {
				try {
					await measureLong(name, side, index);
				} catch (error) {
					results.runs.push({
						cell: `long.${name}`,
						round: index,
						side: side.label,
						valid: false,
						problems: [error.message],
					});
					log(`long.${name} ${side.label}  INVALID: ${error.message}`);
					await stopGateway(side);
				}
			}
			// The delays vary as much without a gateway, so the provider alone has every round too.
			await measureLong(name, direct, index);
		}
		save();
	}
}

function steadyState(samples, from, to = Infinity) {
	const steady = samples.filter(({ t_ms }) => t_ms >= from && t_ms <= to);
	if (steady.length < 2) {
		return {};
	}
	const [first, last] = [steady[0], steady.at(-1)];
	return {
		cpu_pct: round(
			(last.cpu_us - first.cpu_us) / 10 / (last.t_ms - first.t_ms),
		),
		rss_mb: round(median(steady.map(({ rss_mb }) => rss_mb))),
		footprint_mb: round(median(steady.map(({ footprint_mb }) => footprint_mb))),
		peak_rss_mb: round(Math.max(...steady.map(({ rss_mb }) => rss_mb))),
	};
}

/** Enough traffic for V8 to optimize the hot path; the slice rates show whether it settled. */
async function warmUp(side) {
	const slices = [];
	for (let slice = 0; slice < 4; slice++) {
		await resetLimits();
		const load = await send(side, {
			kind: "json",
			conns: 32,
			requests: Math.ceil(opts.warmup / 4),
		});
		slices.push(round(load.rps));
	}
	await resetLimits();
	await send(side, {
		kind: "stream",
		conns: 16,
		requests: Math.ceil(opts.warmup / 10),
	});
	await send(side, { kind: "paced", conns: 32, requests: 64 });
	if (selected.has("endpoints")) {
		for (const kind of Object.keys(ENDPOINTS)) {
			await resetLimits();
			await send(side, {
				kind,
				conns: 32,
				requests: Math.ceil(opts.warmup / 4),
			});
		}
		await resetLimits();
	}
	(results.details.warmup_rps ??= {})[side.label] = slices;
	log(`warmed ${side.label}: ${slices.join(", ")} requests/s per quarter`);
}

async function chatOnce(side, body, key, path = "/v1/chat/completions") {
	return await request(side.port, {
		method: "POST",
		path,
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${key}`,
			"x-forwarded-for": "203.0.113.7",
		},
		body,
	});
}

const withoutIds = (text) =>
	text
		.replace(/"(request_id|log_id|logId)":"[^"]*"/g, '"$1":"*"')
		.replace(/chatcmpl-\d{10,}/g, "chatcmpl-*")
		.replace(/"id":"(msg|resp)_[^"]*"/g, '"id":"$1_*"')
		.replace(/"(created|created_at|completed_at)":\d+/g, '"$1":0');

/** Same tenant, same request: apart from ids and clocks both gateways must answer the same bytes. */
async function checkParity(key) {
	const parity = {};
	const queueBefore = await cache.call("LLEN", QUEUE);
	const questions = [
		["json", jsonBody],
		["stream", burstBody],
		...(selected.has("endpoints")
			? Object.entries(ENDPOINTS).map(([name, { body, args }]) => [
					name,
					body,
					args[args.indexOf("-path") + 1],
				])
			: []),
	];
	for (const [name, body, path] of questions) {
		const [left, right] = [
			await chatOnce(sides[0], body, key, path),
			await chatOnce(sides[1], body, key, path),
		].map((reply) => `${reply.status}\n${withoutIds(reply.text)}`);
		parity[name] = left === right;
		if (left !== right) {
			let at = 0;
			while (left[at] === right[at]) {
				at++;
			}
			note(
				`${name} responses differ at byte ${at}: ${JSON.stringify(left.slice(Math.max(0, at - 40), at + 80))} vs ${JSON.stringify(right.slice(Math.max(0, at - 40), at + 80))}`,
			);
		}
	}
	await collectRows(queueBefore, questions.length * 2, 100);
	results.details.same_response = parity;
}

function redisPorts(pid) {
	const ports = new Set();
	for (const line of capture("lsof", [
		"-nP",
		"-a",
		"-p",
		String(pid),
		"-iTCP",
	]).split("\n")) {
		const match = /127\.0\.0\.1:(\d+)->127\.0\.0\.1:(\d+)/.exec(line);
		if (match && [env.REDIS_PORT, env.STORAGE_REDIS_PORT].includes(match[2])) {
			ports.add(match[1]);
		}
	}
	return ports;
}

const commandShape = (line) =>
	line
		.replace(/bench-(org|project|key|user|uo)-\d+/g, "bench-$1")
		.replace(/[0-9a-f]{64}/g, "<hash>")
		.replace(/\d{13}:[0-9a-f-]{36}/g, "<member>")
		.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>")
		.replace(/"\d+(\.\d+)?"/g, '"<n>"')
		.slice(0, 110);

/** Client-issued commands (MONITOR, by connection) and read events (round trips) per request. */
async function countRedis(side, kind) {
	const requests = 100;
	const spec = { kind, conns: 1, requests, tenants: 10 };
	await prepare(side, spec);
	const ports = redisPorts(side.pid);
	const monitors = [];
	for (const port of [env.REDIS_PORT, env.STORAGE_REDIS_PORT]) {
		const monitor = await Redis.connect(port);
		await monitor.call("MONITOR");
		monitor.lines = [];
		monitors.push(monitor);
	}
	const reads = async () => {
		const stats = [await cache.info("stats"), await storage.info("stats")];
		return stats.reduce(
			(sum, { total_reads_processed: n }) => sum + Number(n),
			0,
		);
	};
	const queueBefore = await cache.call("LLEN", QUEUE);
	const readsBefore = await reads();
	await run(tools.benchtool, loadArgs(side, spec));
	await sleep(200);
	const roundTrips = (await reads()) - readsBefore - 2;
	await collectRows(queueBefore, requests, kinds[kind].tokens);
	for (const port of redisPorts(side.pid)) {
		ports.add(port);
	}
	const shapes = {};
	let total = 0;
	let mirror = 0;
	for (const monitor of monitors) {
		monitor.close();
		for (const line of monitor.lines) {
			const match = /^[\d.]+ \[\d+ 127\.0\.0\.1:(\d+)\] (.*)$/s.exec(line);
			if (match && ports.has(match[1])) {
				// Refreshed on a timer, not per request, so they are counted apart.
				if (match[2].includes('"swr:v2:')) {
					mirror++;
					continue;
				}
				total++;
				const shape = commandShape(match[2]);
				shapes[shape] = (shapes[shape] ?? 0) + 1 / requests;
			}
		}
	}
	for (const shape of Object.keys(shapes)) {
		shapes[shape] = round(shapes[shape]);
	}
	return {
		commands: round(total / requests),
		fallback_copy_commands: round(mirror / requests),
		round_trips: round(roundTrips / requests),
		shapes,
	};
}

async function redisScenario() {
	const details = {};
	for (const kind of ["json", "stream"]) {
		details[kind] = {};
		for (const side of sides) {
			details[kind][side.label] = await countRedis(side, kind);
		}
		const [left, right] = sides.map(({ label }) => details[kind][label].shapes);
		details[kind].differences = [
			...new Set([...Object.keys(left), ...Object.keys(right)]),
		]
			.filter(
				(shape) => Math.abs((left[shape] ?? 0) - (right[shape] ?? 0)) > 0.1,
			)
			.map((shape) => ({
				command: shape,
				[sides[0].label]: left[shape] ?? 0,
				[sides[1].label]: right[shape] ?? 0,
			}));
	}
	results.details.redis = details;
}

async function coldStart(key) {
	const details = Object.fromEntries(
		sides.map(({ label }) => [label, { ready: [], first_completion: [] }]),
	);
	// Repetition 0 only fills the file cache.
	for (let rep = 0; rep <= opts.reps; rep++) {
		for (const side of rep % 2 ? sides.toReversed() : sides) {
			await startGateway(side);
			const reply = await chatOnce(side, jsonBody, key);
			const firstMs = performance.now() - side.spawnedAt;
			if (reply.status !== 200 || !reply.text.includes(EXPECT)) {
				throw new Error(
					`${side.label}: first completion failed: ${reply.status} ${reply.text.slice(0, 300)}`,
				);
			}
			if (rep > 0) {
				details[side.label].ready.push(round(side.readyMs));
				details[side.label].first_completion.push(round(firstMs));
			}
			await stopGateway(side);
		}
		log(`cold start ${rep}/${opts.reps}`);
	}
	results.details.cold_start_ms = details;
}

async function memory() {
	const details = Object.fromEntries(
		sides.map(({ label }) => [label, { idle: [], load: [], after: [] }]),
	);
	const settle = quick ? 2000 : 10_000;
	for (let rep = 0; rep < opts.rounds; rep++) {
		for (const side of rep % 2 ? sides.toReversed() : sides) {
			await startGateway(side);
			await sleep(settle);
			details[side.label].idle.push(procstat(side.pid));
			await send(side, { kind: "json", conns: 64, requests: opts.warmup });
			await resetLimits();
			const stopWatching = watch(tools.procstat, side.pid, 100);
			await send(side, { kind: "json", conns: 64, seconds: opts.duration });
			const samples = await stopWatching();
			details[side.label].load.push({
				rss_mb: round(median(samples.map(({ rss_mb }) => rss_mb))),
				footprint_mb: round(median(samples.map((s) => s.footprint_mb))),
				peak_footprint_mb: samples.at(-1).peak_footprint_mb,
			});
			await sleep(settle);
			details[side.label].after.push(procstat(side.pid));
			await stopGateway(side);
			log(
				`memory ${rep + 1}/${opts.rounds} ${side.label}: idle ${details[side.label].idle.at(-1).rss_mb} MB, load ${details[side.label].load.at(-1).rss_mb} MB, after ${details[side.label].after.at(-1).rss_mb} MB`,
			);
		}
	}
	results.details.memory = details;
}

const diskMb = (path) =>
	Number(capture("du", ["-skA", path]).split("\t")[0]) / 1024;

/** Size of the files the TypeScript gateway actually opens to start and serve a completion. */
async function loadedMb(side, key) {
	const list = join(scratch, "loaded-files.list");
	await startGateway({
		...side,
		label: `${side.label}-size`,
		env: {
			...side.env,
			NODE_EXTRA: `--import ${join(root, "apps/gateway-blood/bench/loaded-files.mjs")}`,
			BENCH_LOADED_FILES: list,
		},
	}).then(async (traced) => {
		const queueBefore = await cache.call("LLEN", QUEUE);
		await chatOnce(traced, jsonBody, key);
		await collectRows(queueBefore, 1, 16);
		await stopGateway(traced);
	});
	const files = readFileSync(list, "utf8").split("\n");
	return round(
		files.reduce((sum, file) => sum + statSync(file).size, 0) / 2 ** 20,
	);
}

async function artifactSize(key) {
	const details = {};
	for (const side of sides) {
		if (side.kind === "ts") {
			// Exactly what infra/split.dockerfile copies into the gateway image.
			const target = join(scratch, "deploy-ts");
			if (opts.refresh_size || !existsSync(join(target, "dist/serve.js"))) {
				execFileSync("rm", ["-rf", target]);
				execFileSync(
					"pnpm",
					["--filter=gateway", "--prod", "deploy", "--legacy", target],
					{ cwd: root, stdio: ["ignore", 2, 2] },
				);
			}
			details[side.label] = {
				total_mb: round(diskMb(target)),
				dist_mb: round(diskMb(join(target, "dist"))),
				node_modules_mb: round(diskMb(join(target, "node_modules"))),
				loaded_mb: await loadedMb(side, key),
				runtime_mb: round(statSync(process.execPath).size / 2 ** 20),
				files: capture("find", [target, "-type", "f"], {
					maxBuffer: 2 ** 28,
				}).split("\n").length,
			};
			continue;
		}
		await startGateway(side);
		const executable = capture("ps", ["-o", "comm=", "-p", String(side.pid)]);
		await stopGateway(side);
		if (!existsSync(executable) || !existsSync(bloodCatalogue)) {
			note(`no size for ${side.label}: binary or catalogue.json not found`);
			continue;
		}
		const parts = [executable, bloodCatalogue].map(
			(path) => statSync(path).size / 2 ** 20,
		);
		details[side.label] = {
			total_mb: round(parts[0] + parts[1]),
			binary_mb: round(parts[0]),
			catalogue_mb: round(parts[1]),
			binary: basename(executable),
			files: 2,
		};
	}
	results.details.artifact = details;
}

/** Shows that neither the mock provider nor the load generator is what gets measured. */
async function calibrate() {
	const loads = { json: [], stream: [], wrk: [] };
	const seconds = Math.min(2, opts.duration);
	for (let index = 0; index < 3; index++) {
		const probe = async (spec) =>
			JSON.parse(await run(tools.benchtool, loadArgs(direct, spec)));
		loads.json.push(await probe({ kind: "json", conns: 64, seconds }));
		loads.stream.push(await probe({ kind: "stream", conns: 32, seconds }));
		loads.wrk.push(await runWrk(direct, { conns: 64, seconds }));
	}
	const rps = (name) => round(median(loads[name].map((load) => load.rps)));
	results.details.headroom = {
		json_direct_rps: rps("json"),
		wrk_direct_rps: rps("wrk"),
		stream_direct_per_s: rps("stream"),
	};
	log(
		`upstream alone: ${rps("json")} JSON/s (wrk: ${rps("wrk")}), ${rps("stream")} streams/s`,
	);
}

/** The same closed loop measured by wrk and by benchtool, on the first gateway. */
async function crossCheckTools() {
	const rows = [];
	for (let index = 0; index < 3; index++) {
		const spec = { kind: "json", conns: 16, seconds: opts.duration };
		await prepare(sides[0], spec);
		const queueBefore = await cache.call("LLEN", QUEUE);
		const wrk = await runWrk(sides[0], spec);
		await collectRows(queueBefore, wrk.requests, 16);
		await prepare(sides[0], spec);
		const own = await send(sides[0], spec);
		rows.push({
			wrk_rps: round(wrk.rps),
			loadgen_rps: round(own.rps),
			wrk_p50_ms: round(wrk.latency.p50_ms),
			loadgen_p50_ms: round(own.latency.p50_ms),
		});
	}
	results.details.tool_cross_check = rows;
}

function cells() {
	const seconds = opts.duration;
	const list = [];
	if (selected.has("json")) {
		for (const conns of opts.conns.split(",").map(Number)) {
			list.push({
				id: `json.c${conns}`,
				targets: sides,
				spec: { kind: "json", conns, seconds },
			});
		}
	}
	if (selected.has("endpoints")) {
		for (const kind of Object.keys(ENDPOINTS)) {
			list.push({
				id: `endpoint.${kind}`,
				targets: sides,
				spec: { kind, conns: 64, seconds },
			});
		}
	}
	if (selected.has("overhead")) {
		list.push({
			id: "overhead",
			targets: [...sides, direct],
			spec: { kind: "json", conns: 1, seconds },
		});
	}
	if (selected.has("cpu")) {
		list.push({
			id: "cpu",
			targets: sides,
			spec: { kind: "json", conns: 64, seconds, rate: opts.rate },
		});
	}
	if (selected.has("stream")) {
		list.push({
			id: "stream",
			targets: sides,
			spec: { kind: "stream", conns: 32, seconds },
		});
	}
	if (selected.has("paced")) {
		for (const conns of opts.streams.split(",").map(Number)) {
			list.push({
				id: `paced.s${conns}`,
				targets: [...sides, direct],
				spec: {
					kind: "paced",
					conns,
					seconds: pacedSeconds + seconds,
					stagger: pacedSeconds,
				},
			});
		}
	}
	return list;
}

function save() {
	results.summary = summarize(results);
	writeFileSync(
		join(outDir, "results.json"),
		`${JSON.stringify(results, null, "\t")}\n`,
	);
	writeFileSync(join(outDir, "results.md"), renderMarkdown(results));
}

/** Measures once more what was spoiled, for example by another program. The spoiled run stays in the results. */
async function repair() {
	const spoiled = results.runs.filter((run) => !run.valid && !run.repeated);
	const isLong = ({ cell }) => cell.startsWith("long.");
	const again = async (run, measureAgain) => {
		await measureAgain(
			[...sides, direct].find(({ label }) => label === run.side),
		);
		run.repeated = results.runs.at(-1).valid;
		save();
	};
	for (const run of spoiled.filter(isLong)) {
		await again(run, (side) =>
			measureLong(run.cell.slice("long.".length), side, run.round),
		);
	}
	for (const side of sides) {
		await startGateway(side);
	}
	for (const side of sides) {
		await warmUp(side);
	}
	const plan = cells();
	for (const run of spoiled.filter((other) => !isLong(other))) {
		const cell = plan.find(({ id }) => id === run.cell);
		await again(run, (side) => measure(cell, side, run.round));
	}
}

async function main() {
	const [, major] = /^nodejs (\d+)/m.exec(
		readFileSync(join(root, ".tool-versions"), "utf8"),
	);
	if (process.versions.node.split(".")[0] !== major) {
		throw new Error(`run this with Node ${major}, not ${process.version}`);
	}
	sides.forEach(({ kind }) => gatewayScript(kind));
	log(`results: ${outDir}`);
	for (const side of sides) {
		rmSync(join(logsDir, `${side.label}.log`), { force: true });
	}
	cache = await Redis.connect(env.REDIS_PORT);
	storage = await Redis.connect(env.STORAGE_REDIS_PORT);
	redisPids = await Promise.all(
		[cache, storage].map(async (client) =>
			Number((await client.info("server")).process_id),
		),
	);
	seed(opts.tenants);
	const key = readFileSync(keys, "utf8").split("\n")[0];
	upstream = start(tools.benchtool, ["upstream"], {
		log: "upstream.log",
		env: { ...process.env, UPSTREAM_PORT: String(UPSTREAM_PORT) },
	});
	while (!((await upstreamServed().catch(() => -1)) >= 0)) {
		await sleep(20);
	}
	if (opts.repair) {
		await repair();
		await conclude();
		return;
	}
	await calibrate();

	if (selected.has("cold")) {
		await coldStart(key);
		save();
	}
	if (selected.has("memory")) {
		await memory();
		save();
	}

	if (selected.has("size")) {
		await artifactSize(key);
		save();
	}
	if (selected.has("long")) {
		await long();
	}

	const plan = cells();
	if (plan.length || selected.has("redis")) {
		for (const side of sides) {
			await startGateway(side);
		}
	}
	if (plan.length || selected.has("redis")) {
		for (const side of sides) {
			await warmUp(side);
		}
		await checkParity(key);
		if (selected.has("json")) {
			await crossCheckTools();
		}
		save();
	}
	if (selected.has("redis")) {
		await redisScenario();
	}
	for (let index = 0; index < opts.rounds; index++) {
		for (const cell of plan) {
			// A B, then B A: whatever drifts over time hits both sides alike.
			for (const side of index % 2 ? cell.targets.toReversed() : cell.targets) {
				await measure(cell, side, index);
			}
		}
		save();
	}
	await conclude();
}

/** Stops both gateways, writes the results and tells whether they can be used. */
async function conclude() {
	for (const [index, side] of sides.entries()) {
		await stopGateway(side);
		const { binary_sha1, catalogue_sha1 } = results.sides[index];
		const now = hashes(side);
		if (
			now.binary_sha1 !== binary_sha1 ||
			now.catalogue_sha1 !== catalogue_sha1
		) {
			note(`the binary or the catalogue of ${side.label} changed meanwhile`);
		}
	}
	save();
	for (const name of ["results.json", "results.md"]) {
		copyFileSync(join(outDir, name), join(scratch, "results", name));
	}
	process.stdout.write(readFileSync(join(outDir, "results.md"), "utf8"));
	const invalid = results.runs.filter(
		(entry) => !entry.valid && !entry.repeated,
	).length;
	const mismatch = Object.values(results.details.same_response ?? {}).includes(
		false,
	);
	if (invalid || mismatch) {
		log(`${invalid} invalid runs${mismatch ? ", responses differ" : ""}`);
		process.exitCode = 1;
	}
}

process.on("SIGINT", () => {
	killAllNow();
	process.exit(130);
});
process.on("SIGTERM", () => {
	killAllNow();
	process.exit(143);
});

try {
	await main();
} catch (error) {
	note(`stopped early: ${error.message}`);
	save();
	log(error.stack);
	process.exitCode = 1;
} finally {
	await stopAll();
	// Hand the caches back with their normal one-minute lifetime.
	await cache?.call("EVAL", SET_TTL, 0, 60);
	cache?.close();
	storage?.close();
}
