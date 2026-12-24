/**
 * Writes `catalogue.json`, the read-only copy of the TypeScript model catalogue the Blood gateway
 * loads at startup. `packages/models` stays the only place where models and prices are defined.
 *
 * Every mapping is exported, because routing scores and names all of them. `native` says whether the
 * Blood path also serves it: each module in `export/` then found out how, by calling the TypeScript.
 *
 * Usage: node scripts/export-catalogue.mjs [output path]
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { agents } from "./export/agents.mjs";
import * as answers from "./export/answers.mjs";
import * as abilities from "./export/abilities.mjs";
import * as anthropic from "./export/anthropic.mjs";
import * as converse from "./export/converse.mjs";
import * as endpoints from "./export/endpoints.mjs";
import * as google from "./export/google.mjs";
import * as openai from "./export/openai.mjs";
import * as prices from "./export/prices.mjs";
import * as responses from "./export/responses.mjs";
import * as routing from "./export/routing.mjs";

const importPackage = async (path) =>
	await import(new URL(`../../../packages/${path}`, import.meta.url).href);

const {
	models,
	providers,
	expandAllProviderRegions,
	getCredentialInferenceLocation,
} = await importPackage("models/dist/index.js");
const { SCHEMA_CACHE_VERSION } = await importPackage(
	"db/dist/schema-cache-version.js",
);
const { logger } = await importPackage("logger/dist/index.js");
const { INFLIGHT_LIMITED_KEYS, PATH_RATE_LIMITS } = await importPackage(
	"shared/dist/spend-tier.js",
);
const { getProviderEndpoint } = await importPackage(
	"actions/dist/get-provider-endpoint.js",
);

const { clampTemperature } = await import(
	new URL("../../gateway/dist/chat/tools/clamp-temperature.js", import.meta.url)
		.href
);

// The probes ask for things on purpose that the gateway's modules warn about.
for (const level of ["debug", "info", "warn"]) {
	logger[level] = () => {};
}
endpoints.prepareProbe(providers);

/**
 * The catalogue's properties somebody looked at and either ported or found to matter only for requests
 * that are deferred (images sent in, documents, web search, several choices, service tiers). Any other, such
 * as one added tomorrow, leaves the mapping to TypeScript until it is in one of these lists.
 */
