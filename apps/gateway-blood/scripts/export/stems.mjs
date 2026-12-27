/**
 * What `src/wording.blood` makes a deployment of that only a carrier's listing knows: for every provider and API one of a
 * model nobody knows, with nothing said about it. What the columns of a listing change of that is written there.
 */
import { isDeepStrictEqual } from "node:util";

import * as answers from "./answers.mjs";
import { FOR_SEARCHES } from "./anthropic.mjs";
import * as endpoints from "./endpoints.mjs";
import * as google from "./google.mjs";
import * as images from "./images.mjs";
import * as openai from "./openai.mjs";
import * as responses from "./responses.mjs";
import * as search from "./search.mjs";

/** Stands for any carrier the catalogue does not know, see `gateway.wording.STRANGER`. No provider can have such a name. */
const STRANGER = "?";

const { REASONING_EFFORTS, usesEncryptedReasoning } = await import(
	new URL("../../../../packages/models/dist/index.js", import.meta.url).href
);
const { pickAutoReasoningEffort } = await import(
	new URL(
		"../../../gateway/dist/chat/tools/pick-auto-reasoning-effort.js",
		import.meta.url,
	).href
);

const UNKNOWN = "the-probed-format";
/** What `api_format` of a listing can say, the provider's own API first. The last one stands for any word nobody knows. */
const APIS = [
	undefined,
	"openai-chat-completions",
	"openai-responses",
	"google-vertex",
	"anthropic-messages",
	UNKNOWN,
];

/** Whose own API is chat completions unless the catalogue says `supportsResponsesApi` (`resolveProviderEndpoint`). */
const RESPONDING = ["openai", "azure", "meta", "meta-contributor", "sakana"];

/** The beginnings of names `prepareRequestBody` looks for. A new one shows as a name with a shape of its own below. */
const PREFIXES = [
	...["gpt-5", "deepseek-v4", "beam-", "kimi-k3"],
	...Array.from({ length: 10 }, (_, digit) => `o${digit}`),
];

/** Of the model, and what `src/wording.blood` puts another name for wherever it stands in an endpoint. */
const NAME = "the-probed-model";
/** One the catalogue does not have. */
const UNLISTED = `unlisted-${NAME}`;
/** What the catalogue can have of a model at the providers whose addresses go by that and not by a listing alone. */
const ROOTS = {
	azure: { native: {} },
	"aws-bedrock": {
		native: {},
		"anthropic-messages": { apiFormat: "anthropic-messages" },
		"openai-chat-completions": { apiFormat: "openai-chat-completions" },
		profiles: {
			apiFormat: "openai-chat-completions",
			crossRegionProfiles: true,
		},
	},
};
/** Stands for the family of the model in the same way. */
const FAMILY = "the-probed-family";
/** And for a region the provider is not known to have, one that can be part of a host and one that cannot. */
const REGIONS = ["the-probed-region", "the_probed_region"];
const blank = (providerId, more) => ({
	providerId,
	externalId: NAME,
	inputPrice: "0",
	outputPrice: "0",
	streaming: true,
	...more,
});
const modelOf = (mapping, id = NAME) => ({
	id,
	name: id,
	family: "",
	providers: [mapping],
});

const user = { role: "user", content: "u" };
const call = {
	id: "c",
	type: "function",
	function: { name: "f", arguments: "{}" },
};
/** Requests whose bodies tell apart what a provider's branch does by the name of the model. */
const PROBES = [
	{
		messages: [
			{ role: "system", content: "s" },
			user,
			{ role: "assistant", content: "a", reasoning: "r" },
			{ role: "assistant", content: null, tool_calls: [call] },
			{
				role: "tool",
				tool_call_id: "c",
				content: [
					{ type: "text", text: "" },
					{ type: "text", text: "t" },
				],
			},
		],
		temperature: 0.5,
		max_tokens: 3,
		stop: ["a"],
		seed: 1,
		stream: true,
		prompt_cache_key: "k",
		prompt_cache_retention: "24h",
	},
	{ messages: [user], cache_control_mode: "off" },
];

