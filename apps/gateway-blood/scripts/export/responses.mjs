/**
 * What `src/responses.blood` has to know about a mapping served over OpenAI's Responses API.
 *
 * Every trait is read off bodies and answers of the compiled TypeScript. `bodyOf` then writes the
 * body `push_body` would write, and a mapping whose real bodies differ from that in any probe is left
 * out.
 */
import { isDeepStrictEqual } from "node:util";

import { renamesDeveloper } from "./roles.mjs";
import { resolved } from "./uncovered.mjs";

const importPackage = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);
const importTool = async (name) =>
	await import(
		new URL(`../../../gateway/dist/chat/tools/${name}.js`, import.meta.url).href
	);

const {
	getProviderApiTransport,
	getRequestApiFormat,
	RequestError,
	prepareRequestBody,
} = {
	...(await importPackage("actions/dist/provider-api-format.js")),
	...(await importPackage("actions/dist/prepare-request-body.js")),
};
const { REASONING_EFFORTS, usesEncryptedReasoning } = await importPackage(
	"models/dist/index.js",
);
const { extractToolCalls } = await importTool("extract-tool-calls");
const { parseProviderResponse } = await importTool("parse-provider-response");
const { transformStreamingToOpenai } = await importTool(
	"transform-streaming-to-openai",
);

/**
 * Catalogue properties the port implements, or that only matter to a request it defers. The probes
 * below run with all of them set. Prices, routing and URLs have export modules of their own.
 */
const KNOWN_PROPERTIES = new Set([
	"providerId",
	"externalId",
	"region",
	"regions",
	"apiFormat",
	"inputPrice",
	"outputPrice",
	"cachedInputPrice",
	"cacheWriteInputPrice",
	"cacheWriteInputPrice1h",
	"requestPrice",
	"pricingTiers",
	"serviceTiers",
	"serviceTierMultipliers",
	"minCacheableTokens",
	"contextSize",
	"maxOutput",
	"streaming",
	"vision",
	"audio",
	"document",
	"requiresBase64Images",
	"maxInputImages",
	"maxChatInputImages",
	"tools",
	"parallelToolCalls",
	"jsonOutput",
	"jsonOutputSchema",
	...["webSearch", "webSearchFormat", "webSearchForcedOnly"],
	...["encryptedReasoning", "decisions"],
	// Found by roles.mjs.
	"supportsDeveloperRole",
	"webSearchPrice",
	"reasoning",
	"reasoningEfforts",
	"reasoningMode",
	"reasoningModes",
	"reasoningOutput",
	"reasoningSummary",
	"reasoningMaxTokens",
	"supportsResponsesApi",
	"supportedParameters",
	"supportedToolChoices",
	"maxTemperature",
	"verbosity",
	"stability",
	"deprecatedAt",
	"deactivatedAt",
	"test",
	"quantization",
	// Read by the exporter itself.
	"supportsAssistantPrefill",
	// Judged by prices.mjs.
	...["cacheReadInputPrice", "imageInputPrice", "contentFilterPrice"],
	// Judged by options.mjs.
	...["supportsN", "supportsNStreaming", "maxN", "serviceTierRegions"],
	// Of models that draw. `drawingTraits` finds what they change here.
	...["svgOutput", "svgOnly", "imageGenerations", "perImagePrice"],
	...["supportsCustomImageSize", "supportedImageSizes", "supportsImageEdit"],
	...["supportedImageQualities", "supportsTransparentBackground"],
	"maxImagesPerRequest",
]);

/** The provider TypeScript shapes requests for. */
const transportOf = (mapping) =>
	getProviderApiTransport(
		mapping.providerId,
		getRequestApiFormat(mapping, false),
	);

const CACHE_MODES = ["auto", "passthrough", "off"];
const CACHE_RETENTIONS = ["in_memory", "24h"];
const TOOL_CHOICES = {
	auto: "auto",
	none: "none",
	required: "required",
	function: { type: "function", function: { name: "f" } },
};
const TOOLS = [
	{
		type: "function",
		function: {
			name: "f",
			description: "d",
			parameters: { type: "object", properties: { a: { type: "string" } } },
			strict: true,
		},
	},
	{ type: "function", function: { name: "g" } },
];
const SCHEMA_FORMAT = {
	type: "json_schema",
	json_schema: { name: "n", description: "d", schema: { type: "object" } },
};

