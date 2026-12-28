// Replays cases.mjs through a private copy of the TypeScript gateway, whose providers are all this
// script, and records what it sent, answered and logged. Run through golden/generate.sh.
import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

import { describe } from "../../scripts/export/responses.mjs";
import {
	answers,
	loadProviders,
	loadRequests,
	requests,
	streams,
	wire,
} from "./cases.mjs";
import { recordPins } from "./pins.mjs";

const { WT, GOLDEN_OUT, GATEWAY_PORT, UPSTREAM_PORT, REDIS_PORT } = process.env;
const importPackage = async (path) => await import(`${WT}/packages/${path}`);
const { expandAllProviderRegions, models } = await importPackage(
	"models/dist/index.js",
);
const { prepareRequestBody } = await importPackage(
	"actions/dist/prepare-request-body.js",
);
const { clampTemperature } = await import(
	`${WT}/apps/gateway/dist/chat/tools/clamp-temperature.js`
);
const { encodeChatMessages } = await import(
	`${WT}/apps/gateway/dist/chat/tools/tokenizer.js`
);

const PROVIDERS = ["openai", "azure", "aws-mantle", "meta", "vertex-openai"];
const SAMPLING = [
	"temperature",
	"top_p",
	"frequency_penalty",
	"presence_penalty",
	"max_tokens",
];
const isActive = ({ deactivatedAt }) =>
	!deactivatedAt || deactivatedAt > new Date();

/** One mapping for each combination of traits. */
async function pickRoutes() {
	const routes = new Map();
	for (const model of models) {
		for (const mapping of expandAllProviderRegions(model.providers)) {
			if (
				!PROVIDERS.includes(mapping.providerId) ||
				!isActive(mapping) ||
				mapping.supportsResponsesApi !== true ||
				// What draws is asked another way, see golden/image.
				mapping.imageGenerations === true ||
				(model.providers.find((m) => m.providerId === mapping.providerId)
					.regions &&
					!mapping.region)
			) {
				continue;
			}
			const traits = await describe(model, mapping);
			if (!traits) {
				continue;
			}
			const supported = mapping.supportedParameters ?? [];
			const highest = clampTemperature(2, mapping.providerId, mapping);
			const facts = {
				provider: mapping.providerId,
				traits: { ...traits, refusedEfforts: undefined },
				tools: mapping.tools === true,
				jsonOutput: mapping.jsonOutput === true,
				jsonOutputSchema: mapping.jsonOutputSchema === true,
				takesPrefill: mapping.supportsAssistantPrefill !== false,
				dropped: SAMPLING.filter(
					(name) => supported.length > 0 && !supported.includes(name),
				),
				maxTemperature: highest === 2 ? undefined : highest,
			};
			const shape = JSON.stringify(facts);
			if (!routes.has(shape)) {
				routes.set(shape, {
					...facts,
					traits,
					model,
					mapping,
					name: `${mapping.providerId}/${model.id}${mapping.region ? `:${mapping.region}` : ""}`,
				});
			}
		}
	}
	return [...routes.values()];
}
const routes = await pickRoutes();

let reply = "";
let seen = [];
const upstream = http.createServer((req, res) => {
	const chunks = [];
	req.on("data", (chunk) => chunks.push(chunk));
	req.on("end", () => {
		// redirect.mjs puts the host in front of the path.
		if (req.url === "/oauth2.googleapis.com/token") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				'{"access_token":"probe","expires_in":3600,"token_type":"Bearer"}',
			);
			return;
		}
		seen.push(Buffer.concat(chunks).toString("utf8"));
		const streaming = JSON.parse(seen.at(-1)).stream === true;
		res.writeHead(200, {
			"content-type": streaming ? "text/event-stream" : "application/json",
		});
		res.end(reply);
	});
});
await new Promise((resolve) => {
	upstream.listen(Number(UPSTREAM_PORT), "127.0.0.1", resolve);
});