const KNOWN_MAPPING = new Set([
	...["providerId", "externalId", "region", "apiFormat", "streaming", "test"],
	// Judged by prices.mjs.
	...["inputPrice", "outputPrice", "cachedInputPrice", "cacheReadInputPrice"],
	...["cacheWriteInputPrice", "cacheWriteInputPrice1h", "minCacheableTokens"],
	...["requestPrice", "contentFilterPrice", "pricingTiers", "peakPricing"],
	...["serviceTiers", "serviceTierMultipliers", "discount"],
	// Read by routing and by the checks before it.
	...["contextSize", "maxOutput", "quantization", "stability", "deprecatedAt"],
	...["deactivatedAt", "tools", "vision", "jsonOutput", "jsonOutputSchema"],
	...["supportsAssistantPrefill", "verbosity", "routingMultiplier"],
	// Found again in the bodies the compiled TypeScript builds.
	...["reasoning", "reasoningEfforts", "reasoningMaxTokens", "reasoningMode"],
	...["reasoningModes", "reasoningSummary", "requiresDisableThinkingParam"],
	...["requiresEnableThinking", "chatTemplateThinkingKey", "parallelToolCalls"],
	...["supportsDeveloperRole", "supportsResponsesApi", "supportedParameters"],
	...["supportedToolChoices", "supportedToolChoicesWithThinkingDisabled"],
	...["maxTemperature", "crossRegionProfiles", "encryptedReasoning"],
	// How answers are read.
	...["reasoningOutput", "splitTaggedReasoning", "healStreamingJsonOutput"],
	// Read by prices.mjs for a model that answers with images.
	...["imageOutputPrice", "imageOutputTokensByResolution"],
	// Reached by deferred requests alone.
	...["supportedAspectRatios", "supportedImageResolutions", "svgOutput"],
	...["supportsImageEdit", "supportsTransparentBackground"],
	"imageInputTokensByResolution",
	...["webSearch", "webSearchPrice", "webSearchForcedOnly", "webSearchFormat"],
	...["webSearchApiFormat", "gatewayWebSearch", "imageInputPrice", "document"],
	...["requiresBase64Images", "maxInputImages", "maxChatInputImages", "audio"],
	...["audioInputPrice", "cachedAudioInputPrice", "video", "supportsN"],
	...["supportsNStreaming", "maxN", "inputAudioPrice", "cachedInputAudioPrice"],
	// Reached by a premium tier or an organization with rules for its providers alone.
	...["serviceTierRegions", "dataPolicy"],
	// Read by anthropic.mjs.
	"midConversationSystem",
]);
const KNOWN_MODEL = new Set([
	...["id", "name", "description", "family", "releasedAt", "providers"],
	...["openWeights", "stability", "aliases", "aliasesAreVirtual", "output"],
	...["supportsSystemRole", "free"],
]);
const KNOWN_PROVIDER = new Set([
	...["id", "name", "description", "color", "website", "statusPageUrl"],
	...["announcement", "termsUrl", "privacyPolicyUrl", "usagePolicyUrl"],
	...["legalEntity", "headquarters", "dataPolicy", "apiKeyInstructions"],
	...["learnMore", "additionalLinks", "cancellation", "encryptedReasoning"],
	...["forwardsSafetyIdentifier", "maxTemperature", "serviceTiers", "env"],
	...["regionConfig", "priority"],
	// Reached by `anthropic_safeguards` and by the model `smart` alone.
	...["anthropicSafeguards", "promptCacheMaxIdleSeconds"],
	...["promptCacheExtendedMaxIdleSeconds"],
	"reasoningEffortChangePreservesCache",
]);
const NATIVE_DEBUG = process.env.EXPORT_DEBUG !== undefined;

const unknownIn = (value, known) =>
	Object.keys(value).filter(
		(key) => value[key] !== undefined && !known.has(key),
	);
const IMAGE_PROVIDERS = new Set(["google-ai-studio", "google-vertex"]);

/** Whether a chat gets text, or text and images out of one stream, and not an answer of an image API. */
const writesChat = (model, mapping) =>
	isDeepStrictEqual(model.output ?? ["text"], ["text"]) ||
	(isDeepStrictEqual(model.output, ["text", "image"]) &&
		!mapping.imageGenerations &&
		IMAGE_PROVIDERS.has(mapping.providerId));

/** Whether a chat with the model takes a slot of the organization's image budget (`modelEmitsImages`). */
const emitsImages = (model) =>
	model.output?.includes("image") === true ||
	model.providers.some(({ imageGenerations }) => imageGenerations === true);
const isActive = ({ deactivatedAt }) =>
	!deactivatedAt || deactivatedAt > new Date();

const once = (compute) => {
	const known = new Map();
	return (id) => {
		if (!known.has(id)) {
			known.set(id, compute(id));
		}
		return known.get(id);
	};
};
const findProvider = once((id) => providers.find((found) => found.id === id));

/** The APIs, by the end of the URL TypeScript calls. */
const WIRES = [
	["anthropic", anthropic, /\/messages$|:(stream)?rawPredict$/i],
	["google", google, /:(stream)?generateContent$/i],
	["responses", responses, /\/responses$/],
	["converse", converse, /\/converse(-stream)?$/],
	["openai", openai, /\/chat\/completions$/],
];

