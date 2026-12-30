// Opt-in end-to-end matrix: drives the real Codex, OpenCode and Claude Code
// CLIs against an LLM Gateway and prints a pass/fail table. Needs the CLIs,
// a gateway API key and real provider spend, so it never runs in CI.
// Usage: see README.md next to this file.
import {
	type ChildProcess,
	execFileSync,
	spawn,
	spawnSync,
} from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { deflateSync } from "node:zlib";

import pg from "pg";

import { buildCliEnv, isLocalGateway, unneededVariables } from "./cli-env.js";
import { estimateRunCost } from "./run-cost.js";

type CliId = "codex" | "opencode-chat" | "opencode-responses" | "claude";
type ScenarioId =
	| "session"
	| "image"
	| "large-context"
	| "reasoning"
	| "cancel"
	| "fault"
	| "fallback";

interface ToolCall {
	name: string;
	input: string;
	output: string;
}

interface Usage {
	input: number;
	cached: number;
	cacheWrite: number;
	output: number;
}

interface TurnResult {
	exitCode: number | null;
	durationMs: number;
	maxGapMs: number;
	text: string;
	error: string;
	tools: ToolCall[];
	parallel: boolean;
	reasoningText: string;
	usage: Usage | null;
	killed: boolean;
}

interface TurnOptions {
	prompt: string;
	resume?: boolean;
	image?: string;
	stdin?: string;
	effort?: "low" | "high";
	killAfterMs?: number;
}

interface Check {
	name: string;
	ok: boolean;
	detail?: string;
}

const { values } = parseArgs({
	options: {
		"base-url": { type: "string", default: "http://localhost:4001" },
		"allow-remote": { type: "boolean", default: false },
		"keep-work": { type: "boolean", default: false },
		"key-env": { type: "string", default: "LLM_GATEWAY_API_KEY" },
		models: { type: "string", default: "azure/gpt-6-luna" },
		clis: {
			type: "string",
			default: "codex,opencode-chat,opencode-responses,claude",
		},
		scenarios: {
			type: "string",
			default: "session,image,large-context,reasoning,cancel",
		},
		"bin-dir": { type: "string" },
		out: { type: "string" },
		label: { type: "string", default: "" },
		accounting: { type: "boolean", default: false },
		"fault-control": { type: "string" },
		faults: {
			type: "string",
			default: "429,no_quota,408,424,404,content_filter,timeout",
		},
	},
});

const baseUrl = values["base-url"].replace(/\/$/, "");
const keyEnv = values["key-env"];
const apiKey = process.env[keyEnv] ?? "";
if (!apiKey) {
	throw new Error(`${keyEnv} is not set`);
}
if (!isLocalGateway(baseUrl) && !values["allow-remote"]) {
	throw new Error(
		`${baseUrl} is not a local gateway; pass --allow-remote to spend real money there`,
	);
}
const extra = unneededVariables(process.env, [
	keyEnv,
	...(values.accounting ? ["DATABASE_URL"] : []),
]);
if (extra.length) {
	throw new Error(
		`start with a clean environment (env -i, see README.md); the CLIs could read ${extra.join(", ")}`,
	);
}
// Only --accounting reads log rows; pg connects on the first query.
const pool = new pg.Pool({
	connectionString:
		process.env.DATABASE_URL ?? "postgres://postgres:pw@localhost:5432/db",
	max: 2,
});
// ISO strings: created_at has no zone, and pg sends a Date in local time.
const runStartedAt = new Date().toISOString();
const runId = `m${Date.now().toString(36)}`;
const outDir = resolve(
	values.out ?? join(tmpdir(), `llmgateway-coding-agents-${runId}`),
);
// Transcripts and homes can hold the gateway key, and /tmp may be shared.
mkdirSync(outDir, { recursive: true, mode: 0o700 });
const workRoot = mkdtempSync(join(tmpdir(), "llmgateway-coding-agents-work-"));

let activeCli: ChildProcess | undefined;

/** Kills a CLI with everything it started; it leads its own process group. */
function killCli(cli: ChildProcess | undefined): void {
	if (!cli?.pid) {
		return;
	}
	try {
		process.kill(-cli.pid, "SIGKILL");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ESRCH") {
			throw err;
		}
	}
}

// The CLI has its own process group, so a closed terminal does not stop it.
process.on("SIGHUP", () => process.exit(129));
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));
process.on("exit", () => {
	// A CLI that outlives the run would recreate its home.
	killCli(activeCli);
	if (!values["keep-work"]) {
		rmSync(workRoot, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 200,
		});
	}
});

function bin(name: string): string {
	return values["bin-dir"] ? join(values["bin-dir"], name) : name;
}

const NO_STDIN = "";

function print(line: string): void {
	process.stdout.write(`${line}\n`);
}

