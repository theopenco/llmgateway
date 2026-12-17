import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
	readdirSync,
} from "node:fs";
import { createServer, get } from "node:http";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

const here = resolve("scripts/agent-benchmark");
const load = (name: string) => import(join(here, `${name}.mjs`));
let dir: string;
beforeEach(() => {
	mkdirSync(".context", { recursive: true });
	dir = mkdtempSync(resolve(".context/agent-test-"));
});
afterEach(() => {
	vi.unstubAllGlobals();
	rmSync(dir, { recursive: true, force: true });
});

it("normalizes relative redaction paths without corrupting decimals", () => {
	const redact = (root: string) =>
		execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`import {redactPaths} from './redact.mjs'; console.log(redactPaths(JSON.stringify([1.25,process.cwd()])))`,
			],
			{ cwd: here, env: { BENCH_HOME: root }, stdio: "pipe", encoding: "utf8" },
		);
	expect(JSON.parse(redact("."))).toEqual([1.25, "$BENCH_HOME"]);
	expect(() => redact("/")).toThrow();
});

it("fails closed on invalid limits and missing account data, including at resume", async () => {
	const { limits, checkBudget, selectAgents } = await load("harness");
	for (const bad of ["", " ", "-1", "abc", "Infinity", "1e999"]) {
		expect(() => limits(bad, "2")).toThrow();
		expect(() => limits("0", bad)).toThrow();
	}
	const account = { credits: 10, usage: 0.3, limit: null };
	const guard = limits("2", "0.1");
	expect(() => checkBudget(account, guard, 0.2)).toThrow(/max-spend/);
	expect(() => checkBudget(account, limits("2", "0"), 0.3)).toThrow();
	expect(() => checkBudget(account, guard, 0.3)).not.toThrow();
	for (const field of ["credits", "usage"]) {
		for (const bad of [null, NaN, Infinity]) {
			expect(() =>
				checkBudget({ ...account, [field]: bad }, guard, 0),
			).toThrow();
		}
	}
	expect(() => checkBudget({ ...account, limit: 2 }, guard, 0.3)).toThrow(
		/limit/,
	);
	for (const value of ["unknown", "empryo,empryo", ""]) {
		expect(() => selectAgents(value)).toThrow();
	}
});

it("rejects incompatible suite inputs and unversioned results", async () => {
	const { prepareSuite } = await load("harness");
	const config = {
		agents: ["opencode"],
		version: "1",
		prompt: "fix",
		models: {},
	};
	const first = prepareSuite(dir, config);
	expect(prepareSuite(dir, config)).toBe(first);
	for (const field of ["version", "prompt", "agents", "models"]) {
		expect(() => prepareSuite(dir, { ...config, [field]: "changed" })).toThrow(
			/suite/,
		);
	}
	rmSync(join(dir, "suite.json"));
	writeFileSync(join(dir, "summary.json"), "{}");
	expect(() => prepareSuite(dir, config)).toThrow(/suite/);
});

it("handles missing executables and kills a hanging process group asynchronously", async () => {
	const { runProcess } = await load("harness");
	await expect(
		runProcess(join(dir, "absent"), [], { cwd: dir, timeout: 1000 }),
	).rejects.toMatchObject({ code: "ENOENT" });
	const outcome = await runProcess(
		process.execPath,
		["-e", "setInterval(()=>{},1000)"],
		{ cwd: dir, timeout: 100 },
	);
	expect(outcome.timedOut).toBe(true);
});