const USER = [{ role: "user", content: "u" }];
const probeCall = (id, name = "f") => ({
	id,
	type: "function",
	function: { name, arguments: '{"a":"b"}' },
});
const sealed = (data, id) => ({
	type: "reasoning.encrypted",
	data,
	...(id && { id }),
	format: "openai-responses-v1",
	index: 0,
});
const text = (...parts) => parts.map((part) => ({ type: "text", text: part }));
/** One of each message shape; what becomes of them must not depend on the mapping. */
const CONVERSATIONS = [
	USER,
	[
		{ role: "developer", content: "d" },
		{ role: "system", content: text("one", "two") },
		{ role: "user", content: text("u"), name: "n" },
		{ role: "assistant", content: "a", phase: "final_answer" },
		{ role: "user", content: "" },
	],
	[
		{ role: "system", content: "s".repeat(40_000) },
		{ role: "user", content: "u" },
		{
			role: "assistant",
			content: null,
			reasoning: "r",
			reasoning_details: [sealed("e1", "rs_1"), { type: "reasoning.text" }],
			tool_calls: [probeCall("1"), probeCall("2", "g")],
		},
		{ role: "tool", content: "r", tool_call_id: "2" },
		{ role: "tool", content: text("x", "y"), name: "f" },
		{
			role: "assistant",
			content: "a",
			reasoning_content: "r",
			tool_calls: [probeCall("3")],
			content_before_tool_calls: true,
			phase: "commentary",
		},
		{ role: "tool", content: "r", tool_call_id: "3" },
		{ role: "assistant", content: null, reasoning_details: [sealed("e2")] },
		{ role: "user", content: "u" },
	],
];

/** The body TypeScript builds for a request, which can hold any field of a chat. */
export async function send(model, mapping, request = {}) {
	return await prepareRequestBody(
		getProviderApiTransport(
			mapping.providerId,
			getRequestApiFormat(mapping, false),
		),
		model.id,
		mapping.region ?? null,
		mapping.externalId,
		structuredClone(request.messages ?? USER),
		request.stream ?? false,
		request.temperature,
		request.max_tokens,
		request.top_p,
		request.frequency_penalty,
		request.presence_penalty,
		request.response_format,
		structuredClone(request.tools),
		request.tool_choice,
		request.reasoning_effort,
		mapping.reasoning === true, // supportsReasoning
		true, // isProd
		undefined, // maxImageSizeMB
		undefined, // userPlan
		undefined, // sensitive_word_check
		request.image_config,
		undefined, // effort
		mapping.imageGenerations === true,
		undefined, // webSearchTool
		undefined, // reasoning_max_tokens
		true, // useResponsesApi
		request.prompt_cache_key,
		request.prompt_cache_retention,
		request.cacheMode ?? "auto",
		undefined, // n
		request.service_tier,
		request.verbosity,
		undefined, // prompt_cache_options
		undefined, // session_id
		request.reasoning_context,
		request.safety_identifier,
		resolved(mapping),
		undefined, // reasoning_mode
		"5m", // providerCacheAutoTtl
		request.parallel_tool_calls,
		undefined, // webSearchFormat
		undefined, // forwardCacheControl
		false, // keepUnsetToolStrict
		request.stop,
		request.seed,
	);
}

const REASONING_ITEM = {
	type: "reasoning",
	id: "rs_1",
	encrypted_content: "e",
	summary: [],
};
const CALL_ADDED = {
	type: "response.output_item.added",
	output_index: 1,
	item: { type: "function_call", call_id: "c", name: "f" },
};

/** How the answers of a mapping's provider are read. */
function answerTraits(mapping) {
	const transport = transportOf(mapping);
	const transform = (event) =>
		transformStreamingToOpenai(transport, "probe", structuredClone(event), []);
	const answer = parseProviderResponse(transport, "probe", {
		status: "completed",
		output: [
			REASONING_ITEM,
			{ type: "message", content: [{ type: "output_text", text: "a" }] },
		],
		usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
	});
	const pooled = parseProviderResponse(transport, "probe", {
		status: "completed",
		output: [],
		usage: { input_tokens_details: { orchestration_input_tokens: 4 } },
	});
	const isRead =
		answer.content === "a" &&
		answer.promptTokens === 3 &&
		answer.completionTokens === 2 &&
		answer.reasoningDetails?.[0]?.data === "e" &&
		transform({ type: "response.output_text.delta", delta: "a" }).choices[0]
			.delta.content === "a" &&
		transform({ type: "response.completed", response: { output: [] } })
			.choices[0].finish_reason === "stop";
	if (!isRead) {
		return undefined;
	}
	return {
		// Of a stream's tool calls some providers' are logged and others' are lost.
		keepsStreamedCalls:
			extractToolCalls(CALL_ADDED, transport, transform(CALL_ADDED)) !== null,
		// Azure opens a stream with an event that holds nothing but its prompt filter's results.
		dropsFilterEvents: transform({ choices: [] }) === null,
		// chat.ts reads the tier an answer names for these two alone, and only shows OpenAI's.
		readsServiceTier: ["openai", "azure"].includes(mapping.providerId),
		showsServiceTier: mapping.providerId === "openai",
		addsOrchestration: pooled.promptTokens === 4 || undefined,
	};
}

