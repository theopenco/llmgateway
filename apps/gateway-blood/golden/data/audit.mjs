// Column audit for gateway.rows: changes one cached column at a time, sends the sample request to a
// private TypeScript gateway and records what changed. A column Blood treats as harmless must leave the
// response, the upstream request and the log row as they were.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";

const { WT, GOLDEN_OUT, REDIS_PORT, UPSTREAM_PORT, GATEWAY_PORT } = process.env;
const { Redis } = createRequire(`${WT}/packages/cache/package.json`)("ioredis");
const redis = new Redis(Number(REDIS_PORT), "127.0.0.1");

const upstreamBodies = [];
const upstream = http.createServer((req, res) => {
	const chunks = [];
	req.on("data", (chunk) => chunks.push(chunk));
	req.on("end", () => {
		upstreamBodies.push(
			`${req.url} ${req.headers.authorization} ${Buffer.concat(chunks).toString()}`,
		);
		res.setHeader("content-type", "application/json");
		res.end(
			JSON.stringify({
				id: "chatcmpl-1",
				object: "chat.completion",
				created: 1766500000,
				model: "gpt-4o-mini-2024-07-18",
				choices: [
					{
						index: 0,
						message: { role: "assistant", content: "hi" },
						finish_reason: "stop",
					},
				],
				usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 },
			}),
		);
	});
});
await new Promise((resolve) => {
	upstream.listen(Number(UPSTREAM_PORT), "127.0.0.1", resolve);
});

const gateway = spawn(process.execPath, [`${WT}/apps/gateway/dist/serve.js`], {
	stdio: "ignore",
});
const stop = (code) => {
	gateway.kill("SIGKILL");
	process.exit(code);
};
process.on("uncaughtException", (error) => {
	console.error(error);
	stop(1);
});
process.on("unhandledRejection", (error) => {
	console.error(error);
	stop(1);
});

// Ids and timings differ per request, and one request in a hundred takes the random exploration branch,
// which reports `cacheSupported`.
const scrub = (text) =>
	text
		.replace(/"cacheSupported":true,/g, "")
		.replace(
			/"(requestId|id|request_id|log_id|logId|upstreamClientRequestId|traceId|enqueuedAt|createdAt|updatedAt)":("[^"]*"|\d+)/g,
			'"$1":0',
		)
		.replace(
			/"(duration|timeToFirstToken|responseTime|gatewayOverhead\w*|\w*Ms|\w*At|\w*Duration)":("[^"]*"|[\d.]+)/g,
			'"$1":0',
		);

async function send() {
	upstreamBodies.length = 0;
	const response = await fetch(
		`http://127.0.0.1:${GATEWAY_PORT}/v1/chat/completions`,
		{
			method: "POST",
			headers: {
				authorization: "Bearer test-token",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				model: "openai/gpt-4o-mini",
				messages: [{ role: "user", content: "hello" }],
			}),
		},
	);
	const body = await response.text();
	let log = null;
	for (
		let wait = 0;
		wait < 40 && response.status === 200 && log === null;
		wait++
	) {
		log = (await redis.lrange("log_queue_production", 0, 0))[0] ?? null;
		if (log === null) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}
	return {
		status: response.status,
		body: scrub(body),
		raw: body,
		log: scrub(log ?? ""),
		upstream: upstreamBodies.join("\n"),
	};
}