function run(
	cmd: string,
	args: string[],
	opts: {
		cwd: string;
		home: string;
		vars: Record<string, string>;
		stdin?: string;
		killAfterMs?: number;
		logFile: string;
	},
): Promise<{
	code: number | null;
	lines: string[];
	stderr: string;
	durationMs: number;
	maxGapMs: number;
	killed: boolean;
}> {
	return new Promise((done, fail) => {
		const start = Date.now();
		let last = start;
		let maxGapMs = 0;
		let killed = false;
		const child = spawn(cmd, args, {
			cwd: opts.cwd,
			env: buildCliEnv(process.env, opts),
			detached: true,
		});
		activeCli = child;
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d: Buffer) => {
			const now = Date.now();
			maxGapMs = Math.max(maxGapMs, now - last);
			last = now;
			stdout += d.toString();
		});
		child.stderr.on("data", (d: Buffer) => {
			stderr += d.toString();
		});
		// A CLI that exits early closes its stdin; "close" reports the outcome.
		child.stdin.on("error", () => undefined);
		child.stdin.end(opts.stdin ?? NO_STDIN);
		const hardLimit = setTimeout(() => killCli(child), 15 * 60_000);
		let killTimer: NodeJS.Timeout | undefined;
		// "close" can arrive after "error", when the next CLI already runs.
		const release = () => {
			if (activeCli === child) {
				activeCli = undefined;
			}
		};
		child.on("error", (err: Error) => {
			release();
			clearTimeout(hardLimit);
			clearTimeout(killTimer);
			fail(err);
		});
		if (opts.killAfterMs) {
			killTimer = setTimeout(() => {
				killed = true;
				child.kill("SIGINT");
				setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
			}, opts.killAfterMs);
		}
		child.on("close", (code) => {
			release();
			clearTimeout(hardLimit);
			if (killTimer) {
				clearTimeout(killTimer);
			}
			writeFileSync(opts.logFile, stdout);
			writeFileSync(`${opts.logFile}.stderr`, stderr);
			done({
				code,
				lines: stdout.split("\n").filter((l) => l.trim().startsWith("{")),
				stderr,
				durationMs: Date.now() - start,
				maxGapMs,
				killed,
			});
		});
	});
}

function parseLines(lines: string[]): Record<string, unknown>[] {
	const events: Record<string, unknown>[] = [];
	for (const line of lines) {
		try {
			events.push(JSON.parse(line) as Record<string, unknown>);
		} catch {
			// Partial line from a killed process.
		}
	}
	return events;
}

/**
 * An event from a CLI's JSON output. The three CLIs' event schemas are
 * undocumented and change between releases, so fields are read loosely and every
 * check tolerates a missing one.
 */
type Obj = Record<string, any>;

interface Adapter {
	setup: (home: string, model: string, tag: string) => void;
	turn: (
		home: string,
		cwd: string,
		model: string,
		tag: string,
		t: TurnOptions,
		logFile: string,
	) => Promise<TurnResult>;
}

function emptyResult(): TurnResult {
	return {
		exitCode: null,
		durationMs: 0,
		maxGapMs: 0,
		text: "",
		error: "",
		tools: [],
		parallel: false,
		reasoningText: "",
		usage: null,
		killed: false,
	};
}

const codex: Adapter = {
	setup(home, model, tag) {
		mkdirSync(home, { recursive: true });
		writeFileSync(
			join(home, "config.toml"),
			[
				`model = ${JSON.stringify(model)}`,
				`model_provider = "llmgw"`,
				`model_reasoning_effort = "low"`,
				`model_reasoning_summary = "auto"`,
				``,
				`[model_providers.llmgw]`,
				`name = "LLM Gateway"`,
				`base_url = ${JSON.stringify(`${baseUrl}/v1`)}`,
				`env_key = ${JSON.stringify(keyEnv)}`,
				`wire_api = "responses"`,
				`http_headers = { "x-llmgateway-scenario" = ${JSON.stringify(tag)} }`,
				``,
			].join("\n"),
		);
	},
	async turn(home, cwd, _model, _tag, t, logFile) {
		const args = ["exec"];
		if (t.resume) {
			args.push("resume", "--last");
		}
		args.push(
			"--json",
			"--skip-git-repo-check",
			"--dangerously-bypass-approvals-and-sandbox",
		);
		if (t.effort === "high") {
			args.push(
				"-c",
				`model_reasoning_effort="high"`,
				"-c",
				`model_reasoning_summary="detailed"`,
			);
		}
		// --image takes several values, so it goes after the prompt.
		args.push(t.prompt);
		if (t.image) {
			args.push("--image", t.image);
		}
		const r = await run(bin("codex"), args, {
			cwd,
			home,
			vars: { CODEX_HOME: home, [keyEnv]: apiKey },
			stdin: t.stdin,
			killAfterMs: t.killAfterMs,
			logFile,
		});
		const res = emptyResult();
		Object.assign(res, {
			exitCode: r.code,
			durationMs: r.durationMs,
			maxGapMs: r.maxGapMs,
			killed: r.killed,
		});
		const open = new Set<string>();
		for (const e of parseLines(r.lines) as Obj[]) {
			const item = e.item as Obj | undefined;
			if (e.type === "item.started" && item?.type === "tool_call") {
				open.add(item.id);
				if (open.size >= 2) {
					res.parallel = true;
				}
			}
			if (e.type === "item.completed" && item) {
				open.delete(item.id);
				if (item.type === "command_execution") {
					res.tools.push({
						name: "shell",
						input: String(item.command),
						output: String(item.aggregated_output ?? ""),
					});
				} else if (item.type === "file_change") {
					res.tools.push({
						name: "edit",
						input: JSON.stringify(item.changes),
						output: String(item.status),
					});
				} else if (item.type === "agent_message") {
					res.text = String(item.text);
				} else if (item.type === "reasoning") {
					res.reasoningText += String(item.text ?? "");
				}
			}
			if (e.type === "turn.completed" && e.usage) {
				const u = e.usage as Obj;
				res.usage = {
					input: u.input_tokens ?? 0,
					cached: u.cached_input_tokens ?? 0,
					cacheWrite: u.cache_write_input_tokens ?? 0,
					output: u.output_tokens ?? 0,
				};
			}
			if (e.type === "error" || e.type === "turn.failed") {
				res.error += `${JSON.stringify(e.message ?? e.error ?? e)}\n`;
			}
		}
		if (!r.lines.length && r.stderr) {
			res.error += r.stderr.slice(-2000);
		}
		return res;
	},
};