const here = `http://127.0.0.1:${UPSTREAM_PORT}`;
const { privateKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
	privateKeyEncoding: { type: "pkcs8", format: "pem" },
	publicKeyEncoding: { type: "spki", format: "pem" },
});
const gateway = spawn(
	process.execPath,
	[
		"--import",
		new URL("redirect.mjs", import.meta.url).href,
		`${WT}/apps/gateway/dist/serve.js`,
	],
	{
		stdio: "ignore",
		env: {
			...process.env,
			LLM_AZURE_API_KEY: "sk-azure",
			LLM_AZURE_RESOURCE: "probe",
			LLM_AZURE_BASE_URL: here,
			LLM_AWS_MANTLE_API_KEY: "sk-aws-mantle",
			LLM_AWS_MANTLE_BASE_URL: here,
			LLM_META_API_KEY: "sk-meta",
			LLM_VERTEX_OPENAI_PROJECT: "probe",
			LLM_VERTEX_OPENAI_BASE_URL: here,
			LLM_VERTEX_OPENAI_SERVICE_ACCOUNT_JSON: JSON.stringify({
				type: "service_account",
				project_id: "probe",
				client_email: "probe@probe.example",
				private_key: privateKey,
				token_uri: "https://oauth2.googleapis.com/token",
			}),
		},
	},
);
process.on("exit", () => gateway.kill("SIGKILL"));

const redis = (...args) =>
	execFileSync("redis-cli", ["-p", REDIS_PORT, ...args], {
		encoding: "utf8",
		maxBuffer: 1 << 28,
	});
const post = async (body, id) => {
	const response = await fetch(
		`http://127.0.0.1:${GATEWAY_PORT}/v1/chat/completions`,
		{
			method: "POST",
			headers: {
				authorization: "Bearer test-token",
				"content-type": "application/json",
				"x-request-id": id,
				"x-no-fallback": "true",
			},
			body,
		},
	);
	return { status: response.status, body: await response.text() };
};

let count = 0;
async function run(body, upstreamBody, wantsLog = true) {
	const id = `case-${count++}`;
	reply = upstreamBody;
	seen = [];
	redis("del", "log_queue_production");
	const response = await post(JSON.stringify(body), id);
	let log = null;
	for (let i = 0; wantsLog && i < 100 && !log; i++) {
		await sleep(15);
		log = redis("lrange", "log_queue_production", "0", "-1")
			.split("\n")
			.filter(Boolean)
			.map((row) => JSON.parse(row))
			.find((row) => row.requestId === id && !row.retried);
	}
	return { id, ...response, sent: seen, log };
}

const defaultAnswer = JSON.stringify(answers[0][1]);
const defaultStream = wire(streams[0][1]);
const hello = [{ role: "user", content: "Say hello in one sentence 😀." }];
for (let attempt = 0; ; attempt++) {
	try {
		const warm = { model: "openai/gpt-5.2", messages: hello };
		if ((await run(warm, defaultAnswer, false)).status === 200) {
			break;
		}
	} catch {}
	if (attempt > 60) {
		throw new Error("gateway did not start");
	}
	await sleep(500);
}

const bodies = [];
for (const [at, route] of routes.entries()) {
	const isFirst =
		routes.findIndex(({ provider }) => provider === route.provider) === at;
	const adds = isFirst && loadProviders.includes(route.provider);
	for (const [name, request] of [...requests, ...(adds ? loadRequests : [])]) {
		const body = { model: route.name, ...request };
		const result = await run(
			body,
			request.stream ? defaultStream : defaultAnswer,
			false,
		);
		bodies.push({
			name,
			route: at,
			body: JSON.stringify(body),
			status: result.status,
			upstream: result.sent[0],
			error:
				result.status === 200
					? undefined
					: JSON.parse(result.body).error?.message,
		});
	}
}

/** Settings of a project, which the tenant of the runs above does not have. */
const modes = [];
for (const [at, route] of routes.entries()) {
	for (const mode of ["passthrough", "off"]) {
		const { providerId } = route.mapping;
		const args = [
			providerId === "vertex-openai" ? "openai" : providerId,
			route.model.id,
			route.mapping.region ?? null,
			route.mapping.externalId,
			structuredClone(hello),
			false,
		];
		args[25] = true; // useResponsesApi
		args[26] = "key"; // prompt_cache_key
		args[27] = "in_memory"; // prompt_cache_retention
		args[28] = mode;
		args[36] = route.mapping;
		modes.push({
			route: at,
			mode,
			upstream: JSON.stringify(await prepareRequestBody(...args)),
		});
	}
}

