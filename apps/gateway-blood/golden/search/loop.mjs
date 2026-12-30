/**
 * Records whole conversations of the compiled `web-search-loop.ts` with models that search: what it asks for in every round,
 * what it searches for and what the client gets, answers that make no sense included.
 *   TESTDATA=<folder> node golden/search/loop.mjs
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const { runWebSearchLoop, takeWebSearchLoopRound, WEB_SEARCH_LOOP_HEADER } =
	await import(
		new URL(
			"../../../gateway/dist/chat/tools/web-search-loop.js",
			import.meta.url,
		).href
	);
const { logger } = await import(
	new URL("../../../../packages/logger/dist/index.js", import.meta.url).href
);
logger.warn = () => {};

const now = Date.UTC(2026, 1, 3, 4, 5, 6);
Date = class extends Date {
	constructor(...args) {
		super(...(args.length > 0 ? args : [now]));
	}
	static now() {
		return now;
	}
};

// What a model says --------------------------------------------------------------------------------

const search = (id, query, more = {}) => ({
	id,
	type: "function",
	function: {
		name: "web_search",
		arguments: typeof query === "string" ? JSON.stringify({ query }) : "{}",
	},
	...more,
});
const other = (id) => ({
	id,
	type: "function",
	function: { name: "get_weather", arguments: '{"city":"Köln"}' },
});
const raw = (id, text) => ({
	id,
	type: "function",
	function: { name: "web_search", arguments: text },
});
const USAGE = {
	prompt_tokens: 11,
	completion_tokens: 7,
	total_tokens: 18,
	prompt_tokens_details: { cached_tokens: 3 },
	cost_details: { web_search_cost: 0.005, upstream: null },
	cost: 0.1,
};
const answer = (message, more = {}) => ({
	id: "chatcmpl-1",
	object: "chat.completion",
	created: 5,
	model: "p/m",
	choices: [
		{
			index: 0,
			message: { role: "assistant", content: "", ...message },
			finish_reason: message.tool_calls ? "tool_calls" : "stop",
		},
	],
	usage: USAGE,
	metadata: { used_provider: "second" },
	...more,
});
const chunk = (delta, more = {}, choice = {}) => ({
	id: "chatcmpl-2",
	object: "chat.completion.chunk",
	created: 6,
	model: "p/m",
	choices: [{ index: 0, delta, finish_reason: null, ...choice }],
	...more,
});
const closing = (reason, delta = {}, more = {}) =>
	chunk(delta, more, { finish_reason: reason });
const piece = (index, more) => ({ index, ...more });
const events = (...list) =>
	list
		.map((data) =>
			typeof data === "string"
				? data
				: `data: ${JSON.stringify(data)}\nid: 0\n\n`,
		)
		.join("");
const DONE = "event: done\ndata: [DONE]\nid: 9\n\n";
const bill = { ...chunk({}, { usage: USAGE }), choices: [] };

/** A whole answer as the stream the gateway makes of it. */
function streamed({ choices: [{ message, finish_reason }], usage, metadata }) {
	const { content, tool_calls: calls, reasoning_details: details } = message;
	return events(
		chunk({ role: "assistant" }, { metadata }),
		...(details ?? []).map((detail, index) =>
			chunk({ reasoning_details: [{ index, ...detail }] }),
		),
		...(content ? [chunk({ content })] : []),
		...(calls ?? []).flatMap((call, index) => [
			chunk({
				tool_calls: [
					piece(index, {
						id: call.id,
						type: "function",
						function: { name: call.function.name, arguments: "" },
					}),
				],
			}),
			chunk({
				tool_calls: [
					piece(index, {
						function: { arguments: call.function.arguments.slice(0, 5) },
					}),
				],
			}),
			chunk({
				tool_calls: [
					piece(index, {
						function: { arguments: call.function.arguments.slice(5) },
					}),
				],
			}),
		]),
		": ping\n\n",
		closing(finish_reason),
		{ ...bill, usage },
		DONE,
	);
}