/**
 * OpenCode installs its plugin package into every fresh config dir while the
 * session runs, which freezes it for minutes on a busy machine. Install it once
 * and copy it in, so stall checks measure the gateway.
 */
function opencodePackages(): string {
	const env = buildCliEnv(process.env, {
		home: workRoot,
		cwd: workRoot,
		vars: {},
	});
	const version = execFileSync(bin("opencode"), ["--version"], {
		env,
		encoding: "utf8",
	}).trim();
	const dir = join(tmpdir(), `llmgateway-coding-agents-opencode-${version}`);
	if (!existsSync(join(dir, "package-lock.json"))) {
		mkdirSync(dir, { recursive: true });
		execFileSync(
			"npm",
			["install", "--ignore-scripts", `@opencode-ai/plugin@${version}`],
			{ cwd: dir, env, stdio: "ignore" },
		);
	}
	return dir;
}

function opencodeAdapter(provider: "llmgw" | "llmgw-resp"): Adapter {
	const vars = (home: string) => ({
		[keyEnv]: apiKey,
		XDG_CONFIG_HOME: join(home, "config"),
		XDG_DATA_HOME: join(home, "data"),
		XDG_CACHE_HOME: join(home, "cache"),
		XDG_STATE_HOME: join(home, "state"),
		OPENCODE_DISABLE_CLAUDE_CODE: "1",
		OPENCODE_DISABLE_AUTOUPDATE: "1",
		OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
	});
	return {
		setup(home, model, tag) {
			const dir = join(home, "config", "opencode");
			cpSync(opencodePackages(), dir, { recursive: true });
			const modelEntry = {
				name: model,
				reasoning: true,
				tool_call: true,
				attachment: true,
				modalities: { input: ["text", "image"], output: ["text"] },
			};
			writeFileSync(
				join(dir, "opencode.json"),
				JSON.stringify(
					{
						$schema: "https://opencode.ai/config.json",
						autoupdate: false,
						share: "disabled",
						permission: { "*": "allow" },
						provider: {
							[provider]: {
								npm:
									provider === "llmgw"
										? "@ai-sdk/openai-compatible"
										: "@ai-sdk/openai",
								name: "LLM Gateway",
								options: {
									baseURL: `${baseUrl}/v1`,
									apiKey: `{env:${keyEnv}}`,
									headers: { "x-llmgateway-scenario": tag },
								},
								models: { [model]: modelEntry },
							},
						},
					},
					null,
					2,
				),
			);
		},
		async turn(home, cwd, model, _tag, t, logFile) {
			const args = ["run", "--format", "json", "--auto", "--dir", cwd, "-m"];
			args.push(`${provider}/${model}`);
			if (t.resume) {
				args.push("-c");
			}
			if (t.effort === "high") {
				args.push("--variant", "high", "--thinking");
			}
			if (t.image) {
				args.push("-f", t.image);
			}
			args.push("--", t.prompt);
			const r = await run(bin("opencode"), args, {
				cwd,
				home,
				vars: vars(home),
				// OpenCode adds piped stdin to the message. An attached file would be cut
				// to 2000 lines, and one argument this long fails with E2BIG on Linux.
				stdin: t.stdin,
				killAfterMs: t.killAfterMs,
				logFile,
			});
			const res = emptyResult();
			Object.assign(res, {
				exitCode: r.code,
				durationMs: r.durationMs,
				maxGapMs: r.maxGapMs,
				killed: r.killed,
			});
			let toolsInStep = 0;
			const usage: Usage = { input: 0, cached: 0, cacheWrite: 0, output: 0 };
			let sawUsage = false;
			for (const e of parseLines(r.lines) as Obj[]) {
				const part = (e.part ?? {}) as Obj;
				if (e.type === "step_start") {
					toolsInStep = 0;
				} else if (e.type === "tool_use") {
					toolsInStep++;
					if (toolsInStep >= 2) {
						res.parallel = true;
					}
					const st = (part.state ?? {}) as Obj;
					res.tools.push({
						name: String(part.tool),
						input: JSON.stringify(st.input ?? {}),
						output: String(st.output ?? st.error ?? ""),
					});
				} else if (e.type === "text") {
					res.text = String(part.text ?? "");
				} else if (e.type === "reasoning") {
					res.reasoningText += String(part.text ?? "");
				} else if (e.type === "step_finish" && part.tokens) {
					const tk = part.tokens as Obj;
					sawUsage = true;
					usage.input +=
						(tk.input ?? 0) + (tk.cache?.read ?? 0) + (tk.cache?.write ?? 0);
					usage.cached += tk.cache?.read ?? 0;
					usage.cacheWrite += tk.cache?.write ?? 0;
					usage.output += (tk.output ?? 0) + (tk.reasoning ?? 0);
				} else if (e.type === "error") {
					res.error += `${JSON.stringify(e.error ?? e)}\n`;
				}
			}
			res.usage = sawUsage ? usage : null;
			if (!r.lines.length && r.stderr) {
				res.error += r.stderr.slice(-2000);
			}
			return res;
		},
	};
}

