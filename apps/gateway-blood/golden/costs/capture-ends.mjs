// Records the log rows of every way a request can end: answers of all APIs with every kind of price,
// failed attempts, refusals and canceled requests, with own keys and without retention. Runs a gateway
// and a scripted provider of its own, and writes the rows next to what the Blood gateway knows when it
// has to write them (log-ends.json).
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import http from "node:http";
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { describe } from "../../scripts/export/prices.mjs";

const { WT, GOLDEN_OUT, GATEWAY_PORT, UPSTREAM_PORT, REDIS_PORT } = process.env;
const { Redis } = createRequire(`${WT}/packages/cache/package.json`)("ioredis");
const pg = createRequire(`${WT}/packages/db/package.json`)("pg");
const { expandAllProviderRegions, models, providers } = await import(
	`${WT}/packages/models/dist/index.js`
);
const { estimateChatMessageTokens } = await import(
	`${WT}/packages/shared/dist/token-estimate.js`
);
const { encryptProviderKey } = await import(
	`${WT}/packages/shared/dist/provider-key-crypto.js`
);

// Tenants. Ids start with `costs-` and every statement is an upsert.
const TENANTS = {
	credits: {},
	none: { org: { retention_level: "none" } },
	own: { project: { mode: "api-keys" }, ownKey: true },
	hybrid: { project: { mode: "hybrid" }, ownKey: true },
};
const hash = (value) =>
	createHmac("sha256", process.env.GATEWAY_API_KEY_HASH_SECRET)
		.update(value)
		.digest("hex");
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
for (const [name, tenant] of Object.entries(TENANTS)) {
	const id = (kind) => `costs-${kind}-${name}`;
	const stamps = {
		created_at: "2026-01-02 10:20:30.5",
		updated_at: "2026-01-02 10:20:30.5",
	};
	const secret = `sk-own-${name}-not-a-real-key`;
	for (const [table, row] of [
		[
			"user",
			{ id: id("user"), email: `${id("user")}@example.com`, name, ...stamps },
		],
		[
			"organization",
			{
				id: id("org"),
				name,
				billing_email: `${id("user")}@example.com`,
				safety_identifier: `org_costs_${name}`,
				credits: "100",
				retention_level: "retain",
				...stamps,
				...tenant.org,
			},
		],
		[
			"user_organization",
			{
				id: id("member"),
				user_id: id("user"),
				organization_id: id("org"),
				role: "owner",
				...stamps,
			},
		],
		[
			"project",
			{
				id: id("project"),
				name,
				organization_id: id("org"),
				mode: "credits",
				...stamps,
				...tenant.project,
			},
		],
		[
			"api_key",
			{
				id: id("key"),
				project_id: id("project"),
				created_by: id("user"),
				description: name,
				token_hash: hash(`costs-token-${name}`),
				token_masked: "costs-token-•••••",
				...stamps,
			},
		],
		...(tenant.ownKey
			? [
					[
						"provider_key",
						{
							id: id("provider-key"),
							provider: "openai",
							organization_id: id("org"),
							token_masked: "sk-own-•••••",
							token_hash: hash(secret),
							token_ciphertext: encryptProviderKey(
								secret,
								id("provider-key"),
								id("org"),
							),
							...stamps,
						},
					],
				]
			: []),
	]) {
		const columns = Object.keys(row);
		await db.query(
			`insert into "${table}" (${columns.map((c) => `"${c}"`)}) values (${columns.map((_, i) => `$${i + 1}`)}) on conflict (id) do update set ${columns.map((c) => `"${c}" = excluded."${c}"`)}`,
			Object.values(row),
		);
	}
}
await db.end();