// Conversations --------------------------------------------------------------------------------------

const body = {
	model: "m",
	messages: [{ role: "user", content: "Who won? 😀 \ud83d" }],
};
const f = { type: "function", function: { name: "get_weather" } };
const FULL = {
	temperature: 1.0,
	stream_options: { include_obfuscation: false, include_usage: false },
	tools: [f, { type: "web_search", max_uses: 2 }, { type: "web_search" }],
	web_search: true,
	tool_choice: "auto",
	parallel_tool_calls: false,
	messages: [
		{ role: "system", content: "s" },
		{ content: "u", role: "user", extra: 1e21 },
	],
	web_search_options: { search_context_size: "low" },
	7: "index",
	model: "x/m",
	stream: "ignored",
	metadata: { a: null },
};
const DETAILS = [
	{ type: "reasoning.text", text: "hm", signature: null },
	{ type: "reasoning.encrypted", data: "x" },
];
const twice = answer({
	content: "Let me look.",
	reasoning_details: DETAILS,
	tool_calls: [search("a", "one"), search("b", "two")],
});
const once = answer({ tool_calls: [search("a", "one")] });
const again = answer({ tool_calls: [search("c", "two")] });
const final = answer({ content: "It was me." });
const cited = answer({
	content: "It was me.",
	annotations: [
		{ type: "url_citation", url_citation: { url: "https://own/" } },
	],
});
const mixed = answer({
	content: "Both.",
	tool_calls: [other("x"), search("a", "one"), other("y")],
});
const REFUSED = {
	error: {
		message: "No.",
		type: "invalid_request_error",
		param: null,
		code: "no",
	},
};
const http = (status, value, headers = {}) => ({ status, value, headers });

const TALKS = {
	"answers at once": { rounds: [final] },
	"searches once": { rounds: [once, final] },
	"searches twice at once": { rounds: [twice, final] },
	"searches again": { rounds: [once, again, cited] },
	"cites nothing twice": { rounds: [once, once, final] },
	"calls both": { rounds: [mixed] },
	"calls both later": { rounds: [once, mixed] },
	"never stops": { rounds: Array.from({ length: 8 }, () => once) },
	"never stops with more allowed": {
		rounds: Array.from({ length: 8 }, () => twice),
		most: 50,
	},
	"one search allowed": { rounds: [twice, final], most: 1 },
	"one search allowed and ignored": { rounds: [once, again], most: 1 },
	"no search allowed": { rounds: [once, final], most: 0 },
	"half a search allowed": { rounds: [twice, final], most: 1.5 },
	"arguments that are none": {
		rounds: [
			answer({
				tool_calls: [
					raw("a", ""),
					raw("b", "{"),
					raw("c", '{"query":7}'),
					raw("d", '{"query":" \\n "}'),
					raw("e", "null"),
					raw("f", `{"query":" a \\n b${"😀".repeat(300)}"}`),
					raw("g", "[]"),
				],
			}),
			final,
		],
		most: 9,
	},
	"every search fails": {
		rounds: [answer({ tool_calls: [search("a", "fail")] }), final],
	},
	"finds nothing": {
		rounds: [answer({ tool_calls: [search("a", "nothing")] }), final],
	},
	demanded: { rounds: [once, final], forced: true },
	"demanded and not to be forced": {
		rounds: [once, final],
		forced: true,
		cannot: true,
	},
	"demanded and skipped": { rounds: [final], forced: true },
	"demanded and failed": {
		rounds: [answer({ tool_calls: [search("a", "fail")] }), final],
		forced: true,
	},
	"demanded with nothing found": {
		rounds: [answer({ tool_calls: [search("a", "nothing")] }), final],
		forced: true,
	},
	"demanded and failed later": {
		rounds: [once, answer({ tool_calls: [search("a", "fail")] }), final],
		forced: true,
	},
	"refused at once": { rounds: [http(400, REFUSED, { "x-kind": "first" })] },
	"fails at once": { rounds: [http(502, REFUSED)] },
	"refused later": {
		rounds: [once, http(429, REFUSED, { "x-kind": "later" })],
	},
	"fails later": { rounds: [once, http(500, REFUSED)] },
	"fails later without words": { rounds: [once, http(500, "<oops>")] },
	"fails later with other words": {
		rounds: [once, http(500, { message: "a" })],
	},
	"a full body": { rounds: [once, final], body: FULL },
	"a full body, demanded": { rounds: [once, final], body: FULL, forced: true },
	"a body with a choice and no functions": {
		rounds: [once, once, final],
		body: { ...body, tool_choice: "required", parallel_tool_calls: true },
		most: 1,
	},
	"a body with a null choice": {
		rounds: [once, final],
		body: { ...body, tool_choice: null, tools: null, stream_options: null },
	},
	"a body that demands the search": {
		rounds: [once, final],
		body: { ...body, tool_choice: { type: "web_search" }, tools: [] },
		forced: true,
	},
	"a region": { rounds: [once, final], region: "eu-1" },
	"strange usage": {
		rounds: [
			answer(
				{ tool_calls: [search("a", "one")] },
				{ usage: { a: 0.1, b: { c: 1 }, d: "x", e: null, g: [1] } },
			),
			answer(
				{ tool_calls: [search("c", "two")] },
				{ usage: { a: 0.2, b: 5, d: 3, e: 4, f: { z: 1 }, g: [2] } },
			),
			answer(
				{ content: "." },
				{ usage: { a: 0.7, b: null, e: null, f: { z: 2, y: 0.3 } } },
			),
		],
	},
	"no usage and no provider": {
		rounds: [
			answer(
				{ tool_calls: [search("a", "one")] },
				{ usage: undefined, metadata: undefined },
			),
			answer(
				{ content: "." },
				{ usage: undefined, metadata: { used_provider: "" } },
			),
		],
		streamless: true,
	},
	"null usage": {
		rounds: [answer({ content: "." }, { usage: null })],
		streamless: true,
	},
	"no choices": { rounds: [{ id: "1", choices: [] }, final], streamless: true },
};

