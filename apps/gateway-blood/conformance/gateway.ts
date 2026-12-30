import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { get } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { LOG_QUEUE, redisClient } from "@llmgateway/cache";

import { relayPort } from "./relay.js";

import type { ChildProcess } from "node:child_process";
import type { AddressInfo, Socket } from "node:net";

/** A test may stop its clock. */
const realTimeout = globalThis.setTimeout;
const realInterval = globalThis.setInterval;

/**
 * The gateway the tests talk to: a process of its own with the environment the test has set at that moment.
 * It starts with the first request and again whenever a test changed a variable.
 */
interface Running {
	child: ChildProcess;
	port: number;
	environment: string;
	/** Ends the move of log rows, after a last one. */
	stopMoving: () => Promise<void>;
}

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const TARGET = process.env.CONFORMANCE_TARGET ?? "blood";
const LOG = process.env.CONFORMANCE_LOG;
/** Set by the test runner and different in each of its processes. */
const NOISE =
	/^(?:VITEST|npm_|PNPM_|CONFORMANCE_|TEST$|_$|SHLVL$|PWD$|OLDPWD$)/;

let running: Running | undefined;

/** A process of its own that ends the gateway when this one is killed, which happens to tests that take too long. */
const reaper = spawn(
	"/bin/sh",
	[
		"-c",
		'while read -r pid; do last=$pid; done; [ "$last" -gt 0 ] && kill -9 "$last"',
	],
	{ stdio: ["pipe", "ignore", "ignore"], detached: true },
);
reaper.unref();
(reaper.stdin as Socket).unref();

function environment(): Record<string, string> {
	const own: Record<string, string> = {};
	for (const name of Object.keys(process.env).sort()) {
		const value = process.env[name];
		if (value !== undefined && !NOISE.test(name)) {
			own[name] = value;
		}
	}
	delete own.PORT;
	// TypeScript tries no other routes by chance while it is tested.
	own.EXPLORATION_RATE ??= "0";
	if (own.GATEWAY_REGION === "eu" && !own.STORAGE_REDIS_HOST) {
		// Only a gateway that starts asks for the second Redis. Inside the test's process it is the first one.
		own.STORAGE_REDIS_HOST = own.REDIS_HOST ?? "127.0.0.1";
		own.STORAGE_REDIS_PORT = own.REDIS_PORT ?? "6379";
		own.STORAGE_REDIS_DB = own.REDIS_DB ?? "0";
	}
	return own;
}

async function freePort(): Promise<number> {
	return await new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			server.close(() => resolve(port));
		});
	});
}

async function answers(port: number): Promise<boolean> {
	return await new Promise((resolve) => {
		const socket = connect({ host: "127.0.0.1", port });
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
	});
}

const pause = (ms: number) =>
	new Promise((resolve) => {
		realTimeout(resolve, ms);
	});

/** Gives it a second to find Postgres and Redis. A test may have seen to it that they do not answer. */
async function settles(port: number): Promise<void> {
	const until = performance.now() + 1000;
	while (performance.now() < until) {
		const status = await new Promise<number | undefined>((resolve) => {
			get({ host: "127.0.0.1", port, agent: false }, (answer) => {
				answer.resume();
				resolve(answer.statusCode);
			}).once("error", () => resolve(undefined));
		});
		if (status === 200) {
			return;
		}
		await pause(5);
	}
}

/**
 * The tools of the MCP server ask over the relay as well, or the `fetch` of a test never sees their calls. The gateway goes
 * without TLS only to an address named as one of its own, so that is the variable the relay's address is given in.
 */
function toolsOverRelay(
	env: Record<string, string>,
	relay: string,
): Record<string, string> {
	const own = { ...env };
	const over = (place: string) => `${relay}/${encodeURIComponent(place)}`;
	if (/^https:\/\/(?!api\.llmgateway\.io)/.test(own.MCP_GATEWAY_URL ?? "")) {
		own.GATEWAY_BACKEND_URL = over(own.MCP_GATEWAY_URL);
		delete own.MCP_GATEWAY_URL;
	} else if (/^https?:\/\//.test(own.GATEWAY_BACKEND_URL ?? "")) {
		own.GATEWAY_BACKEND_URL = over(own.GATEWAY_BACKEND_URL);
	}
	if (/^https?:\/\//.test(own.API_BACKEND_URL ?? "")) {
		own.API_BACKEND_URL = over(own.API_BACKEND_URL);
	}
	return own;
}

