// Starts and stops everything a run needs, and gives access to the workspace's own ioredis and pg.
import { spawn } from "node:child_process";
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
import { fileURLToPath } from "node:url";

export const WORKTREE = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../../..",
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
		for (const { child, exited } of this.children) {
			if (exited === undefined) {
				child.kill("SIGKILL");
			}
		}
	}
}

/**
 * The start scripts read their Redis port from `stackvars.sh`, which always says 15379. A copy of
 * the scripts with the port changed lets the harness run on a Redis of its own, so a benchmark or
 * another agent on 15379 neither pollutes MONITOR nor loses its data to a flush.
 */
export function prepareScripts(redisPort, storagePort, environment) {
	const dir = path.join(SCRATCH, `scripts-${redisPort}`);
	mkdirSync(dir, { recursive: true });
	for (const name of [
		"stackvars.sh",
		"gateway-env.sh",
		"ts-gateway.sh",
		"blood-gateway.sh",
	]) {
		const source = path.join(DEV, name);
		if (!existsSync(source)) {
			continue;
		}
		let text = readFileSync(source, "utf8");
		if (name === "stackvars.sh") {
			// The copy would look for the worktree around itself.
			text += `export WT="${WORKTREE}"\nexport BENCH_ROOT="${CONTEXT}"\n`;
			text += `export REDIS_PORT=${redisPort}\nexport STORAGE_REDIS_PORT=${storagePort}\n`;
		}
		if (name === "gateway-env.sh") {
			for (const [key, value] of Object.entries(environment)) {
				text += `export ${key}=${value}\n`;
			}
		}
		writeFileSync(path.join(dir, name), text);
		chmodSync(path.join(dir, name), 0o755);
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
const BLOOD_CATALOGUE =
	process.env.GATEWAY_CATALOGUE ??
	path.join(WORKTREE, "apps/gateway-blood/bin/catalogue.json");
const COPIES = {
	GATEWAY_BLOOD_BIN: path.join(SCRATCH, "blood-under-test"),
	GATEWAY_CATALOGUE: path.join(SCRATCH, "catalogue-under-test.json"),
};
let copied = false;

/** One copy per run, so a rebuild while the cases run does not change what they test. */
function bloodCopy() {
	if (!copied) {
		rmSync(COPIES.GATEWAY_BLOOD_BIN, { force: true });
		copyFileSync(BLOOD_BINARY, COPIES.GATEWAY_BLOOD_BIN);
		chmodSync(COPIES.GATEWAY_BLOOD_BIN, 0o755);
		copyFileSync(BLOOD_CATALOGUE, COPIES.GATEWAY_CATALOGUE);
		copied = true;
	}
	return COPIES;
}

export async function startGateway(
	processes,
	{ kind, label, port, scripts, upstreamPort, fallbackUrl },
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
				...(kind === "blood" ? bloodCopy() : {}),
			},
		},
	);
}