/** Streams no whole answer has the like of. */
const LIVE = {
	"text on the last chunk": [
		events(
			chunk({ role: "assistant", content: "" }),
			closing(
				"stop",
				{ content: "end" },
				{ usage: USAGE, metadata: { used_provider: "z" } },
			),
			bill,
			DONE,
		),
	],
	"text and calls on the last chunk": [
		events(
			closing(
				"tool_calls",
				{
					role: "assistant",
					content: "end",
					tool_calls: [piece(0, other("x"))],
				},
				{ usage: USAGE },
			),
			DONE,
		),
	],
	"a search on the last chunk": [
		events(
			closing(
				"tool_calls",
				{ role: "assistant", tool_calls: [piece(0, search("a", "one"))] },
				{ usage: USAGE },
			),
			DONE,
		),
		streamed(final),
	],
	"calls out of order": [
		events(
			chunk({
				tool_calls: [piece(3, search("a", "one")), piece(1, other("x"))],
			}),
			chunk({ tool_calls: [{ id: "n", function: { name: "none" } }] }),
			chunk({
				content: "t",
				tool_calls: [piece(3, { function: { arguments: " " } })],
			}),
			chunk({
				tool_calls: [piece(1, { function: { arguments: "z" } }), piece(9, {})],
			}),
			closing("tool_calls"),
			DONE,
		),
	],
	"a call without an id": [
		events(
			chunk({
				tool_calls: [
					piece(2, {
						function: { name: "web_search", arguments: '{"query":"one"}' },
					}),
				],
			}),
			closing("tool_calls"),
			DONE,
		),
		streamed(final),
	],
	"a call with a late name": [
		events(
			chunk({
				tool_calls: [
					piece(0, { id: "a", function: { arguments: '{"query":' } }),
				],
			}),
			chunk({
				tool_calls: [
					piece(0, { function: { name: "web_search", arguments: '"one"}' } }),
				],
			}),
			closing("tool_calls"),
			DONE,
		),
		streamed(final),
	],
	"an error in the middle": [
		events(
			chunk({ content: "a" }),
			`event: error\ndata: ${JSON.stringify(REFUSED)}\nid: 1\n\n`,
		),
	],
	"an error and an end": [
		events(
			chunk({ tool_calls: [piece(0, search("a", "one"))] }),
			`event: error\ndata: ${JSON.stringify(REFUSED)}\nid: 1\n\n`,
			DONE,
		),
	],
	"no end": [events(chunk({ content: "a" }))],
	"an event without its end": [
		`${events(chunk({ content: "a" }))}data: ${JSON.stringify(closing("stop"))}`,
	],
	nothing: [""],
	"no json": [
		events(
			"data: hello\n\n",
			"data:   x\ndata: y\r\n\r\n",
			"event: x\n\n",
			DONE,
		),
	],
	"roles and nothing else": [
		events(
			chunk({ role: "assistant" }),
			chunk({ role: "assistant" }, { metadata: { used_provider: "q" } }),
			chunk({ tool_calls: [piece(0, search("a", "one"))] }),
			closing("tool_calls"),
			DONE,
		),
		events(
			chunk({ role: "assistant" }),
			chunk({ role: "assistant", content: null }),
			chunk({}),
			{ id: "x", choices: [] },
			{ id: "y" },
			chunk({ content: "a" }),
			closing("stop"),
			DONE,
		),
	],
	"thoughts in pieces": [
		events(
			chunk({
				reasoning_details: [
					{ type: "reasoning.text", index: 0, text: "a", signature: "" },
				],
			}),
			chunk({
				reasoning_details: [
					{ type: "reasoning.text", index: 0, text: "b\ud83d", format: "f" },
				],
			}),
			chunk({
				reasoning_details: [
					{ type: "reasoning.text", index: 0, text: "\ude00", signature: "s" },
				],
			}),
			chunk({
				reasoning_details: [
					{ type: "reasoning.summary", index: 0, summary: "c" },
					{ type: "x" },
					{ type: "x" },
				],
			}),
			chunk({
				reasoning_details: [
					{ type: "reasoning.summary", index: 0, summary: "d", extra: null },
				],
			}),
			chunk({ tool_calls: [piece(0, search("a", "one"))] }),
			closing("tool_calls"),
			DONE,
		),
		streamed(final),
	],
	"bills twice": [
		events(
			chunk({ tool_calls: [piece(0, search("a", "one"))] }),
			closing("tool_calls", {}, { usage: { prompt_tokens: 1 } }),
			{ ...bill, usage: { prompt_tokens: 2, cost: 0.1 } },
			DONE,
		),
		events(
			chunk({ content: "a" }),
			closing("stop", {}, { usage: { prompt_tokens: 3 } }),
			{ ...bill, usage: { prompt_tokens: 4, cost: 0.2 } },
			DONE,
		),
	],
	"no head to cite under": [
		events(chunk({ tool_calls: [piece(0, search("a", "one"))] }), DONE),
		streamed(final),
	],
};