const claude: Adapter = {
	setup(home) {
		mkdirSync(home, { recursive: true });
	},
	async turn(home, cwd, model, tag, t, logFile) {
		const args = [
			"-p",
			"--output-format",
			"stream-json",
			"--verbose",
			"--permission-mode",
			"bypassPermissions",
		];
		if (t.resume) {
			args.push("-c");
		}
		if (t.effort) {
			args.push("--effort", t.effort);
		}
		let prompt = t.prompt;
		if (t.image) {
			prompt = `${prompt}\nThe image is at ${t.image}; use your Read tool on it.`;
		}
		args.push(prompt);
		const r = await run(bin("claude"), args, {
			cwd,
			home,
			vars: {
				CLAUDE_CONFIG_DIR: home,
				ANTHROPIC_BASE_URL: baseUrl,
				ANTHROPIC_AUTH_TOKEN: apiKey,
				ANTHROPIC_MODEL: model,
				ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
				ANTHROPIC_DEFAULT_SONNET_MODEL: model,
				ANTHROPIC_DEFAULT_OPUS_MODEL: model,
				CLAUDE_CODE_SUBAGENT_MODEL: model,
				ANTHROPIC_CUSTOM_HEADERS: `x-llmgateway-scenario: ${tag}`,
				CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
				DISABLE_AUTOUPDATER: "1",
			},
			stdin: t.stdin,
			killAfterMs: t.killAfterMs,
			logFile,
		});
		const res = emptyResult();
		Object.assign(res, {
			exitCode: r.code,
			durationMs: r.durationMs,
			maxGapMs: r.maxGapMs,
			killed: r.killed,
		});
		const toolsPerMessage = new Map<string, number>();
		const pending = new Map<string, ToolCall>();
		for (const e of parseLines(r.lines) as Obj[]) {
			if (e.type === "assistant") {
				const msg = e.message as Obj;
				for (const c of (msg.content ?? []) as Obj[]) {
					if (c.type === "tool_use") {
						const n = (toolsPerMessage.get(msg.id) ?? 0) + 1;
						toolsPerMessage.set(msg.id, n);
						if (n >= 2) {
							res.parallel = true;
						}
						const call = {
							name: String(c.name),
							input: JSON.stringify(c.input),
							output: "",
						};
						pending.set(c.id, call);
						res.tools.push(call);
					} else if (c.type === "text") {
						res.text = String(c.text);
					} else if (c.type === "thinking") {
						res.reasoningText += String(c.thinking ?? "");
					}
				}
			} else if (e.type === "user") {
				for (const c of ((e.message as Obj).content ?? []) as Obj[]) {
					const call = c.type === "tool_result" && pending.get(c.tool_use_id);
					if (call) {
						call.output =
							typeof c.content === "string"
								? c.content
								: JSON.stringify(c.content);
					}
				}
			} else if (e.type === "result") {
				if (typeof e.result === "string" && e.result) {
					res.text = e.result;
				}
				if (e.is_error) {
					res.error += `${String(e.result ?? e.subtype)}\n`;
				}
				const u = e.usage as Obj | undefined;
				if (u) {
					res.usage = {
						input:
							(u.input_tokens ?? 0) +
							(u.cache_read_input_tokens ?? 0) +
							(u.cache_creation_input_tokens ?? 0),
						cached: u.cache_read_input_tokens ?? 0,
						cacheWrite: u.cache_creation_input_tokens ?? 0,
						output: u.output_tokens ?? 0,
					};
				}
			}
		}
		if (!r.lines.length && r.stderr) {
			res.error += r.stderr.slice(-2000);
		}
		return res;
	},
};

const adapters: Record<CliId, Adapter> = {
	codex,
	"opencode-chat": opencodeAdapter("llmgw"),
	"opencode-responses": opencodeAdapter("llmgw-resp"),
	claude,
};

function makeRepo(dir: string): void {
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "calc.py"),
		"def add(a, b):\n    return a - b\n\n\ndef mul(a, b):\n    return a * b\n",
	);
	writeFileSync(
		join(dir, "test_calc.py"),
		'from calc import *\n\nassert add(2, 3) == 5, "add broken"\nassert mul(2, 3) == 6, "mul broken"\nprint("ALL TESTS PASSED")\n',
	);
	writeFileSync(
		join(dir, "README.md"),
		"# calc\n\nRelease codename: PELICAN-27.\n",
	);
	writeFileSync(join(dir, "AGENTS.md"), "Keep answers short.\n");
	execFileSync("git", ["init", "-q"], {
		cwd: dir,
		env: buildCliEnv(process.env, { home: dir, cwd: dir, vars: {} }),
	});
}

