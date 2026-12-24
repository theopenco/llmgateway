// Runs the whole TypeScript gateway (golden/route/gateway.mjs) against a scripted Anthropic and records
// what the client gets and what is logged: `node scenes.mjs <output folder>` writes
// anthropic-answers.json, anthropic-streams.json and anthropic-replays.json, once every body
// bodies.mjs wrote there has proven to be what the gateway sends.
import { readFileSync, writeFileSync } from "node:fs";

import { ask, load, patches, redis } from "../route/gateway.mjs";
import { answers, streams, toSse } from "./scripts.mjs";

const [out] = process.argv.slice(2);
const { encodeChatMessages, messageContentToString } = await load(
	"apps/gateway/dist/chat/tools/tokenizer.js",
);
const { pinKey } = await load(
	"apps/gateway/dist/chat/tools/reasoning-credential-pin.js",
);

// One moment for everything, so that ids and times can be repeated.
const NOW = Date.now();
Date.now = () => NOW;

let reply;
let sent = [];
globalThis.fetch = async (input, init) => {
	const url = String(input?.url ?? input);
	if (new URL(url).hostname === "oauth2.googleapis.com") {
		return Response.json({ access_token: "token", expires_in: 3600 });
	}
	sent.push({ url, headers: { ...init.headers }, body: init.body });
	const { status = 200, type, text } = reply(sent.length);
	return new Response(text, { status, headers: { "content-type": type } });
};

const QUESTION = [{ role: "user", content: "Say hello 😀." }];
const LABELS = {
	anthropic: "anthropic/claude-haiku-4-5",
	"aws-bedrock": "aws-bedrock/claude-opus-4-6",
	"azure-anthropic": "azure-anthropic/claude-opus-4-6",
	"vertex-anthropic": "vertex-anthropic/claude-haiku-4-5",
};

const FIELDS = [
	["id", "organizationId", "projectId", "usedModelMapping"],
	["content", "reasoningContent", "toolResults", "responseSize"],
	["finishReason", "unifiedFinishReason", "hasError", "errorDetails"],
	["promptTokens", "completionTokens", "totalTokens", "reasoningTokens"],
	["cachedTokens", "cacheWriteTokens"],
	["cacheWrite5mTokens", "cacheWrite1hTokens"],
	["inputCost", "outputCost", "cachedInputCost", "cacheWriteInputCost"],
	["requestCost", "webSearchCost", "contentFilterCost", "cost"],
	["discount", "dataStorageCost", "estimatedCost"],
	["temperature", "topP", "maxTokens", "reasoningEffort"],
].flat();
/** The part of a log row an answer decides. */
const trimmed = (row) =>
	Object.fromEntries(FIELDS.map((name) => [name, row[name]]));

/** The answer without its metadata, which depends on the route alone and is long. */
function withoutMetadata(text) {
	let short = text;
	for (const json of text.split(/\n(?:data: )?/)) {
		if (json.includes('"metadata":{')) {
			const { metadata } = JSON.parse(json.replace(/^data: /, ""));
			short = short.replaceAll(JSON.stringify(metadata), "<<metadata>>");
		}
	}
	return short;
}

async function run(name, provider, request, answer) {
	sent = [];
	reply = answer;
	const label = LABELS[provider];
	const client = JSON.stringify({
		model: label,
		messages: QUESTION,
		...request,
	});
	const { status, text, rows } = await ask(JSON.parse(client), {
		authorization: "Bearer parity-token-t02",
		"x-request-id": "golden-request",
	});
	return {
		name: `${provider} ${name}`,
		label,
		request: client,
		status,
		client: withoutMetadata(text),
		// A failed attempt before the last has a row of its own.
		row: trimmed(rows.at(-1)),
		logged: rows.length,
	};
}

const whole = (body) => () => ({
	type: "application/json",
	text: typeof body === "string" ? body : JSON.stringify(body),
});
const streamed = (events) => () => ({
	type: "text/event-stream",
	text: toSse(events),
});

/** Said by the others too, whose names, prices and transports differ. */
const EVERYWHERE = new Set([
	...["thoughts", "calls", "textCalls", "cacheWriteBoth"],
	...["refusalSilent", "empty", "noDelta"],
]);
const JSON_FORMAT = { response_format: { type: "json_object" } };
const jsonAnswer = (text) => ({
	...answers.plain,
	content: [{ type: "text", text }],
});
const jsonStream = (...pieces) => [
	streams.plain[0],
	{
		type: "content_block_start",
		index: 0,
		content_block: { type: "text", text: "" },
	},
	...pieces.map((text) => ({
		type: "content_block_delta",
		index: 0,
		delta: { type: "text_delta", text },
	})),
	...streams.plain.slice(-2),
];