// What the scripted provider answers. A request names its scenario in its last message (`@@name`).
// `counts` are the prompt, completion, total, reasoning, cached and written tokens TypeScript reads out
// of the answer, then the written ones that last an hour and those that last five minutes.
const openai = (counts, over = {}) => {
	const [p, c, t, reasoning, cached, written] = counts;
	return {
		counts,
		text: "Hi there",
		finish: "stop",
		usage: {
			prompt_tokens: p,
			completion_tokens: c,
			total_tokens: t,
			...(cached !== undefined && {
				prompt_tokens_details: {
					cached_tokens: cached,
					...(written !== undefined && {
						cache_creation_input_tokens: written,
					}),
				},
			}),
			...(typeof reasoning === "number" && {
				completion_tokens_details: { reasoning_tokens: reasoning },
			}),
		},
		...over,
	};
};
const claude = (usage, counts, over = {}) => ({
	counts,
	text: "Hi there",
	finish: "end_turn",
	api: "anthropic",
	usage,
	...over,
});
const gemini = (usage, counts, over = {}) => ({
	counts,
	text: "Hi there",
	finish: "STOP",
	api: "google",
	usage,
	...over,
});
const CALL = {
	id: "call_1",
	type: "function",
	function: { name: "f", arguments: '{"a":1}' },
};
const failure = (status, body, over = {}) => ({ status, body, ...over });
const plainError = (message = "scripted failure") => ({
	error: { message, type: "server_error", code: null },
});
const FILTERED = {
	error: {
		message: "The response was filtered",
		type: "invalid_request_error",
		code: "content_filter",
		param: "prompt",
	},
};
const SCENARIOS = {
	plain: openai([27, 3, 30]),
	cached: openai([2000, 300, 2300, 0, 1536]),
	calls: openai([27, 9, 36], { text: "", calls: [CALL], finish: "tool_calls" }),
	callsuncounted: openai([27, 0, 27], {
		text: "",
		calls: [CALL],
		finish: "tool_calls",
	}),
	json: openai([27, 5, 32], { text: '{"a":1}' }),
	reasoned: openai([27, 40, 67, 30], { thought: "Hmm." }),
	short: openai([1000, 200, 1200, null, 100, 300, null, 300]),
	long: openai([200_000, 5000, 205_000, null, 100_000, 50_000, null, 50_000]),
	filtered: openai([27, 3, 30], { finish: "content_filter" }),
	priority: openai([1000, 100, 1100], {
		more: { service_tier: "priority" },
		tier: "priority",
	}),
	lengthy: openai([27, 3, 30], { finish: "model_length" }),
	sensitive: openai([27, 3, 30], { finish: "sensitive" }),
	claude: claude(
		{
			input_tokens: 100,
			output_tokens: 20,
			cache_read_input_tokens: 1000,
			cache_creation_input_tokens: 500,
			cache_creation: {
				ephemeral_5m_input_tokens: 200,
				ephemeral_1h_input_tokens: 300,
			},
		},
		[1600, 20, 1620, undefined, 1000, 500, 300, 200],
	),
	refusal: claude(
		{ input_tokens: 100, output_tokens: 0 },
		// The total is only added up when neither count is zero.
		[100, 0, null, null, 0, 0],
		{ text: "", finish: "refusal", free: true },
	),
	gemini: gemini(
		{
			promptTokenCount: 300,
			candidatesTokenCount: 20,
			thoughtsTokenCount: 50,
			totalTokenCount: 370,
			cachedContentTokenCount: 100,
		},
		[300, 70, 370, 50, 100],
	),
	geminipriority: gemini(
		{
			promptTokenCount: 250_000,
			candidatesTokenCount: 20,
			totalTokenCount: 250_020,
			trafficType: "ON_DEMAND_PRIORITY",
		},
		[250_000, 20, 250_020],
		{ tier: "priority" },
	),
	safety: gemini(
		{ promptTokenCount: 30, candidatesTokenCount: 2, totalTokenCount: 32 },
		[30, 2, 32],
		{ finish: "SAFETY" },
	),
	geminidown: failure(503, { error: { code: 503, message: "secret host" } }),
	empty: openai([27, 0, 27], { text: "" }),
	down: failure(500, plainError()),
	limited: failure(429, plainError("slow down")),
	unauthorized: failure(401, plainError("bad key")),
	invalid: failure(400, plainError("bad request")),
	invalidtext: failure(400, "no json"),
	invalidlong: failure(400, plainError("é😀".repeat(5000))),
	blocked: failure(400, FILTERED),
	fee: failure(403, {
		code: "The caller does not have permission",
		error: "Content violates usage guidelines. Failed check: SAFETY_CHECK_TYPE",
	}),
	closed: { closed: true },
	hangs: { hangs: true },
	garbled: { body: "{nope", status: 200 },
	badopening: {
		events: [
			'data: {"error":{"message":"overloaded","type":"server_error","code":503}}\n\n',
		],
	},
	badlater: {
		counts: [],
		text: "Hi",
		events: [
			'data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"Hi"},"finish_reason":null}]}\n\n',
			'data: {"error":{"message":"broke","type":"server_error","code":500}}\n\n',
		],
	},
	firstdown: { of: { openai: "down", own: "down" }, else: "plain" },
	firstclosed: { of: { openai: "closed", own: "closed" }, else: "plain" },
	firsthangs: { of: { openai: "hangs" }, else: "plain" },
	otherdown: { of: { azure: "down" }, else: "plain" },
};

