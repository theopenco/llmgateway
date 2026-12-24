/**
 * Works out how requests to one deployment and its answers differ from plain OpenAI chat
 * completions, by calling the compiled TypeScript with probe requests. Nothing here is typed in per
 * provider: `describeWire` reads the differences off what TypeScript does, writes the same request
 * the way the Blood path would (`bloodBody`), and gives up on the mapping when the two disagree.
 */
import { isDeepStrictEqual } from "node:util";

const importPackage = async (path) =>
	await import(new URL(`../../../packages/${path}`, import.meta.url).href);
const importGateway = async (path) =>
	await import(new URL(`../../gateway/dist/${path}`, import.meta.url).href);

const { getProviderDefaultBaseUrl } = await importPackage(
	"actions/dist/provider-default-base-urls.js",
);
const { getProviderEndpoint } = await importPackage(
	"actions/dist/get-provider-endpoint.js",
);
const { getProviderHeaders } = await importPackage(
	"actions/dist/get-provider-headers.js",
);
const { createUpstreamClientRequestId, getUpstreamRequestId } =
	await importPackage("actions/dist/upstream-request-id.js");
const { prepareRequestBody } = await importPackage(
	"actions/dist/prepare-request-body.js",
);
const { mappingSupportsToolChoice } = await importPackage(
	"actions/dist/tool-choice-support.js",
);
const { clampTemperature } = await importGateway(
	"chat/tools/clamp-temperature.js",
);
const { extractContent } = await importGateway("chat/tools/extract-content.js");
const { extractReasoning } = await importGateway(
	"chat/tools/extract-reasoning.js",
);
const { extractTokenUsage } = await importGateway(
	"chat/tools/extract-token-usage.js",
);
const { extractToolCalls } = await importGateway(
	"chat/tools/extract-tool-calls.js",
);
const { parseProviderResponse } = await importGateway(
	"chat/tools/parse-provider-response.js",
);
const { transformResponseToOpenai } = await importGateway(
	"chat/tools/transform-response-to-openai.js",
);
const { transformStreamingToOpenai } = await importGateway(
	"chat/tools/transform-streaming-to-openai.js",
);

const SAFETY_IDENTIFIER = "org_probe";
const BASE = "http://probe";

// ---------------------------------------------------------------------------
// Probe requests
// ---------------------------------------------------------------------------

const TURNS = [
	{ role: "system", content: "s" },
	{ role: "user", content: "u" },
	{ role: "assistant", content: "a" },
	{ role: "user", content: [{ type: "text", text: "p" }], name: "n" },
];
const call = (id, args = "{}") => ({
	id,
	type: "function",
	function: { name: `f_${id}`, arguments: args },
});
/** A finished tool round: the turn that calls `calls`, and an answer to each. */
const toolRound = (assistant, calls, result = "r") => [
	{ role: "user", content: "u" },
	{ role: "assistant", ...assistant, tool_calls: calls },
	...calls.map(({ id }) => ({
		role: "tool",
		content: result,
		tool_call_id: id,
	})),
];
const tool = (parameters, extra = {}) => ({
	type: "function",
	function: { name: "f", description: "d", parameters, ...extra },
});
const TOOLS = [
	tool({ type: "object", properties: {} }),
	tool(
		{
			type: "object",
			properties: {
				a: { type: "string", enum: ["x", "y"], minLength: 1, format: "date" },
				b: { anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }] },
				c: {
					type: ["array", "null"],
					items: { $ref: "#/$defs/d" },
					maxItems: 3,
				},
				e: { const: "z", title: "E", examples: ["z"] },
			},
			required: ["a"],
			additionalProperties: false,
			$defs: { d: { allOf: [{ type: "object", properties: {} }] } },
			$schema: "http://json-schema.org/draft-07/schema#",
		},
		{ strict: true },
	),
	{ type: "function", function: { name: "g", parameters: { type: "object" } } },
];
const TOOLS_WITH_DEFAULTS = [
	tool({ type: "object", properties: { a: { type: "string", default: "x" } } }),
];
const NAMED_CHOICE = { type: "function", function: { name: "f" } };
const TOOL_CHOICES = {
	auto: "auto",
	none: "none",
	required: "required",
	function: NAMED_CHOICE,
};
const JSON_OBJECT = { type: "json_object" };
const JSON_SCHEMA = {
	type: "json_schema",
	json_schema: {
		name: "n",
		description: "d",
		schema: TOOLS[1].function.parameters,
		strict: true,
	},
};
const SAMPLING = {
	temperature: 0.5,
	max_tokens: 100,
	top_p: 0.9,
	frequency_penalty: 0.1,
	presence_penalty: 0.2,
};