/** The shapes of the requests one provider's branch writes, by the name of the model. */
async function shapesOf(models, shapeOf) {
	const usual = await shapeOf(NAME);
	const prefixes = [];
	for (const prefix of PREFIXES) {
		const shape = await shapeOf(`${prefix}${NAME}`);
		if (shape !== usual) {
			prefixes.push([prefix, shape]);
		}
	}
	const names = {};
	for (const { id } of models) {
		const expected =
			prefixes.find(([prefix]) => id.startsWith(prefix))?.[1] ?? usual;
		const shape = await shapeOf(id);
		if (shape !== expected) {
			names[id] = shape;
		}
	}
	return { usual, prefixes, names };
}

/** The place of `shape` in `list`, which gets it if it is new. */
function placeOf(list, shape) {
	const text = JSON.stringify(shape);
	if (!list.includes(text)) {
		list.push(text);
	}
	return list.indexOf(text);
}

/** For [[shapesOf]]: chat completions of a provider. */
function chatShapes(providerId, list) {
	const known = new Map();
	return async (id) => {
		const mapping = blank(providerId);
		const bodies = await Promise.all(
			PROBES.map((request) =>
				openai.send(modelOf(mapping, id), mapping, request),
			),
		);
		// The name in the body depends on the listing.
		const key = JSON.stringify(
			bodies.map((body) => ({ ...body, model: undefined })),
		);
		if (!known.has(key)) {
			const traits = await openai.describe(modelOf(mapping, id), mapping);
			if (!traits) {
				throw new Error(`nobody knows how ${providerId} is asked for ${id}`);
			}
			known.set(key, placeOf(list, { ...traits, model: undefined }));
		}
		return known.get(key);
	};
}

/** The same for the Responses API, as far as the name of the model goes. */
const responsesShapes = (providerId, list) => async (id) => {
	const mapping = blank(providerId);
	return placeOf(
		list,
		await responses.nuancesOf(modelOf(mapping, id), mapping),
	);
};

/** The efforts `auto` and `smart` ask for, best first, by the beginning of the model's name. */
function likingsOf(prefix) {
	const liked = (tier) => {
		const found = [];
		for (;;) {
			const next = pickAutoReasoningEffort(
				`${prefix}${NAME}`,
				REASONING_EFFORTS.filter((effort) => !found.includes(effort)),
				tier,
			);
			if (next === undefined) {
				return found;
			}
			found.push(next);
		}
	};
	return {
		prefix,
		low: liked("low"),
		medium: liked("medium"),
		high: liked("high"),
	};
}