const EFFORT_PROBE = { type: "object", properties: {} };

/** The traits as single probes show them. */
async function requestTraits(model, mapping) {
	const plain = await send(model, mapping);
	const full = await send(model, mapping, {
		temperature: 0.5,
		max_tokens: 1,
		safety_identifier: "org_probe",
		tools: [{ type: "function", function: { name: "f" } }],
		parallel_tool_calls: true,
		verbosity: "low",
		prompt_cache_key: "key",
		reasoning_context: "all_turns",
	});
	if (!isDeepStrictEqual(full.tools?.[0]?.parameters, EFFORT_PROBE)) {
		return undefined;
	}
	const efforts = {};
	const refusedEfforts = {};
	for (const reasoning_effort of REASONING_EFFORTS) {
		try {
			const body = await send(model, mapping, { reasoning_effort });
			efforts[reasoning_effort] = body.reasoning.effort ?? "";
		} catch (error) {
			if (!(error instanceof RequestError)) {
				throw error;
			}
			refusedEfforts[reasoning_effort] = error.message;
		}
	}
	const choices = [];
	for (const [mode, tool_choice] of Object.entries(TOOL_CHOICES)) {
		const body = await send(model, mapping, { tools: TOOLS, tool_choice });
		const sent =
			mode === "function" ? { type: "function", name: "f" } : tool_choice;
		if (isDeepStrictEqual(body.tool_choice, sent)) {
			choices.push(mode);
		}
	}
	const explicitCacheModes = [];
	for (const cacheMode of CACHE_MODES) {
		const body = await send(model, mapping, { cacheMode });
		if (body.prompt_cache_options !== undefined) {
			explicitCacheModes.push(cacheMode);
		}
	}
	const cacheRetentions = [];
	for (const prompt_cache_retention of CACHE_RETENTIONS) {
		const body = await send(model, mapping, { prompt_cache_retention });
		if (body.prompt_cache_retention !== undefined) {
			cacheRetentions.push(prompt_cache_retention);
		}
	}
	const added = await send(model, mapping, {
		messages: [{ ...USER[0], loads_tools: ["g"] }],
		tools: TOOLS,
	});
	return {
		...(await drawingTraits(model, mapping)),
		modelPrefix: plain.model.slice(0, -mapping.externalId.length),
		defaultEffort: plain.reasoning.effort,
		efforts,
		refusedEfforts,
		summary: plain.reasoning.summary,
		sendsContext: full.reasoning.context !== undefined,
		storesNothing: plain.store === false,
		asksForEncryptedReasoning: plain.include !== undefined,
		cacheRetentions,
		explicitCacheModes,
		takesCacheKey: full.prompt_cache_key !== undefined,
		derivesCacheKey: plain.prompt_cache_key !== undefined,
		sendsSafetyIdentifier: full.safety_identifier !== undefined,
		strictByDefault: full.tools[0].strict,
		choices,
		sendsParallelToolCalls: full.parallel_tool_calls !== undefined,
		fixedTemperature: plain.temperature,
		minOutputTokens: full.max_output_tokens,
		sendsVerbosity: full.text?.verbosity !== undefined,
		replaysText: await replaysText(model, mapping),
		addsTools: added.input.length === 2 || undefined,
	};
}

