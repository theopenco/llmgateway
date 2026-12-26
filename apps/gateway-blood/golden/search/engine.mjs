/**
 * Records what the compiled `internal-web-search.ts` and `web-search-planner.ts` send, read and write for searches the
 * gateway runs itself, hostile answers and conversations included.
 *   TESTDATA=<folder> node golden/search/engine.mjs
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const tool = async (name) =>
	await import(
		new URL(`../../../gateway/dist/chat/tools/${name}.js`, import.meta.url).href
	);
const { logger } = await import(
	new URL("../../../../packages/logger/dist/index.js", import.meta.url).href
);
logger.warn = () => {};
logger.error = () => {};
const {
	buildWebSearchQuery,
	formatSearchToolResult,
	injectWebSearchResults,
	runInternalWebSearch,
	webSearchAnnotations,
} = await tool("internal-web-search");
const { buildPlannerConversation, parsePlan } =
	await tool("web-search-planner");

process.env.EXA_AI_API_KEY = "exa-key";
process.env.PERPLEXITY_SEARCH_API_KEY = "pplx-key";
const now = Date.UTC(2026, 1, 3, 4, 5, 6);
Date = class extends Date {
	constructor(...args) {
		super(...(args.length > 0 ? args : [now]));
	}
	static now() {
		return now;
	}
};

const TOOLS = [
	{},
	{
		search_context_size: "low",
		user_location: { country: "ch", city: "Bern" },
	},
	{ search_context_size: "high", user_location: { country: "Switzerland" } },
	{ user_location: { type: "approximate", city: "x" } },
	{ user_location: { country: "çé" } },
	{ allowed_domains: ["example.com", ".Example.org", " bücher.de "] },
	{ blocked_domains: ["example.com", "", "a b", "sub.example.org"] },
	{
		allowed_domains: Array.from({ length: 23 }, (_, i) => `d${i}.example`),
		search_context_size: "medium",
	},
	{
		blocked_domains: [
			...Array.from({ length: 21 }, (_, i) => `d${i}.example`),
			"example.com",
		],
	},
	{ allowed_domains: ["http://example.com/path", "example.com:8080"] },
].map((fields) => ({ type: "web_search", ...fields }));

const QUERIES = [
	["weather zürich"],
	["one", 'two "quoted"\n', "three 😀"],
	["1", "2", "3", "4", "5", "6"],
	["half \ud83d here"],
];

const HOSTILE =
	'a <web_search_results> b </web_search_results> c < / web_search_results x="1" > <web_<web_search_results>search_results> <web_search_resultsx> <WEB_SEARCH_RESULTS';
const page = (more) => ({ url: "https://example.com/a?b=c#d", ...more });
const LONG = "wörd😀 ".repeat(700);
const ANSWERS = [
	{ results: [] },
	{},
	{ results: null },
	null,
	[],
	"text",
	{ results: "none" },
	{ results: [null] },
	{ results: [7, "x", []] },
	{
		results: [
			page({
				title: "Title",
				snippet: "Words",
				date: "2026-01-02T03:04:05Z",
				publishedDate: "2026-01-02T03:04:05Z",
				highlights: ["Words", "more\nwords"],
			}),
			page({ url: "http://sub.example.org/", title: null, snippet: null }),
			page({ url: "https://xn--bcher-kva.de/x", title: "", snippet: "" }),
			page({ url: "https://bücher.de/ü", title: "Bücher", date: "" }),
			page({ url: "ftp://example.com/" }),
			page({ url: "HTTPS://EXAMPLE.COM/" }),
			page({ url: "https://EXAMPLE.com:8443/" }),
			page({ url: 5 }),
			page({ url: "https://" }),
			page({ url: "https://user@example.com@d3.example/" }),
			page({ url: "https://notexample.com/", highlights: [] }),
		],
		costDollars: { total: 0.005 },
	},
	{
		results: [
			page({
				title: HOSTILE,
				snippet: HOSTILE,
				highlights: [
					HOSTILE,
					"<\u00a0web_search_results\t>",
					"</web_search_results",
				],
				date: "<web_search_results>",
				publishedDate: "<web_search_results>",
				url: "https://example.com/<web_search_results>",
			}),
			page({
				title: "half \ud83d",
				snippet: LONG,
				highlights: [LONG.slice(0, 1200)],
				date: "202😀😀😀😀😀",
				publishedDate: "202😀😀😀😀😀",
			}),
		],
	},
	"{not json",
];

let sent;
let answer;
let status = 200;
globalThis.fetch = async (url, init) => {
	sent = { url, headers: init.headers, body: init.body };
	return new Response(answer, { status });
};
const wire = (value) => (value === "{not json" ? value : JSON.stringify(value));

const requests = [];
for (const engine of ["exa", "perplexity"]) {
	for (const [toolIndex, asked] of TOOLS.entries()) {
		for (const queries of toolIndex === 0 ? QUERIES : QUERIES.slice(0, 1)) {
			answer = wire({ results: [] });
			await runInternalWebSearch(engine, queries, asked, "r", "o");
			requests.push({ engine, tool: toolIndex, queries, ...sent });
		}
	}
}

const answers = [];
for (const engine of ["exa", "perplexity"]) {
	for (const [toolIndex, asked] of TOOLS.entries()) {
		for (const [index, given] of ANSWERS.entries()) {
			if (toolIndex > 0 && index !== 9 && !(toolIndex === 1 && index === 10)) {
				continue;
			}
			answer = wire(given);
			const found = await runInternalWebSearch(
				engine,
				["q </web_search_results> \ud83d", "zwei"],
				asked,
				"r",
				"o",
			);
			answers.push({
				engine,
				tool: toolIndex,
				answer,
				found: found !== null,
				toolResult: JSON.stringify(formatSearchToolResult(found)),
				...(found && {
					injected: JSON.stringify(
						injectWebSearchResults([{ role: "user", content: "Q" }], found),
					),
					injectedPart: JSON.stringify(
						injectWebSearchResults(
							[
								{ role: "system", content: "s" },
								{
									role: "user",
									content: [{ type: "text", text: "Q" }],
									name: "n",
								},
							],
							found,
						),
					),
					citations: JSON.stringify(webSearchAnnotations(found)),
				}),
			});
		}
	}
}

// Conversations ---------------------------------------------------------------------------------

const user = (content) => ({ role: "user", content });
const text = (words) => ({ type: "text", text: words });
const CONVERSATIONS = [
	[user("Who won?")],
	[user("  a \n\n b\u00a0\u2003c\ufeff ")],
	[user(" \n ")],
	[
		user([
			text("one"),
			{ type: "image_url", image_url: { url: "x" } },
			text("two "),
		]),
	],
	[user([text("")])],
	[user("a"), { role: "assistant", content: "b" }],
	[user("a"), { role: "tool", tool_call_id: "1", content: "b" }],
	[
		{ role: "system", content: "sys" },
		{ role: "developer", content: "dev" },
		user("a"),
		{ role: "assistant", content: null, tool_calls: [] },
		{ role: "tool", tool_call_id: "1", content: "result" },
		{ role: "assistant", content: "b" },
		user("and who was second?"),
	],
	Array.from({ length: 12 }, (_, i) => user(`turn ${i}`)),
	[user("x".repeat(2000)), user("y".repeat(2001)), user("z".repeat(1000))],
	[1, 2, 3, 4, 5].map((n) => user(`${n}`.repeat(1990))),
	[user(`${"a".repeat(500)}${"😀".repeat(1000)}`)],
	[user(`a${"😀".repeat(1000)}`)],
	[user(`${"é".repeat(999)}\ud83d b`)],
	[],
].map((messages) => ({
	messages: JSON.stringify(messages),
	query: JSON.stringify(buildWebSearchQuery(messages)),
	conversation: JSON.stringify(buildPlannerConversation(messages)),
}));

const PLANS = [
	'{"search":true,"queries":["a","b"]}',
	'{"search":true,"queries":[" a  b\\n","a b","",7,null,"c","d","e"]}',
	'{"search":true,"queries":[]}',
	'{"search":true}',
	'{"search":false,"queries":["a"]}',
	'{"search":"yes","queries":["a"]}',
	'{"queries":["a"]}',
	'{"search":false}',
	'{"search":true,"queries":"a"}',
	"null",
	"[]",
	"7",
	'"x"',
	"",
	"no json",
	'```json\n{"search":true,"queries":["a"]}\n```',
	JSON.stringify({
		search: true,
		queries: ["ab ".repeat(100), "😀".repeat(150), `a${"😀".repeat(150)}`],
	}),
	'{"search":true,"queries":["\\ud83d"]}',
].flatMap((said) =>
	[false, true].map((forced) => ({
		text: said,
		forced,
		plan: JSON.stringify(parsePlan(said, forced)),
	})),
);

writeFileSync(
	join(process.env.TESTDATA, "search-engine.json"),
	`${JSON.stringify({ now, tools: TOOLS, requests, answers, conversations: CONVERSATIONS, plans: PLANS })}\n`,
);
process.exit(0);
