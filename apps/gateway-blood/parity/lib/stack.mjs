// Starts and stops everything a run needs, and gives access to the workspace's own ioredis and pg.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	createWriteStream,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const PACKAGE = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
/** The checkout whose built TypeScript is compared, for when this package is in one without the rest. */
export const WORKTREE =
	process.env.PARITY_WORKTREE ?? path.resolve(PACKAGE, "../..");
export const PRELOAD = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"preload.mjs",
);
const DEV = path.join(PACKAGE, "dev");
const CONTEXT =
	process.env.PARITY_SCRATCH ?? path.join(WORKTREE, ".context/blood");
export const SCRATCH = path.join(CONTEXT, "parity");

const { Redis } = createRequire(
	path.join(WORKTREE, "packages/cache/package.json"),
)("ioredis");
export const pg = createRequire(
	path.join(WORKTREE, "packages/db/package.json"),
)("pg");

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Reads until the answer stays the same for half a second, or for two on a machine that has more to do than it can:
 * what a gateway writes after its answer comes later there.
 */
export async function settled(read) {
	const wanted = os.loadavg()[0] > os.availableParallelism() ? 20 : 4;
	for (let last, same = 0; ;) {
		await sleep(100);
		const now = await read();
		same = now === last ? same + 1 : 0;
		if (same >= wanted) {
			return now;
		}
		last = now;
	}
}

/**
 * Settings both gateways get on top of gateway-env.sh. Production waits 10 and 20 minutes for a
 * provider and explores another route on 1% of requests, which shows in the log row; a comparison
 * needs short timeouts and exploration that is either always off or always on.
 */
export function runEnvironment({ slow = false, explore = false } = {}) {
	return {
		...(slow ? {} : { AI_TIMEOUT_MS: 2000, AI_STREAMING_TIMEOUT_MS: 3000 }),
		EXPLORATION_RATE: explore ? 1 : 0,
	};
}

/** Several shards run side by side, so each has servers of its own. */
export const MAX_SHARDS = 5;
/** Several checkouts run side by side too: each slot has a thousand ports and its own databases. */
const SLOT = Number(process.env.PARITY_SLOT ?? 0);

export function portsOf(shard) {
	const first = 15000 + 1000 * SLOT;
	const upstream = first + 799 - 4 * shard;
	return {
		redis: { main: first + 521 + 2 * shard, storage: first + 571 + 2 * shard },
		redisProxy: first + 522 + 2 * shard,
		// Requests meant for https arrive two below; the odd ones between belong to the fault proxies.
		upstream,
		upstreamProxy: upstream - 1,
		// The gateway behind a fault listens 10 higher.
		sides: [first + 711 + 2 * shard, first + 712 + 2 * shard],
	};
}

const DATABASE_SERVER = "postgres://postgres@127.0.0.1:6332";
export const SHARED_DATABASE = `${DATABASE_SERVER}/${process.env.PARITY_DATABASE || "db"}`;

/** Tables that only fill dashboards, the metrics the routing cases write themselves, and what points to a log row. */
const LEFT_EMPTY = [
	"*_hourly*",
	"log",
	"video_job",
	"model_history*",
	"model_provider_mapping_history*",
];

/**
 * A database of its own for every shard, copied from the shared one. Cases change tenants, rate limits
 * and routing metrics, and other tools must neither see that nor disturb it. A second run of the same
 * shard waits for the first; the returned client holds the lock until it ends.
 */
