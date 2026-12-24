// Sends cases.mjs through a private copy of the TypeScript gateway with a scripted Google behind it, and
// records what Google got, what the client got, the log row and what was put into Redis.
// Run through generate.sh.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

import * as cases from "./cases.mjs";
import { describe, requestBody } from "../../scripts/export/google.mjs";

const { WT, GOLDEN_OUT } = process.env;
const { GATEWAY_PORT, UPSTREAM_PORT, REDIS_PORT } = process.env;
const { models } = await import(`${WT}/packages/models/dist/index.js`);
const { encodeChatMessages } = await import(
	`${WT}/apps/gateway/dist/chat/tools/tokenizer.js`
);
const PROVIDERS = {
	"google-ai-studio": "GOOGLE_AI_STUDIO",
	"google-vertex": "GOOGLE_VERTEX",
	quartz: "QUARTZ",
};
for (const name of Object.values(PROVIDERS)) {
	process.env[`LLM_${name}_API_KEY`] = `sk-${name.toLowerCase()}`;
	process.env[`LLM_${name}_BASE_URL`] = `http://127.0.0.1:${UPSTREAM_PORT}`;
}
process.env.LLM_GOOGLE_CLOUD_PROJECT = "project";
process.env.LLM_QUARTZ_PROJECT = "project";

