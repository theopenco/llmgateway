// Replays cases.mjs through a private copy of the TypeScript gateway and records what it did.
// Run through generate.sh. With the argument `tools` it writes transform-tools.json and nothing else.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

import * as cases from "./cases.mjs";
import * as providerCases from "./provider-cases.mjs";

const { WT, GOLDEN_OUT } = process.env;
const { GATEWAY_PORT, UPSTREAM_PORT, REDIS_PORT } = process.env;
const { encodeChatMessages, messageContentToString } = await import(
	`${WT}/apps/gateway/dist/chat/tools/tokenizer.js`
);

const catalogue = JSON.parse(
	readFileSync(`${WT}/apps/gateway-blood/catalogue.json`, "utf8"),
);
const { providers } = await import(`${WT}/packages/models/dist/index.js`);
const { getProviderDefaultBaseUrl } = await import(
	`${WT}/packages/actions/dist/provider-default-base-urls.js`
);
const speaksOpenai = (mapping) => mapping.native && mapping.wire === "openai";
/** The providers of Chat Completions that need a key and nothing else to be reached. */
const ported = providers.filter(
	({ id, env, regionConfig }) =>
		!regionConfig &&
		getProviderDefaultBaseUrl(id) &&
		Object.keys(env.required).join() === "apiKey" &&
		catalogue.models.some((model) =>
			model.providers.some(
				(mapping) => mapping.providerId === id && speaksOpenai(mapping),
			),
		),
);
for (const { id, env } of ported) {
	process.env[env.required.apiKey] ??= `sk-${id}`;
}
process.env.PROBE_ORIGINS = ported
	.map(({ id }) => new URL(getProviderDefaultBaseUrl(id)).origin)
	.join(",");

let reply = "";
let seen = [];
const upstream = http.createServer((req, res) => {
	const chunks = [];
	req.on("data", (chunk) => chunks.push(chunk));
	req.on("end", () => {
		seen.push(Buffer.concat(chunks).toString("utf8"));
		const streaming = JSON.parse(seen.at(-1)).stream;
		res.writeHead(200, {
			"content-type": streaming ? "text/event-stream" : "application/json",
			"x-request-id": "req_upstream",
		});
		res.end(reply);
	});
});
await new Promise((resolve) => {
	upstream.listen(Number(UPSTREAM_PORT), "127.0.0.1", resolve);
});

const gateway = spawn(
	process.execPath,
	[
		"--import",
		new URL("redirect.mjs", import.meta.url).href,
		`${WT}/apps/gateway/dist/serve.js`,
	],
	{ stdio: "ignore" },
);
process.on("exit", () => gateway.kill("SIGKILL"));
const redis = (...args) =>
	execFileSync("redis-cli", ["-p", REDIS_PORT, ...args], {
		encoding: "utf8",
		maxBuffer: 1 << 28,
	});

const post = (body, id) =>
	new Promise((resolve, reject) => {
		const req = http.request(
			{
				port: Number(GATEWAY_PORT),
				host: "127.0.0.1",
				path: "/v1/chat/completions",
				method: "POST",
				headers: {
					authorization: "Bearer test-token",
					"content-type": "application/json",
					"x-request-id": id,
				},
			},
			(res) => {
				const chunks = [];
				res.on("data", (chunk) => chunks.push(chunk));
				res.on("end", () =>
					resolve({
						status: res.statusCode,
						body: Buffer.concat(chunks).toString("utf8"),
					}),
				);
				res.on("error", reject);
			},
		);
		req.on("error", reject);
		req.end(body);
	});

const cased = (request) => JSON.stringify(request);
const ask = (stream) =>
	cased({
		model: "openai/gpt-4o-mini",
		messages: [{ role: "user", content: "Say hello in one sentence 😀." }],
		stream,
	});
const defaultJson = cases.completions[0][1];
const defaultStream = cases.streams[0][1];

for (let attempt = 0; ; attempt++) {
	try {
		reply = defaultJson;
		if ((await post(ask(false), "warm")).status === 200) {
			break;
		}
	} catch {}
	if (attempt > 60) {
		throw new Error("gateway did not start");
	}
	await sleep(500);
}

let count = 0;
const run = async (body, upstreamBody, wantsLog = true) => {
	const id = `case-${count++}`;
	reply = upstreamBody;
	seen = [];
	redis("del", "log_queue_production");
	const response = await post(body, id);
	let log = null;
	let row = null;
	for (let i = 0; wantsLog && i < 100 && !log; i++) {
		// Give the log a moment: a busy machine runs out of ports for many redis-cli calls.
		await sleep(10);
		const rows = redis("lrange", "log_queue_production", "0", "-1")
			.split("\n")
			.filter(Boolean);
		row =
			rows.find((text) => {
				const parsed = JSON.parse(text);
				return parsed.requestId === id && !parsed.retried;
			}) ?? null;
		log = row && JSON.parse(row);
		if (!log) {
			await sleep(10);
		}
	}
	return { id, ...response, sent: seen, log, row };
};

