/**
 * Writes `catalogue.json`, the read-only copy of the TypeScript model catalogue the Blood gateway
 * loads at startup. `packages/models` stays the only place where models and prices are defined.
 *
 * Usage: node scripts/export-catalogue.mjs [output path]
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

// The probes below make the gateway's modules warn about answers they do not know.
process.env.LOG_LEVEL = "error";

const importPackage = async (path) =>
	await import(new URL(`../../../packages/${path}`, import.meta.url).href);

const {
	models,
	providers,
	getCredentialInferenceLocation,
	usesEncryptedReasoning,
} = await importPackage("models/dist/index.js");
const { SCHEMA_CACHE_VERSION } = await importPackage(
	"db/dist/schema-cache-version.js",
);
const { getAppVersion } = await importPackage("shared/dist/health-check.js");
const { getProviderDefaultBaseUrl } = await importPackage(
	"actions/dist/provider-default-base-urls.js",
);
const { getProviderEndpoint } = await importPackage(
	"actions/dist/get-provider-endpoint.js",
);
const { getProviderHeaders } = await importPackage(
	"actions/dist/get-provider-headers.js",
);
const { prepareRequestBody } = await importPackage(
	"actions/dist/prepare-request-body.js",
);

const importTool = async (name) =>
	await import(
		new URL(`../../gateway/dist/chat/tools/${name}.js`, import.meta.url).href
	);
const { clampTemperature } = await importTool("clamp-temperature");
const { parseProviderResponse } = await importTool("parse-provider-response");
const { transformResponseToOpenai } = await importTool(
	"transform-response-to-openai",
);
const { transformStreamingToOpenai } = await importTool(
	"transform-streaming-to-openai",
);

/**
 * Providers whose whole path through the TypeScript gateway was read branch by branch and is ported.
 * What still differs between them is probed below and exported with the provider.
 *
 * Left out, although they speak OpenAI chat completions or nearly so:
 * - alibaba, vertex-openai, aws-mantle: every request gets a region, which changes the model label,
 *   the metadata and the log row.
 * - atlascloud: `cancellation` is off, so TypeScript reads on after the client has left.
 * - cloudflare: the URL holds an account id.
 * - together-ai: the body carries a `prompt_cache_key` derived from the conversation.
 * - bytedance: the body carries `caching`.
 * - inference.net: streams are asked for without `stream_options`.
 * - xai: every chat model has price tiers and a content filter fee.
 * - deepseek: every active model has peak prices.
 * - perplexity: answers carry citations and search counts, and the headers an integration name.
 * - sakana: reports usage in a shape of its own.
 * - azure: the URL and API version depend on the credential.
 * - cohere, meta, typesafe: no model of theirs is served over chat completions.
 * - llmgateway, custom, quiver, atria, nebius, meta-contributor: no active plain chat mapping.
 */
const NATIVE_PROVIDERS = new Set([
	"openai",
	"baidu",
	"canopywave",
	"cerebras",
	"deepinfra",
	"fireworks",
	"groq",
	"hetzner",
	"minimax",
	"mistral",
	"moonshot",
	"novita",
	"prime-intellect",
	"tencent",
	"xiaomi",
	"zai",
]);

const any = () => true;
const isTrue = (value) => value === true;
// Routing refuses to score the others, and logs a score of 0 for them.
const isScored = (value) => value === "stable" || value === "beta";
const isPrice = (value) => /^\d+(\.\d+)?(e-?\d+)?$/.test(value);

/**
 * The properties the Blood path either implements or can ignore, because only a request it defers
 * (images, web search, `n`, response formats) makes them matter. How a mapping takes tools is probed
 * and exported as `toolUse`, also from the TypeScript's behavior alone. Anything not listed, such
 * as a field added to the catalogue tomorrow, makes the mapping non-native.
 */
