// search/*: chats with a web search the provider does itself: how it is asked for, who gets it, what comes back and what it
// costs. Then Anthropic's tool search and page fetches, which go through the same fields.
import { casesWith, HELLO, SYSTEM, WEATHER } from "../lib/cases.mjs";

import {
	fail,
	failInside,
	REASONING,
	speak,
	TEXT,
	TOOL_CALLS,
} from "../lib/formats.mjs";
import { textModels, textRoutes } from "../lib/providers.mjs";

const { chat, both } = casesWith({ env: "all", coldOnly: true });

const SEARCH = { type: "web_search" };
const PAGES = [
	{ url: "https://example.com/weather?q=z%C3%BCrich", title: 'Zürich "now"' },
	{ url: "https://example.org/", title: "Second" },
];
const FOUND = [
	{ query: "weather Zürich", pages: PAGES },
	{ query: "forecast", pages: [{ url: "https://a.example/", title: "A" }] },
];
const searched = speak({ searches: FOUND });

/** Every mapping that searches by itself, over the API it answers in. */
const routes = textRoutes.filter(({ mapping }) => mapping.webSearch === true);
/** The region to name where a provider does not search in all of them. */
function placeOf({ regions = [] }) {
	const [place] = regions.filter(({ webSearch }) => webSearch !== false);
	return place && regions.some(({ webSearch }) => webSearch === false)
		? `:${place.id}`
		: "";
}
/** The first model of each provider that searches, and of each way it is asked. */
const KINDS = new Map();
for (const { provider, model, mapping } of routes) {
	// It searches with or without being asked, and has cases of its own.
	if (provider === "perplexity") {
		continue;
	}
	const kind = [
		provider,
		mapping.supportsResponsesApi ? "responses" : "",
		mapping.webSearchForcedOnly ? "forced" : "",
		mapping.apiFormat ?? "",
	]
		.filter(Boolean)
		.join("-");
	if (!KINDS.has(kind)) {
		KINDS.set(kind, {
			name: `${provider}/${model.id}${placeOf(mapping)}`,
			provider,
			mapping,
		});
	}
}

for (const [kind, { name: model, mapping }] of KINDS) {
	both(
		`search/${kind}/offered`,
		{ model, tools: [SEARCH] },
		{ upstream: searched },
	);
	both(
		`search/${kind}/demanded`,
		{ model, tools: [SEARCH], tool_choice: SEARCH },
		{ upstream: searched },
	);
	both(`search/${kind}/unused`, { model, web_search: true });
	if (mapping.tools) {
		both(
			`search/${kind}/with-functions`,
			{ model, tools: [WEATHER, SEARCH], tool_choice: "auto" },
			{ upstream: speak({ searches: FOUND, tools: TOOL_CALLS.slice(0, 1) }) },
		);
	}
	chat(
		`search/${kind}/fails`,
		{ model, web_search: true },
		{ upstream: fail(500), poisons: true },
	);
	chat(
		`search/${kind}/leaves`,
		{ model, web_search: true, stream: true },
		{
			upstream: speak({ searches: FOUND }, { gapMs: 250, size: 600 }),
			hangUpAfter: { events: 4 },
		},
	);
}

// How it is asked for --------------------------------------------------------------------------

