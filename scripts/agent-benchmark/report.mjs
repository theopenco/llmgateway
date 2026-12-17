import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Decimal } from "decimal.js";
import { fingerprint, suiteResults } from "./harness.mjs";

const suite = process.argv[2] ?? new Date().toISOString().slice(0, 10);
if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(suite))
	throw new Error("Invalid suite");
const suiteDir = join(import.meta.dirname, "results", suite);
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const manifest = join(suiteDir, "suite.json");
const config = existsSync(manifest) ? readJson(manifest) : null;
const agents = config?.agents ?? ["empryo", "claude-code", "opencode"];
const entries = suiteResults(
	suiteDir,
	config ? fingerprint(config) : undefined,
);
if (!entries.length)
	throw new Error("No raw results; keeping existing summaries");
const pricing =
	config?.pricing ??
	readJson(join(import.meta.dirname, "models.2026-11-04.json"));
const { models } = pricing;

function requestCost(model, record) {
	const u = record.usage;
	const p =
		model.longContext && u.input > model.longContext.above
			? model.longContext.prices
			: model.prices;
	const uncached = Math.max(0, u.input - u.cacheRead - u.cacheWrite);
	const creation =
		record.rawUsage?.cache_creation ??
		record.rawUsage?.prompt_tokens_details?.cache_creation;
	const write1h = Math.min(
		u.cacheWrite,
		creation?.ephemeral_1h_input_tokens ?? 0,
	);
	const writePrice = p.cacheWrite ?? p.input;
	return new Decimal(uncached)
		.times(p.input)
		.plus(new Decimal(u.cacheRead).times(p.cacheRead))
		.plus(new Decimal(u.cacheWrite - write1h).times(writePrice))
		.plus(new Decimal(write1h).times(p.cacheWrite1h ?? writePrice))
		.plus(new Decimal(u.output).times(p.output))
		.div(1e6);
}
const dollars = (rows, pick) =>
	rows.reduce((total, row) => total.plus(pick(row)), new Decimal(0)).toNumber();
function summarize(entry) {
	const { name, result } = entry;
	const dir = join(suiteDir, name);
	const file = join(dir, "requests.jsonl");
	const requests = existsSync(file)
		? readFileSync(file, "utf8")
				.split("\n")
				.filter((line) => line.trim())
				.map((line) => JSON.parse(line))
				.filter((r) => r.modelCall)
		: [];
	const ok = requests.filter((r) => r.usage && !r.incomplete && !r.cancelled);
	const incompleteRequests = requests.filter((r) => r.incomplete).length;
	const cancelledRequests = requests.filter((r) => r.cancelled).length;
	const measurement = !ok.length
		? "unmeasured"
		: ok.length === requests.length
			? "measured"
			: "partial";
	const sum = (pick) =>
		ok.length ? ok.reduce((total, r) => total + pick(r), 0) : null;
	const first = ok
		.filter((r) => r.request?.toolCount > 0)
		.sort(
			(a, b) => Date.parse(a.ts) - Date.parse(b.ts) || a.sequence - b.sequence,
		)[0];
	return {
		runId: result.runId,
		task: result.task,
		agent: result.agent,
		model: result.model,
		rep: result.rep,
		passed: result.passed,
		tests: result.tests,
		timedOut: result.timedOut,
		gradeTimedOut: result.gradeTimedOut,
		exitCode: result.code,
		wallSeconds: Math.round(result.wallMs / 1000),
		measurement,
		requests: requests.length,
		failedRequests: requests.length - ok.length,
		incompleteRequests,
		cancelledRequests,
		inputTokens: sum((r) => r.usage.input),
		cacheReadTokens: sum((r) => r.usage.cacheRead),
		cacheWriteTokens: sum((r) => r.usage.cacheWrite),
		outputTokens: sum((r) => r.usage.output),
		totalTokens: sum((r) => r.usage.input + r.usage.output),
		firstRequestInputTokens: first?.usage.input ?? null,
		toolsInFirstRequest: first?.request.toolCount ?? null,
		costUsd: ok.length
			? dollars(ok, (r) => requestCost(models[result.model], r))
			: null,
		gatewayReportedCostUsd:
			ok.length && ok.every((r) => Number.isFinite(r.usage.gatewayCost))
				? dollars(ok, (r) => r.usage.gatewayCost)
				: null,
		modelsUsed: [
			...new Set(requests.map((r) => r.request?.model).filter(Boolean)),
		],
		agentVersion: result.agentVersion,
		patchLines: result.patchLines,
	};
}
const runs = entries
	.map(summarize)
	.sort(
		(a, b) =>
			a.task.localeCompare(b.task) ||
			a.model.localeCompare(b.model) ||
			a.rep - b.rep ||
			agents.indexOf(a.agent) - agents.indexOf(b.agent),
	);