/** Runs the fixture's tests on whatever the agent left behind. */
function testsPass(dir: string): boolean {
	const r = spawnSync("python3", ["test_calc.py"], {
		cwd: dir,
		// The agent wrote this code, so it gets no more than the agent did.
		env: buildCliEnv(process.env, { home: dir, cwd: dir, vars: {} }),
		encoding: "utf8",
		// The agent may have left an endless loop; a timeout leaves status null.
		timeout: 60_000,
	});
	return r.status === 0 && /ALL TESTS PASSED/.test(r.stdout);
}

function crc32(buf: Buffer): number {
	let c = ~0;
	for (const b of buf) {
		c ^= b;
		for (let k = 0; k < 8; k++) {
			c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
		}
	}
	return ~c >>> 0;
}

/** A solid-colour PNG, written without an image library. */
function writePng(file: string, rgb: [number, number, number]): void {
	const size = 64;
	const chunk = (type: string, data: Buffer) => {
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length);
		const body = Buffer.concat([Buffer.from(type), data]);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(body));
		return Buffer.concat([len, body, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(size, 0);
	ihdr.writeUInt32BE(size, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	const row = Buffer.concat([
		Buffer.from([0]),
		Buffer.alloc(size * 3).map((_, i) => rgb[i % 3]),
	]);
	const raw = Buffer.concat(Array.from({ length: size }, () => row));
	writeFileSync(
		file,
		Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			chunk("IHDR", ihdr),
			chunk("IDAT", deflateSync(raw)),
			chunk("IEND", Buffer.alloc(0)),
		]),
	);
}

function largeContext(): string {
	const lines: string[] = [];
	for (let i = 0; i < 6000; i++) {
		lines.push(
			`line ${i}: the quick brown fox jumps over the lazy dog while ledger entry ${i * 7} stays balanced.`,
		);
		if (i === 4321) {
			lines.push("NOTE: the vault access code is ZEBRA-4417.");
		}
	}
	return lines.join("\n");
}

const has = (s: string, re: RegExp) => re.test(s);

function common(r: TurnResult): Check[] {
	return [
		{
			name: "exit 0, no error",
			ok: r.exitCode === 0 && !r.error,
			detail: r.error.slice(0, 300) || `exit ${r.exitCode}`,
		},
		{
			name: "no stream stall >60s",
			ok: r.maxGapMs < 60_000,
			detail: `${r.maxGapMs}ms max gap`,
		},
	];
}

interface ScenarioCtx {
	adapter: Adapter;
	cli: CliId;
	model: string;
	home: string;
	repo: string;
	tag: string;
	log: (n: string) => string;
}

interface FaultState {
	mode: string;
	hits: Record<string, number>;
}

async function faultProxy(query: string, method: string): Promise<FaultState> {
	if (!values["fault-control"]) {
		throw new Error("--fault-control is required for fault scenarios");
	}
	const res = await fetch(`${values["fault-control"]}/__fault${query}`, {
		method,
	});
	if (!res.ok) {
		throw new Error(`fault proxy answered ${res.status}`);
	}
	return (await res.json()) as FaultState;
}

async function setFault(mode: string): Promise<FaultState> {
	const state = await faultProxy(`?mode=${mode}`, "POST");
	if (state.mode !== mode) {
		throw new Error(`fault proxy does not know mode ${mode}`);
	}
	return state;
}