/** What the Blood path sends for `request`, field by field in the order it writes them. */
export function bloodBody(wire, request, stream) {
	const shaped =
		request.tools !== undefined || request.response_format !== undefined;
	const maxTokens =
		request.max_tokens !== undefined && request.max_tokens < wire.leastMaxTokens
			? wire.leastMaxTokens
			: request.max_tokens;
	const messages = (request.messages ?? TURNS).map((message) =>
		message.tool_calls && wire.toolCallReasoning !== undefined
			? { ...message, reasoning_content: wire.toolCallReasoning }
			: message,
	);
	const body = {
		model: wire.model,
		messages,
		stream,
		tools: request.tools,
		parallel_tool_calls: wire.parallelToolCalls
			? request.parallel_tool_calls
			: undefined,
		tool_choice: request.tool_choice,
		safety_identifier: wire.safetyIdentifier ? SAFETY_IDENTIFIER : undefined,
		stream_options:
			stream && wire.streamOptions ? { include_usage: true } : undefined,
		response_format: request.response_format,
		temperature: request.temperature,
		[wire.maxTokensField]: maxTokens,
		top_p: request.top_p,
		frequency_penalty: request.frequency_penalty,
		presence_penalty: request.presence_penalty,
		stop: wire.stop ? request.stop : undefined,
		seed: wire.seed ? request.seed : undefined,
	};
	const suffix = shaped ? wire.shapedSuffix : wire.suffix;
	return `${JSON.stringify(body).slice(0, -1)}${suffix ?? ""}}`;
}

/** What TypeScript sends, as text because key order is part of the bytes. */
export async function typescriptBody(model, mapping, request, stream) {
	const body = await prepareRequestBody(
		mapping.providerId,
		model.id,
		null,
		mapping.externalId,
		structuredClone(request.messages ?? TURNS),
		stream,
		request.temperature,
		request.max_tokens,
		request.top_p,
		request.frequency_penalty,
		request.presence_penalty,
		structuredClone(request.response_format),
		structuredClone(request.tools),
		structuredClone(request.tool_choice),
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
		SAFETY_IDENTIFIER,
		mapping,
		undefined, // reasoning_mode
		undefined, // providerCacheAutoTtl
		request.parallel_tool_calls,
		undefined, // webSearchFormat
		false, // forwardCacheControl
		false, // keepUnsetToolStrict
		request.stop,
		request.seed,
	);
	return JSON.stringify(body);
}

async function matches(model, mapping, wire, request) {
	for (const stream of [false, true]) {
		const sent = await typescriptBody(model, mapping, request, stream);
		if (sent !== bloodBody(wire, request, stream)) {
			return false;
		}
	}
	return true;
}

/** The text TypeScript appends after the fields every provider gets, or null when that is not all. */
async function suffixOf(model, mapping, wire, request) {
	const suffixes = new Set();
	for (const stream of [false, true]) {
		const sent = await typescriptBody(model, mapping, request, stream);
		const plain = bloodBody(
			{ ...wire, suffix: "", shapedSuffix: "" },
			request,
			stream,
		).slice(0, -1);
		if (!sent.startsWith(plain)) {
			return null;
		}
		suffixes.add(sent.slice(plain.length, -1));
	}
	const [suffix] = suffixes;
	return suffixes.size === 1 && (suffix === "" || suffix.startsWith(","))
		? suffix
		: null;
}

