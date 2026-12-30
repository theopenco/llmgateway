/**
 * How a mapping is asked to search the web, and what its answers count for. Both are found by calling the compiled
 * TypeScript: `prepareRequestBody` with a search in it, `parseProviderResponse` with an answer that says nothing of one.
 */
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

import { FOR_SEARCHES } from "./anthropic.mjs";
import { resolved } from "./uncovered.mjs";

const importPackage = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);
const {
	getProviderApiTransport,
	getRequestApiFormat,
	mappingSupportsToolChoice,
	prepareRequestBody,
} = await importPackage("actions/dist/index.js");
const { parseProviderResponse } = await import(
	new URL(
		"../../../gateway/dist/chat/tools/parse-provider-response.js",
		import.meta.url,
	).href
);

const {
	DEFAULT_GATEWAY_WEB_SEARCH_ENGINE,
	GATEWAY_WEB_SEARCH_ENGINES,
	getWebSearchEngineDataPolicy,
} = await importPackage("models/dist/index.js");

const plannerUrl = new URL(
	"../../../gateway/dist/chat/tools/web-search-planner.js",
	import.meta.url,
);
const { WEB_SEARCH_PLANNER_PROVIDER } = await import(plannerUrl.href);
// It is no export of the planner's.
const [, plannerModel] = /WEB_SEARCH_PLANNER_MODEL = "([^"]+)"/.exec(
	readFileSync(plannerUrl, "utf8"),
);

/** Who searches for models that cannot, and who writes the queries (`src/web_search.blood`). */
export const engines = {
	usual: DEFAULT_GATEWAY_WEB_SEARCH_ENGINE,
	plannerProvider: WEB_SEARCH_PLANNER_PROVIDER,
	plannerModel,
	engines: Object.entries(GATEWAY_WEB_SEARCH_ENGINES).map(([id, engine]) => {
		const { dataPolicy, headquarters } = getWebSearchEngineDataPolicy(id);
		return {
			id,
			name: engine.name,
			price: engine.price,
			...("providerId" in engine.processor
				? { provider: engine.processor.providerId }
				: { rules: { headquarters, data: dataPolicy } }),
		};
	}),
};

/** Whether a mapping can be told to call one function, as a search somebody demands is asked for. */
export const canForce = (mapping) =>
	mappingSupportsToolChoice(mapping, {
		type: "function",
		function: { name: "web_search" },
	});

/** The API a search goes to. */
export const transportOf = (mapping, searches = true) =>
	getProviderApiTransport(
		mapping.providerId,
		getRequestApiFormat(mapping, searches),
	);

/**
 * The body TypeScript sends for a validated chat request once `chat.ts` has taken the search out of its tools.
 * `overResponses` says whether the URL is that of the Responses API.
 */
export async function bodyOf(
	model,
	mapping,
	request,
	search,
	overResponses = false,
) {
	const copy = structuredClone(request);
	return await prepareRequestBody(
		transportOf(mapping, !!search && search.external_web_access !== false),
		model.id,
		mapping.region ?? null,
		mapping.externalId,
		copy.messages,
		copy.stream === true,
		copy.temperature,
		copy.max_tokens,
		copy.top_p,
		copy.frequency_penalty,
		copy.presence_penalty,
		copy.response_format,
		copy.tools,
		copy.tool_choice,
		copy.reasoning_effort,
		mapping.reasoning === true, // supportsReasoning
		true, // isProd
		20, // maxImageSizeMB
		null, // userPlan
		undefined, // sensitive_word_check
		undefined, // image_config
		copy.effort,
		false, // imageGenerations
		search,
		copy.reasoning?.max_tokens,
		overResponses,
		undefined, // prompt_cache_key
		undefined, // prompt_cache_retention
		"auto", // providerCacheControlMode
		undefined, // n
		undefined, // service_tier
		undefined, // verbosity
		undefined, // prompt_cache_options
		undefined, // session_id
		undefined, // reasoning_context
		undefined, // safety_identifier
		resolved(mapping),
		undefined, // reasoning_mode
		"5m", // providerCacheAutoTtl
		copy.parallel_tool_calls,
		mapping.webSearchFormat,
		false, // forwardCacheControl
		false, // keepUnsetToolStrict
		copy.stop,
		copy.seed,
	);
}