it("captures staged and untracked changes before hidden tests and distinguishes grading timeout", async () => {
	const { grade } = await load("harness");
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
	git("init", "-q");
	writeFileSync(join(dir, "a"), "before\n");
	git("add", "a");
	git(
		"-c",
		"user.email=admin@example.com",
		"-c",
		"user.name=test",
		"commit",
		"-qm",
		"base",
	);
	const base = git("rev-parse", "HEAD");
	writeFileSync(join(dir, "a"), "after\n");
	git("add", "a");
	writeFileSync(join(dir, "b c"), "new\n");
	writeFileSync(join(dir, ".git/info/exclude"), "node_modules/\n");
	mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });
	writeFileSync(
		join(dir, "node_modules/.bin/vitest"),
		"#!/bin/sh\nsleep 30\n",
		{ mode: 0o755 },
	);
	const result = await grade(
		{ hiddenTests: [], testTarget: "a" },
		dir,
		dir,
		base,
		150,
	);
	expect(result).toMatchObject({
		passed: false,
		gradeTimedOut: true,
		patchLines: 3,
	});
	expect(readFileSync(join(dir, "patch.diff"), "utf8")).toContain("+after");
});

it("requires a complete task marker, hidden tests and an executable grader", async () => {
	const { taskReady, markTask } = await load("setup");
	const task = {
		id: "one",
		fixCommit: "v1",
		hiddenTests: ["a"],
		testTarget: "a",
	};
	const base = join(dir, "bases/one");
	mkdirSync(join(base, "node_modules/.bin"), { recursive: true });
	writeFileSync(join(base, "a"), "original");
	const grader = join(base, "node_modules/.bin/vitest");
	writeFileSync(grader, "ok", { mode: 0o755 });
	mkdirSync(join(dir, "hidden/one"), { recursive: true });
	const hidden = join(dir, "hidden/one/a");
	writeFileSync(hidden, "test");
	expect(taskReady(dir, task)).toBe(false);
	markTask(dir, task);
	expect(taskReady(dir, task)).toBe(true);
	expect(taskReady(dir, { ...task, fixCommit: "v2" })).toBe(false);
	chmodSync(grader, 0o644);
	expect(taskReady(dir, task)).toBe(false);
	chmodSync(grader, 0o755);
	writeFileSync(hidden, "wrong");
	expect(taskReady(dir, task)).toBe(false);
	rmSync(hidden);
	expect(taskReady(dir, task)).toBe(false);
});

it("renews incomplete or mismatched TLS material and detects expiry", async () => {
	const { ensureCertificates, certificatesValid } = await load("setup");
	ensureCertificates(dir);
	expect(certificatesValid(dir)).toBe(true);
	expect(certificatesValid(dir, Date.now() + monthMs)).toBe(false);
	const key = join(dir, "leaf-private.key");
	rmSync(key);
	expect(certificatesValid(dir)).toBe(false);
	ensureCertificates(dir);
	writeFileSync(key, readFileSync(join(dir, "ca-private.key")));
	expect(certificatesValid(dir)).toBe(false);
});

it("requires final Anthropic usage and describes string Responses input", async () => {
	const { extractUsage, describeRequest } = await load("proxy");
	const start =
		'data: {"type":"message_start","message":{"usage":{"input_tokens":0,"output_tokens":0}}}\n';
	const sse = "text/event-stream";
	expect(extractUsage(start + 'data: {"type":"error"}\n', sse)).toMatchObject({
		usage: null,
		incomplete: true,
	});
	expect(
		extractUsage(
			start +
				'data: {"type":"message_delta","usage":{"input_tokens":8,"output_tokens":2}}\n',
			sse,
		).usage,
	).toMatchObject({ input: 8, output: 2 });
	expect(describeRequest({ input: "hello" })).toMatchObject({
		userChars: 5,
		messageCount: 1,
		roles: { user: 1 },
	});
});