/** `exportMapping` is that of `export-catalogue.mjs`. */
export async function describeStems(providers, models, exportMapping) {
	const stems = [];
	const branches = new Set(["openai"]);
	const responding = new Set(["openai"]);
	// The catalogue has the models of most listings.
	const probed = {
		...modelOf(blank("custom")),
		family: FAMILY,
		providers: [],
	};
	models.push(probed);
	for (const { id, regionConfig } of [...providers, { id: STRANGER }]) {
		// The first stands for what `auto` and `smart` choose, and nobody lists what an organization adds itself.
		if (id === "llmgateway" || id === "custom") {
			continue;
		}
		for (const apiFormat of APIS) {
			const regions = regionConfig
				? [...regionConfig.regions.map((one) => one.id), ...REGIONS]
				: [];
			for (const region of [undefined, ...regions]) {
				const mapping = blank(id, { apiFormat, region });
				let described = await exportMapping(modelOf(mapping), mapping);
				if (described.wire !== "openai") {
					// What is left away for a model that does not think is known, so it is one that does.
					mapping.reasoning = true;
					described = await exportMapping(modelOf(mapping), mapping);
				}
				const { wireTraits, ...stem } = described;
				if (!apiFormat) {
					({ openai: branches, responses: responding })[stem.wire]?.add(id);
				}
				const searching = { ...mapping, webSearch: true };
				stems.push({
					...stem,
					api: apiFormat ?? "",
					ways: waysOf(probed, mapping, stem.endpoint),
					// Those of chat completions depend on the model, see `shapes`.
					wireTraits: stem.wire === "openai" ? undefined : wireTraits,
					search:
						(await search.describe(modelOf(searching), searching, stem.wire)) ??
						undefined,
				});
			}
		}
	}
	// These answer over the Responses API for the models the catalogue says that of, a carrier's listing or not.
	for (const id of RESPONDING) {
		const mapping = blank(id, { reasoning: true });
		const model = modelOf(mapping);
		responding.add(id);
		stems.push({
			...(await exportMapping(model, mapping)),
			api: "responses",
			wire: "responses",
			wireTraits: await responses.describe(model, mapping),
			search: await search.describe(
				model,
				{ ...mapping, webSearch: true },
				"responses",
			),
		});
	}
	// These take another API for requests that search, over which their own mapping counts and not that of the API.
	const searching = new Map(
		models
			.flatMap((model) => model.providers)
			.filter((mapping) => mapping.webSearchApiFormat)
			.map((mapping) => [mapping.providerId, mapping.webSearchApiFormat]),
	);
	for (const [id, apiFormat] of searching) {
		const mapping = blank(id, {
			apiFormat,
			reasoning: true,
			webSearch: true,
			webSearchApiFormat: apiFormat,
			[FOR_SEARCHES]: true,
		});
		stems.push({
			...(await exportMapping(modelOf(mapping), mapping)),
			api: `searching ${apiFormat}`,
		});
	}
	// The address of these goes by what the catalogue says of the model, and by nothing a listing can.
	const listed = models.flatMap((model) => model.providers);
	const flagged = (flag) => [
		...new Set(
			listed
				.filter((one) => one[flag] && !one.apiFormat && !one.imageGenerations)
				.map(({ providerId }) => providerId),
		),
	];
	for (const [api, flag, ids] of [
		["responding", "supportsResponsesApi", RESPONDING],
		["agent", "usesPerplexityAgentApi", flagged("usesPerplexityAgentApi")],
	]) {
		for (const id of ids) {
			// An API nobody knows changes the words and not the address.
			for (const apiFormat of [undefined, UNKNOWN]) {
				const mapping = blank(id, {
					apiFormat,
					reasoning: true,
					webSearch: true,
					[flag]: true,
				});
				probed.providers = [mapping];
				stems.push({
					...(await exportMapping(modelOf(mapping), mapping)),
					api: apiFormat ? `${apiFormat} ${api}` : api,
				});
				probed.providers = [];
			}
		}
	}
	// Those that draw, over the image API of their provider or with a tool of the Responses API.
	const drawing = new Map(
		listed
			.filter((one) => one.imageGenerations)
			.map(({ providerId, supportsResponsesApi }) => [
				`${providerId} ${supportsResponsesApi === true}`,
				{ providerId, supportsResponsesApi },
			]),
	);
	for (const { providerId, supportsResponsesApi } of drawing.values()) {
		const { regionConfig } = providers.find(({ id }) => id === providerId);
		const regions = regionConfig
			? [...regionConfig.regions.map(({ id }) => id), ...REGIONS]
			: [];
		const own = supportsResponsesApi ? "responding" : "own";
		for (const apiFormat of APIS) {
			// These two are asked for a chat, whatever the model is for.
			const chats =
				apiFormat === "anthropic-messages" || apiFormat === "google-vertex";
			for (const region of [undefined, ...regions]) {
				const mapping = blank(providerId, {
					region,
					apiFormat,
					reasoning: (chats || supportsResponsesApi) ?? undefined,
					supportsResponsesApi,
					imageGenerations: true,
					webSearch: true,
				});
				const model = {
					...modelOf(mapping),
					output: chats ? undefined : ["image"],
				};
				probed.providers = [mapping];
				stems.push({
					...(await exportMapping(model, mapping)),
					api:
						apiFormat === UNKNOWN && supportsResponsesApi
							? `drawing ${apiFormat} ${own}`
							: `drawing ${apiFormat ?? own}`,
				});
				probed.providers = [];
			}
		}
	}
	const odd = stems.filter(({ native }) => !native);
	if (odd.length > 0) {
		throw new Error(
			`nobody knows how these are asked: ${odd.map(({ providerId, api, region }) => `${providerId} ${api} ${region ?? ""}`).join(", ")}`,
		);
	}
	const list = [];
	const nuances = [];
	const shapes = {};
	for (const id of branches) {
		shapes[id] = await shapesOf(models, chatShapes(id, list));
	}
	for (const id of responding) {
		shapes[`${id} responses`] = await shapesOf(
			models,
			responsesShapes(id, nuances),
		);
	}
	models.pop();
	return {
		stems,
		shapes,
		traits: list.map((shape) => JSON.parse(shape)),
		nuances: nuances.map((shape) => JSON.parse(shape)),
		encrypting: providers
			.map(({ id }) => id)
			.filter((providerId) =>
				usesEncryptedReasoning({ providerId, reasoning: true }),
			),
		efforts: [...PREFIXES, ""].map(likingsOf),
		budgeted: await budgeted(),
		capped: await capped(),
		withoutSystem: models
			.filter(({ supportsSystemRole }) => supportsSystemRole === false)
			.map(({ id }) => id),
		// A rule for these names at these providers alone (`takesBackCalls`).
		takingBack: models
			.flatMap((model) => model.providers)
			.filter((mapping) => answers.describe(undefined, mapping).takesBackCalls)
			.map(({ providerId, externalId }) => `${providerId}/${externalId}`),
	};
}