function chatUrl(model, mapping, stream) {
	return getProviderEndpoint(
		mapping.providerId,
		"http://probe",
		mapping.externalId,
		undefined, // token
		stream,
		mapping.reasoning === true, // supportsReasoning
		false, // hasExistingToolCalls
		undefined, // providerKeyOptions
		0, // configIndex
		false, // imageGenerations
		mapping.region,
		false, // skipEnvVars
		model.id,
		undefined, // vertexTokenType
		undefined, // variant
		mapping.apiFormat,
	);
}

function wireAt(model, mapping, stream) {
	try {
		const { pathname } = new URL(chatUrl(model, mapping, stream));
		return WIRES.find(([, , end]) => end.test(pathname));
	} catch {
		return undefined;
	}
}

// Built anew for each probe: some of the functions write into it.
const SAMPLING = [
	...["temperature", "top_p", "frequency_penalty", "presence_penalty"],
	"max_tokens",
];

/** The parameters `chat.ts` strips before the body is built; it has no function of its own for that. */
function droppedParameters({ supportedParameters = [] }) {
	return supportedParameters.length > 0
		? SAMPLING.filter((name) => !supportedParameters.includes(name))
		: [];
}

/** The highest temperature sent as asked. The request schema stops at 2. */
function maxTemperature(mapping) {
	const highest = clampTemperature(2, mapping.providerId, mapping);
	return highest === 2 ? undefined : highest;
}

/** Providers without TLS 1.3, which is all Blood speaks. `check-hosts.mjs` finds them. */
const OLD_TLS = new Set(["novita"]);

/** Why the Blood path does not serve a mapping, or `undefined`. */
function obstacle(model, mapping, found) {
	const provider = findProvider(mapping.providerId);
	const unknown = [
		...unknownIn(mapping, KNOWN_MAPPING),
		...unknownIn(model, KNOWN_MODEL),
		...unknownIn(provider, KNOWN_PROVIDER),
	];
	if (unknown.length > 0) {
		return `unknown ${unknown.join(" ")}`;
	}
	if (mapping.streaming !== true) {
		return `streaming ${mapping.streaming}`;
	}
	if (OLD_TLS.has(mapping.providerId)) {
		return "no TLS 1.3";
	}
	if (provider.cancellation !== true) {
		return "reads on after the client has left";
	}
	// Free models skip the credit checks and have limits of their own.
	if (!(Number(mapping.inputPrice) > 0 || Number(mapping.outputPrice) > 0)) {
		return "free";
	}
	for (const part of [
		"prices",
		"endpoint",
		"routing",
		"answers",
		"wireTraits",
	]) {
		if (found[part] === undefined) {
			return part;
		}
	}
	return undefined;
}

async function exportMapping(model, mapping) {
	// Sakana streams over chat completions and answers in one piece over the Responses API.
	const [whole, streamed] = [false, true].map((stream) =>
		wireAt(model, mapping, stream),
	);
	const [wire, module] = streamed ?? ["openai"];
	const describes = module && isActive(mapping) && writesChat(model, mapping);
	const traits = describes ? await module.describe(model, mapping) : undefined;
	const found = {
		prices: writesChat(model, mapping)
			? prices.describe(model, mapping)
			: undefined,
		endpoint: describes ? endpoints.describe(model, mapping) : undefined,
		routing: routing.describe(model, mapping),
		answers: describes ? answers.describe(model, mapping) : undefined,
		wire,
		wireTraits:
			traits && wire === "openai"
				? { ...traits, streamsOnly: whole !== streamed }
				: traits,
	};
	const reason = describes ? obstacle(model, mapping, found) : "inactive";
	if (NATIVE_DEBUG && describes && reason) {
		process.stderr.write(
			`${mapping.providerId}/${model.id}${mapping.region ? `:${mapping.region}` : ""} ${wire}: ${reason}\n`,
		);
	}
	return {
		providerId: mapping.providerId,
		externalId: mapping.externalId,
		region: mapping.region,
		inputPrice: mapping.inputPrice,
		outputPrice: mapping.outputPrice,
		cachedInputPrice: mapping.cachedInputPrice,
		requestPrice: mapping.requestPrice,
		contextSize: mapping.contextSize,
		maxOutput: mapping.maxOutput,
		streaming: mapping.streaming !== false,
		tools: mapping.tools === true,
		jsonOutput: mapping.jsonOutput === true,
		jsonOutputSchema: mapping.jsonOutputSchema === true,
		reasoning: mapping.reasoning === true,
		droppedParameters: droppedParameters(mapping),
		maxTemperature: maxTemperature(mapping),
		takesPrefill: mapping.supportsAssistantPrefill !== false,
		abilities: abilities.describe(model, mapping),
		deactivatedAtMs: mapping.deactivatedAt?.getTime(),
		inferenceLocation: getCredentialInferenceLocation(
			mapping.providerId,
			mapping.region,
			{ source: "platform" },
		),
		native: reason === undefined,
		// Every endpoint used so far streams server-sent events.
		framed: wire === "converse",
		...found,
	};
}