function answer(res, scenario, body, streams) {
	if (scenario.closed) {
		res.destroy();
		return;
	}
	if (scenario.hangs) {
		return;
	}
	if (scenario.status) {
		res.writeHead(scenario.status, { "content-type": "application/json" });
		res.end(
			typeof scenario.body === "string"
				? scenario.body
				: JSON.stringify(scenario.body),
		);
		return;
	}
	const { text, thought, calls, finish, usage, more, api } = scenario;
	const send = (value) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(value));
	};
	const stream = (events) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(
			events
				.map((event) =>
					typeof event === "string"
						? event
						: `${event.type ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`,
				)
				.join(""),
		);
	};
	if (scenario.events) {
		stream(scenario.events);
	} else if (api === "anthropic") {
		const message = {
			id: "msg_1",
			type: "message",
			role: "assistant",
			model: body.model,
			content: text ? [{ type: "text", text }] : [],
			stop_reason: finish,
			stop_sequence: null,
			usage,
		};
		if (!streams) {
			send(message);
			return;
		}
		stream([
			{
				type: "message_start",
				message: {
					...message,
					content: [],
					stop_reason: null,
					usage: { ...usage, output_tokens: 1 },
				},
			},
			...(text
				? [
						{
							type: "content_block_start",
							index: 0,
							content_block: { type: "text", text: "" },
						},
						{
							type: "content_block_delta",
							index: 0,
							delta: { type: "text_delta", text },
						},
						{ type: "content_block_stop", index: 0 },
					]
				: []),
			{
				type: "message_delta",
				delta: { stop_reason: finish, stop_sequence: null },
				usage: { output_tokens: usage.output_tokens },
			},
			{ type: "message_stop" },
		]);
	} else if (api === "google") {
		const candidate = {
			candidates: [
				{
					content: { role: "model", parts: [{ text }] },
					finishReason: finish,
					index: 0,
				},
			],
			usageMetadata: usage,
			modelVersion: "gemini",
		};
		if (streams) {
			stream([candidate]);
		} else {
			send(candidate);
		}
	} else {
		const base = { id: "c", created: 1766500000, model: body.model, ...more };
		const said = {
			role: "assistant",
			content: text,
			...(thought && { reasoning_content: thought }),
		};
		if (!streams) {
			send({
				...base,
				object: "chat.completion",
				choices: [
					{
						index: 0,
						message: { ...said, ...(calls && { tool_calls: calls }) },
						finish_reason: finish,
					},
				],
				usage,
			});
			return;
		}
		const chunk = (choices, rest) => ({
			...base,
			object: "chat.completion.chunk",
			choices,
			...rest,
		});
		stream([
			chunk([
				{
					index: 0,
					delta: {
						...said,
						...(calls && {
							tool_calls: calls.map((call, index) => ({ index, ...call })),
						}),
					},
					finish_reason: null,
				},
			]),
			chunk([{ index: 0, delta: {}, finish_reason: finish }]),
			chunk([], { usage }),
			"data: [DONE]\n\n",
		]);
	}
}