const HARMLESS_MAPPING = {
	providerId: (value) => NATIVE_PROVIDERS.has(value),
	externalId: any,
	inputPrice: isPrice,
	outputPrice: isPrice,
	cachedInputPrice: isPrice,
	requestPrice: isPrice,
	contextSize: any,
	maxOutput: any,
	streaming: isTrue,
	vision: any,
	tools: any,
	jsonOutput: any,
	jsonOutputSchema: any,
	parallelToolCalls: any,
	supportsN: any,
	webSearch: any,
	webSearchPrice: any,
	webSearchForcedOnly: any,
	imageInputPrice: any,
	requiresBase64Images: any,
	maxInputImages: any,
	maxChatInputImages: any,
	document: any,
	audio: any,
	healStreamingJsonOutput: any,
	supportedToolChoices: any,
	supportedToolChoicesWithThinkingDisabled: any,
	// Reached only by a request that asks for reasoning, a service tier or a verbosity.
	reasoningEfforts: any,
	reasoningMaxTokens: any,
	reasoningOutput: any,
	serviceTiers: any,
	serviceTierMultipliers: any,
	verbosity: any,
	// The request parser takes no `developer` message and no answer to continue.
	supportsDeveloperRole: any,
	supportsAssistantPrefill: any,
	// The body and URL probes below run with these set.
	reasoning: any,
	supportsResponsesApi: any,
	requiresDisableThinkingParam: any,
	chatTemplateThinkingKey: any,
	// Exported as `deferredParameters` and `maxTemperature`.
	supportedParameters: any,
	maxTemperature: any,
	// Cache writes are reported by the provider, and an answer that has some is deferred.
	cacheWriteInputPrice: any,
	cacheWriteInputPrice1h: any,
	minCacheableTokens: any,
	// Listed by /v1/models only.
	quantization: any,
	stability: isScored,
	deprecatedAt: any,
	deactivatedAt: any,
	test: any,
};

const HARMLESS_MODEL = {
	id: any,
	name: any,
	description: any,
	family: any,
	releasedAt: any,
	providers: any,
	openWeights: any,
	stability: isScored,
	aliases: any,
	output: (kinds) => isDeepStrictEqual(kinds, ["text"]),
};

const HARMLESS_PROVIDER = {
	id: any,
	name: any,
	description: any,
	color: any,
	website: any,
	statusPageUrl: any,
	announcement: any,
	termsUrl: any,
	privacyPolicyUrl: any,
	usagePolicyUrl: any,
	legalEntity: any,
	headquarters: any,
	dataPolicy: any,
	cancellation: isTrue,
	forwardsSafetyIdentifier: any,
	apiKeyInstructions: any,
	learnMore: any,
	additionalLinks: any,
	// Mappings that use it are left out below.
	encryptedReasoning: any,
	maxTemperature: any,
	// Applies to requests with a `service_tier` only.
	serviceTiers: any,
	env: (env) =>
		isDeepStrictEqual(Object.keys(env.required), ["apiKey"]) &&
		Object.keys(env.optional ?? {}).every((key) => key === "baseUrl") &&
		env.fallbackApiKey === undefined,
};

function isHarmless(value, harmless) {
	return Object.entries(value).every(
		([key, field]) =>
			field === undefined ||
			(Object.hasOwn(harmless, key) && harmless[key](field)),
	);
}

const text = (...parts) => parts.map((part) => ({ type: "text", text: part }));
/** Every message shape the Blood path accepts, and a prompt long enough to be worth caching. */
const PROBE_CONVERSATIONS = [
	[{ role: "user", content: "u" }],
	[
		{ role: "system", content: "s" },
		{ role: "user", content: "u" },
		{ role: "assistant", content: "a" },
		{ role: "user", content: "u" },
	],
	[
		{ role: "system", content: "s".repeat(40_000) },
		{ role: "user", content: "u".repeat(40_000) },
	],
	[
		{ role: "user", content: text("one", "two") },
		{ role: "assistant", content: text("a") },
		{ role: "system", content: text("late") },
		{ role: "user", content: "u", name: "n" },
		{ role: "user", content: "" },
	],
];
const PROBE_SAMPLINGS = [
	{},
	{
		temperature: 0.5,
		max_tokens: 100,
		top_p: 0.9,
		frequency_penalty: 0.1,
		presence_penalty: 0.2,
	},
	{ temperature: 0, max_tokens: 1, top_p: 1 },
];
const SAMPLING_PARAMETERS = Object.keys(PROBE_SAMPLINGS[1]);

/**
 * The sampling parameters TypeScript drops or rewrites for a mapping. A request with one of them is
 * deferred: the body and `strippedParameters` in the routing metadata would differ.
 */
