// Shared plumbing for the harness: paths, flags, processes, a minimal Redis client, statistics.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	statSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const benchDir = dirname(fileURLToPath(import.meta.url));
export const root = resolve(benchDir, "../../..");
export const devDir = join(root, "apps/gateway-blood/dev");
export const scratch = join(root, ".context/blood/bench");
export const binDir = join(scratch, "bin");
export const logsDir = join(scratch, "logs");
export const keysFile = join(scratch, "keys.list");

/** `--name value` flags; the type of the default decides how a value is read. */
export function options(defaults, argv = process.argv.slice(2)) {
	const parsed = { ...defaults };
	for (let index = 0; index < argv.length; index++) {
		const [flag, inline] = argv[index].split(/=(.*)/s);
		const name = flag.replace(/^--/, "").replaceAll("-", "_");
		if (!flag.startsWith("--") || !(name in defaults)) {
			throw new Error(
				`unknown flag ${flag}; known: ${Object.keys(defaults)
					.map((key) => `--${key.replaceAll("_", "-")}`)
					.join(" ")}`,
			);
		}
		if (typeof defaults[name] === "boolean") {
			parsed[name] = true;
			continue;
		}
		const value = inline ?? argv[++index];
		if (value === undefined) {
			throw new Error(`${flag} needs a value`);
		}
		parsed[name] = typeof defaults[name] === "number" ? Number(value) : value;
		if (Number.isNaN(parsed[name])) {
			throw new Error(`${flag} needs a number`);
		}
	}
	return parsed;
}

let cachedEnv;
/** The environment both gateways get, as gateway-env.sh exports it. */
export function gatewayEnv() {
	cachedEnv ??= Object.fromEntries(
		execFileSync(
			"/bin/bash",
			["-c", `. "${devDir}/gateway-env.sh" && env -0`],
			{ encoding: "utf8" },
		)
			.split("\0")
			.filter(Boolean)
			.map((entry) => entry.split(/=(.*)/s).slice(0, 2)),
	);
	return cachedEnv;
}

export function capture(command, args, extra = {}) {
	const result = spawnSync(command, args, { encoding: "utf8", ...extra });
	return result.status === 0 ? result.stdout.trim() : "";
}

/** Compiles benchtool and procstat when their sources are newer than the binaries. */
export function buildTools() {
	mkdirSync(binDir, { recursive: true });
	const tools = join(benchDir, "tools");
	const stale = (output, sources) =>
		!existsSync(output) ||
		sources.some(
			(source) => statSync(source).mtimeMs > statSync(output).mtimeMs,
		);
	const benchtool = join(binDir, "benchtool");
	if (
		stale(
			benchtool,
			["main.go", "load.go", "hold.go", "upstream.go"].map((name) =>
				join(tools, name),
			),
		)
	) {
		execFileSync("go", ["build", "-o", benchtool, "."], {
			cwd: tools,
			stdio: "inherit",
		});
	}
	const procstat = join(binDir, "procstat");
	const source = join(tools, "procstat/procstat.c");
	if (stale(procstat, [source])) {
		// xcrun picks the SDK that matches the linker; a bare clang may mix two installs.
		const { SDKROOT: _sdk, DEVELOPER_DIR: _developer, ...env } = process.env;
		execFileSync(
			"xcrun",
			["--sdk", "macosx", "clang", "-O2", "-o", procstat, source],
			{ env, stdio: "inherit" },
		);
	}
	return { benchtool, procstat };
}

const children = new Set();

/** Starts a long-running process; everything started here is stopped by stopAll(). */
export function start(command, args, { env, log }) {
	mkdirSync(logsDir, { recursive: true });
	// Appended to, so that a restart keeps what a crashed process wrote.
	const fd = openSync(join(logsDir, log), "a");
	// macOS shells default to 256 descriptors, too few for 1,000 streams with an upstream each.
	const child = spawn(
		"/bin/bash",
		["-c", 'ulimit -n 20000 && exec "$0" "$@"', command, ...args],
		{ env, stdio: ["ignore", fd, fd] },
	);
	child.exited = new Promise((done) => {
		child.once("exit", (code, signal) => {
			children.delete(child);
			done({ code, signal });
		});
	});
	children.add(child);
	return child;
}

export async function stop(child) {
	if (!children.has(child)) {
		return;
	}
	child.kill("SIGTERM");
	const ended = await Promise.race([child.exited, sleep(15_000, "timeout")]);
	if (ended === "timeout") {
		child.kill("SIGKILL");
		await child.exited;
	}
}

export async function stopAll() {
	await Promise.all([...children].map(stop));
}

export function killAllNow() {
	for (const child of children) {
		child.kill("SIGKILL");
	}
}

/** Runs a program to completion and returns its stdout. */
export async function run(command, args, { env = process.env } = {}) {
	const child = spawn(
		"/bin/bash",
		["-c", 'ulimit -n 20000 && exec "$0" "$@"', command, ...args],
		{ env, stdio: ["ignore", "pipe", "pipe"] },
	);
	children.add(child);
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (data) => (stdout += data));
	child.stderr.on("data", (data) => (stderr += data));
	const code = await new Promise((done, fail) => {
		child.once("error", fail);
		child.once("close", done);
	});
	children.delete(child);
	if (code !== 0) {
		throw new Error(`${command} exited with ${code}: ${stderr.slice(0, 500)}`);
	}
	return stdout;
}

