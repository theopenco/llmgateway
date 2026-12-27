/** What `src/google.blood` has to know about a mapping, found by calling the TypeScript. */
import { isDeepStrictEqual } from "node:util";

import { resolved } from "./uncovered.mjs";

const { prepareRequestBody } = await import(
	new URL(
		"../../../../packages/actions/dist/prepare-request-body.js",
		import.meta.url,
	).href
);
const { extractTokenUsage } = await import(
	new URL(
		"../../../gateway/dist/chat/tools/extract-token-usage.js",
		import.meta.url,
	).href
);
const { getProviderApiTransport } = await import(
	new URL(
		"../../../../packages/actions/dist/provider-api-format.js",
		import.meta.url,
	).href
);

/**
 * What the module, or another part of the gateway, knows how to handle. A property that is not listed
 * leaves the mapping undescribed, and the export fails.
 */
const KNOWN = new Set([
	...["test", "providerId", "externalId", "region", "regions"],
	...["inputPrice", "outputPrice", "cachedInputPrice", "requestPrice"],
	...["pricingTiers", "cacheWriteInputPrice", "webSearchPrice"],
	...["inputAudioPrice", "cachedInputAudioPrice"],
	...["contextSize", "maxOutput", "minCacheableTokens", "streaming"],
	...["reasoning", "reasoningEfforts", "reasoningMaxTokens"],
	...["imageInputPrice", "imageInputTokensByResolution", "maxInputImages"],
	...["imageOutputPrice", "imageOutputTokensByResolution"],
	...["supportedAspectRatios", "supportedImageResolutions", "svgOutput"],
	...["supportsImageEdit", "supportsTransparentBackground"],
	...["vision", "audio", "document", "tools", "webSearch"],
	...["jsonOutput", "jsonOutputSchema"],
	...["serviceTiers", "serviceTierRegions", "serviceTierMultipliers"],
	...["supportedParameters", "supportedToolChoices"],
	...["supportsAssistantPrefill", "maxTemperature"],
	// Of listings, and without any meaning here.
	...["apiFormat", "supportsDeveloperRole", "webSearchFormat"],
	...["webSearchForcedOnly", "reasoningOutput", "quantization"],
	// Whether the Interactions API can be asked instead.
	"midConversationTools",
	// Read by answers.mjs.
	"healStreamingJsonOutput",
	// Judged by options.mjs.
	...["supportsN", "supportsNStreaming", "maxN"],
	// Read by the exporter itself and by abilities.mjs.
	...["requiresBase64Images", "maxChatInputImages"],
	// Judged by prices.mjs.
	...["cacheReadInputPrice", "cacheWriteInputPrice1h"],
	...["deprecatedAt", "deactivatedAt", "stability", "dataPolicy"],
]);

const TOOLS = [
	{
		type: "function",
		function: {
			name: "f",
			description: "d",
			parameters: { type: "object", properties: { a: { type: "string" } } },
		},
	},
];
const SENT_TOOLS = [
	{
		functionDeclarations: [
			{
				name: "f",
				description: "d",
				parameters: { type: "object", properties: { a: { type: "string" } } },
			},
		],
	},
];
const TOOL_CHOICES = {
	auto: "auto",
	none: "none",
	required: "required",
	function: { type: "function", function: { name: "f" } },
};
const TOOL_CONFIGS = {
	none: { mode: "NONE" },
	required: { mode: "ANY" },
	function: { mode: "ANY", allowedFunctionNames: ["f"] },
};
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

const MESSAGES = [
	{ role: "system", content: "s" },
	{ role: "user", content: "u" },
	{
		role: "assistant",
		content: "a",
		tool_calls: [
			{
				id: "1",
				type: "function",
				function: { name: "f", arguments: '{"a":1}' },
			},
		],
	},
	{ role: "tool", content: "r", tool_call_id: "1" },
];
const CONTENTS = [
	{ role: "user", parts: [{ text: "s" }] },
	{ role: "user", parts: [{ text: "u" }] },
	{
		role: "model",
		parts: [
			{ text: "a" },
			{
				functionCall: { name: "f", args: { a: 1 } },
				thoughtSignature: "skip_thought_signature_validator",
			},
		],
	},
	{
		role: "user",
		parts: [{ functionResponse: { name: "f", response: { result: "r" } } }],
	},
];
const SAFETY = [
	"HARM_CATEGORY_HARASSMENT",
	"HARM_CATEGORY_HATE_SPEECH",
	"HARM_CATEGORY_SEXUALLY_EXPLICIT",
	"HARM_CATEGORY_DANGEROUS_CONTENT",
].map((category) => ({ category, threshold: "OFF" }));

