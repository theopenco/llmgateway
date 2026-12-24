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
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const WORKTREE = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../../..",
);
const PRELOAD = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"preload.mjs",
);
const DEV = path.join(WORKTREE, "apps/gateway-blood/dev");
const CONTEXT = path.join(WORKTREE, ".context/blood");
export const SCRATCH = path.join(CONTEXT, "parity");

const { Redis } = createRequire(
	path.join(WORKTREE, "packages/cache/package.json"),
)("ioredis");
export const pg = createRequire(
	path.join(WORKTREE, "packages/db/package.json"),
)("pg");

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

export function portsOf(shard) {
	const upstream = 15799 - 4 * shard;
	return {
		redis: { main: 15521 + 2 * shard, storage: 15571 + 2 * shard },
		redisProxy: 15522 + 2 * shard,
		// Requests meant for https arrive two below; the odd ones between belong to the fault proxies.
		upstream,
		upstreamProxy: upstream - 1,
		// The fallback of a side listens 10 higher, the second process of a fault 20 higher.
		sides: [15711 + 2 * shard, 15712 + 2 * shard],
	};
}

const DATABASE_SERVER = "postgres://postgres@127.0.0.1:6332";
export const SHARED_DATABASE = `${DATABASE_SERVER}/db`;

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
export async function privateDatabase(shard) {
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
	const url = `${DATABASE_SERVER}/${name}`;
	const skipped = LEFT_EMPTY.map((table) => `--exclude-table-data='${table}'`);
	await promisify(execFile)("bash", [
		"-c",
		`set -o pipefail; . "${DEV}/stackvars.sh"; pg_dump -x -O ${skipped.join(" ")} "${SHARED_DATABASE}" | psql -q -v ON_ERROR_STOP=1 "${url}"`,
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
		const deadline = Date.now() + 30_000;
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
const LOCALHOST_ONLY = `(version 1)
(allow default)
(deny network-outbound (remote ip))
(allow network-outbound (remote ip "localhost:*"))
`;

const BLOOD_BINARY =
	process.env.GATEWAY_BLOOD_BIN ??
	path.join(WORKTREE, "apps/gateway-blood/bin/gateway");
/** The catalogue copied beside the binary, or else the exported one. */
const BLOOD_CATALOGUE =
	process.env.GATEWAY_CATALOGUE ??
	["bin/catalogue.json", "catalogue.json"]
		.map((file) => path.join(WORKTREE, "apps/gateway-blood", file))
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
	}
	return copies;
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

export async function startGateway(
	processes,
	{ kind, label, port, scripts, upstreamPort, fallbackUrl, redirected, shard },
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
	const sandbox = path.join(SCRATCH, "localhost-only.sb");
	writeFileSync(sandbox, LOCALHOST_ONLY);
	return await processes.spawn(
		label,
		"sandbox-exec",
		["-f", sandbox, "bash", script],
		{
			port,
			env: {
				GATEWAY_PORT: String(port),
				METRICS_PORT: String(port + 5000),
				UPSTREAM_PORT: String(upstreamPort),
				GATEWAY_DEBUG_PATH: "1",
				...(fallbackUrl ? { GATEWAY_FALLBACK_URL: fallbackUrl } : {}),
				...(kind === "blood" ? bloodCopy(shard) : {}),
				// How each side sends every provider's requests to the scripted one.
				...(redirected &&
					(kind === "blood"
						? { GATEWAY_PROVIDER_PROXY: `http://127.0.0.1:${upstreamPort}` }
						: { NODE_EXTRA: `--import ${PRELOAD}` })),
			},
		},
	);
}