let reply = "";
let seen = [];
const upstream = http.createServer((req, res) => {
	const chunks = [];
	req.on("data", (part) => chunks.push(part));
	req.on("end", () => {
		seen.push({ url: req.url, body: Buffer.concat(chunks).toString("utf8") });
		const streaming = req.url.includes(":streamGenerateContent");
		res.writeHead(200, {
			"content-type": streaming ? "text/event-stream" : "application/json",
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
/** Leaves nothing an earlier case has put into Redis. */
const forget = () => {
	for (const pattern of ["reasoning_credential:*", "thought_signature:*"]) {
		for (const key of lines(redis("keys", pattern))) {
			redis("del", key);
		}
	}
};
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
	const id = `google-${count++}`;
	reply = answer;
	seen = [];
	redis("del", "log_queue_production");
	const response = await post(body, id);
	for (let i = 0; i < 200; i++) {
		await sleep(10);
		const log = lines(redis("lrange", "log_queue_production", "0", "-1"))
			.map((row) => JSON.parse(row))
			.find((row) => row.requestId === id && !row.retried);
		if (log) {
			// The prompt of an image is also sent to a moderation, since the organization is new.
			const sent = seen.filter(({ url }) => /enerateContent\b/.test(url));
			return { ...response, sent, log };
		}
	}
	throw new Error(`no log row: ${response.status} ${response.client}`);
};

const defaultAnswer = JSON.stringify(cases.answers[0][1]);
const defaultStream = cases.streams[0][1];
const ask = (route, stream) => ({
	model: route,
	messages: [{ role: "user", content: "Say hello in one sentence 😀." }],
	stream,
});
for (let attempt = 0; ; attempt++) {
	try {
		reply = defaultAnswer;
		const { status } = await post(
			ask("google-ai-studio/gemini-3.6-flash", false),
			"warm",
		);
		if (status === 200) {
			break;
		}
	} catch {}
	if (attempt > 60) {
		throw new Error("gateway did not start");
	}
	await sleep(500);
}

const writesImages = ({ output = [] }) => output.join() === "text,image";
/** One route per kind of mapping there is. */
const routes = [];
const kinds = new Set();
for (const model of models) {
	for (const mapping of model.providers) {
		const active = !mapping.deactivatedAt || mapping.deactivatedAt > new Date();
		if (
			(model.output &&
				(!writesImages(model) || mapping.providerId === "quartz")) ||
			!active ||
			!PROVIDERS[mapping.providerId]
		) {
			continue;
		}
		const traits = await describe(model, mapping);
		if (!traits) {
			throw new Error(`${mapping.providerId}/${model.id} is not covered`);
		}
		const supported = mapping.supportedParameters ?? [];
		const route = {
			provider: mapping.providerId,
			traits,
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
				label: `${mapping.providerId}/${model.id}`,
				model,
				mapping,
			});
		}
	}
}

const requests = [];
for (const [name, body, signatures = {}] of cases.requests) {
	const sent = [];
	const indexes = [];
	let logged;
	for (const route of routes) {
		if (body.reasoning?.max_tokens && !route.traits.takesBudget) {
			indexes.push(null);
			continue;
		}
		forget();
		for (const [id, signature] of Object.entries(signatures)) {
			redis("set", `thought_signature:${id}`, signature);
		}
		const result = await run(
			{ ...body, model: route.label },
			body.stream ? defaultStream : defaultAnswer,
		);
		// Models with images do little else.
		if (result.status === 400 && writesImages(route.model)) {
			indexes.push(null);
			continue;
		}
		if (result.status !== 200 || result.sent.length !== 1) {
			throw new Error(
				`${name} ${route.label}: ${result.status} ${result.client}`,
			);
		}
		const [{ body: got }] = result.sent;
		if (!sent.includes(got)) {
			sent.push(got);
		}
		indexes.push(sent.indexOf(got));
		logged ??= JSON.stringify(result.log.messages);
	}
	requests.push({
		name,
		body: JSON.stringify({ model: "m", ...body }),
		signatures,
		sent,
		indexes,
		logged,
	});
}

// The schema rewriting, without a gateway around it.
const seeded = (seed) => () => {
	seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
	return seed / 2 ** 32;
};
const draw = seeded(7);
const routeOf = (provider) =>
	routes.find((route) => route.provider === provider);
const studio = routeOf("google-ai-studio");
const quartz = routeOf("quartz");
const schemas = [];
for (const inner of [
	...cases.schemas,
	...Array.from({ length: 200 }, () => cases.randomSchema(draw)),
]) {
	const schema = {
		type: "object",
		properties: { x: inner },
		$defs: cases.definitions,
	};
	const tools = [
		{ type: "function", function: { name: "f", parameters: schema } },
	];
	const response_format = {
		type: "json_schema",
		json_schema: { name: "n", schema },
	};
	const messages = [{ role: "user", content: "u" }];
	const send = async ({ model, mapping }, options) =>
		await requestBody(model, mapping, messages, options);
	const asTool = await send(studio, { tools });
	const asAnswer = await send(quartz, { response_format });
	const standard = await send(studio, { response_format });
	schemas.push({
		schema: inner,
		tool: JSON.stringify(asTool.tools[0].functionDeclarations[0].parameters),
		answer: JSON.stringify(asAnswer.generationConfig.responseSchema),
		standard: JSON.stringify(standard.generationConfig.responseJsonSchema),
	});
}

const pinned = (id) =>
	createHash("sha256").update(id).digest("hex").slice(0, 32);
/** What the answer put into Redis, by the ids Blood has to name. */
const remembered = ({ client, log }) => {
	const calls = [...client.matchAll(/"id":"([^"]*_[0-9A-Za-z]{24})"/g)].map(
		([, id]) => id,
	);
	const signatures = [
		...client.matchAll(/"(?:thought_)?signature":("(?:[^"\\]|\\.)*")/g),
	].map(([, text]) => JSON.parse(text));
	const pins = lines(redis("keys", "reasoning_credential:*"));
	const isPinned = (id) =>
		pins.includes(`reasoning_credential:${log.organizationId}:${pinned(id)}`);
	const bound = [
		...signatures.map((signature) => `sig:${signature}`),
		...calls.map((id) => `call:${id}`),
	].filter(isPinned);
	const unique = [...new Set(bound)];
	if (unique.length !== pins.length) {
		throw new Error(`unknown pins: ${pins.length}, known ${unique.length}`);
	}
	return {
		signatures: calls
			.map((id) => [
				id,
				redis("get", `thought_signature:${id}`).replace(/\n$/, ""),
			])
			.filter(([, signature]) => signature !== ""),
		bound: unique.sort(),
	};
};
const logFields = (log) =>
	Object.fromEntries(
		[
			...["id", "organizationId", "projectId", "content", "reasoningContent"],
			...["toolResults", "responseSize", "finishReason", "unifiedFinishReason"],
			...["promptTokens", "completionTokens", "totalTokens", "reasoningTokens"],
			...[
				"cachedTokens",
				"hasError",
				"errorDetails",
				"inputCost",
				"outputCost",
			],
			...[
				"cachedInputCost",
				"cacheWriteInputCost",
				"requestCost",
				"webSearchCost",
			],
			...["imageInputTokens", "imageOutputTokens"],
			...["imageInputCost", "imageOutputCost"],
			...[
				"contentFilterCost",
				"cost",
				"discount",
				"dataStorageCost",
				"estimatedCost",
			],
		].map((name) => [name, log[name]]),
	);
const record = async (label, name, stream, answer) => {
	forget();
	const body = ask(label, stream);
	const result = await run(body, answer);
	return {
		name,
		label,
		requestId: result.log.requestId,
		upstream: answer,
		status: result.status,
		client: result.client,
		log: logFields(result.log),
		...remembered(result),
	};
};
const LABELS = [
	["google-ai-studio/gemini-3.6-flash", Infinity],
	["google-vertex/gemini-3.6-flash", 9],
	["quartz/gemini-3.1-pro-preview", 9],
];
const answers = [];
const streams = [];
for (const [label, limit] of LABELS) {
	for (const [name, value] of cases.answers.slice(0, limit)) {
		answers.push(await record(label, name, false, JSON.stringify(value)));
	}
	for (const [name, events] of cases.streams.slice(0, limit)) {
		streams.push(await record(label, name, true, events));
	}
}
const IMAGE_LABELS = [
	["google-vertex/gemini-3-pro-image", Infinity],
	["google-ai-studio/gemini-2.5-flash-image", 6],
];
for (const [label, limit] of IMAGE_LABELS) {
	for (const [name, value] of cases.imageAnswers.slice(0, limit)) {
		answers.push(await record(label, name, false, JSON.stringify(value)));
	}
	for (const [name, events] of cases.imageStreams.slice(0, limit)) {
		streams.push(await record(label, name, true, events));
	}
}

const write = (name, value) =>
	writeFileSync(
		`${GOLDEN_OUT}/google-${name}.json`,
		`${JSON.stringify(value)}\n`,
	);
write("bodies", {
	routes: routes.map(({ model: _, mapping, ...route }) => ({
		...route,
		externalId: mapping.externalId,
		jsonOutput: mapping.jsonOutput === true,
		jsonOutputSchema: mapping.jsonOutputSchema === true,
		tools: mapping.tools === true,
	})),
	requests,
	refused: cases.refused.map(([name, body]) => ({
		name,
		body: JSON.stringify({ model: "m", ...body }),
	})),
});
write("schemas", { definitions: cases.definitions, schemas });
write("answers", {
	promptTokensEstimate: encodeChatMessages(ask("m", false).messages),
	answers,
	streams,
});
process.exit(0);