/** The body TypeScript sends to a mapping for the parameters `src/google.blood` handles. */
export async function requestBody(model, mapping, messages, options = {}) {
	return await prepareRequestBody(
		getProviderApiTransport(mapping.providerId, mapping.apiFormat),
		model.id,
		mapping.region ?? null,
		mapping.externalId,
		structuredClone(messages),
		options.stream === true,
		options.temperature,
		options.max_tokens,
		options.top_p,
		options.frequency_penalty,
		options.presence_penalty,
		structuredClone(options.response_format),
		structuredClone(options.tools),
		options.tool_choice,
		options.reasoning_effort,
		mapping.reasoning === true, // supportsReasoning
		true, // isProd
		...[undefined, undefined, undefined], // image size, plan, word check
		options.image_config,
		undefined, // effort
		false, // imageGenerations
		undefined, // webSearchTool
		options.reasoning_max_tokens,
		false, // useResponsesApi
		...[undefined, undefined], // prompt cache key, retention
		options.providerCacheControlMode,
		undefined, // n
		undefined, // service_tier
		undefined, // verbosity
		...[undefined, undefined, undefined], // prompt cache options, session, reasoning context
		undefined, // safety_identifier
		resolved(mapping),
		undefined, // reasoning_mode
		options.providerCacheAutoTtl,
		options.parallel_tool_calls,
		...[undefined, undefined, undefined], // web search format, forwardCacheControl, keepUnsetToolStrict
		options.stop,
		options.seed,
		options.googleInteractions,
	);
}

/** `wireTraits` of a mapping, or `undefined` when TypeScript does something the module does not. */
export async function describe(model, mapping) {
	if (
		// Over the API of another provider TypeScript does not even look at the rest.
		getProviderApiTransport(mapping.providerId, mapping.apiFormat) ===
			mapping.providerId &&
		Object.keys(mapping).some(
			(key) => mapping[key] !== undefined && !KNOWN.has(key),
		)
	) {
		return undefined;
	}
	const send = async (options) =>
		await requestBody(model, mapping, MESSAGES, options);
	const plain = await send({});
	const thinking = plain.generationConfig?.thinkingConfig;
	const thinks = mapping.reasoning === true;
	const efforts = await Promise.all(
		(thinks ? EFFORTS : []).map(async (name) => ({
			name,
			config: JSON.stringify(
				(await send({ reasoning_effort: name })).generationConfig
					.thinkingConfig,
			),
		})),
	);
	const choices = [];
	for (const [mode, tool_choice] of Object.entries(TOOL_CHOICES)) {
		const configs = await Promise.all(
			[undefined, "none"].map(
				async (reasoning_effort) =>
					(await send({ tools: TOOLS, tool_choice, reasoning_effort }))
						.toolConfig?.functionCallingConfig,
			),
		);
		if (
			configs.every((config) => isDeepStrictEqual(config, TOOL_CONFIGS[mode]))
		) {
			choices.push(mode);
		} else if (configs.some((config) => config !== undefined)) {
			return undefined;
		}
	}
	const schema = { type: "object", properties: { a: { type: "string" } } };
	const formatted = (
		await send({
			response_format: {
				type: "json_schema",
				json_schema: { name: "n", schema },
			},
		})
	).generationConfig;
	const everything = await send({
		stream: true,
		tools: TOOLS,
		tool_choice: "auto",
		parallel_tool_calls: true,
		temperature: 0.5,
		max_tokens: 100,
		top_p: 0.9,
		frequency_penalty: 0.1,
		presence_penalty: 0.2,
		stop: "x",
		seed: 7,
		reasoning_max_tokens: 1000,
	});
	const { stopSequences, seed } = everything.generationConfig;
	const fixed = plain.generationConfig?.temperature;
	const { maxOutputTokens: least } = (await send({ max_tokens: 1 }))
		.generationConfig;
	const expected = {
		tools: SENT_TOOLS,
		contents: CONTENTS,
		generationConfig: {
			temperature: fixed ?? 0.5,
			maxOutputTokens: 100,
			topP: 0.9,
			...(stopSequences && { stopSequences: ["x"] }),
			...(seed !== undefined && { seed: 7 }),
			...(thinks && {
				thinkingConfig: { includeThoughts: true, thinkingBudget: 1000 },
			}),
		},
		safetySettings: SAFETY,
	};
	// Key order is part of the bytes sent.
	if (
		(thinking !== undefined) !== thinks ||
		JSON.stringify(everything) !== JSON.stringify(expected) ||
		formatted.responseMimeType !== "application/json"
	) {
		return undefined;
	}
	const { imageConfig } = (
		await send({
			image_config: { background: "opaque", output_format: "svg" },
		})
	).generationConfig;
	const asked = await send({ googleInteractions: true });
	return {
		takesInteractions: "input" in asked || undefined,
		takesBackground: imageConfig?.background === "OPAQUE" || undefined,
		layersSvg: imageConfig?.task === "SVG_LAYERING" || undefined,
		standardSchemas: isDeepStrictEqual(formatted.responseJsonSchema, schema),
		thinking: JSON.stringify(thinking) ?? "",
		efforts,
		choices,
		takesStop: stopSequences !== undefined,
		takesSeed: seed !== undefined,
		// chat.ts puts Google's own counts into the chunks of Google's providers alone.
		showsCounts:
			extractTokenUsage(
				{ usageMetadata: { promptTokenCount: 3 } },
				mapping.providerId,
			).promptTokens !== 3 || undefined,
		fixedTemperature: fixed,
		leastOutput: least > 1 ? least : undefined,
	};
}