async function deferredParameters(model, mapping) {
	const supported = mapping.supportedParameters ?? [];
	const deferred = [];
	for (const name of SAMPLING_PARAMETERS) {
		const dropped = supported.length > 0 && !supported.includes(name);
		const alone = PROBE_SAMPLINGS.filter((sampling) => name in sampling).map(
			(sampling) => ({ [name]: sampling[name] }),
		);
		const bodies = await Promise.all(
			alone.map(
				async (sampling) =>
					await hasPlainBody(
						model,
						mapping,
						false,
						PROBE_CONVERSATIONS[0],
						sampling,
					),
			),
		);
		if (dropped || bodies.includes(false)) {
			deferred.push(name);
		}
	}
	return deferred;
}

/** The highest temperature sent as asked. The request schema stops at 2. */
function maxTemperature(mapping) {
	const highest = clampTemperature(2, mapping.providerId, mapping);
	return highest === 2 ? undefined : highest;
}

/**
 * Whether TypeScript sends exactly what `push_upstream_body` in chat_request.blood writes. `tooling`
 * holds the tool fields as asked, `sentMessages` the messages where they change on the way.
 */
async function hasPlainBody(
	model,
	mapping,
	stream,
	messages,
	sampling,
	tooling = {},
	sentMessages = messages,
	sendsParallel = true,
) {
	const body = await prepareRequestBody(
		mapping.providerId,
		model.id,
		null,
		mapping.externalId,
		structuredClone(messages),
		stream,
		sampling.temperature,
		sampling.max_tokens,
		sampling.top_p,
		sampling.frequency_penalty,
		sampling.presence_penalty,
		undefined, // response_format
		structuredClone(tooling.tools),
		tooling.tool_choice,
		undefined, // reasoning_effort
		mapping.reasoning === true, // supportsReasoning
		true, // isProd
		undefined, // maxImageSizeMB
		undefined, // userPlan
		undefined, // sensitive_word_check
		undefined, // image_config
		undefined, // effort
		false, // imageGenerations
		undefined, // webSearchTool
		undefined, // reasoning_max_tokens
		false, // useResponsesApi
		undefined, // prompt_cache_key
		undefined, // prompt_cache_retention
		undefined, // providerCacheControlMode
		undefined, // n
		undefined, // service_tier
		undefined, // verbosity
		undefined, // prompt_cache_options
		undefined, // session_id
		undefined, // reasoning_context
		"org_probe", // safety_identifier
		mapping,
		undefined, // reasoning_mode
		undefined, // providerCacheAutoTtl
		tooling.parallel_tool_calls,
	);
	const raised =
		model.family === "openai" && sampling.max_tokens < 16
			? { ...sampling, max_tokens: 16 }
			: sampling;
	const plain = {
		model: mapping.externalId,
		messages: sentMessages,
		stream,
		tools: tooling.tools,
		parallel_tool_calls: sendsParallel
			? tooling.parallel_tool_calls
			: undefined,
		tool_choice: tooling.tool_choice,
		...(forwardsSafetyIdentifier(mapping.providerId) && {
			safety_identifier: "org_probe",
		}),
		...(stream && { stream_options: { include_usage: true } }),
		...raised,
	};
	// Key order is part of the bytes sent upstream.
	return JSON.stringify(body) === JSON.stringify(plain);
}

const PROBE_TOOLS = [
	{
		type: "function",
		function: {
			name: "f",
			description: "d",
			parameters: {
				type: "object",
				properties: { a: { type: "string" } },
				additionalProperties: false,
			},
			strict: true,
		},
	},
	{ type: "function", function: { name: "g", parameters: { type: "object" } } },
];
/** The modes of `tool_choice`, by the names `supportedToolChoices` gives them. */
const PROBE_TOOL_CHOICES = {
	auto: "auto",
	none: "none",
	required: "required",
	function: { type: "function", function: { name: "f" } },
};
const probeCall = (id) => ({
	id,
	type: "function",
	function: { name: "f", arguments: '{"a":"b"}' },
});
const PROBE_TOOL_CONVERSATION = [
	{ role: "user", content: "u" },
	{ role: "assistant", content: null, tool_calls: [probeCall("1")] },
	{ role: "tool", content: "r", tool_call_id: "1" },
	{ role: "assistant", tool_calls: [probeCall("2"), probeCall("3")] },
	{ role: "tool", content: "", name: "f", tool_call_id: "2" },
	{ role: "tool", content: "r", tool_call_id: "3" },
	{ role: "assistant", content: "", tool_calls: [probeCall("5")] },
	{ role: "tool", content: "r", tool_call_id: "5" },
	{ role: "assistant", content: "a", tool_calls: [probeCall("4")] },
	{ role: "tool", content: "r", tool_call_id: "4" },
	{ role: "assistant", content: "a" },
	{ role: "user", content: "u" },
];