/** The request side of a wire, or null when TypeScript sends something else for a plain chat. */
async function describeBody(model, mapping) {
	const sent = async (request, stream = false) =>
		JSON.parse(await typescriptBody(model, mapping, request, stream));
	const body = await sent(SAMPLING, true);
	const maxTokensField =
		"max_completion_tokens" in body ? "max_completion_tokens" : "max_tokens";
	const raised = (await sent({ max_tokens: 1 }))[maxTokensField];
	const wire = {
		model: body.model,
		safetyIdentifier: "safety_identifier" in body,
		streamOptions: "stream_options" in body,
		maxTokensField,
		leastMaxTokens: raised === 1 ? 0 : raised,
	};
	wire.suffix = await suffixOf(model, mapping, wire, {});
	if (wire.suffix === null) {
		return null;
	}
	for (const request of [
		{},
		SAMPLING,
		...[0, -3, 5, 15, 15.5, 16, 17].map((max_tokens) => ({ max_tokens })),
		{ temperature: 0, top_p: 1 },
	]) {
		if (!(await matches(model, mapping, wire, request))) {
			return null;
		}
	}

	const forwards = async (request) =>
		isDeepStrictEqual(
			await sent(request),
			await sent({ ...request, stop: undefined, seed: undefined }),
		)
			? false
			: true;
	wire.stop = await forwards({ stop: ["x", "y"] });
	wire.seed = await forwards({ seed: 7 });
	wire.emptyTextParts = await matches(model, mapping, wire, {
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: "" },
					{ type: "text", text: "u" },
				],
			},
		],
	});
	if (
		!(await matches(model, mapping, wire, { stop: "x" })) ||
		!(await matches(model, mapping, wire, {
			...SAMPLING,
			stop: ["x"],
			seed: 7,
		}))
	) {
		return null;
	}

	wire.shapedSuffix = await suffixOf(model, mapping, wire, {
		response_format: { type: "text" },
	});
	wire.responseFormat =
		wire.shapedSuffix !== null &&
		(await matches(model, mapping, wire, {
			response_format: { type: "text" },
			...SAMPLING,
			seed: 7,
		}));
	wire.jsonObject =
		wire.responseFormat &&
		mapping.jsonOutput === true &&
		(await matches(model, mapping, wire, { response_format: JSON_OBJECT }));
	wire.jsonSchema =
		wire.responseFormat &&
		mapping.jsonOutputSchema === true &&
		(await matches(model, mapping, wire, { response_format: JSON_SCHEMA }));
	Object.assign(wire, await describeTools(model, mapping, wire, sent));
	wire.shapedSuffix ??= "";
	return wire;
}

/** Which tool requests the Blood path can write for this mapping. */
async function describeTools(model, mapping, wire, sent) {
	const none = { tools: false, toolChoices: [] };
	if (mapping.tools !== true || wire.shapedSuffix === null) {
		return none;
	}
	const withCalls = await sent({
		messages: toolRound({ content: "c" }, [call("a")]),
	});
	const described = {
		...wire,
		toolCallReasoning: withCalls.messages[1].reasoning_content,
		parallelToolCalls:
			"parallel_tool_calls" in
			(await sent({ tools: TOOLS, parallel_tool_calls: false })),
	};
	const fits = async (request) =>
		await matches(model, mapping, described, request);
	for (const request of [
		{ tools: TOOLS },
		{ tools: TOOLS, parallel_tool_calls: true, ...SAMPLING },
		{ tools: TOOLS, response_format: { type: "text" } },
		{
			messages: toolRound({ content: "c" }, [call("a"), call("b", '{"x":1}')]),
		},
		{
			messages: toolRound({ content: "c" }, [call("a")]),
			tools: TOOLS,
			seed: 7,
		},
	]) {
		if (!(await fits(request))) {
			return none;
		}
	}
	const toolChoices = [];
	for (const [mode, tool_choice] of Object.entries(TOOL_CHOICES)) {
		if (
			mappingSupportsToolChoice(mapping, tool_choice) &&
			(await fits({ tools: TOOLS, tool_choice }))
		) {
			toolChoices.push(mode);
		}
	}
	return {
		tools: true,
		toolChoices,
		toolCallReasoning: described.toolCallReasoning,
		parallelToolCalls: described.parallelToolCalls,
		schemaDefaults: await fits({ tools: TOOLS_WITH_DEFAULTS }),
		toolTextParts: await fits({
			messages: toolRound(
				{ content: "c" },
				[call("a")],
				[{ type: "text", text: "r" }],
			),
		}),
		nullContent: await fits({
			messages: toolRound({ content: null }, [call("a")]),
		}),
		missingContent: await fits({ messages: toolRound({}, [call("a")]) }),
	};
}