/** What `push_body` writes, given the input list and the cache key TypeScript derived. */
function bodyOf(traits, mapping, request, input, derivedKey) {
	const mode = request.cacheMode ?? "auto";
	const requested = traits.efforts[request.reasoning_effort];
	const { image_size: size, image_quality: quality } =
		request.image_config ?? {};
	const effort = (requested ?? traits.defaultEffort) || undefined;
	const drawnWith =
		!requested && traits.qualities?.includes(quality)
			? { effort: quality }
			: undefined;
	const functions = request.tools?.map(({ function: tool }) => ({
		type: "function",
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters ?? { type: "object", properties: {} },
		strict: tool.strict ?? traits.strictByDefault,
	}));
	const drawing = traits.drawnSizes && { type: "image_generation", size };
	const format = request.response_format;
	const textFormat =
		format?.type === "json_schema"
			? {
					type: "json_schema",
					name: format.json_schema.name,
					schema: format.json_schema.schema,
					strict: format.json_schema.strict,
				}
			: format?.type === "json_object"
				? { type: "json_object" }
				: undefined;
	const verbosity = traits.sendsVerbosity ? request.verbosity : undefined;
	const choice = request.tool_choice;
	const choiceMode = typeof choice === "object" ? choice.type : choice;
	return {
		model: `${traits.modelPrefix}${mapping.externalId}`,
		input,
		reasoning: {
			...(!drawnWith && { effort }),
			summary: traits.summary,
			context: traits.sendsContext ? request.reasoning_context : undefined,
			...drawnWith,
		},
		store: traits.storesNothing ? false : undefined,
		include: traits.asksForEncryptedReasoning
			? ["reasoning.encrypted_content"]
			: undefined,
		prompt_cache_retention:
			mode !== "off" &&
			traits.cacheRetentions.includes(request.prompt_cache_retention)
				? request.prompt_cache_retention
				: undefined,
		prompt_cache_options: traits.explicitCacheModes.includes(mode)
			? { mode: "explicit" }
			: undefined,
		prompt_cache_key:
			mode !== "off" &&
			(request.prompt_cache_key === undefined
				? traits.derivesCacheKey
				: traits.takesCacheKey)
				? derivedKey
				: undefined,
		safety_identifier: traits.sendsSafetyIdentifier
			? request.safety_identifier
			: undefined,
		stream: request.stream ? true : undefined,
		tools: drawing ? [...(functions ?? []), drawing] : functions,
		tool_choice:
			choice === undefined
				? undefined
				: !traits.choices.includes(choiceMode)
					? "auto"
					: choiceMode === "function"
						? { type: "function", name: choice.function.name }
						: choice,
		parallel_tool_calls: traits.sendsParallelToolCalls
			? request.parallel_tool_calls
			: undefined,
		temperature: traits.fixedTemperature ?? request.temperature,
		max_output_tokens:
			request.max_tokens === undefined
				? undefined
				: Math.max(request.max_tokens, traits.minOutputTokens),
		text:
			textFormat || verbosity ? { format: textFormat, verbosity } : undefined,
	};
}

const sampled = {
	temperature: 0.5,
	max_tokens: 100,
	top_p: 0.9,
	frequency_penalty: 0.1,
	presence_penalty: 0.2,
	stop: ["x"],
	seed: 7,
	safety_identifier: "org_probe",
};
const REQUESTS = [
	...CONVERSATIONS.flatMap((messages) => [
		{ messages },
		{ messages, stream: true, ...sampled },
	]),
	...REASONING_EFFORTS.flatMap((reasoning_effort) => [
		{ reasoning_effort },
		{ reasoning_effort, tools: TOOLS, tool_choice: "required" },
	]),
	...CACHE_MODES.flatMap((cacheMode) => [
		{ cacheMode, stream: true },
		...CACHE_RETENTIONS.map((prompt_cache_retention) => ({
			cacheMode,
			prompt_cache_retention,
			prompt_cache_key: "key",
		})),
	]),
	{ reasoning_context: "all_turns", reasoning_effort: "low" },
	...Object.values(TOOL_CHOICES).map((tool_choice) => ({
		tools: TOOLS,
		tool_choice,
		parallel_tool_calls: false,
	})),
	{ tools: TOOLS, parallel_tool_calls: true, temperature: 0, max_tokens: 3 },
	{ response_format: { type: "text" }, verbosity: "high" },
	{ image_config: { image_size: "1024x1024", image_quality: "high" } },
	{ response_format: { type: "json_object" } },
	{ response_format: SCHEMA_FORMAT, verbosity: "medium" },
	{
		response_format: {
			...SCHEMA_FORMAT,
			json_schema: { ...SCHEMA_FORMAT.json_schema, strict: true },
		},
	},
];

/** The input lists of the first mapping asked for, which every other one has to share. */
const knownInputs = new Map();

async function writesTheSame(model, mapping, traits) {
	const renames = await renamesDeveloper(mapping, (one, messages) =>
		send(model, one, { messages }),
	);
	for (const request of [...REQUESTS, ...drawingRequests(traits)]) {
		if (request.reasoning_effort in traits.refusedEfforts) {
			continue;
		}
		const real = await send(model, mapping, request);
		const input = JSON.stringify(real.input);
		const messages = JSON.stringify([
			request.messages,
			traits.drawsInText && request.image_config,
			traits.drawsInText,
			traits.replaysText,
			renames,
			model.supportsSystemRole,
		]);
		if (!knownInputs.has(messages)) {
			knownInputs.set(messages, input);
		}
		const mine = bodyOf(
			traits,
			mapping,
			request,
			real.input,
			real.prompt_cache_key,
		);
		// Key order is part of the bytes sent upstream.
		if (
			knownInputs.get(messages) !== input ||
			JSON.stringify(real) !== JSON.stringify(mine)
		) {
			return false;
		}
	}
	return true;
}