it("aborts an unfinished upstream stream on disconnect, but not a completed response", async () => {
	const { proxyRequest } = await load("proxy");
	const log = join(dir, "requests.jsonl");
	const signals: AbortSignal[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn((_url: string, options: RequestInit) => {
			const signal = options.signal!;
			signals.push(signal);
			if (signals.length === 2) {
				return new Response(
					JSON.stringify({
						object: "response",
						usage: { input_tokens: 2, output_tokens: 1 },
					}),
				);
			}
			return new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("data: {}\n"));
						signal.addEventListener("abort", () =>
							controller.error(signal.reason),
						);
					},
				}),
			);
		}),
	);
	const server = createServer((req, res) => proxyRequest(req, res, log));
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	try {
		const address = server.address();
		if (!address || typeof address === "string") {
			throw new Error("missing port");
		}
		const url = `http://127.0.0.1:${address.port}/responses`;
		await new Promise<void>((done, reject) =>
			get(url, (res) =>
				res.once("data", () => {
					res.destroy();
					done();
				}),
			).on("error", reject),
		);
		await vi.waitFor(() => expect(signals[0].aborted).toBe(true));
		await new Promise<void>((done, reject) =>
			get(url, (res) => res.resume().once("end", done)).on("error", reject),
		);
		expect(signals[1].aborted).toBe(false);
		expect(readFileSync(log, "utf8")).toContain('"cancelled":true');
	} finally {
		server.close();
	}
});

const agents = ["empryo", "opencode"];
const call = {
	modelCall: true,
	ts: "2026-11-04T00:00:00Z",
	request: { toolCount: 2 },
	usage: {
		input: 123,
		output: 4,
		cacheRead: 0,
		cacheWrite: 0,
		gatewayCost: null,
	},
};
function fixture(
	root: string,
	name: string,
	agent: string,
	calls?: unknown[],
	rep = 1,
) {
	const path = join(root, name);
	mkdirSync(path, { recursive: true });
	writeFileSync(
		join(path, "result.json"),
		JSON.stringify({
			runId: name,
			agent,
			task: "one",
			rep,
			model: "gpt-6-luna",
			wallMs: 1000,
			passed: true,
		}),
	);
	if (calls) {
		writeFileSync(
			join(path, "requests.jsonl"),
			calls.map((item) => JSON.stringify(item)).join("\n"),
		);
	}
}
function report(root: string, selection = agents) {
	const suite = join(root, "results/fixture");
	mkdirSync(suite, { recursive: true });
	for (const name of ["report.mjs", "harness.mjs", "redact.mjs"]) {
		writeFileSync(join(root, name), readFileSync(join(here, name)));
	}
	const manifest = JSON.stringify({
		agents: selection,
		pricing: JSON.parse(readFileSync(join(here, "models.json"), "utf8")),
	});
	writeFileSync(join(suite, "suite.json"), manifest);
	const fingerprint = createHash("sha256").update(manifest).digest("hex");
	for (const entry of readdirSync(suite)) {
		const path = join(suite, entry, "result.json");
		if (existsSync(path)) {
			const row = JSON.parse(readFileSync(path, "utf8"));
			writeFileSync(path, JSON.stringify({ fingerprint, ...row }));
		}
	}
	execFileSync(process.execPath, [join(root, "report.mjs"), "fixture"], {
		stdio: "pipe",
	});
	return JSON.parse(readFileSync(join(suite, "summary.json"), "utf8"));
}
it("never replaces saved reports without raw results", () => {
	const suite = join(dir, "results/fixture");
	mkdirSync(suite, { recursive: true });
	for (const name of ["summary.json", "summary.md"]) {
		writeFileSync(join(suite, name), "saved");
	}
	expect(() => report(dir)).toThrow();
	expect(readFileSync(join(suite, "summary.json"), "utf8")).toBe("saved");
});
it("pairs only complete selections, keeps duplicates out and orders tool calls by arrival", () => {
	const suite = join(dir, "results/fixture");
	fixture(suite, "a", agents[0], [
		{ ...call, sequence: 2 },
		{ ...call, sequence: 1, usage: { ...call.usage, input: 7 } },
	]);
	fixture(suite, "b", agents[1], [{ ...call, request: {} }]);
	const summary = report(dir);
	expect(summary.headToHead.vsOpenCode.of).toBe(1);
	expect(summary.runs[0].firstRequestInputTokens).toBe(7);
	expect(summary.runs[1].toolsInFirstRequest).toBeNull();
	expect(summary.runs[1].firstRequestInputTokens).toBeNull();
	fixture(suite, "copy", agents[0], [call]);
	const invalid = report(dir);
	expect(invalid.headToHead.vsOpenCode.of).toBe(0);
	expect(invalid.excludedRuns).toHaveLength(3);
	expect(invalid.runs).toHaveLength(3);
});
it("keeps missing, empty, incomplete and cancelled measurements distinct from zero", () => {
	const suite = join(dir, "results/fixture");
	fixture(suite, "a", agents[0]);
	fixture(suite, "b", agents[0], [], 2);
	fixture(
		suite,
		"c",
		agents[0],
		[
			call,
			{ ...call, usage: null, incomplete: true },
			{ ...call, usage: null, cancelled: true },
		],
		3,
	);
	fixture(suite, "d", agents[0], [call], 4);
	const summary = report(dir, [agents[0]]);
	expect(summary.byAgent.empryo.runs).toBe(1);
	expect(summary.runs).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				runId: "a",
				measurement: "unmeasured",
				totalTokens: null,
			}),
			expect.objectContaining({ runId: "b", measurement: "unmeasured" }),
			expect.objectContaining({
				runId: "c",
				measurement: "partial",
				incompleteRequests: 1,
				cancelledRequests: 1,
			}),
		]),
	);
	expect(existsSync(join(suite, "summary.md"))).toBe(true);
});
it.each([
	["gpt-6.1-sol", 0.0272, 0.0544002],
	["gpt-6-luna", 0.00272, 0.00544002],
])(
	"prices %s on total input before splitting the cache",
	(model, low, high) => {
		const suite = join(dir, "results/fixture");
		for (const [i, input] of [272000, 272001].entries()) {
			const name = String(i);
			fixture(
				suite,
				name,
				agents[0],
				[
					{
						...call,
						usage: { ...call.usage, input, cacheRead: input, output: 0 },
					},
				],
				i + 1,
			);
			const path = join(suite, name, "result.json");
			writeFileSync(
				path,
				JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), model }),
			);
		}
		expect(
			report(dir, [agents[0]]).runs.map((r: { costUsd: number }) => r.costUsd),
		).toEqual([low, high]);
	},
);

