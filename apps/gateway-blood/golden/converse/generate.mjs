// Sends cases.mjs through a private copy of the TypeScript gateway with a scripted Bedrock behind it, and
// records what Bedrock got, what the client got, the log row and what was pinned in Redis.
// Run through generate.sh.
import { execFileSync, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

import * as cases from "./cases.mjs";
import * as google from "../google/cases.mjs";
import { describe } from "../../scripts/export/converse.mjs";
import { requestBody } from "../../scripts/export/google.mjs";

const { WT, GOLDEN_OUT } = process.env;
const { GATEWAY_PORT, UPSTREAM_PORT, REDIS_PORT } = process.env;
const { models } = await import(`${WT}/packages/models/dist/index.js`);
const { encodeChatMessages } = await import(
	`${WT}/apps/gateway/dist/chat/tools/tokenizer.js`
);
process.env.LLM_AWS_BEDROCK_API_KEY = "sk-bedrock";
process.env.LLM_AWS_BEDROCK_BASE_URL = `http://127.0.0.1:${UPSTREAM_PORT}`;

let reply = Buffer.alloc(0);
let seen = [];
const upstream = http.createServer((req, res) => {
	const chunks = [];
	req.on("data", (part) => chunks.push(part));
	req.on("end", () => {
		seen.push(Buffer.concat(chunks).toString("utf8"));
		res.writeHead(200, {
			"content-type": req.url.endsWith("/converse-stream")
				? "application/vnd.amazon.eventstream"
				: "application/json",
		});
		res.end(reply);
	});
});
await new Promise((resolve) => {
	upstream.listen(Number(UPSTREAM_PORT), "127.0.0.1", resolve);
});
const gateway = spawn(process.execPath, [`${WT}/apps/gateway/dist/serve.js`], {
	stdio: "ignore",
});
process.on("exit", () => gateway.kill("SIGKILL"));

const redis = (...args) =>
	execFileSync("redis-cli", ["-p", REDIS_PORT, ...args], {
		encoding: "utf8",
		maxBuffer: 1 << 28,
	});
const lines = (output) => output.split("\n").filter(Boolean);
const post = async (body, id) => {
	const response = await fetch(
		`http://127.0.0.1:${GATEWAY_PORT}/v1/chat/completions`,
		{
			method: "POST",
			headers: {
				authorization: "Bearer test-token",
				"content-type": "application/json",
				"x-request-id": id,
			},
			body: JSON.stringify(body),
		},
	);
	return { status: response.status, client: await response.text() };
};

let count = 0;
/** One request, and everything it left behind. */
const run = async (body, answer) => {
	const id = `converse-${count++}`;
	reply = answer;
	seen = [];
	redis("del", "log_queue_production");
	// Failures leave marks that would send the next case elsewhere.
	for (const key of lines(redis("keys", "*health*"))) {
		redis("del", key);
	}
	const response = await post(body, id);
	if (seen.length === 0) {
		return { ...response, sent: seen };
	}
	for (let i = 0; i < 200; i++) {
		await sleep(10);
		const log = lines(redis("lrange", "log_queue_production", "0", "-1"))
			.map((row) => JSON.parse(row))
			.find((row) => row.requestId === id && !row.retried);
		if (log) {
			return { ...response, sent: seen, log };
		}
	}
	throw new Error(`no log row: ${response.status} ${response.client}`);
};

const CLAUDE = "aws-bedrock/claude-sonnet-4-5";
const defaultAnswer = JSON.stringify(cases.answers[0][1]);
const defaultStream = Buffer.concat(cases.streams[0][1]);
const ask = (route, stream) => ({
	model: route,
	messages: [{ role: "user", content: "Say hello in one sentence 😀." }],
	stream,
});
for (let attempt = 0; ; attempt++) {
	try {
		reply = defaultAnswer;
		const { status } = await post(ask(CLAUDE, false), "warm");
		if (status === 200) {
			break;
		}
	} catch {}
	if (attempt > 60) {
		throw new Error("gateway did not start");
	}
	await sleep(500);
}

/** One route per kind of mapping there is. */
const routes = [];
const kinds = new Set();
for (const model of models) {
	for (const mapping of model.providers) {
		const active = !mapping.deactivatedAt || mapping.deactivatedAt > new Date();
		const isConverse =
			mapping.providerId === "aws-bedrock" && !mapping.apiFormat;
		if (model.output || !active || !isConverse) {
			continue;
		}
		const traits = await describe(model, mapping);
		if (!traits) {
			throw new Error(`${model.id} is not covered`);
		}
		const supported = mapping.supportedParameters ?? [];
		const route = {
			traits,
			family: model.family,
			maxOutput: mapping.maxOutput,
			maxTemperature: mapping.maxTemperature,
			reasoning: mapping.reasoning === true,
			tools: mapping.tools === true,
			jsonOutput: mapping.jsonOutput === true,
			jsonOutputSchema: mapping.jsonOutputSchema === true,
			droppedParameters: supported.length
				? [
						...["temperature", "top_p", "frequency_penalty"],
						...["presence_penalty", "max_tokens"],
					].filter((name) => !supported.includes(name))
				: [],
		};
		const kind = JSON.stringify(route);
		if (!kinds.has(kind)) {
			kinds.add(kind);
			routes.push({
				...route,
				label: `aws-bedrock/${model.id}`,
				model,
				mapping,
			});
		}
	}
}

const distinct = (list, json) => {
	const value = cases.shorten(json);
	if (!list.includes(value)) {
		list.push(value);
	}
	return list.indexOf(value);
};
const requests = [];
for (const [name, body] of cases.requests) {
	const sent = [];
	const indexes = [];
	const efforts = [];
	for (const route of routes) {
		const result = await run(
			{ ...body, model: route.label },
			body.stream ? defaultStream : defaultAnswer,
		);
		// `null` for what the gateway refuses before it comes to a body.
		indexes.push(
			result.sent.length === 1 ? distinct(sent, result.sent[0]) : null,
		);
		efforts.push(
			result.client.match(/"used_reasoning_effort":"(\w+)"/)?.[1] ?? null,
		);
	}
	requests.push({
		name,
		body: cases.shorten(JSON.stringify({ model: "m", ...body })),
		sent,
		indexes,
		efforts,
	});
}

// How a project caches its prompts, without a gateway around it.
const cached = [];
for (const [name, body] of cases.requests) {
	if (!/mark|long|result|turns/.test(name)) {
		continue;
	}
	const { messages, tools } = body;
	const sent = [];
	const indexes = [];
	for (const [providerCacheControlMode, providerCacheAutoTtl] of cases.modes) {
		for (const { model, mapping } of routes) {
			const options = { tools, providerCacheControlMode, providerCacheAutoTtl };
			const made = await requestBody(model, mapping, messages, options);
			indexes.push(distinct(sent, JSON.stringify(made)));
		}
	}
	cached.push({
		name,
		body: cases.shorten(JSON.stringify({ model: "m", messages, tools })),
		sent,
		indexes,
	});
}

// The schema rewriting.
let state = 11;
const draw = () => {
	state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
	return state / 2 ** 32;
};
const schemas = [];
const definitions = { ...google.definitions, ...cases.definitions };
for (const inner of [
	...cases.schemas,
	...Array.from({ length: 150 }, () => google.randomSchema(draw)),
]) {
	const parameters = {
		type: "object",
		properties: { x: inner },
		$defs: definitions,
	};
	const { model, mapping } = routes[0];
	const made = await requestBody(
		model,
		mapping,
		[{ role: "user", content: "u" }],
		{ tools: [{ type: "function", function: { name: "f", parameters } }] },
	);
	schemas.push({
		schema: inner,
		sent: JSON.stringify(made.toolConfig.tools[0].toolSpec.inputSchema.json),
	});
}

const logFields = (log) =>
	Object.fromEntries(
		[
			...["id", "organizationId", "projectId", "content", "reasoningContent"],
			...["toolResults", "responseSize", "finishReason", "unifiedFinishReason"],
			...["promptTokens", "completionTokens", "totalTokens", "reasoningTokens"],
			...["cachedTokens", "cacheWriteTokens", "cacheWrite5mTokens"],
			...["cacheWrite1hTokens", "hasError", "errorDetails", "inputCost"],
			...["outputCost", "cachedInputCost", "cacheWriteInputCost"],
			...["requestCost", "webSearchCost", "contentFilterCost", "cost"],
			...["discount", "dataStorageCost", "estimatedCost"],
		].map((name) => [name, log[name]]),
	);
const record = async (label, name, stream, answer) => {
	for (const key of lines(redis("keys", "reasoning_credential:*"))) {
		redis("del", key);
	}
	const { status, client, log, sent } = await run(ask(label, stream), answer);
	return {
		name,
		label: log.usedModel,
		requestId: log.requestId,
		upstream: stream ? answer.toString("base64") : answer,
		status,
		client,
		attempts: sent.length,
		pins: lines(redis("keys", "reasoning_credential:*")).length,
		log: logFields(log),
	};
};
const answers = [];
const streams = [];
for (const [label, limit] of [
	[CLAUDE, Infinity],
	["aws-bedrock/mistral-large-2512", 5],
]) {
	for (const [name, value] of cases.answers.slice(0, limit)) {
		answers.push(await record(label, name, false, JSON.stringify(value)));
	}
	for (const [name, frames] of cases.streams.slice(0, limit)) {
		streams.push(await record(label, name, true, Buffer.concat(frames)));
	}
}

const write = (name, value) =>
	writeFileSync(
		`${GOLDEN_OUT}/converse-${name}.json`,
		`${JSON.stringify(value)}\n`,
	);
write("bodies", {
	routes: routes.map(({ model: _, mapping: __, ...route }) => route),
	modes: cases.modes,
	requests,
	cached,
	refused: cases.refused.map(([name, body]) => ({
		name,
		body: JSON.stringify({ model: "m", ...body }),
	})),
	definitions,
	schemas,
});
write("answers", {
	promptTokensEstimate: encodeChatMessages(ask("m", false).messages),
	answers,
	streams,
});
process.exit(0);