const logFields = (log) => ({
	id: log.id,
	routing: JSON.stringify(log.routingMetadata.routing),
	content: log.content,
	reasoningContent: log.reasoningContent,
	toolResults: log.toolResults && JSON.stringify(log.toolResults),
	responseSize: log.responseSize,
	hasError: log.hasError,
	errorDetails: log.errorDetails,
	finishReason: log.finishReason,
	unifiedFinishReason: log.unifiedFinishReason,
	promptTokens: log.promptTokens,
	completionTokens: log.completionTokens,
	totalTokens: log.totalTokens,
	reasoningTokens: log.reasoningTokens,
	cachedTokens: log.cachedTokens,
	cacheWriteTokens: log.cacheWriteTokens,
	cacheWrite5mTokens: log.cacheWrite5mTokens,
	cacheWrite1hTokens: log.cacheWrite1hTokens,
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
/** The credentials pinned by an answer, as Redis holds them. */
const pins = () =>
	redis("keys", "reasoning_credential:*")
		.split("\n")
		.filter(Boolean)
		.sort()
		.map((key) => ({
			key,
			value: redis("get", key).trim(),
			ttl: Number(redis("ttl", key)),
		}));

const read = [];
const streamed = [];
for (const provider of PROVIDERS) {
	const at = routes.findIndex((route) => route.provider === provider);
	const record = async (name, upstreamBody, stream) => {
		const pinned = pins().map(({ key }) => key);
		if (pinned.length > 0) {
			redis("del", ...pinned);
		}
		const body = { model: routes[at].name, messages: hello, stream };
		const result = await run(body, upstreamBody);
		if (!result.log) {
			throw new Error(`${provider} ${name}: ${result.status} ${result.body}`);
		}
		return {
			name: `${provider} ${name}`,
			route: at,
			requestId: result.id,
			status: result.status,
			upstream: upstreamBody,
			client: result.body,
			log: logFields(result.log),
			pins: pins(),
		};
	};
	for (const [name, answer] of answers) {
		read.push(await record(name, JSON.stringify(answer), false));
	}
	for (const [name, events, only] of streams) {
		if (!only || only.includes(provider)) {
			streamed.push(await record(name, wire(events), true));
		}
	}
}

/** Every timestamp the gateway made up becomes the same one, so a test can pass it in. */
const timeless = (text) =>
	text
		.replace(/"(chatcmpl-|call_)17\d{11}"/g, '"$11700000000000"')
		.replace(/"created":(?!1766500000)\d{10}/g, '"created":1700000000');
/** Keeps a case only if none before it came out the same, names, ids and prices apart. */
const distinct = (cases, shape) => {
	const seenShapes = new Set();
	return cases.filter((item) => {
		const key = JSON.stringify(shape(item));
		const fresh = !seenShapes.has(key);
		seenShapes.add(key);
		return fresh;
	});
};
const outcome = ({ name, client, log, pins: pinned }) => [
	name.slice(name.indexOf(" ")),
	client.replace(
		/"(model|cost|cost_details|metadata|request_id)":(\{.*?\}(?=,"(prompt_tokens_details|service_tier)|\})|[^,}]*)/g,
		"",
	),
	log.toolResults,
	log.finishReason,
	log.usedServiceTier,
	log.errorDetails,
	pinned.length,
];
for (const item of [...read, ...streamed]) {
	item.client = timeless(item.client);
	if (item.log.toolResults) {
		item.log.toolResults = timeless(item.log.toolResults);
	}
}
const keptBodies = distinct(bodies, ({ name, upstream: sent, route }) => [
	name,
	sent ? { ...JSON.parse(sent), model: "" } : routes[route].efforts,
]);
const keptAnswers = distinct(read, outcome);
const keptStreams = distinct(streamed, outcome);

const described = routes.map(({ model, mapping, ...route }) => ({
	...route,
	model: model.id,
	externalId: mapping.externalId,
	region: mapping.region,
}));
const save = (name, value) =>
	writeFileSync(`${GOLDEN_OUT}/${name}.json`, JSON.stringify(value));
save("responses-bodies", {
	routes: described,
	bodies: keptBodies,
	modes: distinct(modes, ({ mode, upstream: sent }) => [
		mode,
		{ ...JSON.parse(sent), model: "" },
	]),
});
save("responses-pins", { cases: await recordPins() });
save("responses-answers", { routes: described, answers: keptAnswers });
save("responses-streams", {
	routes: described,
	promptTokensEstimate: encodeChatMessages(hello),
	streams: keptStreams,
});
process.stdout.write(
	`responses: ${routes.length} routes; kept ${keptBodies.length} of ${bodies.length} bodies, ${keptAnswers.length} of ${read.length} answers, ${keptStreams.length} of ${streamed.length} streams\n`,
);
process.exit(0);