/** Status of a plain (not streamed) request on the CLI's own wire format. */
async function probeStatus(cli: CliId, model: string): Promise<number> {
	const content = `Reply with the word PONG ${crypto.randomUUID()}`;
	const messages = [{ role: "user", content }];
	const [path, body] =
		cli === "claude"
			? ["/v1/messages", { model, max_tokens: 50, messages }]
			: cli === "opencode-chat"
				? ["/v1/chat/completions", { model, messages }]
				: ["/v1/responses", { model, input: content }];
	const res = await fetch(`${baseUrl}${path as string}`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${apiKey}`,
		},
		body: JSON.stringify(body),
	});
	await res.text();
	return res.status;
}

/** Provider-side failures a provider reports with a 4xx status. */
const UPSTREAM_4XX_FAULTS = ["429", "no_quota", "408", "424", "404"];

const scenarios: Record<
	ScenarioId,
	(ctx: ScenarioCtx) => Promise<{ checks: Check[]; turns: TurnResult[] }>
> = {
	async session({ adapter, home, repo, model, tag, log }) {
		const t1 = await adapter.turn(
			home,
			repo,
			model,
			tag,
			{
				prompt:
					"Run `python3 test_calc.py`, find the bug in calc.py, fix it, and rerun the test. Reply with the final test output line.",
			},
			log("t1"),
		);
		const t2 = await adapter.turn(
			home,
			repo,
			model,
			tag,
			{
				resume: true,
				prompt:
					"Which function did you just fix? Read README.md and calc.py in parallel, add a sub(a, b) function to calc.py with an assert for it in test_calc.py, run the tests again, and reply with the function you fixed earlier, the release codename from README.md and the final test output line.",
			},
			log("t2"),
		);
		const calc = readFileSync(join(repo, "calc.py"), "utf8");
		const t1Shell = t1.tools.filter((t) => /test_calc/.test(t.input));
		return {
			turns: [t1, t2],
			checks: [
				...common(t1).map((c) => ({ ...c, name: `t1 ${c.name}` })),
				...common(t2).map((c) => ({ ...c, name: `t2 ${c.name}` })),
				{
					name: "t1 ran the test and read its output",
					ok: t1Shell.some((t) => /add broken|AssertionError/.test(t.output)),
				},
				{
					name: "several tool round trips",
					ok: t1.tools.length + t2.tools.length >= 4,
					detail: `${t1.tools.length}+${t2.tools.length} tool calls`,
				},
				{
					name: "edit applied (add fixed, sub added)",
					ok: has(calc, /return a \+ b/) && has(calc, /def sub\(/),
				},
				{
					name: "t2 remembers t1 (resume)",
					ok: has(t2.text, /\badd\b/i),
					detail: t2.text.slice(0, 200),
				},
				{
					name: "t2 read file (codename)",
					ok: has(t2.text, /PELICAN-27/),
				},
				{
					name: "tests pass at the end",
					ok: testsPass(repo),
				},
				{
					name: "parallel tool calls (informational)",
					ok: t1.parallel || t2.parallel,
					detail: "model chose sequential calls",
				},
			],
		};
	},
	async image({ adapter, home, repo, model, tag, log }) {
		const img = join(repo, "swatch.png");
		writePng(img, [220, 20, 20]);
		const r = await adapter.turn(
			home,
			repo,
			model,
			tag,
			{
				image: img,
				prompt:
					"What single colour fills the attached image swatch.png? Answer with one word.",
			},
			log("t1"),
		);
		return {
			turns: [r],
			checks: [
				...common(r),
				{
					name: "model saw the image (red)",
					ok: has(r.text, /red/i),
					detail: r.text.slice(0, 120),
				},
			],
		};
	},
	async "large-context"({ adapter, home, repo, model, tag, log }) {
		const r = await adapter.turn(
			home,
			repo,
			model,
			tag,
			{
				stdin: largeContext(),
				prompt:
					"The attached/stdin text is a long log. Without running tools, what is the vault access code in it? Reply with the code only.",
			},
			log("t1"),
		);
		return {
			turns: [r],
			checks: [
				...common(r),
				{
					name: "needle found in ~150k-token context",
					ok: has(r.text, /ZEBRA-4417/),
					detail: r.text.slice(0, 120),
				},
				{
					name: "prompt tokens reported >50k",
					ok: (r.usage?.input ?? 0) > 50_000,
					detail: `${r.usage?.input ?? "no"} input tokens`,
				},
			],
		};
	},
	async reasoning({ adapter, cli, home, repo, model, tag, log }) {
		const r = await adapter.turn(
			home,
			repo,
			model,
			tag,
			{
				effort: "high",
				prompt:
					"Without tools: a bat and a ball cost 1.10 in total and the bat costs 1.00 more than the ball. How much does the ball cost? Think it through, then answer with the number only.",
			},
			log("t1"),
		);
		const r2 = await adapter.turn(
			home,
			repo,
			model,
			tag,
			{
				resume: true,
				effort: "high",
				prompt: "Double the ball price from your previous answer. Number only.",
			},
			log("t2"),
		);
		return {
			turns: [r, r2],
			checks: [
				...common(r),
				...common(r2).map((c) => ({ ...c, name: `t2 ${c.name}` })),
				{
					name: "correct answer at high effort",
					ok: has(r.text, /0?\.05|5 ?cents/),
					detail: r.text.slice(0, 80),
				},
				{
					name: "reasoning carried across turns",
					ok: has(r2.text, /0?\.10?\b|10 ?cents/),
					detail: r2.text.slice(0, 80),
				},
				{
					name: "reasoning summary/thinking shown (informational)",
					ok: r.reasoningText.trim().length > 0,
					detail:
						cli === "claude"
							? "no thinking block"
							: "no reasoning summary returned",
				},
			],
		};
	},
	async cancel({ adapter, home, repo, model, tag, log }) {
		const r = await adapter.turn(
			home,
			repo,
			model,
			tag,
			{
				killAfterMs: 12_000,
				prompt:
					"Without tools, write the integers from 1 to 4000, one per line, nothing else.",
			},
			log("t1"),
		);
		const r2 = await adapter.turn(
			home,
			repo,
			model,
			tag,
			{ resume: true, prompt: "Stop counting. Reply with the word READY." },
			log("t2"),
		);
		return {
			turns: [r, r2],
			checks: [
				{
					name: "cancel ends the CLI within 15s",
					ok: r.killed && r.durationMs < 27_000,
					detail: `${r.durationMs}ms`,
				},
				...common(r2).map((c) => ({ ...c, name: `after-cancel ${c.name}` })),
				{
					name: "session usable after cancel",
					ok: has(r2.text, /READY/),
					detail: r2.text.slice(0, 80),
				},
			],
		};
	},
	async fault({ adapter, cli, home, repo, model, tag, log }) {
		const checks: Check[] = [];
		const turns: TurnResult[] = [];
		for (const mode of values.faults.split(",")) {
			await setFault(mode);
			try {
				const r = await adapter.turn(
					home,
					repo,
					model,
					`${tag}-${mode}`,
					{ prompt: `Reply with the word PONG (${mode}).` },
					log(mode),
				);
				turns.push(r);
				const seen = `${r.error} ${r.text}`;
				checks.push(
					{
						name: `${mode}: CLI stops with an error`,
						ok:
							r.exitCode !== null &&
							(r.exitCode !== 0 || r.error !== "") &&
							!has(r.text, /PONG/),
						detail: seen.replace(/\s+/g, " ").slice(0, 240),
					},
					{
						// The gateway quotes the provider's error body after "Error from
						// provider"; only a status the CLI attributes to the gateway counts.
						name: `${mode}: no 429 status surfaced`,
						ok: !has(
							seen.split(/Error from provider/)[0],
							/\b429\b|too many requests/i,
						),
						detail: seen.replace(/\s+/g, " ").slice(0, 240),
					},
				);
				if (UPSTREAM_4XX_FAULTS.includes(mode)) {
					const status = await probeStatus(cli, model);
					checks.push({
						name: `${mode}: gateway answers 5xx, not the provider's 4xx`,
						ok: status >= 500,
						detail: `HTTP ${status}`,
					});
				}
			} finally {
				await setFault("pass");
			}
		}
		return { checks, turns };
	},
	// Needs a model id without a provider prefix and the faulted provider
	// ranked first; see README.md.
	async fallback({ adapter, home, repo, model, tag, log }) {
		if (model.includes("/")) {
			throw new Error("fallback needs a model id without a provider prefix");
		}
		const checks: Check[] = [];
		const turns: TurnResult[] = [];
		for (const mode of values.faults.split(",")) {
			const before = await setFault(mode);
			try {
				const r = await adapter.turn(
					home,
					repo,
					model,
					`${tag}-${mode}`,
					{ prompt: `Reply with the word PONG (${mode}).` },
					log(mode),
				);
				turns.push(r);
				const after = await faultProxy("", "GET");
				const hits = (after.hits[mode] ?? 0) - (before.hits[mode] ?? 0);
				checks.push(
					{
						name: `${mode}: faulted provider was tried`,
						ok: hits > 0,
						detail: "routed elsewhere from the start, so this proves nothing",
					},
					{
						name: `${mode}: another provider answered`,
						ok: r.exitCode === 0 && !r.error && has(r.text, /PONG/),
						detail: `${r.error} ${r.text}`.replace(/\s+/g, " ").slice(0, 240),
					},
				);
			} finally {
				await setFault("pass");
			}
		}
		return { checks, turns };
	},
};