// ---------------------------------------------------------------------------
// Address and headers
// ---------------------------------------------------------------------------

function endpoint(model, mapping, stream, baseUrl) {
	return getProviderEndpoint(
		mapping.providerId,
		baseUrl,
		mapping.externalId,
		undefined, // token
		stream,
		mapping.reasoning === true,
		false, // hasExistingToolCalls
		undefined, // providerKeyOptions
		0, // configIndex
		false, // imageGenerations
		undefined, // region
		false, // skipEnvVars
		model.id,
		undefined, // vertexTokenType
		undefined, // variant
		mapping.apiFormat,
	);
}

/** The path after the base URL, or null when it depends on more than the provider. */
function describePath(model, mapping) {
	const url = endpoint(model, mapping, false, BASE);
	const standard = getProviderDefaultBaseUrl(mapping.providerId);
	return url.startsWith(`${BASE}/`) &&
		url.endsWith("/chat/completions") &&
		url === endpoint(model, mapping, true, BASE) &&
		standard !== undefined &&
		`${standard}${url.slice(BASE.length)}` === endpoint(model, mapping, true)
		? url.slice(BASE.length)
		: null;
}

/** Whether TypeScript reads the provider's base URL variable; for some it only exists on paper. */
export function readsBaseUrl(provider, variable) {
	const model = { id: "probe" };
	const mapping = { providerId: provider.id, externalId: "probe" };
	const before = process.env[variable];
	process.env[variable] = BASE;
	try {
		return endpoint(model, mapping, false).startsWith(`${BASE}/`);
	} catch {
		return false;
	} finally {
		if (before === undefined) {
			delete process.env[variable];
		} else {
			process.env[variable] = before;
		}
	}
}

/**
 * Whether the provider takes a client request id, or null when TypeScript sends other headers than
 * `x-request-id`, that id and a bearer token.
 */