/**
 * How function tools travel to a mapping, or `undefined` when it takes none or TypeScript shapes the
 * request in a way chat_request.blood does not write.
 */
async function toolUse(model, mapping, deferred) {
	if (mapping.tools !== true) {
		return undefined;
	}
	const samplings = deferred.includes("max_tokens")
		? [{}]
		: [{}, { max_tokens: 100 }];
	const holds = async (messages, tooling, sentMessages, sendsParallel) => {
		for (const stream of [false, true]) {
			for (const sampling of samplings) {
				if (
					!(await hasPlainBody(
						model,
						mapping,
						stream,
						messages,
						sampling,
						{ tools: PROBE_TOOLS, ...tooling },
						sentMessages,
						sendsParallel,
					))
				) {
					return false;
				}
			}
		}
		return true;
	};
	if (!(await holds(PROBE_CONVERSATIONS[0], {}))) {
		return undefined;
	}
	// Some models refuse an earlier tool call without the reasoning behind it.
	const withReasoning = (conversation, reasoning) =>
		conversation.map((message) =>
			message.tool_calls && reasoning !== undefined
				? { ...message, reasoning_content: reasoning }
				: message,
		);
	let replayed;
	for (const reasoning of [undefined, " ", ""]) {
		if (
			await holds(
				PROBE_TOOL_CONVERSATION,
				{},
				withReasoning(PROBE_TOOL_CONVERSATION, reasoning),
			)
		) {
			replayed = { reasoning };
			break;
		}
	}
	const parallel = {};
	for (const sent of [true, false]) {
		const both = await Promise.all(
			[true, false].map(
				async (value) =>
					await holds(
						PROBE_CONVERSATIONS[0],
						{ parallel_tool_calls: value },
						undefined,
						sent,
					),
			),
		);
		parallel[sent] = !both.includes(false);
	}
	if (replayed === undefined || parallel.true === parallel.false) {
		return undefined;
	}
	// Some providers get the parts of a tool's answer joined into one text.
	const inParts = PROBE_TOOL_CONVERSATION.map((message) =>
		message.role === "tool"
			? { ...message, content: text("one", "two") }
			: message,
	);
	const choices = [];
	for (const [mode, tool_choice] of Object.entries(PROBE_TOOL_CHOICES)) {
		if (await holds(PROBE_CONVERSATIONS[0], { tool_choice })) {
			choices.push(mode);
		}
	}
	return {
		choices,
		sendsParallelToolCalls: parallel.true,
		takesResultParts: await holds(
			inParts,
			{},
			withReasoning(inParts, replayed.reasoning),
		),
		replayedReasoning: replayed.reasoning,
	};
}

function findProvider(id) {
	return providers.find((provider) => provider.id === id);
}

function forwardsSafetyIdentifier(id) {
	return findProvider(id)?.forwardsSafetyIdentifier === true;
}

/** The path of a mapping's chat URL below the provider's base URL, if a plain chat goes to one. */
function chatPath(model, mapping, stream) {
	const url = getProviderEndpoint(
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
		undefined, // region
		false, // skipEnvVars
		model.id,
	);
	const path = url.startsWith("http://probe/") ? url.slice(12) : "";
	return /^(\/[\w.-]+)*\/chat\/completions$/.test(path) ? path : undefined;
}

/** Whether `X-Client-Request-Id` is sent, or `undefined` when the headers are not the plain ones. */
function sendsClientRequestId(providerId) {
	const headers = getProviderHeaders(providerId, "key", {
		requestId: "request",
		clientRequestId: "client",
	});
	const plain = { "x-request-id": "request", Authorization: "Bearer key" };
	if (isDeepStrictEqual(headers, plain)) {
		return false;
	}
	return isDeepStrictEqual(headers, {
		...plain,
		"X-Client-Request-Id": "client",
	})
		? true
		: undefined;
}