interface AccountingRow {
	requests: number;
	prompt: number;
	cached: number;
	cacheWrite: number;
	completion: number;
	agentPrompt: number;
	agentCached: number;
	agentCompletion: number;
	providers: string;
	costMismatch: number;
	canceled: number;
}

async function accounting(tag: string): Promise<AccountingRow | null> {
	if (!values.accounting) {
		return null;
	}
	// The worker writes log rows asynchronously.
	await new Promise((r) => setTimeout(r, 8_000));
	const { rows } = await pool.query<Record<string, string>>(
		`select count(*) as requests,
			coalesce(sum(prompt_tokens), 0) as prompt,
			coalesce(sum(cached_tokens), 0) as cached,
			coalesce(sum(cache_write_tokens), 0) as cache_write,
			coalesce(sum(completion_tokens), 0) as completion,
			coalesce(sum(prompt_tokens) filter (where tools is not null), 0) as agent_prompt,
			coalesce(sum(cached_tokens) filter (where tools is not null), 0) as agent_cached,
			coalesce(sum(completion_tokens) filter (where tools is not null), 0) as agent_completion,
			string_agg(distinct used_provider, ',') as providers,
			count(*) filter (where canceled) as canceled,
			count(*) filter (where abs(coalesce(cost, 0) - (coalesce(input_cost, 0) + coalesce(cached_input_cost, 0) + coalesce(cache_write_input_cost, 0) + coalesce(output_cost, 0) + coalesce(request_cost, 0) + coalesce(web_search_cost, 0) + coalesce(image_input_cost, 0))) > 1e-7 + 1e-5 * abs(coalesce(cost, 0))) as cost_mismatch
		from log
		where created_at >= ($2::timestamptz at time zone current_setting('TimeZone'))
			and created_at <= ($3::timestamptz at time zone current_setting('TimeZone'))
			and custom_headers->>'scenario' = $1`,
		[tag, runStartedAt, new Date().toISOString()],
	);
	const row = rows[0];
	return {
		requests: Number(row.requests),
		prompt: Number(row.prompt),
		cached: Number(row.cached),
		cacheWrite: Number(row.cache_write),
		completion: Number(row.completion),
		agentPrompt: Number(row.agent_prompt),
		agentCached: Number(row.agent_cached),
		agentCompletion: Number(row.agent_completion),
		providers: row.providers ?? "",
		costMismatch: Number(row.cost_mismatch),
		canceled: Number(row.canceled),
	};
}