export async function privateDatabase(index) {
	const shard = 10 * SLOT + index;
	const lock = new pg.Client({
		connectionString: `${DATABASE_SERVER}/postgres`,
	});
	await lock.connect();
	const { rows } = await lock.query(
		"select pg_try_advisory_lock(7272389, $1) as free",
		[shard],
	);
	if (!rows[0].free) {
		console.log(`waiting for another parity run of shard ${shard + 1}…`);
		await lock.query("select pg_advisory_lock(7272389, $1)", [shard]);
	}
	const name = `parity_${shard + 1}`;
	await lock.query(`drop database if exists ${name} with (force)`);
	await lock.query(`create database ${name}`);
	// As in production, so that times Postgres fills in are what the gateways take them for.
	await lock.query(`alter database ${name} set timezone to 'UTC'`);
	const url = `${DATABASE_SERVER}/${name}`;
	await promisify(execFile)("bash", [
		path.join(PACKAGE, "parity/lib/copy-database.sh"),
		SHARED_DATABASE,
		url,
		...LEFT_EMPTY,
	]);
	return { url, lock };
}

export function connectRedis(port) {
	return new Redis({ host: "127.0.0.1", port, maxRetriesPerRequest: 2 });
}

export async function portInUse(port) {
	return await new Promise((resolve) => {
		const socket = net.connect({ host: "127.0.0.1", port });
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
	});
}

/** Owns the child processes of one harness run. */
export class Processes {
	constructor() {
		this.children = [];
		mkdirSync(path.join(SCRATCH, "logs"), { recursive: true });
	}