const place = { city: "Zürich", country: "CH", timezone: "Europe/Zurich" };
const ASKED = {
	flag: { web_search: true },
	"flag-and-tool": { web_search: true, tools: [SEARCH] },
	options: {
		web_search_options: {
			search_context_size: "low",
			user_location: { type: "approximate", approximate: place },
		},
	},
	"empty-options": { web_search_options: {} },
	"tool-and-options": {
		tools: [{ ...SEARCH, search_context_size: "high", max_uses: 3 }],
		web_search_options: { search_context_size: "low" },
	},
	allowed: { tools: [{ ...SEARCH, allowed_domains: ["example.com"] }] },
	blocked: {
		tools: [{ ...SEARCH, blocked_domains: ["example.com"], max_uses: 2 }],
	},
	twice: { tools: [SEARCH, { ...SEARCH, max_uses: 7 }] },
	stored: { tools: [{ ...SEARCH, external_web_access: false }] },
	"stored-and-function": {
		tools: [{ ...SEARCH, external_web_access: false }, WEATHER],
		tool_choice: SEARCH,
	},
	none: { tools: [SEARCH], tool_choice: "none" },
	required: { tools: [SEARCH], tool_choice: "required" },
	"flag-and-choice": { web_search: true, tool_choice: "auto" },
	"flag-demanded": { web_search: true, tool_choice: SEARCH },
	"choice-alone": { tool_choice: SEARCH },
	json: { tools: [SEARCH], response_format: { type: "json_object" } },
};
const APIS = Object.fromEntries(
	["anthropic", "google-ai-studio", "zai"].map((provider) => [
		provider,
		[...KINDS.values()].find((kind) => kind.provider === provider).name,
	]),
);
const answersOver = (provider) =>
	[...KINDS].find(
		([kind, found]) =>
			found.provider === provider && kind.includes("responses"),
	);
APIS.responses = answersOver("openai")[1].name;
for (const [api, model] of Object.entries(APIS)) {
	for (const [name, body] of Object.entries(ASKED)) {
		chat(
			`search/asked/${api}/${name}`,
			{ model, ...body },
			{ upstream: searched },
		);
	}
}
for (const [name, tools] of Object.entries({
	first: [{ ...SEARCH, allowed_domains: ["a"], blocked_domains: ["b"] }],
	second: [
		SEARCH,
		{ ...SEARCH, allowed_domains: ["a"], blocked_domains: ["b"] },
	],
})) {
	both(
		`search/asked/both-domains-${name}`,
		{ model: APIS.anthropic, tools },
		{ expect: 400 },
	);
}

// What comes back ------------------------------------------------------------------------------

const ANSWERS = {
	refused: speak({ searches: [{ query: "q", refused: "max_uses_exceeded" }] }),
	"nothing-found": speak({ searches: [{ query: "q", pages: [] }] }),
	thoughts: speak({ searches: FOUND, reasoning: REASONING }),
	"no-usage": speak({ searches: FOUND, usage: null }),
	"no-text": speak({ searches: FOUND, text: [] }),
	"cut-by-length": speak({ searches: FOUND, finish: "length" }),
	"in-small-pieces": speak({ searches: FOUND }, { size: 7 }),
	"cut-off": speak({ searches: FOUND }, { cutAfter: 900 }),
	"breaks-in-the-middle": speak(
		{ searches: FOUND, text: TEXT },
		{ breakWith: { after: 6, status: 529, message: "Overloaded" } },
	),
	"fails-inside": failInside(500),
};
for (const [api, model] of Object.entries(APIS)) {
	for (const [name, upstream] of Object.entries(ANSWERS)) {
		both(
			`search/answers/${api}/${name}`,
			{ model, web_search: true },
			{ upstream, poisons: name === "fails-inside" },
		);
	}
}

// Who gets it ----------------------------------------------------------------------------------

const searches = ({ webSearch }) => webSearch === true;
const elects = ({ webSearch, webSearchForcedOnly }) =>
	webSearch === true && !webSearchForcedOnly;