const logFields = (log) => ({
	id: log.id,
	routing: JSON.stringify(log.routingMetadata.routing),
	content: log.content,
	responseSize: log.responseSize,
	finishReason: log.finishReason,
	unifiedFinishReason: log.unifiedFinishReason,
	promptTokens: log.promptTokens,
	completionTokens: log.completionTokens,
	totalTokens: log.totalTokens,
	reasoningTokens: log.reasoningTokens,
	cachedTokens: log.cachedTokens,
	usedServiceTier: log.usedServiceTier,
	inputCost: log.inputCost,
	outputCost: log.outputCost,
	cachedInputCost: log.cachedInputCost,
	cacheWriteInputCost: log.cacheWriteInputCost,
	requestCost: log.requestCost,
	webSearchCost: log.webSearchCost,
	contentFilterCost: log.contentFilterCost,
	cost: log.cost,
	discount: log.discount,
	dataStorageCost: log.dataStorageCost,
	estimatedCost: log.estimatedCost,
});
const expectOk = (name, result) => {
	if (result.status !== 200 || !result.log) {
		throw new Error(`${name}: ${result.status} ${result.body}`);
	}
};

if (process.argv[2] === "tools") {
	const { record } = await import("./tools.mjs");
	await record({ run, catalogue, ported, defaultJson, defaultStream });
	process.exit(0);
}

const requests = [];
for (const [name, body] of cases.requests) {
	const streaming = JSON.parse(body).stream === true;
	const result = await run(body, streaming ? defaultStream : defaultJson);
	expectOk(name, result);
	const { messages } = result.log;
	requests.push({
		name,
		body,
		upstream: result.sent[0],
		messages: JSON.stringify(messages),
		promptText: messages
			.map((message) => messageContentToString(message.content))
			.join("\n"),
		promptTokensEstimate: encodeChatMessages(messages),
		logged: {
			temperature: result.log.temperature,
			maxTokens: result.log.maxTokens,
			topP: result.log.topP,
			frequencyPenalty: result.log.frequencyPenalty,
			presencePenalty: result.log.presencePenalty,
		},
	});
}
const refused = [];
for (const [name, body] of cases.refusedRequests) {
	const { status } = await run(body, defaultJson, false);
	refused.push({ name, body, status });
}

const completions = [];
for (const [name, upstreamBody] of cases.completions) {
	const result = await run(ask(false), upstreamBody);
	expectOk(name, result);
	completions.push({
		name,
		requestId: result.id,
		upstream: upstreamBody,
		client: result.body,
		log: logFields(result.log),
	});
}

const streams = [];
for (const [name, upstreamBody] of cases.streams) {
	const result = await run(ask(true), upstreamBody);
	expectOk(name, result);
	streams.push({
		name,
		upstream: upstreamBody,
		client: result.body,
		log: logFields(result.log),
	});
}
const failures = [];
for (const [name, upstreamBody, reason] of cases.failures) {
	const { status, body } = await run(ask(true), upstreamBody, false);
	failures.push({ name, upstream: upstreamBody, reason, status, client: body });
}

/** Every ported route that is active now: the label callers use, its mapping and its provider. */
const routes = catalogue.models.flatMap((model) =>
	model.providers
		.filter(
			(mapping) =>
				speaksOpenai(mapping) &&
				ported.some((provider) => provider.id === mapping.providerId) &&
				(mapping.deactivatedAtMs ?? Infinity) > Date.now() &&
				mapping.streaming,
		)
		.map((mapping) => ({
			label: `${mapping.providerId}/${model.id}`,
			family: model.family,
			mapping,
			provider: ported.find((provider) => provider.id === mapping.providerId),
		})),
);

// Every provider answers one of each; every combination of traits also gets the full set.
const covered = new Set();
const once = (key) => !covered.has(key) && covered.add(key);
const providerRuns = [];
for (const { label, mapping, provider } of routes) {
	const full = once(JSON.stringify(mapping.answers));
	if (!once(`${provider.id} ${mapping.reasoning}`) && !full) {
		continue;
	}
	for (const [kind, all, some] of [
		["json", providerCases.completions, providerCases.everyCompletion],
		["stream", providerCases.streams, providerCases.everyStream],
	]) {
		for (const [name, upstreamBody] of full ? all : some) {
			const stream = kind === "stream";
			const title = `${label} ${kind} ${name}`;
			const body = cased({ ...JSON.parse(ask(stream)), model: label });
			const result = await run(body, upstreamBody);
			expectOk(title, result);
			providerRuns.push({
				name: title,
				label,
				stream,
				requestId: result.id,
				upstream: upstreamBody,
				client: result.body,
				row: result.row,
			});
		}
	}
}

const parses = (text) => {
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
};
const promptTokensEstimate = encodeChatMessages(JSON.parse(ask(true)).messages);
const write = (name, value) =>
	writeFileSync(
		`${GOLDEN_OUT}/transform-${name}.json`,
		`${JSON.stringify(value, null, "\t")}\n`,
	);
write("requests", {
	requests,
	refused,
	jsonTexts: cases.jsonTexts.map((text) => ({ text, valid: parses(text) })),
});
write("completions", { completions });
write("streams", { promptTokensEstimate, streams, failures });
write("providers", { promptTokensEstimate, cases: providerRuns });
console.log(
	`${routes.length} routes on ${ported.length} providers, ${covered.size} trait and provider sets`,
);
console.log(
	Object.entries({
		providerRuns,
		requests,
		refused,
		completions,
		streams,
		failures,
	})
		.map(([name, list]) => `${name} ${list.length}`)
		.join(", "),
);
for (const list of [refused, failures]) {
	for (const item of list) {
		console.log(item.status, item.reason ?? "", item.name);
	}
}
process.exit(0);