// Built anew for each probe: some of the functions write into it.
const probeAnswer = (message, over = {}) => ({
	id: "probe",
	choices: [{ index: 0, message, finish_reason: "stop" }],
	usage: { prompt_tokens: 3, completion_tokens: 2 },
	...over,
});
const probeParse = (providerId, message) =>
	parseProviderResponse(providerId, "probe", probeAnswer(message));
const probeEvent = (providerId, choice) =>
	transformStreamingToOpenai(
		providerId,
		"probe",
		{ id: "probe", created: 1, choices: [{ index: 0, delta: {}, ...choice }] },
		[],
	).choices[0];

const once = (compute) => {
	const known = new Map();
	return (id) => {
		if (!known.has(id)) {
			known.set(id, compute(id));
		}
		return known.get(id);
	};
};

/** How TypeScript reads a provider's answers, seen by giving it one of each kind. */
const answerTraits = once((id) => {
	const typedText = [
		{ type: "thinking", thinking: [{ type: "text", text: "t" }] },
		{ type: "text", text: "a" },
	];
	const rebuilt = transformResponseToOpenai(
		id,
		"probe",
		probeAnswer({ role: "assistant", content: "a" }, { id: "", extra: true }),
		"a",
		null,
		"stop",
		...[3, 2, 5, null, null, null, []],
		...["probe", id, "probe"],
	);
	return {
		// An answer without an `id` is built anew instead of passed on.
		rebuildsWithoutId: rebuilt.extra === undefined,
		// A text that is one fenced JSON block loses its fence.
		unwrapsJsonFences:
			probeParse(id, { content: '```json\n{"a": 1}\n```' }).content ===
			'{"a":1}',
		// A missing total stays missing until it is logged, as text.
		sumsTotalTokens: probeParse(id, { content: "a" }).totalTokens === 5,
		// An empty reasoning text counts as one.
		keepsEmptyReasoning:
			probeParse(id, { content: "a", reasoning_content: "" })
				.reasoningContent === "",
		// `end_turn`, `tool_use` and the like are renamed in streams too.
		mapsStreamFinishReasons:
			probeEvent(id, { finish_reason: "end_turn" }).finish_reason === "stop",
		// `stop` after a tool call becomes `tool_calls`.
		renamesToolStops:
			probeEvent(id, {
				delta: { tool_calls: [probeCall("1")] },
				finish_reason: "stop",
			}).finish_reason === "tool_calls",
		// Reasoning models stream their content as typed chunks.
		streamsTypedChunks:
			probeEvent(id, { delta: { content: typedText } }).delta.content === "a",
	};
});

/** Catches branches keyed on a model id, which no catalogue property reveals. */
async function takesPlainPath(model, mapping) {
	if (sendsClientRequestId(mapping.providerId) === undefined) {
		return false;
	}
	const deferred = await deferredParameters(model, mapping);
	const samplings = PROBE_SAMPLINGS.map((sampling) =>
		Object.fromEntries(
			Object.entries(sampling).filter(([name]) => !deferred.includes(name)),
		),
	);
	for (const stream of [false, true]) {
		if (
			chatPath(model, mapping, stream) === undefined ||
			chatPath(model, mapping, stream) !== providerPath(mapping.providerId)
		) {
			return false;
		}
		for (const messages of PROBE_CONVERSATIONS) {
			for (const sampling of samplings) {
				if (!(await hasPlainBody(model, mapping, stream, messages, sampling))) {
					return false;
				}
			}
		}
	}
	return true;
}

/** The path most of a provider's text models share; a mapping with another one is not native. */
const providerPath = once((providerId) => {
	const counts = new Map();
	for (const model of models) {
		for (const mapping of model.providers) {
			if (
				mapping.providerId === providerId &&
				isHarmless(model, HARMLESS_MODEL)
			) {
				const path = chatPath(model, mapping, false);
				counts.set(path, (counts.get(path) ?? 0) + 1);
			}
		}
	}
	counts.delete(undefined);
	return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
});