const plain = ({ stability }) => !stability;
/** A model of several providers that all search, to see where a failure goes. */
const EVERYWHERE = textModels.find(
	(model) =>
		plain(model) &&
		new Set(model.providers.map(({ providerId }) => providerId)).size > 2 &&
		model.providers.every(elects),
);
if (EVERYWHERE) {
	const model = EVERYWHERE.id;
	both(
		"search/routing/all",
		{ model, web_search: true },
		{ upstream: searched },
	);
	for (const status of [400, 401, 429, 500]) {
		both(
			`search/routing/all-${status}`,
			{ model, web_search: true },
			{ upstream: [fail(status), searched], poisons: true },
		);
	}
	chat(
		"search/routing/session",
		{ model, web_search: true },
		{
			upstream: searched,
			headers: { "x-session-id": "searches" },
			warmUp: 1,
		},
	);
}
/** Its only provider searches when told to and not before, so an offer is dropped. */
const ON_DEMAND = routes.find(({ mapping }) => mapping.webSearchForcedOnly);
if (ON_DEMAND) {
	const model = `${ON_DEMAND.provider}/${ON_DEMAND.model.id}`;
	both("search/dropped/tool", { model, tools: [SEARCH] });
	both("search/dropped/auto", { model, tools: [SEARCH], tool_choice: "auto" });
	both("search/dropped/required", {
		model,
		tools: [SEARCH],
		tool_choice: "required",
	});
	both("search/dropped/function", { model, tools: [SEARCH, WEATHER] });
}
both(
	"search/routing/auto",
	{ model: "auto", tools: [SEARCH], tool_choice: SEARCH },
	{ upstream: searched },
);

// Who pays for it ------------------------------------------------------------------------------

const PAID = APIS.anthropic;
for (const tenant of ["noretention", "byok_several", "hybrid_several"]) {
	both(
		`search/tenant/${tenant}`,
		{ model: PAID, web_search: true },
		{ tenant, upstream: searched },
	);
}

// Anthropic's other tools ----------------------------------------------------------------------

const FINDER = {
	type: "tool_search",
	tool_search_type: "tool_search_tool_regex_20251119",
};
const FETCHER = {
	type: "web_fetch",
	web_fetch_type: "web_fetch_20250910",
	max_uses: 2,
	allowed_domains: ["example.com"],
	citations: { enabled: true },
};
const found = speak({
	finds: ["get_weather"],
	tools: TOOL_CALLS.slice(0, 1),
});
const REPLAYED = [
	SYSTEM,
	HELLO,
	{ role: "assistant", content: "Hello." },
	{ role: "user", content: "And the weather?" },
];
for (const [api, model] of Object.entries(APIS)) {
	both(
		`search/tools/${api}/tool-search`,
		{ model, tools: [FINDER, { ...WEATHER, defer_loading: true }] },
		{ upstream: api === "anthropic" ? found : speak() },
	);
	both(
		`search/tools/${api}/web-fetch`,
		{ model, tools: [FETCHER, WEATHER], messages: REPLAYED },
		{ upstream: speak() },
	);
	both(
		`search/tools/${api}/all`,
		{ model, tools: [FETCHER, FINDER, SEARCH, WEATHER] },
		{ upstream: api === "anthropic" ? found : speak() },
	);
}
for (const [name, body] of Object.entries({
	auto: { tool_choice: "auto" },
	required: { tool_choice: "required" },
	function: {
		tool_choice: { type: "function", function: { name: "get_weather" } },
	},
	"empty-tools": { tools: [], tool_choice: "none" },
})) {
	for (const [api, model] of Object.entries(APIS)) {
		chat(`search/choice-without-tools/${api}/${name}`, { model, ...body });
	}
}
chat("search/routing/auto-choice", { model: "auto", tool_choice: "required" });
const lacksTools = textModels.find(
	(model) => plain(model) && !model.providers.some(({ tools }) => tools),
);
if (lacksTools) {
	chat(
		"search/refused/no-tools",
		{ model: lacksTools.id, tools: [SEARCH, WEATHER] },
		{ expect: 400 },
	);
	chat(
		"search/refused/choice",
		{ model: lacksTools.id, tool_choice: "auto" },
		{ expect: 400 },
	);
}
const onlySome = textModels.find(
	(model) =>
		plain(model) &&
		model.providers.some(elects) &&
		model.providers.some((mapping) => !searches(mapping)),
);
if (onlySome) {
	both(
		"search/routing/some",
		{ model: onlySome.id, web_search: true },
		{ upstream: [fail(500), searched], poisons: true },
	);
}
