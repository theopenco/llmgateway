import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	cpSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Decimal } from "decimal.js";
import { redactPaths, workRoot } from "./redact.mjs";

export const empryoBin = resolve(
	process.env.EMPRYO_BIN ?? join(homedir(), ".empryo", "bin", "empryo"),
);
export const empryoRuntime = dirname(dirname(empryoBin));
export const commands = {
	empryo: empryoBin,
	"claude-code": "claude",
	opencode: "opencode",
};

export function selectAgents(value) {
	const agents = value.split(",");
	if (
		new Set(agents).size !== agents.length ||
		agents.some((agent) => !Object.hasOwn(commands, agent))
	)
		throw new Error(
			"Expected unique agents from " + Object.keys(commands).join(", "),
		);
	return agents;
}

export function limits(min, max) {
	const dollars = (value, name) => {
		if (!/^(?:\d+\.?\d*|\.\d+)$/.test(value) || !Number.isFinite(Number(value)))
			throw new Error(`--${name} must be a finite nonnegative dollar amount`);
		return new Decimal(value);
	};
	return {
		min: dollars(min, "min-credits"),
		max: max === undefined ? null : dollars(max, "max-spend"),
	};
}

export function checkBudget({ credits, limit, usage }, guard, startUsage) {
	if (!Number.isFinite(credits))
		throw new Error(
			"Organization balance unavailable; use an organization admin key",
		);
	if (new Decimal(credits).lt(guard.min))
		throw new Error("Organization below --min-credits");
	if (limit !== null) {
		if (!Number.isFinite(limit) || !Number.isFinite(usage))
			throw new Error("Key limit or usage unavailable");
		if (new Decimal(limit).minus(usage).lt(guard.min))
			throw new Error("API key limit below --min-credits");
	}
	if (guard.max !== null) {
		if (
			!Number.isFinite(startUsage) ||
			!Number.isFinite(usage) ||
			usage < startUsage
		)
			throw new Error("Key usage unavailable or reset");
		if (new Decimal(usage).minus(startUsage).gte(guard.max))
			throw new Error("Reached --max-spend");
	}
}

export function fingerprint(value) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function suiteResults(dir, digest) {
	const results = [];
	for (const name of readdirSync(dir)) {
		const path = join(dir, name, "result.json");
		if (!existsSync(path)) continue;
		const result = JSON.parse(readFileSync(path, "utf8"));
		if (result.fingerprint !== digest)
			throw new Error(`Incompatible result in ${name}; choose a new --suite`);
		results.push({ name, result });
	}
	return results;
}

export function prepareSuite(dir, config) {
	const digest = fingerprint(config);
	const file = join(dir, "suite.json");
	mkdirSync(dir, { recursive: true });
	if (!readdirSync(dir).length) {
		writeFileSync(file, JSON.stringify(config, null, 2), { flag: "wx" });
	} else if (
		!existsSync(file) ||
		fingerprint(JSON.parse(readFileSync(file, "utf8"))) !== digest
	) {
		throw new Error("Incompatible or unknown inputs; choose a new --suite");
	}
	suiteResults(dir, digest);
	return digest;
}

export function runProcess(
	cmd,
	args,
	{ cwd, env, stdoutFile, stderrFile, timeout },
) {
	return new Promise((resolve, reject) => {
		const started = Date.now();
		const files = [];
		const redirect = (path) => {
			if (!path) return "ignore";
			const fd = openSync(path, "w");
			files.push(fd);
			return fd;
		};
		let child;
		try {
			const out = redirect(stdoutFile);
			child = spawn(cmd, args, {
				cwd,
				env,
				detached: true,
				stdio: [
					"ignore",
					out,
					stderrFile === stdoutFile ? out : redirect(stderrFile),
				],
			});
		} finally {
			for (const fd of files) closeSync(fd);
		}
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			if (!child.pid) return;
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch (err) {
				if (err.code !== "ESRCH") reject(err);
			}
		}, timeout);
		child.once("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		child.once("close", (code, signal) => {
			clearTimeout(timer);
			resolve({ code, signal, timedOut, wallMs: Date.now() - started });
		});
	});
}

export async function grade(task, workdir, runDir, base, timeout) {
	const git = (...args) =>
		execFileSync("git", args, {
			cwd: workdir,
			encoding: "utf8",
			timeout: 15000,
			maxBuffer: 64 * 1024 * 1024,
		});
	git("add", "--intent-to-add", "--", ".");
	const patch = git("diff", "--no-ext-diff", base, "--");
	writeFileSync(join(runDir, "patch.diff"), redactPaths(patch));
	for (const file of task.hiddenTests)
		cpSync(join(workRoot, "hidden", task.id, file), join(workdir, file));
	const log = join(runDir, "grade.log");
	const proc = await runProcess(
		"./node_modules/.bin/vitest",
		["--run", "--project", "main", "--coverage.enabled=false", task.testTarget],
		{
			cwd: workdir,
			env: { PATH: process.env.PATH, HOME: dirname(workdir), CI: "1" },
			stdoutFile: log,
			stderrFile: log,
			timeout,
		},
	);
	const output = redactPaths(readFileSync(log, "utf8"));
	writeFileSync(log, output);
	return {
		passed: proc.code === 0 && !proc.timedOut,
		gradeTimedOut: proc.timedOut,
		tests:
			/Tests\s+(.+?)\s*\(/.exec(output.replace(/\x1b\[[0-9;]*m/g, ""))?.[1] ??
			null,
		patchLines: patch
			.split("\n")
			.filter((l) => /^[+-]/.test(l) && !/^([+]{3}|---) /.test(l)).length,
	};
}

export async function withProxy(certs, runId, logFile, run) {
	const child = spawn(
		process.execPath,
		[join(import.meta.dirname, "proxy.mjs")],
		{
			env: {
				BENCH_RUN_ID: runId,
				BENCH_LOG_FILE: logFile,
				BENCH_PROXY_PORT: "0",
				BENCH_CERT: join(certs, "leaf.crt"),
				BENCH_KEY: join(certs, "leaf-private.key"),
			},
			stdio: ["ignore", "pipe", "inherit"],
		},
	);
	const closed = new Promise((resolve) => child.once("close", resolve));
	let timer;
	try {
		const port = await new Promise((resolve, reject) => {
			timer = setTimeout(
				() => reject(new Error("Proxy startup timed out")),
				10000,
			);
			child.once("error", reject);
			child.once("exit", (code) => reject(new Error(`Proxy exited ${code}`)));
			child.stdout.once("data", (chunk) => {
				try {
					const { port } = JSON.parse(chunk.toString().split("\n")[0]);
					if (!Number.isInteger(port) || port < 1 || port > 65535)
						throw new Error("Invalid proxy port");
					resolve(port);
				} catch (err) {
					reject(err);
				}
			});
		});
		clearTimeout(timer);
		const proc = await run(`http://127.0.0.1:${port}`);
		if (child.exitCode !== null || child.signalCode !== null)
			throw new Error("Proxy stopped during run");
		return proc;
	} finally {
		clearTimeout(timer);
		child.kill("SIGKILL");
		await closed;
	}
}
