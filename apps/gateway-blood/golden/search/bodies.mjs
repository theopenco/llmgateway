/**
 * Records the bodies the compiled `prepareRequestBody` builds for chats with a web search, tool search and page
 * fetches, for one mapping of each kind that searches by itself.
 *   TESTDATA=<folder> CATALOGUE=<catalogue.json> node golden/search/bodies.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { bodyOf } from "../../scripts/export/search.mjs";
import { bare } from "../bare.mjs";

const { models, expandAllProviderRegions } = await import(
	new URL("../../../../packages/models/dist/index.js", import.meta.url).href
);
const { completionsRequestSchema } = await import(
	new URL("../../../gateway/dist/chat/schemas/completions.js", import.meta.url)
		.href
);

const { logger } = await import(
	new URL("../../../../packages/logger/dist/index.js", import.meta.url).href
);
logger.warn = () => {};

const catalogue = JSON.parse(readFileSync(process.env.CATALOGUE, "utf8"));
const place = {
	city: "Köln",
	region: 'N"RW',
	country: "de",
	timezone: "Europe/Berlin",
};
const tool = { type: "web_search" };
const f = (name, more = {}) => ({
	type: "function",
	function: {
		name,
		description: "d",
		parameters: {
			type: "object",
			properties: { a: { type: "string", default: "x" } },
		},
	},
	...more,
});
const finder = {
	type: "tool_search",
	tool_search_type: "tool_search_tool_regex_20251119",
};
const fetcher = {
	type: "web_fetch",
	web_fetch_type: "web_fetch_20250910",
	max_uses: 2,
	allowed_domains: ["a.b"],
	citations: { enabled: true },
	max_content_tokens: 9,
};
const forced = { type: "web_search" };

/** Requests as callers send them, without model and messages. */
const REQUESTS = [
	{ web_search: true },
	{ web_search: true, stream: true, max_tokens: 100, temperature: 0.5 },
	{ web_search: true, tools: [] },
	{ web_search_options: {} },
	{
		web_search_options: {
			search_context_size: "low",
			user_location: { type: "approximate", approximate: place },
		},
	},
	{ web_search_options: { user_location: null }, web_search: true },
	{ web_search_options: { user_location: { approximate: {} } } },
	{
		tools: [{ ...tool, search_context_size: "high", max_uses: 3 }],
		web_search_options: {
			search_context_size: "low",
			user_location: { approximate: { city: "x" } },
		},
	},
	{
		tools: [
			{ ...tool, user_location: place, allowed_domains: ["a.de", "b.de"] },
		],
	},
	{
		tools: [
			{ ...tool, blocked_domains: ['c".de'], max_uses: 0, allowed_domains: [] },
		],
	},
	{ tools: [f("one"), tool, f("two")], stream: true },
	{
		tools: [tool, f("one")],
		tool_choice: "required",
		parallel_tool_calls: false,
	},
	{ tools: [tool, f("one")], tool_choice: "none" },
	{
		tools: [tool, f("one")],
		tool_choice: { type: "function", function: { name: "one" } },
		reasoning_effort: "low",
	},
	{ tools: [tool, f("one")], tool_choice: forced },
	{ tools: [tool, f("one")], tool_choice: forced, parallel_tool_calls: false },
	{ tools: [tool], tool_choice: forced },
	{
		tools: [tool],
		tool_choice: forced,
		reasoning_effort: "high",
		stream: true,
	},
	{ tools: [tool], tool_choice: "auto", parallel_tool_calls: false },
	{ tools: [tool], tool_choice: "required", parallel_tool_calls: true },
	{ tools: [tool], tool_choice: "none" },
	{ tools: [tool], response_format: { type: "json_object" } },
	{ tools: [tool, { ...tool, max_uses: 7 }] },
	{ tools: [{ ...tool, external_web_access: false }] },
	{ tools: [{ ...tool, external_web_access: true }] },
	{
		tools: [{ ...tool, external_web_access: false }, f("one")],
		tool_choice: forced,
	},
	{ tools: [finder, f("one", { defer_loading: true })] },
	{ tools: [f("one"), fetcher, { ...finder, name: "n" }, tool] },
	{ tools: [{ ...fetcher, web_fetch_type: "web_fetch_20260209", name: "x" }] },
	{ tools: [f("one", { cache_control: { type: "ephemeral" } }), finder] },
	// What is left of an offer nobody takes up, and choices among no tools.
	{ tools: [] },
	{ tools: [], tool_choice: "auto", parallel_tool_calls: false },
	{ tools: [], tool_choice: "required" },
	{ tool_choice: "auto" },
	{ tool_choice: "required" },
	{ tool_choice: { type: "function", function: { name: "one" } } },
	{ tool_choice: forced },
	// A loop of tools, for providers that want thinking in every turn of it.
	{
		tools: [tool, f("one")],
		messages: [
			{ role: "user", content: "u" },
			{
				role: "assistant",
				content: null,
				reasoning_content: " Hm\n",
				tool_calls: [
					{
						id: "1",
						type: "function",
						function: { name: "one", arguments: "{}" },
					},
				],
			},
			{ role: "tool", tool_call_id: "1", content: "r" },
			{ role: "assistant", content: "a" },
			{ role: "user", content: "v" },
		],
	},
	// Tools added on the way leave the search, and what is Anthropic's own, alone in the list.
	...[
		{ tools: [tool, f("one"), f("two")] },
		{ tools: [tool, f("one")], tool_choice: forced },
		{ tools: [tool, f("one")], parallel_tool_calls: false },
		{ tools: [f("one"), fetcher, tool, finder] },
	].map((asked) => ({
		...asked,
		messages: [
			{ role: "user", content: "u", loads_tools: ["one"] },
			{ role: "assistant", content: "a" },
			{ role: "user", content: "v" },
		],
	})),
];