function hasPlainReasoning(mapping) {
	return (
		mapping.reasoning !== true ||
		(!usesEncryptedReasoning(mapping) &&
			!answerTraits(mapping.providerId).streamsTypedChunks)
	);
}

async function isNativeMapping(model, mapping) {
	const provider = findProvider(mapping.providerId);
	return (
		provider !== undefined &&
		isHarmless(provider, HARMLESS_PROVIDER) &&
		isHarmless(model, HARMLESS_MODEL) &&
		isHarmless(mapping, HARMLESS_MAPPING) &&
		hasPlainReasoning(mapping) &&
		// Free models skip the credit checks and have limits of their own.
		(Number(mapping.inputPrice) > 0 || Number(mapping.outputPrice) > 0) &&
		(await takesPlainPath(model, mapping))
	);
}

async function exportMapping(model, mapping) {
	const native = await isNativeMapping(model, mapping);
	const deferred = native ? await deferredParameters(model, mapping) : [];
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
		vision: mapping.vision === true,
		tools: mapping.tools === true,
		jsonOutput: mapping.jsonOutput === true,
		jsonOutputSchema: mapping.jsonOutputSchema === true,
		reasoning: mapping.reasoning === true,
		deferredParameters: deferred,
		maxTemperature: maxTemperature(mapping),
		toolUse: native ? await toolUse(model, mapping, deferred) : undefined,
		deactivatedAtMs: mapping.deactivatedAt?.getTime(),
		inferenceLocation: getCredentialInferenceLocation(
			mapping.providerId,
			mapping.region,
			{ source: "platform" },
		),
		native,
	};
}

async function exportModel(model) {
	const mappings = await Promise.all(
		model.providers.map(async (mapping) => await exportMapping(model, mapping)),
	);
	return {
		id: model.id,
		name: model.name,
		family: model.family,
		free: model.free === true,
		native: mappings.some((mapping) => mapping.native),
		providers: mappings,
	};
}

/** What the Blood path must know about a provider it serves. */
function exportNativeTraits(id) {
	const { streamsTypedChunks: _, ...traits } = answerTraits(id);
	return {
		chatPath: providerPath(id),
		sendsClientRequestId: sendsClientRequestId(id),
		// chat.ts reads and prices the tier an answer names for OpenAI alone among these providers.
		readsServiceTier: id === "openai",
		...traits,
	};
}

const catalogue = {
	schemaCacheVersion: SCHEMA_CACHE_VERSION,
	appVersion: getAppVersion(),
	providers: providers.map((provider) => ({
		id: provider.id,
		name: provider.name,
		apiKeyEnv: provider.env.required.apiKey ?? "",
		baseUrlEnv: provider.env.optional?.baseUrl,
		defaultBaseUrl: getProviderDefaultBaseUrl(provider.id),
		forwardsSafetyIdentifier: provider.forwardsSafetyIdentifier === true,
		native: NATIVE_PROVIDERS.has(provider.id)
			? exportNativeTraits(provider.id)
			: undefined,
	})),
	aliases: models.flatMap((model) =>
		(model.aliases ?? []).map((name) => ({
			name,
			virtual: model.aliasesAreVirtual === true,
		})),
	),
	models: await Promise.all(models.map(exportModel)),
};

const output =
	process.argv[2] ??
	fileURLToPath(new URL("../catalogue.json", import.meta.url));
writeFileSync(output, `${JSON.stringify(catalogue)}\n`);

const native = catalogue.models.flatMap((model) =>
	model.providers.filter((mapping) => mapping.native),
);
const isActive = ({ deactivatedAtMs }) =>
	deactivatedAtMs === undefined || deactivatedAtMs > Date.now();
const byProvider = catalogue.providers
	.map(({ id }) => [id, native.filter((mapping) => mapping.providerId === id)])
	.filter(([, mappings]) => mappings.length > 0)
	.map(
		([id, mappings]) =>
			`${id} ${mappings.filter(isActive).length}/${mappings.length}`,
	);
process.stdout.write(
	`${catalogue.models.length} models, ${native.length} native mappings, ${native.filter(isActive).length} of them active: ${byProvider.join(", ")}\n`,
);
// The packages open a Redis client on import, which would keep the process alive.
process.exit(0);