for (let attempt = 0; ; attempt++) {
	try {
		await fetch(`http://127.0.0.1:${GATEWAY_PORT}/`);
		break;
	} catch (error) {
		if (attempt > 200) {
			throw error;
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

const goldens = JSON.parse(
	readFileSync(`${GOLDEN_OUT}/data-queries.json`, "utf8"),
);
const known = new Map(
	goldens.queries
		.filter((query) => query.set.org === "test-org-id" && !query.secrets)
		.map((query) => [query.name, query]),
);
const cacheKey = (name) => known.get(name).read[1];

await redis.flushall();
await send();
await send();
const snapshot = new Map();
for (const key of await redis.keys("drizzle:cache:*")) {
	const entry = JSON.parse(await redis.get(key));
	entry.timestamp = 9_000_000_000_000_000;
	snapshot.set(key, entry);
}

async function restore(name, rows) {
	await redis.flushall();
	const pipeline = redis.pipeline();
	for (const [key, entry] of snapshot) {
		pipeline.set(key, JSON.stringify(entry));
	}
	if (name) {
		pipeline.set(
			cacheKey(name),
			JSON.stringify({ ...snapshot.get(cacheKey(name)), data: rows }),
		);
		if (name === "organization") {
			pipeline.set(
				cacheKey("organization_fresh"),
				JSON.stringify({ data: rows, timestamp: 9e15, tables: [] }),
			);
		}
	}
	await pipeline.exec();
}

await restore();
const base = await send();
await restore();
const again = await send();
for (const part of ["status", "body", "log", "upstream"]) {
	if (base[part] !== again[part]) {
		throw new Error(
			`the baseline is not stable: ${part}\n${base[part]}\n${again[part]}`,
		);
	}
}
if (base.status !== 200 || base.log === "" || base.upstream === "") {
	throw new Error(`the baseline does not serve: ${base.status} ${base.raw}`);
}

const cases = [];
async function check(name, column, value, rows) {
	await restore(name, rows);
	const now = Date.now();
	const got = await send();
	const message =
		got.status === 200 ? null : (JSON.parse(got.raw).error?.message ?? got.raw);
	const changed = ["status", "body", "upstream"].filter(
		(part) => got[part] !== base[part],
	);
	if (got.log === "") {
		changed.push("log");
	} else {
		const [before, after] = [base.log, got.log].map((text) => JSON.parse(text));
		for (const key of new Set([
			...Object.keys(before),
			...Object.keys(after),
		])) {
			if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
				changed.push(`log.${key}`);
			}
		}
	}
	cases.push({
		query: name,
		column,
		value,
		rows,
		now,
		status: got.status,
		message,
		changed,
	});
}

const past = "2020-01-01 00:00:00";
const future = "2030-01-01 00:00:00.123456";
const policy = { enabled: true, zeroDataRetention: true };
const values = {
	bool: (old) => [!old],
	text: () => ["mutated"],
	int: () => [3],
	numeric: () => ["1.5"],
	time: () => [past, future],
	json: () => [{ enabled: false }, policy],
	list: () => [[], ["advanced_routing"]],
};
const oidKinds = {
	16: "bool",
	23: "int",
	25: "text",
	114: "json",
	1009: "list",
	1114: "time",
	1700: "numeric",
	3802: "json",
};
// Columns whose values come from a fixed set, or whose interesting values are not generic.
const special = {
	api_key: {
		status: ["inactive", "deleted", null],
		key_type: ["user"],
		kind: ["playground"],
		deactivated_by_role: ["admin"],
		usage_limit: ["100", "0"],
		usage: ["5000"],
		period_usage_limit: ["10"],
		period_usage_duration_unit: ["day"],
		current_period_usage: ["400"],
	},
	project: {
		provider_cache_auto_ttl: ["1h"],
		provider_cache_control_mode: ["off", "passthrough"],
		mode: ["credits", "api-keys"],
		default_routing_strategy: ["price", "throughput"],
		status: ["inactive", "deleted", null],
		smart_routing_config: [{ models: [] }],
		shared_sessions: [{ enabled: true }],
		allowed_origins: [["https://a.example"]],
		usage_limit: ["100"],
		period_usage_limit: ["10"],
		period_usage_duration_unit: ["day"],
	},
	organization: {
		credits: ["0", "-3.25", "0.0000001", "1234567.5"],
		plan: ["pro", "enterprise"],
		retention_level: ["none"],
		status: ["inactive", "deleted", null],
		subscription_payment_status: ["past_due"],
		trust_tier_override: [0, 4],
		content_filter_tier_override: [0, 4],
		kind: ["chat", "devpass"],
		dev_plan: ["pro"],
		dev_plan_pending_tier: ["pro"],
		dev_plan_cycle: ["annual"],
		dev_plan_service_tier: ["flex"],
		chat_plan: ["starter"],
		provider_access_restriction: [
			{ mode: "deny", providers: ["openai"], models: [], mappings: [] },
		],
		web_search_engine: ["exa"],
		default_developer_usage_limit: ["0.01"],
		default_developer_period_usage_limit: ["0.01"],
		default_developer_period_usage_duration_unit: ["day"],
	},
};
const identity = new Set([
	"id",
	"project_id",
	"created_by",
	"organization_id",
	"token_hash",
]);
for (const name of ["api_key", "project", "organization"]) {
	const query = known.get(name);
	const columns = query.sql
		.slice(7, query.sql.indexOf(" from "))
		.split(", ")
		.map((column) => column.slice(1, -1));
	const row = snapshot.get(cacheKey(name)).data[0];
	await check(name, null, null, [row]);
	await check(name, null, "missing", []);
	for (const [index, column] of columns.entries()) {
		if (identity.has(column)) {
			continue;
		}
		const options =
			special[name][column] ?? values[oidKinds[query.oids[index]]](row[index]);
		for (const value of options) {
			await check(name, column, value, [row.with(index, value)]);
		}
	}
	const with_ = (changes) => [
		row.map((value, index) =>
			columns[index] in changes ? changes[columns[index]] : value,
		),
	];
	const combined = {
		api_key: [],
		project: [],
		organization: [
			{ status: "deleted", block_reason: "  spam é  " },
			{ status: "deleted", block_reason: "child_safety_review" },
			{ status: "deleted", block_reason: "   " },
			{ status: "inactive", block_reason: "child_safety_review" },
			{
				status: "inactive",
				block_reason: "child_safety_review",
				risk_flagged: true,
			},
			{ status: "inactive", block_reason: "other", risk_flagged: true },
			{ status: "deleted", risk_flagged: true, plan: "enterprise" },
			{ credits: "0", auto_top_up_enabled: true },
		],
	}[name];
	for (const changes of combined) {
		await check(name, Object.keys(changes).join("+"), changes, with_(changes));
	}
}

// An empty balance reads differently in a credits project.
const projectRow = snapshot.get(cacheKey("project")).data[0];
const modeAt = known
	.get("project")
	.sql.split(", ")
	.findIndex((column) => column === '"mode"');
snapshot.get(cacheKey("project")).data = [projectRow.with(modeAt, "credits")];
const orgRow = snapshot.get(cacheKey("organization")).data[0];
const creditsAt = known
	.get("organization")
	.sql.split(", ")
	.findIndex((column) => column === '"credits"');
await check("organization", "credits (credits project)", "0", [
	orgRow.with(creditsAt, "0"),
]);
snapshot.get(cacheKey("project")).data = [projectRow];

for (const rows of [[], [["m", "owner", null]], [["m", "admin", "team"]]]) {
	await check("member_access", "role", rows[0]?.[1] ?? "missing", rows);
}
const budget = [
	"owner",
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
];
for (const changes of [
	{},
	{ 0: "admin", 1: 5 },
	{ 4: 3, 5: "day" },
	{ 6: "team", 7: 1, 8: "0.01", 9: "0.01", 10: 1, 11: "day" },
]) {
	await check("member_budget", "columns", changes, [
		budget.map((value, index) => changes[index] ?? value),
	]);
}
await check("member_budget", "columns", "missing", []);
for (const row of [
	[false, 60, "auto", "5m"],
	[false, 999, "auto", "5m"],
]) {
	await check("caching_settings", "row", row, [row]);
}
await check("caching_settings", "row", "missing", []);
for (const value of [
	null,
	"",
	"{",
	"[]",
	"{}",
	'{"providerIds":["anthropic"]}',
	'{"enabled":false,"providerIds":["openai"],"enforceProviderIds":["openai"]}',
	'{"enforceProviderIds":["mistral"],"devPassEnforceProviderIds":["openai"],"enforce":true}',
	'{"shadowClassifiers":["internal"],"storeImageHashes":true,"imageSafety":{"enabled":true}}',
]) {
	await check("content_filter_setting", "value", value, [[value]]);
}

const path = `${GOLDEN_OUT}/data-rows.json`;
const times = [];
for (const text of [
	"2026-12-23 23:31:16.00547",
	"2026-12-23 23:31:16",
	"2000-02-29 00:00:00.1",
	"1969-12-31 23:59:59.999999",
	"2026-01-01 00:00:00.0009",
	"2099-12-31 12:00:00.123456",
	"0999-01-01 00:00:00",
]) {
	times.push({ text, ms: new Date(`${text}+0000`).getTime() });
}
writeFileSync(path, `${JSON.stringify({ cases, times }, null, "\t")}\n`);
console.log(`rows: ${cases.length} cases`);
const quiet = cases.filter((item) => item.changed.length === 0).length;
console.log(`${quiet} left the request unchanged`);
for (const item of cases.filter((entry) => entry.changed.length > 0)) {
	console.log(
		`${item.query}.${item.column} = ${JSON.stringify(item.value)}: ${item.status} ${item.changed} ${item.message ?? ""}`,
	);
}
stop(0);
