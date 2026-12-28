// Goldens for src/interactions.blood and src/interactions_answer.blood: addresses, bodies, whole answers and streams, by the
// compiled TypeScript. GOLDEN_SEED and GOLDEN_SCALE make others and more. Run through generate.sh.
import { writeFileSync } from "node:fs";
import http from "node:http";

import { describe, requestBody } from "../../scripts/export/google.mjs";

const { WT, TESTDATA } = process.env;
const { models } = await import(`${WT}/packages/models/dist/index.js`);
const { toGoogleInteractionsBody, toGoogleInteractionsUrl } = await import(
	`${WT}/packages/actions/dist/google-interactions.js`
);
const { fetchChatProvider, interactionStreamToGenerateContent } = await import(
	`${WT}/apps/gateway/dist/lib/google-interactions.js`
);

const { normalizeStreamingError } = await import(
	`${WT}/apps/gateway/dist/chat/tools/normalize-streaming-error.js`
);

let state = Number(process.env.GOLDEN_SEED ?? 5831);
const scale = Number(process.env.GOLDEN_SCALE ?? 1);
/** mulberry32. */
const random = () => {
	state = (state + 0x6d2b79f5) | 0;
	let t = Math.imul(state ^ (state >>> 15), 1 | state);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const below = (n) => Math.floor(random() * n);
const pick = (list) => list[below(list.length)];
const chance = (p) => random() < p;
const times = (n, make) => Array.from({ length: n }, (_, i) => make(i));
/** Without the keys that are undefined. */
const clean = (value) => JSON.parse(JSON.stringify(value));

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

const HOST = "http://h.example";
const QUERIES = [
	...["", "?key=abc", "?key=abc&alt=sse", "?alt=sse&key=abc", "?alt=sse", "?"],
	...["?key=a%20b+c~d!e'f(g)h*i", "?key=%C3%A9%zz%4", "?key=%ff%C3", "?&&key"],
	...["?key=a%2Bb%26c%3Dd&alt=json&alt=sse&x=1", "?ALT=sse&key==a=b", "?=v&k"],
	...["?key=sk-1_2.3/4:5@6,7;8$9", "?al%74=sse&key=1"],
];
const PATHS = [
	"/v1beta/models/gemini-x:generateContent",
	"/v1beta/models/gemini-x:streamGenerateContent",
	"/proxy/models/a/v1beta/models/b:generateContent",
	"/v1beta/models/tuned/x:generateContent",
	"/v1beta/models/",
	"/models/x",
	"/v1beta/other/x",
	"/",
];
const urls = PATHS.flatMap((path, at) =>
	QUERIES.filter((_, i) => at < 2 || i < 4).map((query) => ({
		path: `${path}${query}`,
		want: toGoogleInteractionsUrl(`${HOST}${path}${query}`).slice(HOST.length),
	})),
);

// ---------------------------------------------------------------------------
// Bodies: from requests, and from bodies of generateContent
// ---------------------------------------------------------------------------

const TEXTS = [
	...["Hi", "", 'ein "Wort"\n', "日本 😀", "a\\b\u2028c", " ", "0"],
	"long ".repeat(12),
	// Half characters, and one that stands in for a half in Blood.
	...["half \ud83d", "\u{10d800}", "\ude00\u{10dfff}\ud83d"],
];
const PICTURE = "data:image/png;base64,iVBORw0KGgo=";
const NAMES = ["get_weather", "send_mail", "f", "read.file", "x-1"];
const SIGNATURES = ["c2ln", "QUJD/+==", "s3"];
const details = [
	{ type: "reasoning.text", text: "hm", format: "google-gemini-v1" },
	{ type: "reasoning.text", text: "Hi", signature: "c2lnbmVk" },
].map((detail, index) => ({ format: "google-gemini-v1", index, ...detail }));
const tool = (name) => ({
	type: "function",
	function: clean({
		name,
		description: chance(0.7) ? `Does ${name}` : undefined,
		parameters: chance(0.8)
			? {
					type: "object",
					properties: { q: { type: "string" }, n: { type: "integer" } },
					additionalProperties: false,
				}
			: undefined,
	}),
});
const RESULTS = [
	...["sunny", "", '{"a": 1}', "null", 'ein "Wort" 😀'],
	...["\u{10d800}\ud83d", JSON.stringify("\ud83d\u{10d83d}")],
	[{ type: "text", text: "one" }],
	[{ type: "text", text: "\ud83d\u{10d800}" }],
	[
		{ type: "text", text: "one" },
		{ type: "text", text: "two" },
	],
	[
		{ type: "text", text: "seen" },
		{ type: "image_url", image_url: { url: PICTURE } },
	],
	[{ type: "image_url", image_url: { url: PICTURE } }],
];
/** Nobody looks into them: they may hold half characters and nest deeper than a request. */
const ARGUMENTS = [
	...["{}", '{"q":"a","2":1,"1":2.50}', "{bad", "[1]"],
	'{"x":"\\ud800","y":"\\ude00 \\ud83d\\ude00"}',
	...['{"x":"\u{10d800}"}', '{"\u{10d800}":["\\ud800","\ud83d"]}'],
	`{"deep":${"[".repeat(700)}${"]".repeat(700)}}`,
];
const content = () =>
	chance(0.05)
		? []
		: chance(0.7)
			? pick(TEXTS)
			: times(1 + below(3), () =>
					chance(0.6)
						? { type: "text", text: pick(TEXTS) }
						: { type: "image_url", image_url: { url: PICTURE } },
				);

/** A conversation with every kind of turn, which adds tools here and there. */
function conversation(names) {
	const messages = [];
	let made = 0;
	const loads = (message) => {
		if (chance(0.35)) {
			message.loads_tools = times(1 + below(3), () => pick([...names, "none"]));
		}
		return message;
	};
	if (chance(0.4)) {
		messages.push(loads({ role: "system", content: pick(TEXTS) }));
	}
	for (let turns = 1 + below(6); turns > 0; turns--) {
		const kind = below(6);
		if (kind < 3) {
			messages.push(loads({ role: "user", content: content() }));
		} else if (kind === 3) {
			messages.push(
				loads(
					clean({
						role: "assistant",
						content: pick([...TEXTS, null]),
						reasoning_details: chance(0.3) ? details : undefined,
					}),
				),
			);
		} else {
			const calls = times(1 + below(3), () =>
				clean({
					id: chance(0.9) ? `call_${chance(0.9) ? made++ : 0}` : "same",
					type: "function",
					function: {
						name: pick(NAMES),
						arguments: pick(ARGUMENTS),
					},
					extra_content: chance(0.4)
						? { google: { thought_signature: pick(SIGNATURES) } }
						: undefined,
				}),
			);
			messages.push(
				loads({
					role: "assistant",
					content: chance(0.5) ? null : pick(TEXTS),
					tool_calls: calls,
				}),
			);
			const answered = chance(0.3) ? calls.toReversed() : calls;
			if (chance(0.2)) {
				messages.push({ role: "user", content: [] });
			}
			for (const { id } of answered.slice(chance(0.1) ? 1 : 0)) {
				messages.push(
					loads(
						clean({
							role: "tool",
							tool_call_id: chance(0.95) ? id : "unknown",
							name: chance(0.2) ? pick(NAMES) : undefined,
							content: pick(RESULTS),
						}),
					),
				);
			}
		}
	}
	return messages;
}

const routes = [];
for (const model of models) {
	for (const mapping of model.providers) {
		if (
			mapping.providerId === "google-ai-studio" &&
			mapping.midConversationTools &&
			!(mapping.deactivatedAt <= new Date())
		) {
			const traits = await describe(model, mapping);
			if (traits?.takesInteractions) {
				routes.push({ model, mapping, traits });
			}
		}
	}
}
const SCHEMA = {
	type: "json_schema",
	json_schema: {
		name: "s",
		schema: { type: "object", properties: { a: { type: "string" } } },
	},
};
const requests = [];
for (let i = 0; i < 130 * scale; i++) {
	const which = below(routes.length);
	const { model, mapping } = routes[which];
	const names = NAMES.slice(0, 1 + below(NAMES.length));
	const messages = conversation(names);
	const options = clean({
		tools: chance(0.85) ? names.map(tool) : undefined,
		temperature: chance(0.3) ? pick([0, 0.7, 1]) : undefined,
		top_p: chance(0.2) ? 0.95 : undefined,
		max_tokens: chance(0.4) ? pick([1, 4096]) : undefined,
		stop: chance(0.2) ? pick(["END", ["a", 'b"']]) : undefined,
		seed: chance(0.2) ? 7 : undefined,
		reasoning_effort: chance(0.4)
			? pick(["none", "minimal", "low", "medium", "high"])
			: undefined,
		response_format: chance(0.25)
			? pick([{ type: "json_object" }, SCHEMA, { type: "text" }])
			: undefined,
	});
	if (options.tools && chance(0.4)) {
		options.tool_choice = pick([
			...["auto", "none", "required"],
			{ type: "function", function: { name: names[0] } },
		]);
	}
	const stream = chance(0.5);
	const sent = await requestBody(model, mapping, messages, {
		...options,
		stream,
		googleInteractions: true,
	});
	requests.push({
		route: which,
		body: JSON.stringify({ model: model.id, messages, stream, ...options }),
		sent: JSON.stringify(sent),
	});
}

/** Parts in every order, also in ones our own requests never have. */
const part = (role, names) => {
	const loadsTools = chance(0.2)
		? times(1 + below(2), () => pick([...names, "none"]))
		: undefined;
	const callId = chance(0.7) ? `c${below(4)}` : undefined;
	const kind = below(role === "user" ? 4 : 5);
	const media = pick([
		"image/png",
		"audio/wav",
		"video/mp4",
		"text/plain",
		"x",
	]);
	const inline_data = { mime_type: media, data: "QUJD" };
	if (role === "user" && kind === 0) {
		const result = pick([
			...["ok", "", { a: [1, "x"] }, [], 0, false, null],
			{ "\ud83d": ["\u{10d800}"] },
		]);
		return {
			callId,
			functionResponse: {
				name: pick(names),
				response: chance(0.9) ? { result } : {},
			},
			loadsTools,
		};
	}
	if (role === "model" && kind === 0) {
		return {
			callId,
			functionCall: { name: pick(names), args: pick([{}, { b: 1, a: "é" }]) },
			thoughtSignature: chance(0.5) ? pick(SIGNATURES) : undefined,
			loadsTools,
		};
	}
	return {
		...(kind === 1 ? { inline_data } : { text: pick(TEXTS) }),
		thought: role === "model" && kind === 4 ? true : undefined,
		thoughtSignature:
			role === "model" && chance(0.3) ? pick([...SIGNATURES, ""]) : undefined,
		loadsTools,
	};
};
const bodies = times(120 * scale, () => {
	const names = NAMES.slice(0, 1 + below(NAMES.length));
	const role = () => pick(["user", "model"]);
	const body = clean({
		tools: chance(0.8)
			? times(1 + below(2), () => ({
					functionDeclarations: names.map((name) => tool(name).function),
				}))
			: undefined,
		toolConfig: chance(0.3)
			? {
					functionCallingConfig: pick([
						{ mode: "ANY" },
						{ mode: "NONE" },
						{ mode: "ANY", allowedFunctionNames: ["f"] },
					]),
				}
			: undefined,
		contents: times(1 + below(6), role).map((one) => ({
			role: one,
			parts: times(below(5), () => part(one, names)),
		})),
		generationConfig: chance(0.8)
			? {
					temperature: chance(0.5) ? 0.5 : undefined,
					responseMimeType: chance(0.3) ? "application/json" : undefined,
					responseJsonSchema: chance(0.3) ? { type: "object" } : undefined,
					thinkingConfig: chance(0.5)
						? { includeThoughts: chance(0.5), thinkingLevel: "HIGH" }
						: undefined,
				}
			: undefined,
		safetySettings: chance(0.5)
			? [{ category: "HARM_CATEGORY_HARASSMENT", threshold: "OFF" }]
			: undefined,
	});
	const stream = chance(0.5);
	return {
		body: JSON.stringify(body),
		stream,
		want: JSON.stringify(toGoogleInteractionsBody(body, 'm"1', stream)),
	};
});

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

const STATUSES = [
	...["completed", "requires_action", "incomplete", "requires_continuation"],
	...["failed", "cancelled", "in_progress", "budget_exceeded", "", null, 5],
	undefined,
];
const status = () =>
	chance(0.6) ? pick(STATUSES.slice(0, 4)) : pick(STATUSES);
const tokens = () =>
	chance(0.8)
		? times(below(3), () => ({
				modality: pick(["text", "image", "Audio"]),
				tokens: pick([0, 5, 1.5, undefined]),
			}))
		: pick([
				{},
				null,
				[null],
				[{}],
				[{ modality: null }],
				[{ modality: 5 }],
				0,
			]);
const usage = () =>
	chance(0.85)
		? {
				total_input_tokens: below(100),
				total_output_tokens: chance(0.9) ? below(100) : null,
				total_thought_tokens: chance(0.5) ? below(9) : undefined,
				total_tool_use_tokens: chance(0.2) ? 3 : undefined,
				total_cached_tokens: chance(0.4) ? below(50) : undefined,
				total_tokens: below(300),
				input_tokens_by_modality: chance(0.25) ? tokens() : undefined,
				cached_tokens_by_modality: chance(0.15) ? tokens() : undefined,
				output_tokens_by_modality: chance(0.15) ? tokens() : undefined,
			}
		: pick([undefined, null, {}, 0, 7, "x", []]);
const words = () =>
	pick([...TEXTS, "\ud83d", "half \ude00", undefined, null, 5]);
const signature = () =>
	pick([...SIGNATURES, ...SIGNATURES, "", undefined, null]);
const name = () => (chance(0.9) ? pick(NAMES) : pick([undefined, null, 5]));
const odd = (list) =>
	chance(0.97) ? list : pick([null, [null], {}, 5, "text"]);
const step = () =>
	pick([
		() => ({
			type: "thought",
			signature: signature(),
			summary: chance(0.7)
				? odd(times(below(3), () => ({ type: "text", text: words() })))
				: undefined,
		}),
		() => ({
			type: "function_call",
			id: "c",
			name: name(),
			arguments: pick([{}, { b: 1, 2: "x", 1: [null] }, null, undefined, "x"]),
		}),
		() => ({
			type: "model_output",
			content: odd(times(below(3), () => ({ type: "text", text: words() }))),
		}),
		() => ({ type: "user_input", content: [] }),
		() => (chance(0.1) ? null : { type: "google_search_call" }),
	])();
const ending = () => ({
	id: "i",
	status: status(),
	model: chance(0.9) ? "gemini-x" : undefined,
	service_tier: chance(0.3) ? pick(["flex", "standard", null]) : undefined,
	usage: usage(),
	errors: chance(0.3)
		? pick([
				[{ message: "It broke", code: "internal" }],
				[{ message: "", code: null }],
				[{ code: 503 }],
				...[[null], [], {}, null],
			])
		: undefined,
});
/** What is no JSON, or not all of it. */
const torn = (json) => {
	const cut = json.slice(0, below(json.length));
	return pick([
		cut,
		cut,
		`${json}x`,
		"",
		" ",
		"null",
		"5",
		"[]",
		'"x"',
		"<html>",
	]);
};

const provider = { status: 200, type: "", body: "" };
const upstream = http.createServer((req, res) => {
	req.resume();
	req.on("end", () => {
		res.writeHead(provider.status, { "content-type": provider.type });
		res.end(provider.body);
	});
});
await new Promise((resolve) => {
	upstream.listen(0, "127.0.0.1", resolve);
});
const address = `http://127.0.0.1:${upstream.address().port}/v1beta/models/x:generateContent`;
const failure = ({ name, message, code }) => clean({ name, message, code });

const BOM = "\ufeff";
const wholes = [];
for (let i = 0; i < 300 * scale; i++) {
	const json = JSON.stringify({
		...ending(),
		steps: odd(times(below(6), step)),
	});
	const body = chance(0.1) ? torn(json) : `${chance(0.05) ? BOM : ""}${json}`;
	Object.assign(provider, { type: "application/json; charset=UTF-8", body });
	const response = await fetchChatProvider(
		"google-ai-studio",
		{ input: [] },
		address,
		{ method: "POST", body: "{}" },
	);
	// Without a byte of it there is no space either.
	const want = {};
	try {
		want.text = await response.text();
	} catch (error) {
		want.error = failure(error);
	}
	wholes.push({ body, ...want });
}
upstream.close();

const delta = (fields) => ({
	event_type: "step.delta",
	index: 0,
	delta: fields,
});
const callArguments = () => {
	const json = pick(['{"q":"😀 a","n":1.0}', "{}", "", "{bad", "[1]", '"é"']);
	const cut = below(json.length + 1);
	return [json.slice(0, cut), json.slice(cut)];
};
const happening = () =>
	pick([
		() => [delta({ type: "text", text: words() })],
		() => [
			delta({ type: "text", text: "\ud83d" }),
			delta({ type: "text", text: "\ude00" }),
		],
		() => [
			{ event_type: "step.start", index: 0, step: { type: "thought" } },
			delta({ type: "thought_summary", content: { text: words() } }),
			delta({ type: "thought_signature", signature: signature() }),
			...(chance(0.8) ? [{ event_type: "step.stop", index: 0 }] : []),
		],
		() => [
			{
				event_type: "step.start",
				step: { type: "function_call", id: "c", name: name() },
			},
			...callArguments().map((piece) =>
				delta({ type: "arguments_delta", arguments: piece }),
			),
			...(chance(0.05)
				? [
						delta({
							type: "arguments_delta",
							arguments: pick([5, true, false, {}, [1], null, 1.5e30]),
						}),
					]
				: []),
			...(chance(0.95) ? [{ event_type: "step.stop", index: 1 }] : []),
		],
		() => [
			pick([
				{ event_type: "step.delta" },
				{ event_type: "step.delta", delta: null },
				{ event_type: "step.start", step: null },
				{ event_type: "step.start" },
				{ event_type: "step.stop" },
				{ event_type: "interaction.status_update", status: "in_progress" },
				{ event_type: "somebody.new", x: [1] },
				{},
				delta({ type: "thought_summary", content: null }),
				delta({ type: "thought_summary", content: "text" }),
				delta({ type: "arguments_delta", arguments: "stray" }),
				delta({ type: "picture", data: "QUJD" }),
			]),
		],
		() =>
			chance(0.15)
				? [
						{
							error: pick([
								{ message: "Overloaded", code: 503, status: "UNAVAILABLE" },
								"words",
								{ code: "x", 2: 1, 1: 2 },
							]),
						},
					]
				: [{ event_type: "interaction.created", interaction: { id: "i" } }],
	])();
const END = () => ({
	event_type: "interaction.completed",
	interaction: chance(0.97) ? ending() : pick([null, undefined, {}, "x"]),
});
const framed = (event, crlf) => {
	const line = crlf ? "\r\n" : "\n";
	const named = chance(0.5) ? `event: ${event.event_type}${line}` : "";
	return `${named}data:${pick([" ", " ", " ", "", "  \t"])}${JSON.stringify(event)}${line}${line}`;
};
const STRAY = [
	...[": ping\n\n", "data: [DONE]\n\n", "data:\n\n", "id: 5\n", "\n\n\n"],
	...[' data: {"error":1}\n\n', "data {}\n\n", "data: 5\n\n", "data: null\n\n"],
	...['data: {"error":"cr"}\rx\n\n', 'data: {"error":"\u2028"}\n\n'],
	...[
		'data: {"error":\n\n',
		'data: {"error":1} \u00a0\ufeff\n\n',
		"data: {x\n",
	],
];

/** Pipes the pieces through the TypeScript, each once the one before has been read. */
async function translate(pieces, most) {
	process.env.MAX_STREAMING_BUFFER_MB = String(most / 1_048_576);
	const stream = interactionStreamToGenerateContent();
	const writer = stream.writable.getWriter();
	const reader = stream.readable.getReader();
	const quiet = () => undefined;
	writer.closed.catch(quiet);
	const parts = [];
	const reading = (async () => {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				return;
			}
			parts.push(value);
		}
	})();
	reading.catch(quiet);
	const want = {};
	try {
		for (const piece of pieces) {
			await writer.write(piece);
		}
		await new Promise(setImmediate);
		await writer.close();
		await reading;
	} catch (error) {
		want.error = failure(error);
	}
	// Of a piece that breaks the stream off only the first two events are here: the stream forgets those nobody has read.
	// The loop of chat.ts gets as many, and all of them when it is the end that breaks it off.
	const text = Buffer.concat(parts).toString("utf8");
	return {
		...want,
		text: text.replace(/"responseId":"[0-9a-f-]{36}"/g, '"responseId":"ID"'),
	};
}