async function exportModel(model) {
	const mappings = [];
	for (const mapping of expandAllProviderRegions(model.providers)) {
		mappings.push(await exportMapping(model, mapping));
	}
	return {
		id: model.id,
		name: model.name,
		family: model.family,
		free: model.free === true,
		emitsImages: emitsImages(model) || undefined,
		native: mappings.some((mapping) => mapping.native),
		providers: mappings,
	};
}

const exportedModels = await Promise.all(models.map(exportModel));
const catalogue = {
	schemaCacheVersion: SCHEMA_CACHE_VERSION,
	agents,
	providers: providers.map((provider) => ({
		id: provider.id,
		name: provider.name,
		forwardsSafetyIdentifier: provider.forwardsSafetyIdentifier === true,
		credentials: endpoints.describeProvider(provider.id),
	})),
	aliases: models.flatMap((model) =>
		(model.aliases ?? []).map((name) => ({
			name,
			virtual: model.aliasesAreVirtual === true,
			model: model.id,
		})),
	),
	// What counts against GATEWAY_MAX_INFLIGHT_REQUESTS when it is posted, in the order of `resolvePathRateLimit`.
	paths: [
		{ prefix: "/v1/internal/airside/inference", exact: true, counts: true },
		...PATH_RATE_LIMITS.filter(
			({ method }) => !method || method === "POST",
		).map(({ prefix, exact = false, key }) => ({
			prefix,
			exact,
			counts: INFLIGHT_LIMITED_KEYS.has(key),
		})),
	],
	models: exportedModels,
};

const output =
	process.argv[2] ??
	fileURLToPath(new URL("../catalogue.json", import.meta.url));
writeFileSync(output, `${JSON.stringify(catalogue)}\n`);

/**
 * Active chat mappings that are served whether streamed or not, and all of them, by `key`. The regions of
 * a provider count as one.
 */
function count(key) {
	const counts = new Map();
	for (const {
		providers: mappings,
		routing: _,
		...model
	} of catalogue.models) {
		for (const mapping of mappings) {
			const isCounted =
				mapping.region === undefined &&
				mapping.prices !== undefined &&
				!(mapping.deactivatedAtMs <= Date.now());
			if (isCounted) {
				const id = key(mapping, model);
				const [native, all] = counts.get(id) ?? [0, 0];
				const isServed = mapping.native && !mapping.wireTraits?.streamsOnly;
				counts.set(id, [native + (isServed ? 1 : 0), all + 1]);
			}
		}
	}
	return [...counts].map(([id, [native, all]]) => `${id} ${native}/${all}`);
}

process.stdout.write(
	`${catalogue.models.length} models. Active chat mappings served, ${count(() => "of all")}: ${count(({ wire }) => wire).join(", ")}\n${count(({ providerId }) => providerId).join(", ")}\n`,
);
// The packages open a Redis client on import, which would keep the process alive.
process.exit(0);