/** How a model the catalogue does not have is reached, if that is another way. */
function waysOf(model, mapping, known) {
	if (known === undefined) {
		return undefined;
	}
	const ways = {};
	const add = (kind, plan) => {
		if (plan === undefined) {
			throw new Error(
				`nobody knows how ${mapping.providerId} is reached for ${kind} over ${mapping.apiFormat}`,
			);
		}
		const [mine, usual] = [plan, known].map((one) =>
			JSON.stringify(one).replaceAll(UNLISTED, NAME),
		);
		if (mine !== usual) {
			ways[kind] = JSON.parse(mine);
		}
	};
	const own = { ...mapping, externalId: UNLISTED };
	const unlisted = modelOf(own, UNLISTED);
	add(
		"unlisted",
		endpoints.describe(unlisted, own) ?? {
			...known,
			// It has no address when nobody knows its family.
			urls: [{ error: endpoints.whyNowhere(unlisted, own) }],
			streams: undefined,
		},
	);
	const kinds = ROOTS[mapping.providerId];
	if (kinds) {
		for (const [kind, more] of Object.entries(kinds)) {
			model.providers = [blank(mapping.providerId, more)];
			add(kind, endpoints.describe(modelOf(mapping), mapping));
		}
		model.providers = [];
	}
	return ways;
}
/** The beginnings of names whose edits take no large picture. */
async function capped() {
	const found = [];
	for (const prefix of ["wan2.7-image"]) {
		const mapping = blank("alibaba", {
			externalId: `${prefix}${NAME}`,
			imageGenerations: true,
		});
		if ((await images.describe(modelOf(mapping), mapping)).capsEdits) {
			found.push(prefix);
		}
	}
	return found;
}

/** The beginnings of names after which Google's API is told a budget and not a level. */
async function budgeted() {
	const found = [];
	for (const prefix of ["gemini-2.", "gemini-2-", "gemini-3", "gemini-2"]) {
		const mapping = blank("google-vertex", {
			externalId: `${prefix}${NAME}`,
			reasoning: true,
		});
		const { generationConfig } = await google.requestBody(
			modelOf(mapping),
			mapping,
			[user],
			{ reasoning_effort: "low" },
		);
		if (generationConfig.thinkingConfig.thinkingBudget !== undefined) {
			found.push(prefix);
		}
	}
	return found;
}