const whole200 = [];
const streams200 = [];
for (const provider of Object.keys(LABELS)) {
	const wanted = (name) => provider === "anthropic" || EVERYWHERE.has(name);
	for (const [name, body] of Object.entries(answers)) {
		if (wanted(name)) {
			const found = await run(name, provider, {}, whole(body));
			whole200.push({ ...found, upstream: JSON.stringify(body) });
		}
	}
	for (const [name, events] of Object.entries(streams)) {
		if (wanted(name)) {
			const found = await run(
				name,
				provider,
				{ stream: true },
				streamed(events),
			);
			streams200.push({ ...found, upstream: toSse(events) });
		}
	}
}
for (const [name, body] of [
	["no JSON", "<html>"],
	["a list", "[]"],
	["null", "null"],
	["numbers", JSON.stringify(answers.plain).replace("27", "27.0")],
	["broken UTF-8", new Uint8Array([123, 34, 97, 34, 58, 34, 255, 34, 125])],
]) {
	const text = typeof body === "string" ? body : Buffer.from(body);
	const found = await run(name, "anthropic", {}, () => ({
		type: "application/json",
		text,
	}));
	if (typeof body === "string") {
		whole200.push({ ...found, upstream: body });
	}
}
for (const [name, ...pieces] of [
	["JSON kept", '{"a": ', "1}"],
	["JSON unfenced", "Here:\n```json\n", '{"a": 1}\n', "```"],
	["JSON completed", '{"a": [1, 2'],
	["JSON beyond repair", "no JSON", " at all"],
]) {
	const body = jsonAnswer(pieces.join(""));
	whole200.push({
		...(await run(name, "anthropic", JSON_FORMAT, whole(body))),
		upstream: JSON.stringify(body),
	});
	const events = jsonStream(...pieces);
	streams200.push({
		...(await run(
			name,
			"anthropic",
			{ ...JSON_FORMAT, stream: true },
			streamed(events),
		)),
		upstream: toSse(events),
	});
}

// Replayed thinking: what Redis is asked before the request goes out, and what a refused signature
// leaves there.
const ORGANIZATION = "parity-org-t02";
const detail = (index, over = {}) => ({
	text: "Hm.",
	type: "reasoning.text",
	signature: `anthropic:c2ln${index}`,
	format: "anthropic-claude-v1",
	block_index: index,
	...over,
});
const replay = {
	reasoning_effort: "low",
	messages: [
		{ role: "system", content: "Be ünïque." },
		{ role: "developer", content: [{ type: "text", text: "Be brief." }] },
		{ role: "user", content: "Zero" },
		// Nothing is left of this turn without its thinking.
		{
			role: "assistant",
			content: "",
			reasoning_details: [detail(0, { signature: "anthropic:YWxvbmU=" })],
		},
		{ role: "user", content: "One" },
		{
			role: "assistant",
			content: "Two",
			reasoning_details: [
				detail(0),
				{
					type: "reasoning.encrypted",
					data: "anthropic:cmVk",
					format: "anthropic-claude-v1",
					block_index: 1,
				},
			],
		},
		{ role: "user", content: "Three" },
		{ role: "assistant", content: "Four", reasoning_details: [detail(0)] },
		{ role: "user", content: "Five" },
	],
};
const commands = async (act) => {
	const seen = [];
	const { mget, pipeline } = redis;
	redis.mget = function (...args) {
		seen.push(["mget", ...args.flat()]);
		return mget.apply(this, args);
	};
	redis.pipeline = function (...args) {
		const made = pipeline.apply(this, args);
		for (const name of ["set", "expire"]) {
			const own = made[name];
			made[name] = function (...rest) {
				seen.push([name, ...rest.map(String)]);
				return own.apply(this, rest);
			};
		}
		return made;
	};
	const result = await act();
	Object.assign(redis, { mget, pipeline });
	return {
		...result,
		commands: seen.filter(([, key]) => key?.startsWith("reasoning_credential")),
	};
};
const REFUSAL = {
	type: "error",
	error: {
		type: "invalid_request_error",
		message: "messages.1.content.0: Invalid `signature` in `thinking` block",
	},
};
const replays = [];
for (const stream of [false, true]) {
	await redis.flushall();
	const good = stream ? streamed(streams.plain) : whole(answers.plain);
	const refusing = (count) =>
		count === 1 ? { status: 400, ...whole(REFUSAL)() } : good();
	for (const [name, answer] of [
		["accepted", good],
		["refused", refusing],
		["known as refused", good],
		["known in part", good],
	]) {
		if (name === "known in part") {
			const [, [, forgotten]] = replays
				.at(-1)
				.commands.filter(([command]) => command === "expire");
			await redis.del(forgotten);
		}
		const found = await commands(
			async () => await run(name, "anthropic", { ...replay, stream }, answer),
		);
		replays.push({
			name: `${name}${stream ? ", streamed" : ""}`,
			label: found.label,
			request: found.request,
			status: found.status,
			commands: found.commands,
			sent: sent.map(({ headers, body }) => ({
				betas: headers["anthropic-beta"],
				body,
			})),
			logged: found.logged,
		});
	}
}