const cells = Map.groupBy(runs, (r) =>
	JSON.stringify([r.task, r.model, r.rep]),
);
const complete = [];
const excludedRuns = [];
for (const rows of cells.values()) {
	const byName = new Map(rows.map((r) => [r.agent, r]));
	const reason =
		byName.size !== rows.length
			? "duplicate"
			: rows.length !== agents.length ||
				  !agents.every((agent) => byName.has(agent))
				? "membership"
				: rows.some((r) => r.measurement !== "measured")
					? "measurement"
					: null;
	if (reason) {
		for (const row of rows) {
			row.excluded = reason;
			excludedRuns.push(row.runId);
		}
	} else {
		complete.push(byName);
	}
}
const paired = runs.filter((r) => !r.excluded);
function aggregate(rows) {
	const total = (key) => rows.reduce((s, r) => s + r[key], 0);
	return {
		runs: rows.length,
		passed: rows.filter((r) => r.passed).length,
		requests: total("requests"),
		inputTokens: total("inputTokens"),
		cacheReadTokens: total("cacheReadTokens"),
		cacheWriteTokens: total("cacheWriteTokens"),
		outputTokens: total("outputTokens"),
		totalTokens: total("totalTokens"),
		costUsd: dollars(rows, (r) => r.costUsd),
		wallSeconds: total("wallSeconds"),
	};
}
const totals = (rows) =>
	Object.fromEntries(
		agents.map((agent) => [
			agent,
			aggregate(rows.filter((r) => r.agent === agent)),
		]),
	);
const grouped = (key) =>
	Object.fromEntries(
		[...Map.groupBy(paired, (r) => r[key])].map(([value, rows]) => [
			value,
			totals(rows),
		]),
	);
const compare = (other) => {
	const pairs = complete.filter(
		(cell) => cell.has("empryo") && cell.has(other),
	);
	return {
		empryoLess: pairs.filter(
			(cell) => cell.get("empryo").totalTokens < cell.get(other).totalTokens,
		).length,
		of: pairs.length,
	};
};
const byAgent = totals(paired);
const byModel = grouped("model");
const summary = {
	suite,
	agents,
	pricing,
	excludedRuns,
	generatedAt: new Date().toISOString(),
	byAgent,
	byModel,
	byTask: grouped("task"),
	headToHead: {
		vsClaudeCode: compare("claude-code"),
		vsOpenCode: compare("opencode"),
	},
	runs,
};
const json = join(suiteDir, "summary.json");
if (existsSync(json)) {
	const ids = new Map(
		runs.map((r) => [r.runId, r.requests - r.failedRequests]),
	);
	for (const saved of readJson(json).runs) {
		if (ids.get(saved.runId) < saved.requests - saved.failedRequests)
			throw new Error(
				"Missing retained measurements; keeping existing summaries",
			);
	}
	if (readJson(json).runs.some((r) => !ids.has(r.runId)))
		throw new Error("Missing retained runs; keeping existing summaries");
}
const m = (n) => (n === null ? "n/a" : (n / 1e6).toFixed(2) + "M");
const usd = (n) =>
	n === null ? "n/a" : "$" + new Decimal(n).toFixed(n < 1 ? 3 : 2);
const lines = [
	`# Agent token benchmark: ${suite}`,
	"",
	`Prices: ${pricing.asOf}. Aggregates include only complete, measured comparisons. Excluded runs: ${excludedRuns.length}.`,
	"",
	"## By agent",
	"",
	"| Agent | Runs | Solved | Requests | Input tokens | Cached | Output tokens | Total tokens | Cost |",
	"| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
];
for (const [agent, a] of Object.entries(byAgent)) {
	lines.push(
		`| ${agent} | ${a.runs} | ${a.passed} | ${a.requests} | ${m(a.inputTokens)} | ${m(a.cacheReadTokens)} | ${m(a.outputTokens)} | ${m(a.totalTokens)} | ${usd(a.costUsd)} |`,
	);
}
lines.push(
	"",
	"## By model",
	"",
	"| Model | Agent | Solved | Total tokens | Cost |",
	"| --- | --- | --- | --- | --- |",
);
for (const [model, rows] of Object.entries(byModel)) {
	for (const [agent, a] of Object.entries(rows))
		lines.push(
			`| ${models[model].label} | ${agent} | ${a.passed}/${a.runs} | ${m(a.totalTokens)} | ${usd(a.costUsd)} |`,
		);
}
console.log(lines.join("\n"));
lines.push(
	"",
	"## Every run",
	"",
	"Partial figures include only observed usage. First input counts the earliest measured request with tools.",
	"",
	"| Run | Measurement | Exclusion | Solved | Requests | Incomplete | Cancelled | Total tokens | Cached | Output | First input | Cost | Wall |",
	"| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
);
for (const r of runs) {
	lines.push(
		`| ${r.runId} | ${r.measurement} | ${r.excluded ?? "-"} | ${r.gradeTimedOut ? "grade timeout" : r.passed ? "yes" : "no"} | ${r.requests} | ${r.incompleteRequests} | ${r.cancelledRequests} | ${m(r.totalTokens)} | ${m(r.cacheReadTokens)} | ${r.outputTokens ?? "n/a"} | ${r.firstRequestInputTokens ?? "n/a"} | ${usd(r.costUsd)} | ${r.wallSeconds}s |`,
	);
}
writeFileSync(json, JSON.stringify(summary, null, 2));
writeFileSync(join(suiteDir, "summary.md"), lines.join("\n") + "\n");
console.log(JSON.stringify(summary.headToHead));