const streams = [];
for (let i = 0; i < 300 * scale; i++) {
	const crlf = chance(0.15);
	let text = chance(0.05) ? BOM : "";
	for (let left = below(9); left > 0; left--) {
		for (const event of happening()) {
			text += framed(event, crlf);
		}
		text += chance(0.04) ? pick(STRAY) : "";
	}
	text += chance(0.9) ? framed(END(), crlf) : "";
	text += chance(0.05) ? framed(END(), crlf) : "";
	text = chance(0.1) ? text.trimEnd() : text;
	text = chance(0.04) ? text.slice(0, below(text.length)) : text;
	let bytes = Buffer.from(text);
	if (chance(0.03) && bytes.length > 0) {
		bytes = Buffer.from(bytes);
		bytes[below(bytes.length)] = 0xc3;
	}
	const most = chance(0.1) ? 100 + below(400) : 1_048_576;
	const cuts = times(below(4), () => below(bytes.length + 1)).sort(
		(a, b) => a - b,
	);
	const pieces = [...cuts, bytes.length].map((to, at) =>
		bytes.subarray(cuts[at - 1] ?? 0, to),
	);
	streams.push(
		clean({
			// Bytes that are no text travel as Base64.
			...(bytes.equals(Buffer.from(bytes.toString()))
				? { body: bytes.toString() }
				: { base64: bytes.toString("base64") }),
			most,
			cuts,
			...(await translate(pieces, most)),
		}),
	);
}