it("releases the local proxy port when command launch fails", async () => {
	const { ensureCertificates } = await load("setup");
	const { withProxy, runProcess } = await load("harness");
	ensureCertificates(dir);
	let port = 0;
	await expect(
		withProxy(dir, "fixture", join(dir, "requests.jsonl"), (url: string) => {
			port = Number(new URL(url).port);
			return runProcess(join(dir, "absent"), [], { cwd: dir, timeout: 1000 });
		}),
	).rejects.toMatchObject({ code: "ENOENT" });
	expect(port).toBeGreaterThan(0);
	const server = createServer();
	await new Promise<void>((done, reject) =>
		server.once("error", reject).listen(port, "127.0.0.1", done),
	);
	server.close();
});
const monthMs = 31 * 86400000;

it("preserves a measured summary if a retained log disappears", () => {
	const suite = join(dir, "results/fixture");
	fixture(suite, "a", agents[0], [call]);
	const saved = report(dir, [agents[0]]);
	rmSync(join(suite, "a/requests.jsonl"));
	expect(() => report(dir, [agents[0]])).toThrow(/Missing retained/);
	expect(JSON.parse(readFileSync(join(suite, "summary.json"), "utf8"))).toEqual(
		saved,
	);
});

it("rejects foreign results before dispatch and reporting even outside the selected jobs", async () => {
	const { prepareSuite } = await load("harness");
	const suite = join(dir, "results/fixture");
	fixture(suite, "a", agents[0], [call]);
	report(dir, [agents[0]]);
	const config = JSON.parse(readFileSync(join(suite, "suite.json"), "utf8"));
	const path = join(suite, "a/result.json");
	const row = JSON.parse(readFileSync(path, "utf8"));
	writeFileSync(path, JSON.stringify({ ...row, fingerprint: "different" }));
	expect(() => prepareSuite(suite, config)).toThrow(/Incompatible result/);
	expect(() => report(dir, [agents[0]])).toThrow(/Incompatible result/);
});