// Runs ----------------------------------------------------------------------------------------------

const PAGES = {
	one: [
		{
			url: "https://a.example/",
			title: "A",
			publishedDate: "2026-01-01T00:00:00Z",
			highlights: ["x"],
		},
		{ url: "https://b.example/", highlights: [] },
	],
	two: [
		{ url: "https://b.example/", title: "B again", highlights: [] },
		{
			url: "https://c.example/",
			title: 'C "quoted" \ud83d',
			highlights: ["y"],
		},
	],
};
const find = (query) =>
	query === "fail"
		? null
		: {
				engine: "exa",
				queries: [query],
				results: PAGES[query] ?? [],
				engineCostUsd: null,
			};

function responseOf(round, stream) {
	if (typeof round === "string") {
		return {
			status: 200,
			headers: { "content-type": "text/event-stream" },
			body: round,
		};
	}
	if ("value" in round) {
		return {
			status: round.status,
			headers: { "content-type": "application/json", ...round.headers },
			body:
				typeof round.value === "string"
					? round.value
					: JSON.stringify(round.value),
		};
	}
	return stream
		? {
				status: 200,
				headers: { "content-type": "text/event-stream" },
				body: streamed(round),
			}
		: {
				status: 200,
				headers: {
					"content-type": "application/json",
					"x-kind": round.choices[0]?.finish_reason ?? "none",
				},
				body: JSON.stringify(round),
			};
}