export async function describe(model, mapping) {
	if (
		// Over the API of another provider TypeScript does not even look at the rest.
		(mapping.providerId === "vertex-openai" ||
			transportOf(mapping) === mapping.providerId) &&
		Object.entries(mapping).some(
			([key, value]) => value !== undefined && !KNOWN_PROPERTIES.has(key),
		)
	) {
		return undefined;
	}
	const answers = answerTraits(mapping);
	const traits = answers && (await requestTraits(model, mapping));
	if (!traits || !(await writesTheSame(model, mapping, traits))) {
		return undefined;
	}
	return {
		...traits,
		...answers,
		// Whether answers bind a conversation to the credential that gave them.
		bindsReasoning: model.providers.some(
			(other) =>
				other.providerId === mapping.providerId &&
				usesEncryptedReasoning(other),
		),
	};
}
/** What a model that draws changes about its bodies, and what it refuses. */
async function drawingTraits(model, mapping) {
	// Every model there reads and writes drawings in its text, whatever is said of it.
	const drawsInText = transportOf(mapping) === "quiver" || undefined;
	if (!drawsInText && !model.output?.includes("image")) {
		return {};
	}
	const plain = await send(model, mapping);
	const qualities = [];
	for (const image_quality of REASONING_EFFORTS) {
		const body = await send(model, mapping, {
			image_config: { image_quality },
		});
		if (body.reasoning.effort !== plain.reasoning.effort) {
			qualities.push(image_quality);
		}
	}
	if (!plain.tools?.some(({ type }) => type === "image_generation")) {
		return { drawsInText, qualities };
	}
	const drawnSizes = [];
	for (const image_size of mapping.supportedImageSizes ?? []) {
		const body = await send(model, mapping, { image_config: { image_size } });
		if (body.tools.at(-1).size === image_size) {
			drawnSizes.push(image_size);
		}
	}
	const unknown = "0x0";
	const sizeRefusal = await send(model, mapping, {
		image_config: { image_size: unknown },
	}).then(
		() => undefined,
		({ message }) => message.split(unknown),
	);
	return { qualities, drawnSizes, sizeRefusal };
}

const DRAWN = [
	{
		role: "user",
		content: [
			{ type: "text", text: "a" },
			{
				type: "image_url",
				image_url: { url: "data:image/svg+xml;base64,PHN2Zy8+" },
			},
		],
	},
];
/** What only a model that draws is asked for. */
const drawingRequests = ({ drawsInText, drawnSizes = [] }) => [
	...drawnSizes.map((image_size) => ({ image_config: { image_size } })),
	...(drawsInText
		? REASONING_EFFORTS.flatMap((image_quality) => [
				{
					messages: DRAWN,
					image_config: { image_quality, aspect_ratio: "16:9" },
				},
				{ reasoning_effort: "none", image_config: { image_quality } },
				{ reasoning_effort: "low", image_config: { image_quality } },
			])
		: []),
];

const REPLAYED = [
	USER[0],
	{
		role: "assistant",
		content: null,
		reasoning: "r",
		tool_calls: [probeCall("1")],
	},
	{ role: "tool", content: "r", tool_call_id: "1" },
];
/** Whether what a turn with calls thought goes back as plain text when no sealed reasoning does. */
async function replaysText(model, mapping) {
	const { input } = await send(model, mapping, { messages: REPLAYED });
	return (
		input.some(({ content }) => content?.[0]?.type === "reasoning_text") ||
		undefined
	);
}

/** What a body goes by in the name of the model alone, for `scripts/export/stems.mjs`. */
export async function nuancesOf(model, mapping) {
	const plain = await send(model, mapping);
	const cacheRetentions = [];
	for (const prompt_cache_retention of CACHE_RETENTIONS) {
		const body = await send(model, mapping, { prompt_cache_retention });
		if (body.prompt_cache_retention !== undefined) {
			cacheRetentions.push(prompt_cache_retention);
		}
	}
	const explicitCacheModes = [];
	for (const cacheMode of CACHE_MODES) {
		const body = await send(model, mapping, { cacheMode });
		if (body.prompt_cache_options !== undefined) {
			explicitCacheModes.push(cacheMode);
		}
	}
	return {
		fixedTemperature: plain.temperature,
		defaultEffort: plain.reasoning.effort,
		cacheRetentions,
		explicitCacheModes,
		replaysText: await replaysText(model, mapping),
	};
}