	async spawn(label, command, args, { env = {}, port } = {}) {
		if (await portInUse(port)) {
			throw new Error(`port ${port} for ${label} is already in use`);
		}
		const logPath = path.join(SCRATCH, "logs", `${label}.log`);
		const log = createWriteStream(logPath);
		const child = spawn(command, args, {
			cwd: SCRATCH,
			env: { ...process.env, ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		child.stdout.pipe(log, { end: false });
		child.stderr.pipe(log, { end: false });
		const entry = { label, child, port, exited: undefined };
		child.on("exit", (code, signal) => (entry.exited = signal ?? code));
		this.children.push(entry);
		// Several of these may start side by side on a busy machine.
		const deadline = Date.now() + 180_000;
		while (!(await portInUse(port))) {
			if (entry.exited !== undefined || Date.now() > deadline) {
				throw new Error(
					`${label} did not start (${entry.exited ?? "timeout"}); see ${logPath}`,
				);
			}
			await sleep(50);
		}
		return entry;
	}

	/** Runs a program to its end, with its output in `logPath` and each line of it given to `onLine`. */
	async runToEnd(command, args, logPath, onLine) {
		const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
		const entry = { label: args[0], child, cleansUp: true };
		this.children.push(entry);
		const log = createWriteStream(logPath);
		child.stderr.pipe(log, { end: false });
		for await (const line of createInterface({ input: child.stdout })) {
			log.write(`${line}\n`);
			onLine(line);
		}
		if (child.exitCode === null && child.signalCode === null) {
			await new Promise((resolve) => child.once("exit", resolve));
		}
		entry.exited = child.exitCode ?? child.signalCode;
	}

	async stop(entry) {
		if (entry.exited === undefined) {
			entry.child.kill("SIGTERM");
			for (let i = 0; i < 60 && entry.exited === undefined; i++) {
				await sleep(50);
			}
			if (entry.exited === undefined) {
				entry.child.kill("SIGKILL");
			}
		}
		this.children = this.children.filter((other) => other !== entry);
	}

	async stopAll() {
		await Promise.all(this.children.map((entry) => this.stop(entry)));
	}

	killNow() {
		for (const { child, exited, cleansUp } of this.children) {
			if (exited === undefined) {
				// Another harness process has gateways of its own to end first.
				child.kill(cleansUp ? "SIGTERM" : "SIGKILL");
			}
		}
	}
}

/**
 * The start scripts read their ports from `stackvars.sh`, which always says 15379. A copy of the
 * scripts with the ports, the database and `environment` changed lets the harness run on servers of
 * its own, so a benchmark or another agent neither pollutes MONITOR nor loses its data to a flush.
 * A setting that is `undefined` is removed.
 */
export function prepareScripts(name, { redisPort, databaseUrl }, environment) {
	const dir = path.join(SCRATCH, `scripts-${name}`);
	mkdirSync(dir, { recursive: true });
	const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
	for (const file of [
		"stackvars.sh",
		"gateway-env.sh",
		"ts-gateway.sh",
		"blood-gateway.sh",
	]) {
		const source = path.join(DEV, file);
		if (!existsSync(source)) {
			continue;
		}
		let text = readFileSync(source, "utf8");
		if (file === "stackvars.sh") {
			// The copy would look for the worktree around itself.
			text += `export WT="${WORKTREE}"\nexport BENCH_ROOT="${CONTEXT}"\n`;
			text += `export REDIS_PORT=${redisPort.main}\nexport STORAGE_REDIS_PORT=${redisPort.storage}\n`;
			text += `export DATABASE_URL=${quote(databaseUrl)}\n`;
		}
		if (file === "gateway-env.sh") {
			for (const [key, value] of Object.entries(environment)) {
				text +=
					value === undefined
						? `unset ${key}\n`
						: `export ${key}=${quote(value)}\n`;
			}
		}
		writeFileSync(path.join(dir, file), text);
		chmodSync(path.join(dir, file), 0o755);
	}
	return dir;
}

export async function startRedis(processes, label, port) {
	return await processes.spawn(
		label,
		"redis-server",
		[
			"--port",
			String(port),
			"--bind",
			"127.0.0.1",
			"--save",
			"",
			"--appendonly",
			"no",
		],
		{ port },
	);
}

/**
 * Not every provider call goes to LLM_OPENAI_BASE_URL (a customer's own key without a base URL goes
 * to api.openai.com), so the kernel keeps both gateways on this machine whatever a case does.
 */
export const LOCALHOST_ONLY = `(version 1)
(allow default)
(deny network-outbound (remote ip))
(allow network-outbound (remote ip "localhost:*"))
`;

const BLOOD_BINARY =
	process.env.GATEWAY_BLOOD_BIN ?? path.join(PACKAGE, "bin/gateway");
/** The catalogue copied beside the binary, or else the exported one. */
const BLOOD_CATALOGUE =
	process.env.GATEWAY_CATALOGUE ??
	["bin/catalogue.json", "catalogue.json"]
		.map((file) => path.join(PACKAGE, file))
		.find((file, index) => index === 1 || existsSync(file));
let copies;

/** One copy per run, so a rebuild while the cases run does not change what they test. */
function bloodCopy(shard) {
	if (!copies) {
		copies = {
			GATEWAY_BLOOD_BIN: path.join(SCRATCH, `blood-under-test-${shard}`),
			GATEWAY_CATALOGUE: path.join(
				SCRATCH,
				`catalogue-under-test-${shard}.json`,
			),
		};
		rmSync(copies.GATEWAY_BLOOD_BIN, { force: true });
		copyFileSync(BLOOD_BINARY, copies.GATEWAY_BLOOD_BIN);
		chmodSync(copies.GATEWAY_BLOOD_BIN, 0o755);
		copyFileSync(BLOOD_CATALOGUE, copies.GATEWAY_CATALOGUE);
		// The gateway looks for it beside the catalogue, which can be there already.
		const tokens = path.join(path.dirname(BLOOD_CATALOGUE), "tokens.bin");
		if (path.dirname(tokens) !== path.resolve(SCRATCH)) {
			// Other shards read it while this one starts.
			const copy = path.join(SCRATCH, `tokens-${shard}.bin`);
			copyFileSync(tokens, copy);
			renameSync(copy, path.join(SCRATCH, "tokens.bin"));
		}
	}
	return copies;
}

/** Switches models on again that the catalogue has switched off, see revive.mjs. */
const REVIVE = path.join(path.dirname(PRELOAD), "revive.mjs");
const EXPORTER =
	process.env.PARITY_EXPORTER ??
	path.join(PACKAGE, "scripts/export-catalogue.mjs");
let revived;

/** The catalogue Blood gets when the TypeScript gateway runs with revive.mjs. */
function revivedCatalogue(shard) {
	if (!revived) {
		revived = path.join(SCRATCH, `catalogue-revived-${shard}.json`);
		execFileSync("node", ["--import", REVIVE, EXPORTER, revived], {
			env: { ...process.env, PARITY_WORKTREE: WORKTREE },
		});
	}
	return revived;
}

const git = (...args) =>
	execFileSync("git", args, { cwd: WORKTREE, encoding: "utf8" }).trim();
const commit = git("rev-parse", "HEAD");
const dirty = git("status", "--short") !== "";

/** What a run compared. The hashes are null when it did not start a Blood gateway itself. */
export function versionsUnderTest() {
	const sha1 = (file) =>
		file ? createHash("sha1").update(readFileSync(file)).digest("hex") : null;
	return {
		commit,
		dirty,
		binary_sha1: sha1(copies?.GATEWAY_BLOOD_BIN),
		catalogue_sha1: sha1(copies?.GATEWAY_CATALOGUE),
	};
}

/** Links to videos are signed, and Google's storage is the scripted provider. */
async function videoEnvironment(upstreamPort, label) {
	// Both need this file themselves.
	const { LINK_SECRET } = await import("./links.mjs");
	const { SERVICE_ACCOUNT } = await import("./providers.mjs");
	const credentials = path.join(SCRATCH, `service-account-${label}.json`);
	writeFileSync(credentials, SERVICE_ACCOUNT);
	return {
		LLM_VIDEO_CONTENT_JWT_SECRET: LINK_SECRET,
		GATEWAY_URL: "https://gateway.example.com",
		GOOGLE_APPLICATION_CREDENTIALS: credentials,
		STORAGE_EMULATOR_HOST: `http://127.0.0.1:${upstreamPort}`,
		// Where a machine in Google's cloud asks who it is.
		GCE_METADATA_HOST: `127.0.0.1:${upstreamPort}`,
	};
}

export async function startGateway(
	processes,
	{ kind, label, port, scripts, upstreamPort, redirected, revives, shard },
) {
	const script = path.join(
		scripts,
		kind === "blood" ? "blood-gateway.sh" : "ts-gateway.sh",
	);
	if (!existsSync(script)) {
		throw new Error(
			`${path.join(DEV, path.basename(script))} does not exist yet`,
		);
	}
	return await processes.spawn(
		label,
		"sandbox-exec",
		["-p", LOCALHOST_ONLY, "bash", script],
		{
			port,
			env: {
				GATEWAY_PORT: String(port),
				// Among the thousand ports of the slot too.
				METRICS_PORT: String(port + 100),
				UPSTREAM_PORT: String(upstreamPort),
				// With spans both ask Google for a token every few seconds, in the middle of any case. observe.mjs compares spans.
				...{ OTEL_SAMPLE_RATE: "0", OTEL_ERROR_SAMPLE_RATE: "0" },
				...(await videoEnvironment(upstreamPort, label)),
				// What the tools of the MCP server call: this gateway, and the platform's API, whose part the scripted provider plays.
				GATEWAY_BACKEND_URL: `http://127.0.0.1:${port}`,
				API_BACKEND_URL: `http://127.0.0.1:${upstreamPort}`,
				...(kind === "blood" ? bloodCopy(shard) : {}),
				...(kind === "blood" && revives
					? { GATEWAY_CATALOGUE: revivedCatalogue(shard) }
					: {}),
				PARITY_WORKTREE: WORKTREE,
				// How each side sends every provider's requests to the scripted one.
				...(redirected &&
					(kind === "blood"
						? { GATEWAY_PROVIDER_PROXY: `http://127.0.0.1:${upstreamPort}` }
						: {
								NODE_EXTRA: `--import ${PRELOAD}${revives ? ` --import ${REVIVE}` : ""}`,
							})),
			},
		},
	);
}