const pickScenario = (name, provider) => {
	const scenario = SCENARIOS[name];
	return scenario.of
		? SCENARIOS[scenario.of[provider] ?? scenario.else]
		: scenario;
};
const upstream = http.createServer((req, res) => {
	const chunks = [];
	req.on("data", (chunk) => chunks.push(chunk));
	req.on("end", () => {
		const raw = Buffer.concat(chunks).toString("utf8");
		const key = [
			req.headers.authorization,
			req.headers["api-key"],
			req.headers["x-api-key"],
			req.headers["x-goog-api-key"],
			new URL(req.url, "http://x").searchParams.get("key"),
		].join(" ");
		const provider = key.includes("sk-own-")
			? "own"
			: /sk-costs-([a-z.-]+)/.exec(key)?.[1];
		const name = /@@(\w+)/.exec(raw)?.[1] ?? "plain";
		const body = JSON.parse(raw);
		answer(
			res,
			pickScenario(name, provider),
			body,
			body.stream === true || req.url.includes("streamGenerateContent"),
		);
	});
});
await new Promise((resolve) =>
	upstream.listen(Number(UPSTREAM_PORT), "127.0.0.1", resolve),
);

const settings = {};
for (const { id, env } of providers) {
	for (const [name, variable] of Object.entries({
		...env.required,
		...env.optional,
	})) {
		if (name === "apiKey") {
			settings[variable] ??= `sk-costs-${id}`;
		} else if (name === "baseUrl") {
			settings[variable] ??= `http://127.0.0.1:${UPSTREAM_PORT}`;
		} else if (["project", "accountId", "resource"].includes(name)) {
			settings[variable] ??= `costs-${name.toLowerCase()}`;
		}
	}
}
const gateway = spawn(
	"node",
	[
		"--import",
		fileURLToPath(new URL("./redirect.mjs", import.meta.url)),
		`${WT}/apps/gateway/dist/serve.js`,
	],
	{
		stdio: "ignore",
		env: {
			...process.env,
			...settings,
			AI_TIMEOUT_MS: "1200",
			AI_STREAMING_TIMEOUT_MS: "1200",
		},
	},
);
process.on("exit", () => gateway.kill("SIGKILL"));
const url = `http://127.0.0.1:${GATEWAY_PORT}`;
for (let i = 0; i < 300; i++) {
	try {
		await fetch(`${url}/livez`);
		break;
	} catch {
		await sleep(100);
	}
}