function accountingChecks(
	turns: TurnResult[],
	acc: AccountingRow | null,
	model: string,
	cli: CliId,
): Check[] {
	if (!acc) {
		return [];
	}
	const provider = model.split("/")[0];
	const checks: Check[] = [
		{
			name: "log rows on the pinned provider",
			ok: acc.requests > 0 && acc.providers === provider,
			detail: `${acc.requests} rows, providers=${acc.providers}`,
		},
		{
			name: "log cost = sum of its parts",
			ok: acc.costMismatch === 0,
			detail: `${acc.costMismatch} rows differ`,
		},
	];
	if (turns.some((t) => t.killed)) {
		checks.push({
			name: "interrupted request logged as canceled",
			ok: acc.canceled > 0,
			detail: `${acc.canceled} canceled rows; the gateway kept generating`,
		});
	}
	if (
		turns.length &&
		turns.every((t) => t.usage) &&
		!turns.some((t) => t.killed)
	) {
		// Codex reports the thread's running total on every turn.
		const counted = cli === "codex" ? turns.slice(-1) : turns;
		const sum = (k: keyof Usage) =>
			counted.reduce((a, t) => a + (t.usage?.[k] ?? 0), 0);
		// OpenCode and Claude Code also send side requests (session titles)
		// without tools and leave them out of the usage they report, so they
		// are compared with the agent-loop rows only.
		const log =
			cli === "codex"
				? { input: acc.prompt, cached: acc.cached, output: acc.completion }
				: {
						input: acc.agentPrompt,
						cached: acc.agentCached,
						output: acc.agentCompletion,
					};
		checks.push({
			name: "CLI-reported tokens match log rows",
			ok:
				sum("input") === log.input &&
				sum("cached") === log.cached &&
				sum("output") === log.output,
			detail: `cli in/cached/out=${sum("input")}/${sum("cached")}/${sum("output")} log=${log.input}/${log.cached}/${log.output} (all rows ${acc.prompt}/${acc.cached}/${acc.completion}, cache writes ${acc.cacheWrite})`,
		});
	}
	return checks;
}

interface Row {
	cli: CliId;
	model: string;
	scenario: ScenarioId;
	status: "pass" | "fail" | "error";
	checks: Check[];
	ms: number;
}

const INFORMATIONAL = /informational/;

async function main() {
	const rows: Row[] = [];
	const clis = values.clis.split(",") as CliId[];
	const models = values.models.split(",");
	const wanted = values.scenarios.split(",") as ScenarioId[];
	const cost = estimateRunCost({ clis, models, scenarios: wanted });
	const runs = clis.length * models.length * wanted.length;
	print(
		cost
			? `${runs} runs against ${baseUrl}, estimated cost up to about $${cost.toFixed(2)} (list price, no caching)`
			: `${runs} runs against ${baseUrl}, estimated cost unknown`,
	);
	for (const model of models) {
		for (const cli of clis) {
			for (const scenario of wanted) {
				const adapter = adapters[cli];
				const slug = `${cli}-${model.replace(/\W+/g, "_")}-${scenario}`;
				const tag = `${runId}-${slug}`;
				const home = join(workRoot, "homes", slug);
				const repo = join(workRoot, "repos", slug);
				makeRepo(repo);
				const started = Date.now();
				process.stdout.write(`${slug} ... `);
				try {
					adapter.setup(home, model, tag);
					const { checks, turns } = await scenarios[scenario]({
						adapter,
						cli,
						model,
						home,
						repo,
						tag,
						log: (n) => join(outDir, `${slug}-${n}.jsonl`),
					});
					if (scenario !== "fault" && scenario !== "fallback") {
						checks.push(
							...accountingChecks(turns, await accounting(tag), model, cli),
						);
					}
					const failed = checks.filter(
						(c) => !c.ok && !INFORMATIONAL.test(c.name),
					);
					rows.push({
						cli,
						model,
						scenario,
						status: failed.length ? "fail" : "pass",
						checks,
						ms: Date.now() - started,
					});
					print(failed.length ? "FAIL" : "pass");
					for (const c of checks.filter((x) => !x.ok)) {
						print(`   - ${c.name}: ${c.detail ?? ""}`);
					}
				} catch (err) {
					rows.push({
						cli,
						model,
						scenario,
						status: "error",
						checks: [{ name: "harness", ok: false, detail: String(err) }],
						ms: Date.now() - started,
					});
					print(`ERROR ${String(err)}`);
				}
			}
		}
	}
	const label = values.label ? ` (${values.label})` : "";
	const table = [
		`| CLI | model | scenario | result${label} | failed checks |`,
		"| --- | --- | --- | --- | --- |",
		...rows.map(
			(r) =>
				`| ${r.cli} | ${r.model} | ${r.scenario} | ${r.status} | ${r.checks
					.filter((c) => !c.ok)
					.map((c) => c.name)
					.join("; ")} |`,
		),
	].join("\n");
	writeFileSync(join(outDir, "results.json"), JSON.stringify(rows, null, 2));
	writeFileSync(join(outDir, "results.md"), `${table}\n`);
	print(
		`\n${table}\n\nlogs: ${outDir} (can contain the gateway key; delete them when done)`,
	);
	await pool.end();
	process.exit(rows.some((r) => r.status !== "pass") ? 1 : 0);
}

void main();