/** What `chat.ts` does between the schema and the routing (its lines 2669 to 2859). */
function takeOut(request) {
	const { web_search, web_search_options: options } = request;
	let { tools } = request;
	if (web_search && !tools?.some(({ type }) => type === "web_search")) {
		tools ??= [];
		tools.push({ type: "web_search" });
	}
	if (options) {
		const location = options.user_location?.approximate;
		const fromOptions = {
			...(options.search_context_size && {
				search_context_size: options.search_context_size,
			}),
			...(location && { user_location: location }),
		};
		tools ??= [];
		const index = tools.findIndex(({ type }) => type === "web_search");
		if (index === -1) {
			tools.push({ type: "web_search", ...fromOptions });
		} else {
			tools[index] = { ...fromOptions, ...tools[index] };
		}
	}
	const at = tools?.findIndex(({ type }) => type === "web_search") ?? -1;
	if (at === -1) {
		return { ...request, tools };
	}
	const [found] = tools.splice(at, 1);
	const search = {
		type: "web_search",
		user_location: found.user_location,
		search_context_size: found.search_context_size,
		max_uses: found.max_uses,
		allowed_domains: found.allowed_domains,
		blocked_domains: found.blocked_domains,
		forced: request.tool_choice?.type === "web_search",
	};
	if (found.external_web_access === false) {
		search.external_web_access = false;
		tools = tools.length === 0 ? undefined : tools;
	}
	return { ...request, tools, search };
}

/** A mapping that searches over another API is two: `only` says which requests each is for. */
function waysOf(mapping) {
	return mapping.searching
		? [
				[{ ...mapping, only: "plain" }, mapping],
				[{ ...mapping.searching, only: "searching" }, mapping],
			]
		: [[mapping, mapping]];
}

const kinds = new Map();
for (const model of catalogue.models) {
	for (const [mapping, origin] of model.providers.flatMap(waysOf)) {
		// What draws has a body of its own, see golden/image.
		if (!mapping.native || mapping.wire === "image") {
			continue;
		}
		const { adaptive, asksForEncryptedReasoning, choices, toolChoices } =
			mapping.wireTraits ?? {};
		const kind = mapping.search
			? JSON.stringify([
					mapping.providerId,
					[mapping.search, mapping.tools, adaptive, mapping.only],
					[asksForEncryptedReasoning, choices, toolChoices],
				])
			: mapping.wire;
		if (!kinds.has(kind)) {
			kinds.set(kind, { model, mapping, origin });
		}
	}
}

const chosen = [...kinds.values()];
const cases = [];
for (const { model, mapping } of chosen) {
	const source = models.find(({ id }) => id === model.id);
	const own = expandAllProviderRegions(source.providers).find(
		(found) =>
			found.providerId === mapping.providerId &&
			found.region === mapping.region &&
			found.externalId === mapping.externalId,
	);
	const bodies = [];
	for (const [index, asked] of REQUESTS.entries()) {
		const request = {
			model: model.id,
			messages: [{ role: "user", content: "u" }],
			...asked,
		};
		const { search, ...validated } = takeOut(
			completionsRequestSchema.parse(structuredClone(request)),
		);
		const searches = !!search && search.external_web_access !== false;
		if (
			(searches && !mapping.search) ||
			(mapping.only && searches !== (mapping.only === "searching"))
		) {
			continue;
		}
		if (asked.reasoning_effort && !mapping.reasoning) {
			continue;
		}
		// What chat.ts strips before the body is built.
		for (const name of mapping.droppedParameters) {
			validated[name] = undefined;
		}
		if (validated.temperature > mapping.maxTemperature) {
			validated.temperature = mapping.maxTemperature;
		}
		if (mapping.wire === "responses" && validated.stream === undefined) {
			validated.stream = false;
		}
		try {
			const body = await bodyOf(
				source,
				own,
				validated,
				search,
				mapping.wire === "responses",
			);
			bodies.push([index, JSON.stringify(body)]);
		} catch {
			// Refused before anything is sent, which is not what this is about.
		}
	}
	if (bodies.length > 0) {
		cases.push({
			label: `${mapping.providerId}/${model.id}`,
			region: mapping.region,
			searching: mapping.only === "searching" || undefined,
			bodies,
		});
	}
}
// One test route may stand for several models; only those chosen are kept.
const names = new Set(chosen.map(({ model }) => model.id));
const kept = {
	...bare(catalogue),
	models: catalogue.models
		.filter(({ id }) => names.has(id))
		.map((model) => ({
			...model,
			providers: model.providers.filter((mapping) =>
				chosen.some((found) => found.origin === mapping),
			),
		})),
};
writeFileSync(
	join(process.env.TESTDATA, "search-catalogue.json"),
	JSON.stringify(kept),
);
writeFileSync(
	join(process.env.TESTDATA, "search-bodies.json"),
	JSON.stringify({ requests: REQUESTS, cases }),
);
process.stdout.write(`${cases.length} mappings\n`);
process.exit(0);