const PLACE = {
	city: "c",
	region: "r",
	country: "DE",
	timezone: "Europe/Berlin",
};
const ASKED = {
	type: "web_search",
	user_location: PLACE,
	search_context_size: "low",
	forced: false,
};

/** The keys of the bodies that are new or changed when a search is asked for. */
function added(before, after) {
	return Object.fromEntries(
		Object.entries(after).filter(
			([key, value]) => !isDeepStrictEqual(value, before[key]),
		),
	);
}

const membersOf = (object) => `,${JSON.stringify(object).slice(1, -1)}`;

function chatForm(offered, forced) {
	const { tools, web_search_options: options } = offered;
	if (options) {
		const [first] = Object.keys(options);
		return first === "search_context_size"
			? { form: "declared_options" }
			: { form: "options" };
	}
	if (tools) {
		const [item] = tools;
		if (item.type !== "web_search") {
			return undefined;
		}
		if (item.search_context_size === undefined) {
			return { form: "item", json: JSON.stringify(item) };
		}
		return Object.keys(item)[1] === "search_context_size"
			? { form: "declared_tool" }
			: { form: "tool" };
	}
	if (Object.keys(offered).length === 0) {
		// Some providers are never told.
		return Object.keys(forced).length > 0
			? { form: "members", json: membersOf(forced) }
			: { form: "" };
	}
	return undefined;
}

/** What a whole answer without a trace of a search counts for, when one was offered and when it was demanded. */
function assumes(model, mapping, transport) {
	// Perplexity's Agent API always counts its searches.
	if (mapping.webSearchFormat || mapping.usesPerplexityAgentApi) {
		return "never";
	}
	const count = (forced) =>
		parseProviderResponse(
			transport,
			model.id,
			{
				id: "1",
				choices: [{ message: { content: "a" }, finish_reason: "stop" }],
				content: [{ type: "text", text: "a" }],
				candidates: [{ content: { parts: [{ text: "a" }] } }],
				usage: {},
			},
			[],
			true,
			false,
			true,
			forced,
			{ cacheThoughtSignatures: false },
		).webSearchCount ?? 0;
	if (count(false) > 0) {
		return "offered";
	}
	return count(true) > 0 ? "demanded" : "never";
}

/** How a provider searches that has to be told nothing and never says that it did. */
export const BY_ITSELF = {
	native: true,
	forcedOnly: false,
	form: "",
	json: "",
	listsSources: false,
	takesCached: false,
	assumes: "never",
	streamAssumes: "never",
	reportsAll: false,
};

/** `undefined` for a mapping that cannot search by itself, `null` when it is asked in a way nobody here knows. */
export async function describe(model, mapping, wire) {
	if (mapping.webSearch !== true) {
		return undefined;
	}
	const overResponses = wire === "responses";
	const request = { messages: [{ role: "user", content: "u" }] };
	const [plain, offered, forced, cached] = await Promise.all(
		[
			undefined,
			ASKED,
			{ ...ASKED, forced: true },
			{ ...ASKED, external_web_access: false },
		].map((search) => bodyOf(model, mapping, request, search, overResponses)),
	);
	const own = added(plain, offered);
	const found = {
		...BY_ITSELF,
		forcedOnly: mapping.webSearchForcedOnly === true,
		// Such a search never takes the other API of those that have one for searches.
		takesCached: !mapping[FOR_SEARCHES] && !isDeepStrictEqual(cached, plain),
		assumes: assumes(model, mapping, transportOf(mapping)),
		// chat.ts names these two in the middle of its stream loop.
		streamAssumes: mapping.webSearchFormat
			? "never"
			: mapping.providerId === "zai"
				? "offered"
				: mapping.providerId === "alibaba"
					? "demanded"
					: "never",
		reportsAll: mapping.providerId === "deepseek",
	};
	const choice = added(offered, forced).tool_choice;
	if (wire === "responses") {
		found.listsSources =
			offered.include?.includes("web_search_call.action.sources") === true;
		found.choice = JSON.stringify(choice);
	} else if (wire === "openai" && !mapping.webSearchApiFormat) {
		const shape = chatForm(own, added(plain, forced));
		if (!shape) {
			return null;
		}
		Object.assign(found, shape);
		found.choice = choice && JSON.stringify(choice);
	}
	return found;
}