/** What chat.ts makes of the errors that end a stream which had begun, for one's own key, the platform's, and the log. */
const thrown = [];
for (const { error } of streams) {
	if (error && !thrown.some(({ message }) => message === error.message)) {
		const made = Object.assign(
			new { Error, SyntaxError, TypeError }[error.name](error.message),
			error.code && { code: error.code },
		);
		const said = (platformKey) =>
			normalizeStreamingError({
				error: made,
				provider: "google-ai-studio",
				model: "m",
				phase: "upstream_read",
				platformKey,
			});
		const { log } = said(false);
		delete log.details.stack;
		log.details.timestamp = "1970-01-01T00:00:00.000Z";
		thrown.push({
			...error,
			own: JSON.stringify(said(false).client),
			platform: JSON.stringify(said(true).client),
			log: JSON.stringify(log),
		});
	}
}

const counted = (list) => list.filter(({ error }) => error).length;
console.log(
	`${urls.length} addresses, ${requests.length} requests on ${routes.length} routes, ${bodies.length} bodies, ` +
		`${wholes.length} answers (${counted(wholes)} broken), ${streams.length} streams (${counted(streams)} broken)`,
);
writeFileSync(
	`${TESTDATA}/interactions.json`,
	`${JSON.stringify({
		urls,
		routes: routes.map(({ model, mapping, traits }) => ({
			label: `${mapping.providerId}/${model.id}`,
			provider: mapping.providerId,
			externalId: mapping.externalId,
			tools: mapping.tools === true,
			jsonOutput: mapping.jsonOutput === true,
			jsonOutputSchema: mapping.jsonOutputSchema === true,
			// chat.ts drops them before, which other goldens show.
			droppedParameters: [],
			traits,
		})),
		requests,
		bodies,
		wholes,
		streams,
		thrown,
	})}\n`,
);
process.exit(0);