// The bodies of bodies.mjs come from the function that makes them. Here the whole gateway sends them.
const { safetyIdentifier, fillers, clients, bodies, cases } = JSON.parse(
	readFileSync(`${out}/anthropic-bodies.json`, "utf8"),
);
const filled = (text, { label, model }) =>
	Object.entries(fillers).reduce(
		(long, [key, value]) => long.replaceAll(key, value),
		text
			.replace("<<label>>", label)
			.replaceAll("<<signer>>", label.split("/")[0])
			.replace("<<model>>", model),
	);
reply = whole(answers.plain);
const organizationIds = new Set();
const mismatches = [];
let setting = "";
for (const item of [...cases].sort((a, b) =>
	`${a.cacheMode} ${a.cacheTtl}`.localeCompare(`${b.cacheMode} ${b.cacheTtl}`),
)) {
	const { cacheMode = "auto", cacheTtl = "5m" } = item;
	if (setting !== `${cacheMode} ${cacheTtl}`) {
		setting = `${cacheMode} ${cacheTtl}`;
		patches.project = {
			provider_cache_control_mode: cacheMode,
			provider_cache_auto_ttl: cacheTtl,
		};
	}
	await redis.flushall();
	sent = [];
	const request = JSON.parse(filled(clients[item.client], item));
	reply = request.stream ? streamed(streams.plain) : whole(answers.plain);
	const { status, text } = await ask(request, {
		authorization: "Bearer parity-token-t02",
		"x-request-id": "golden-request",
	});
	const [first] = sent;
	// The endpoint puts Bedrock's region before the model's name.
	const body = first?.body.replace(/^{"model":"global\./, '{"model":"');
	const got = body?.replace(/"metadata":\{"user_id":"([^"]*)"\}/, (_, id) => {
		organizationIds.add(id);
		return `"metadata":{"user_id":"${safetyIdentifier}"}`;
	});
	if (
		got !== filled(bodies[item.body], item) ||
		first.headers["anthropic-beta"] !== item.betas
	) {
		mismatches.push([item.label, item.name, status, text, got, first?.headers]);
	}
}
if (mismatches.length > 0 || organizationIds.size !== 1) {
	writeFileSync(`${out}/mismatches.json`, JSON.stringify(mismatches, null, 1));
	console.error(
		`${mismatches.length} of ${cases.length} bodies differ from what the gateway sends`,
	);
	process.exit(1);
}

const write = (name, value) =>
	writeFileSync(`${out}/${name}.json`, `${JSON.stringify(value)}\n`);
const shared = {
	nowMs: NOW,
	promptTokensEstimate: encodeChatMessages(QUESTION),
	promptText: QUESTION.map(({ content }) =>
		messageContentToString(content),
	).join("\n"),
};
write("anthropic-answers", { ...shared, cases: whole200 });
write("anthropic-streams", { ...shared, cases: streams200 });
write("anthropic-replays", {
	organizationId: ORGANIZATION,
	keyPrefix: pinKey(ORGANIZATION, "").slice(0, -32),
	cases: replays,
});
console.log(
	`${whole200.length} answers, ${streams200.length} streams, ${replays.length} replays`,
);
process.exit(0);