/** Samples a process with procstat until stop() is called. */
export function watch(procstat, pid, intervalMs) {
	const child = spawn(procstat, [String(pid), String(intervalMs)], {
		stdio: ["ignore", "pipe", "ignore"],
	});
	children.add(child);
	const samples = [];
	const lines = createInterface({ input: child.stdout });
	lines.on("line", (line) => samples.push(JSON.parse(line)));
	return async () => {
		children.delete(child);
		const closed = new Promise((done) => {
			lines.once("close", done);
		});
		child.kill("SIGKILL");
		await closed;
		return samples;
	};
}

export function request(port, { method = "GET", path = "/", headers, body }) {
	return new Promise((done, fail) => {
		const req = http.request(
			{ host: "127.0.0.1", port, method, path, headers, agent: false },
			(res) => {
				let text = "";
				res.setEncoding("utf8");
				res.on("data", (data) => (text += data));
				res.on("end", () => done({ status: res.statusCode, text }));
				res.on("error", fail);
			},
		);
		req.on("error", fail);
		req.end(body);
	});
}

/** Just enough RESP2 for the harness: commands in order, plus MONITOR's push lines. */
export class Redis {
	static async connect(port) {
		const client = new Redis();
		client.socket = net.connect(port, "127.0.0.1");
		client.socket.setNoDelay(true);
		await new Promise((done, fail) => {
			client.socket.once("connect", done);
			client.socket.once("error", fail);
		});
		client.waiting = [];
		client.buffer = Buffer.alloc(0);
		client.lines = null;
		client.socket.on("data", (data) => {
			client.buffer = client.buffer.length
				? Buffer.concat([client.buffer, data])
				: data;
			client.drain();
		});
		return client;
	}

	drain() {
		let offset = 0;
		while (offset < this.buffer.length) {
			const parsed = parseReply(this.buffer, offset);
			if (!parsed) {
				break;
			}
			offset = parsed.end;
			const waiter = this.waiting.shift();
			if (!waiter) {
				this.lines?.push(parsed.value);
			} else if (parsed.value instanceof Error) {
				waiter.fail(parsed.value);
			} else {
				waiter.done(parsed.value);
			}
		}
		this.buffer = this.buffer.subarray(offset);
	}

	call(...args) {
		const parts = args.map((arg) => {
			const text = String(arg);
			return `$${Buffer.byteLength(text)}\r\n${text}\r\n`;
		});
		return new Promise((done, fail) => {
			this.waiting.push({ done, fail });
			this.socket.write(`*${args.length}\r\n${parts.join("")}`);
		});
	}

	async info(section) {
		const text = await this.call("INFO", section);
		return Object.fromEntries(
			text
				.split("\r\n")
				.filter((line) => line.includes(":"))
				.map((line) => line.split(/:(.*)/s).slice(0, 2)),
		);
	}

	close() {
		this.socket.destroy();
	}
}

function parseReply(buffer, offset) {
	const lineEnd = buffer.indexOf("\r\n", offset);
	if (lineEnd < 0) {
		return null;
	}
	const text = buffer.toString("utf8", offset + 1, lineEnd);
	const end = lineEnd + 2;
	switch (String.fromCharCode(buffer[offset])) {
		case "+":
			return { value: text, end };
		case "-":
			return { value: new Error(text), end };
		case ":":
			return { value: Number(text), end };
		case "$": {
			const length = Number(text);
			if (length < 0) {
				return { value: null, end };
			}
			if (buffer.length < end + length + 2) {
				return null;
			}
			return {
				value: buffer.toString("utf8", end, end + length),
				end: end + length + 2,
			};
		}
		case "*": {
			const items = [];
			let next = end;
			for (let index = 0; index < Number(text); index++) {
				const item = parseReply(buffer, next);
				if (!item) {
					return null;
				}
				items.push(item.value);
				next = item.end;
			}
			return { value: items, end: next };
		}
		default:
			throw new Error(`unexpected Redis reply: ${text}`);
	}
}

export function quantile(values, q) {
	const sorted = [...values].sort((a, b) => a - b);
	const position = (sorted.length - 1) * q;
	const low = Math.floor(position);
	const high = Math.ceil(position);
	return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

export const median = (values) => quantile(values, 0.5);

/** Median with the spread that decides whether a difference means anything. */
export function describe(values) {
	const usable = values.filter((value) => Number.isFinite(value));
	if (usable.length === 0) {
		return null;
	}
	const middle = median(usable);
	return {
		median: round(middle),
		min: round(Math.min(...usable)),
		max: round(Math.max(...usable)),
		iqr: round(quantile(usable, 0.75) - quantile(usable, 0.25)),
		n: usable.length,
	};
}

export function round(value) {
	if (!Number.isFinite(value)) {
		return null;
	}
	const digits = Math.abs(value) >= 100 ? 1 : 3;
	return Number(value.toFixed(digits));
}

export const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
export { sleep };