function describeHeaders(provider) {
	const id = createUpstreamClientRequestId(provider);
	const takesId = id !== null;
	const headers = getProviderHeaders(provider, "key", {
		requestId: "request",
		clientRequestId: "client",
	});
	const expected = {
		"x-request-id": "request",
		...(takesId && { "X-Client-Request-Id": "client" }),
		Authorization: "Bearer key",
	};
	const logged = getUpstreamRequestId(
		provider,
		new Headers({ "x-request-id": "upstream" }),
	);
	return JSON.stringify(headers) === JSON.stringify(expected) &&
		logged === (takesId ? "upstream" : null)
		? takesId
		: null;
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

const TOOL_CALL = { index: 0, ...call("a") };
const choiceOf = (message, finish_reason) => ({
	index: 0,
	message: { role: "assistant", ...message },
	finish_reason,
});
const answer = (message, finish_reason = "stop", over = {}) => ({
	id: "x",
	created: 1,
	choices: [choiceOf(message, finish_reason)],
	usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
	...over,
});
const event = (delta, finish_reason = null, over = {}) => ({
	id: "x",
	created: 1,
	choices: [{ index: 0, delta, finish_reason }],
	...over,
});

const REFERENCE = "cerebras";

/** Events and usages the extractors must read the way they read any OpenAI-compatible provider's. */
const EVENTS = [
	event({ content: "a", reasoning: "b", reasoning_content: "c" }),
	event({ reasoning_content: "c", tool_calls: [TOOL_CALL] }, "stop"),
	event({ reasoning_details: [{ type: "reasoning.text", text: "d" }] }),
	event({}, null, {
		usage: {
			prompt_tokens: 9,
			completion_tokens: 4,
			total_tokens: 13,
			reasoning_tokens: 1,
			prompt_tokens_details: {
				cached_tokens: 2,
				cache_write_tokens: 3,
				cache_creation_input_tokens: 4,
				orchestration_input_tokens: 5,
			},
			completion_tokens_details: {
				reasoning_tokens: 2,
				orchestration_output_tokens: 6,
			},
		},
	}),
	event({}, null, {
		usage: {
			prompt_tokens: 9,
			completion_tokens: 4,
			total_tokens: 15,
			completion_tokens_details: { reasoning_tokens: 2 },
		},
	}),
];

/** How the answers of `provider` are read and rewritten, or null when no known rule covers it. */
function describeAnswers(provider, modelId, reasoning) {
	const parse = (json, id = provider) =>
		parseProviderResponse(id, modelId, structuredClone(json), [], reasoning);
	const stream = (json) =>
		transformStreamingToOpenai(
			provider,
			"p/m",
			structuredClone(json),
			[],
			undefined,
			reasoning,
			undefined,
			new Set(),
		);
	const respond = (json) =>
		transformResponseToOpenai(
			provider,
			modelId,
			structuredClone(json),
			"c",
			null,
			"stop",
			3,
			2,
			5,
			null,
			null,
			null,
			[],
			"p/m",
			"p",
			"m",
		);
	for (const json of EVENTS) {
		for (const read of [extractContent, extractReasoning, extractTokenUsage]) {
			if (!isDeepStrictEqual(read(json, provider), read(json, REFERENCE))) {
				return null;
			}
		}
	}
	const withoutTotal = answer({ content: "c" }, "stop", {
		usage: { prompt_tokens: 3, completion_tokens: 2 },
	});
	const calls = [call("a")];
	const typed = event({ content: "a" }, null, { type: "probe" });
	const { id: _id, ...nameless } = answer({ content: "c" });
	return {
		// chat.ts reads it for these three providers only.
		readsServiceTier: ["openai", "azure", "aws-bedrock"].includes(provider),
		// chat.ts takes the counts of the rewritten event as well for these two, null ones included.
		nullClearsReasoning: ["openai", "azure"].includes(provider),
		typedEvents: stream(typed)?.type !== "probe",
		mapsFinishReasons:
			stream(event({}, "end_turn")).choices[0].finish_reason === "stop",
		needsId: respond(nameless).id !== undefined,
		unwrapsJson:
			parse(answer({ content: "```json\n{}\n```" })).content === "{}",
		needsTotal: parse(withoutTotal).totalTokens === null,
		repairsToolFinish:
			parse(answer({ content: null, tool_calls: calls })).finishReason ===
			"tool_calls",
		repairsToolFinishInStream:
			stream(event({ tool_calls: [TOOL_CALL] }, "stop")).choices[0]
				.finish_reason === "tool_calls",
		logsRewrittenCalls:
			extractToolCalls(
				event({ tool_calls: [{ index: 0 }] }),
				provider,
				event({ tool_calls: [{ index: 1 }] }),
			)[0].index === 1,
		keepsEmptyReasoning:
			parse(answer({ content: "c", reasoning_content: "" }))
				.reasoningContent === "",
	};
}

// ---------------------------------------------------------------------------
// All of it
// ---------------------------------------------------------------------------

/** Sampling parameters `supportedParameters` makes chat.ts strip. */
function strippedParameters(mapping) {
	const supported = mapping.supportedParameters;
	return supported?.length > 0
		? Object.keys(SAMPLING).filter((name) => !supported.includes(name))
		: [];
}

/** The highest temperature chat.ts passes on unchanged. */
function highestTemperature(mapping) {
	const clamped = clampTemperature(1e9, mapping.providerId, mapping);
	return clamped === 1e9 ? undefined : clamped;
}

export async function describeWire(model, mapping) {
	const path = describePath(model, mapping);
	const clientRequestId = describeHeaders(mapping.providerId);
	if (path === null || clientRequestId === null) {
		return null;
	}
	const answers = describeAnswers(
		mapping.providerId,
		model.id,
		mapping.reasoning === true,
	);
	const body = await describeBody(model, mapping);
	if (answers === null || body === null) {
		return null;
	}
	// These rewrite the JSON a model wrote, so only TypeScript serves JSON formats for them.
	const heals =
		answers.unwrapsJson ||
		mapping.healStreamingJsonOutput === true ||
		mapping.splitTaggedReasoning === true;
	return {
		path,
		clientRequestId,
		...body,
		jsonObject: body.jsonObject && !heals,
		jsonSchema: body.jsonSchema && !heals,
		strippedParameters: strippedParameters(mapping),
		maxTemperature: highestTemperature(mapping),
		answers,
	};
}