const TOOL = {
	type: "function",
	function: {
		name: "f",
		parameters: { type: "object", properties: { a: { type: "number" } } },
	},
};
const FORMAT = {
	type: "json_schema",
	json_schema: {
		name: "s",
		strict: true,
		schema: {
			type: "object",
			properties: { a: { type: "number" } },
			required: ["a"],
			additionalProperties: false,
		},
	},
};
const MINI = "openai/gpt-4o-mini";
const both = (name, model, scenario, over = {}) => [
	[name, model, scenario, over],
	[
		`${name} streamed`,
		model,
		scenario,
		{ ...over, body: { ...over.body, stream: true } },
	],
];
const REQUESTS = [
	...both("plain", MINI, "plain"),
	...both("everything", MINI, "json", {
		headers: {
			"x-source": "https://www.chatbox",
			"x-llmgateway-team": 'a "b"',
			"x-llmgateway-env": "test",
			"x-session-id": "session-1",
			"user-agent": "costs/1.0",
		},
		body: {
			temperature: 0.5,
			max_tokens: 64,
			response_format: FORMAT,
			user: "end-user-é",
			tools: [TOOL],
			tool_choice: "none",
		},
	}),
	...both("calls", MINI, "calls", {
		body: { tools: [TOOL], tool_choice: "auto" },
	}),
	...both("calls uncounted", MINI, "callsuncounted", {
		body: { tools: [TOOL] },
	}),
	...both("reasoning", "deepseek/deepseek-v4-pro", "reasoned", {
		body: { reasoning_effort: "high" },
	}),
	...both("tier short", "alibaba/qwen-plus", "short"),
	...both("tier long", "alibaba/qwen-plus", "long"),
	...both("explicit cache", "alibaba/qwen-plus", "short", {
		explicit: true,
	}),
	...both("fee", "xai/grok-4", "filtered"),
	...both("service tier", "azure/gpt-4.1", "priority"),
	...both("mistral length", "mistral/mistral-large-latest", "lengthy"),
	...both("sensitive", "zai/glm-5.4", "sensitive"),
	...both("claude", "anthropic/claude-haiku-4-5", "claude"),
	...both("claude refusal", "anthropic/claude-haiku-4-5", "refusal"),
	...both("gemini", "google-ai-studio/gemini-3.1-pro-preview", "gemini"),
	...both(
		"gemini priority",
		"google-vertex/gemini-3.1-pro-preview",
		"geminipriority",
	),
	...both("gemini safety", "google-ai-studio/gemini-3.1-pro-preview", "safety"),
	...both("auto", "auto", "claude"),
	...both("empty", MINI, "empty"),
	...both("own key", MINI, "cached", { tenant: "own" }),
	...both("hybrid", MINI, "cached", { tenant: "hybrid" }),
	...both("hybrid own key down", MINI, "firstdown", { tenant: "hybrid" }),
	...both("own key down", MINI, "down", { tenant: "own" }),
	...both("fallback", "gpt-4o-mini", "firstdown"),
	...both("fallback the other way", "gpt-4o-mini", "otherdown"),
	...both("fallback connection", "gpt-4o-mini", "firstclosed"),
	...both("fallback timeout", "gpt-4o-mini", "firsthangs"),
	...both("limited", MINI, "limited"),
	...both("unauthorized", MINI, "unauthorized"),
	...both("invalid", MINI, "invalid"),
	...both("invalid text", MINI, "invalidtext"),
	...both("invalid long", MINI, "invalidlong"),
	...both("blocked", "azure/gpt-4.1", "blocked"),
	...both("blocked with a fee", "xai/grok-4", "fee"),
	...both(
		"hidden provider down",
		"quartz/gemini-3.1-pro-preview",
		"geminidown",
	),
	...both("timeout", MINI, "hangs"),
	["garbled", MINI, "garbled", {}],
	["bad opening", MINI, "badopening", { body: { stream: true } }],
	["bad later", MINI, "badlater", { body: { stream: true } }],
	...both("canceled early", MINI, "hangs", { abort: 400 }),
	...both("canceled early own key", MINI, "hangs", {
		abort: 400,
		tenant: "own",
	}),
	...both("canceled early long", "alibaba/qwen-plus", "hangs", { abort: 400 }),
	...both("unserved tier", MINI, "plain", {
		body: {
			service_tier: "flex",
			temperature: 0.5,
			tools: [TOOL],
			response_format: FORMAT,
			user: "not logged here",
		},
	}),
	...both("bad arguments", "anthropic/claude-haiku-4-5", "claude", {
		body: {
			temperature: 0.5,
			user: "end-user",
			messages: [
				{ role: "user", content: "Say hello." },
				{
					role: "assistant",
					content: null,
					tool_calls: [{ ...CALL, function: { name: "f", arguments: "{bad" } }],
				},
				{ role: "tool", tool_call_id: "call_1", content: "1" },
			],
		},
	}),
	["unknown model", "nope", "plain", {}],
	["unknown long model", `n${"é😀".repeat(200)}`, "plain", {}],
	["unknown long model ascii", `no/${"model-".repeat(100)}`, "plain", {}],
	["no messages", MINI, "plain", { body: { messages: "x", user: "u-1" } }],
	[
		"nul",
		"no\0pe",
		"plain",
		{ body: { user: "a\0b" }, prompt: "\0 \ud800 \\u0000" },
	],
	["broken json", MINI, "plain", { raw: "{bad" }],
];
const cases = [];
const redis = new Redis(Number(REDIS_PORT));
const send = async (tenant, [name, model, scenario, over]) => {
	await redis.flushall();
	const text = `Say hello. ${over.prompt ?? ""}@@${scenario}`;
	const request = {
		model,
		messages: [
			{
				role: "user",
				content: over.explicit
					? [{ type: "text", text, cache_control: { type: "ephemeral" } }]
					: text,
			},
		],
		...over.body,
	};
	const controller = new AbortController();
	if (over.abort) {
		setTimeout(() => controller.abort(), over.abort);
	}
	try {
		const res = await fetch(`${url}/v1/chat/completions`, {
			method: "POST",
			signal: controller.signal,
			headers: {
				"content-type": "application/json",
				authorization: `Bearer costs-token-${tenant}`,
				...over.headers,
			},
			body: over.raw ?? JSON.stringify(request),
		});
		await res.text();
	} catch (error) {
		if (!over.abort) {
			throw error;
		}
	}
	// Rows are pushed after the answer; a request can leave several.
	let rows = [];
	for (let quiet = 0, i = 0; quiet < 4 && i < 60; i++) {
		await sleep(50);
		const now = await redis.lrange("log_queue_production", 0, -1);
		quiet = now.length === rows.length && now.length > 0 ? quiet + 1 : 0;
		rows = now;
	}
	if (rows.length === 0) {
		throw new Error(`${name} left no row`);
	}
	for (const raw of rows.toReversed()) {
		const row = JSON.parse(raw);
		const slash = row.usedModel?.indexOf("/") ?? -1;
		const [id, region] = row.usedModel.slice(slash + 1).split(":");
		const used = models.find((entry) => entry.id === id);
		const mapping =
			used &&
			expandAllProviderRegions(used.providers).find(
				(entry) =>
					entry.providerId === row.usedProvider && entry.region === region,
			);
		const kind =
			row.usedProvider === "llmgateway"
				? "cacheWriteTokens" in row
					? "client error"
					: "rejection"
				: row.canceled && !("cacheWriteInputCost" in row)
					? "canceled"
					: "cacheWriteTokens" in row
						? "answer"
						: "contentFilterCost" in row
							? "status"
							: "retried" in row
								? "opening"
								: "timeToFirstReasoningToken" in row
									? "body"
									: "invalid";
		const said = pickScenario(
			scenario,
			row.usedMode === "api-keys" ? "own" : row.usedProvider,
		);
		cases.push({
			name: `${name}${tenant === "none" ? " none" : ""}`,
			kind,
			prices: mapping && describe(used, mapping),
			text: said.text ?? "",
			tools: (said.calls ?? [])
				.map((call) => call.function.name + call.function.arguments)
				.join(""),
			finish: said.finish ?? "",
			counts: said.counts,
			terms: [
				said.tier ?? "",
				over.explicit === true,
				said.finish === "content_filter",
			],
			free: said.free === true,
			sums: said.api === undefined,
			promptText: text,
			...(Array.isArray(request.messages) && {
				estimate: estimateChatMessageTokens(request.messages),
			}),
			// The row can hold less than what it was made from.
			...(kind === "client error" && {
				sent: {
					model: over.raw ? "unknown" : request.model,
					messages: JSON.stringify(
						over.raw || !Array.isArray(request.messages)
							? []
							: request.messages,
					),
					user: request.user,
				},
			}),
			...(row.errorDetails?.responseText.length === 10_000 && {
				body: JSON.stringify(said.body),
				message: said.body.error.message,
			}),
			row: raw,
		});
	}
};
// The first request fills the caches of the gateway, whose reads would otherwise add to its time.
await send("credits", REQUESTS[0]);
cases.length = 0;
for (const request of REQUESTS) {
	await send(request[3].tenant ?? "credits", request);
	if (request[3].tenant === undefined) {
		await send("none", request);
	}
}
writeFileSync(
	`${GOLDEN_OUT}/log-ends.json`,
	`[\n${cases.map((item) => JSON.stringify(item)).join(",\n")}\n]\n`,
);
const kinds = Map.groupBy(cases, ({ kind }) => kind);
console.log(
	Object.fromEntries([...kinds].map(([kind, items]) => [kind, items.length])),
);
process.exit(0);