/** Every answer once, and the function in the bodies as one word: both come again in nearly every case. */
const said = [];
function numberOf(found) {
	const text = JSON.stringify(found);
	const at = said.findIndex((known) => JSON.stringify(known) === text);
	return at === -1 ? said.push(found) - 1 : at;
}
let searchFunction;
function withoutFunction(json) {
	searchFunction ??= JSON.stringify(JSON.parse(json).tools.at(-1));
	return json.replace(searchFunction, "<search>");
}

const cases = [];
async function run(name, talk, stream) {
	const answers = talk.rounds.map((round) => responseOf(round, stream));
	const asked = [];
	const queries = [];
	const written = [];
	const given = talk.body ?? body;
	// As chat.ts takes the search out of the body.
	const { web_search: _flag, web_search_options: _options, ...rest } = given;
	const tools = Array.isArray(rest.tools)
		? rest.tools.filter((tool) => tool?.type !== "web_search")
		: [];
	const choice = rest.tool_choice;
	const response = await runWebSearchLoop({
		body: {
			...rest,
			tools: tools.length > 0 ? tools : undefined,
			tool_choice:
				typeof choice === "object" &&
				choice !== null &&
				choice.type === "web_search"
					? undefined
					: choice,
		},
		pin: { provider: "first", model: "m", region: talk.region },
		stream,
		forced: talk.forced === true,
		canForceFunction: !talk.cannot,
		maxSearches: talk.most,
		engine: "exa",
		price: "0.007",
		requestId: "r",
		dispatch: async (sent, headers) => {
			const round = takeWebSearchLoopRound(headers[WEB_SEARCH_LOOP_HEADER]);
			asked.push({
				body: withoutFunction(JSON.stringify(sent)),
				follows: round.followUp,
				billed: round.billing?.count ?? 0,
			});
			const found = answers[asked.length - 1];
			return new Response(found.body, {
				status: found.status,
				headers: found.headers,
			});
		},
		search: async (query) => {
			queries.push(query);
			return find(query);
		},
		streamResponse: async (pipe) => {
			await pipe(async (data) => {
				written.push(data);
			});
			return new Response("");
		},
	});
	cases.push({
		name: `${name}${stream ? " (stream)" : ""}`,
		given: JSON.stringify(given),
		stream,
		forced: talk.forced === true,
		canForce: !talk.cannot,
		most: talk.most,
		region: talk.region,
		answers: answers.slice(0, asked.length).map(numberOf),
		asked,
		queries: JSON.stringify(queries),
		...(response === null
			? { declined: true }
			: stream && response.status === 200
				? { written: written.map((data) => JSON.stringify(data)) }
				: {
						status: response.status,
						kind: response.headers.get("x-kind") ?? "",
						answer: await response.text(),
					}),
	});
}
for (const [name, talk] of Object.entries(TALKS)) {
	await run(name, talk, false);
	if (!talk.streamless) {
		await run(name, talk, true);
	}
}
for (const [name, rounds] of Object.entries(LIVE)) {
	await run(name, { rounds }, true);
}

writeFileSync(
	join(process.env.TESTDATA, "search-loop.json"),
	`${JSON.stringify({ now, pages: PAGES, searchFunction, answers: said, cases })}\n`,
);
process.stdout.write(`${cases.length} conversations\n`);
process.exit(0);