/** Between the look for a free port and the gateway that listens on it somebody else may take it. */
const TAKEN = /cannot listen on port|EADDRINUSE/;

async function start(own: Record<string, string>): Promise<Running> {
	for (let tries = 1; ; tries++) {
		try {
			return await startOnce(own);
		} catch (error) {
			if (tries === 5 || !TAKEN.test(String(error))) {
				throw error;
			}
		}
	}
}

/**
 * The queue of the log rows is named after `NODE_ENV`. A test that changes it goes on emptying the queue of its own process,
 * so the rows are moved there.
 */
function movesLogRows(stage = "undefined"): () => Promise<void> {
	const from = `log_queue_${stage}`;
	if (from === LOG_QUEUE) {
		return async () => {};
	}
	const move = async () => {
		let row: string | null;
		do {
			row = await redisClient.rpoplpush(from, LOG_QUEUE);
		} while (row !== null);
	};
	const timer = realInterval(() => {
		move().catch(() => {});
	}, 50);
	timer.unref();
	return async () => {
		clearInterval(timer);
		await move();
	};
}

async function startOnce(own: Record<string, string>): Promise<Running> {
	const port = await freePort();
	const relay = `http://127.0.0.1:${await relayPort()}`;
	const env = {
		...own,
		GATEWAY_PORT: String(port),
		METRICS_PORT: String(await freePort()),
	};
	const child =
		TARGET === "ts"
			? spawn(
					process.execPath,
					["--import", at("./preload.mjs"), at("../../gateway/dist/serve.js")],
					{
						env: {
							...env,
							CONFORMANCE_RELAY: relay,
							// It starts once for every test.
							NODE_COMPILE_CACHE: join(tmpdir(), "conformance-compiled"),
						},
					},
				)
			: spawn(process.env.GATEWAY_BLOOD_BIN ?? at("../bin/gateway"), [], {
					env: {
						...toolsOverRelay(env, relay),
						// Services of our own are called without the proxy.
						...Object.fromEntries(
							["LLM_CONTENT_FILTER_INTERNAL_URL", "LLM_MODERATION_URL"]
								.filter((name) => env[name])
								.map((name) => [
									name,
									`${relay}/${encodeURIComponent(env[name])}`,
								]),
						),
						GATEWAY_CATALOGUE:
							process.env.GATEWAY_CATALOGUE ?? at("../catalogue.json"),
						GATEWAY_PROVIDER_PROXY: relay,
					},
				});
	reaper.stdin.write(`${child.pid ?? 0}\n`);
	let said = "";
	for (const stream of [child.stdout, child.stderr]) {
		stream.on("data", (chunk: Buffer) => {
			said = (said + chunk.toString()).slice(-4000);
			if (LOG) {
				appendFileSync(LOG, chunk);
			}
		});
	}
	const deadline = Date.now() + 30_000;
	while (!(await answers(port))) {
		if (child.exitCode !== null || Date.now() > deadline) {
			child.kill("SIGKILL");
			throw new Error(`the gateway did not start: ${said}`);
		}
		await pause(TARGET === "ts" ? 50 : 5);
	}
	// Whoever has the port instead answers there too.
	await pause(5);
	if (child.exitCode !== null) {
		throw new Error(`the gateway did not start: ${said}`);
	}
	await settles(port);
	return {
		child,
		port,
		environment: JSON.stringify(own),
		stopMoving: movesLogRows(own.NODE_ENV),
	};
}

/** Ends the process. What it still had to write gets a moment. */
export async function stopGateway(
	patienceMs = TARGET === "ts" ? 300 : 1000,
): Promise<boolean> {
	const old = running;
	running = undefined;
	if (!old || old.child.exitCode !== null || old.child.signalCode !== null) {
		await old?.stopMoving();
		return true;
	}
	let hasEnded = false;
	const gone = new Promise<void>((resolve) => {
		old.child.once("exit", () => {
			hasEnded = true;
			resolve();
		});
	});
	old.child.kill("SIGTERM");
	await Promise.race([gone, pause(patienceMs)]);
	const isInTime = hasEnded;
	old.child.kill("SIGKILL");
	await gone;
	reaper.stdin.write("0\n");
	await old.stopMoving();
	return isInTime;
}

export async function gatewayPort(): Promise<number> {
	const own = environment();
	if (running && running.environment !== JSON.stringify(own)) {
		await stopGateway();
	}
	running ??= await start(own);
	return running.port;
}
