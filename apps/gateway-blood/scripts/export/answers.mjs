/**
 * How TypeScript reads what a provider answers to a chat completion, found by giving its functions one
 * answer of each kind. `src/types.blood` explains the fields (`Traits`).
 */
// The probes make the gateway's modules warn about answers they do not know.
process.env.LOG_LEVEL = "error";

const load = async (path) =>
	await import(new URL(`../../../../${path}`, import.meta.url).href);
const tool = async (name) => await load(`apps/gateway/dist/chat/tools/${name}`);

const { getProviderApiTransport } = await load(
	"packages/actions/dist/provider-api-format.js",
);
const { extractTokenUsage } = await tool("extract-token-usage.js");
const { extractToolCalls } = await tool("extract-tool-calls.js");
const { parseProviderResponse } = await tool("parse-provider-response.js");
const { transformResponseToOpenai } = await tool(
	"transform-response-to-openai.js",
);
const { transformStreamingToOpenai } = await tool(
	"transform-streaming-to-openai.js",
);

/** Providers whose own API is not OpenAI's. */
const OTHER_APIS = new Set([
	"anthropic",
	"vertex-anthropic",
	"azure-anthropic",
	"google-ai-studio",
	"google-vertex",
	"quartz",
	"aws-bedrock",
]);
/** Whose way of reading a mapping's chat completions go through. */
const transportOf = (providerId, apiFormat) => {
	const transport = getProviderApiTransport(providerId, apiFormat);
	return OTHER_APIS.has(transport) ? "openai" : transport;
};

const TYPED = [
	{ type: "thinking", thinking: [{ type: "text", text: "t" }] },
	{ type: "text", text: "a" },
];
const CITATION = {
	type: "url_citation",
	url_citation: { url: "u", title: "t" },
};
const call = () => ({ id: "1", function: { name: "f", arguments: "{}" } });

// Built anew for each probe: some of the functions write into it.
const answer = (message, over = {}) => ({
	id: "probe",
	choices: [{ index: 0, message, finish_reason: "stop" }],
	usage: { prompt_tokens: 3, completion_tokens: 2 },
	...over,
});
const finished = (reason) => ({
	choices: [{ index: 0, message: { content: "a" }, finish_reason: reason }],
});

/** The traits of the chat completions a provider serves, by the API format of the mapping. */
export function answerTraits(providerId, apiFormat) {
	const transport = transportOf(providerId, apiFormat);
	const parse = (message, over, messages) =>
		parseProviderResponse(transport, "probe", answer(message, over), messages);
	const rewrite = (json, annotations = null) =>
		transformResponseToOpenai(
			providerId,
			"probe",
			json,
			"a",
			null,
			"stop",
			...[3, 2, 5, null, null, null, []],
			...["probe", providerId, "probe"],
			...[null, false, annotations, null, "", undefined],
			...[null, null, null, null, null, null, undefined, undefined],
			transport,
		);
	const event = (over) =>
		transformStreamingToOpenai(
			transport,
			"probe",
			{ id: "probe", created: 1, ...over },
			[],
		);
	const choice = (over) =>
		event({ choices: [{ index: 0, delta: {}, ...over }] }).choices[0];
	const written = { cached_tokens: 1, cache_write_tokens: 7 };
	const created = { cached_tokens: 1, cache_creation_input_tokens: 7 };
	const usage = (details) => ({
		usage: {
			prompt_tokens: 9,
			completion_tokens: 2,
			prompt_tokens_details: details,
		},
	});
	const cited = rewrite(
		answer({ content: "a", annotations: [{ type: "url_citation", url: "u" }] }),
		[CITATION],
	).choices[0].message.annotations[0];
	const calling = { choices: [{ index: 0, delta: { tool_calls: [call()] } }] };
	return {
		// chat.ts reads the tier an answer names for these three by name.
		readsServiceTier: ["openai", "azure", "aws-bedrock"].includes(providerId),
		rebuildsWithoutId:
			rewrite(answer({ content: "a" }, { id: "", extra: true })).extra ===
			undefined,
		unwrapsJsonFences:
			parse({ content: '```json\n{"a": 1}\n```' }).content === '{"a":1}',
		sumsTotalTokens: parse({ content: "a" }).totalTokens === 5,
		mapsStreamFinishReasons:
			choice({ finish_reason: "end_turn" }).finish_reason === "stop",
		renamesToolStops:
			parse({ content: null, tool_calls: [call()] }).finishReason ===
			"tool_calls",
		renamesStreamedToolStops:
			choice({ delta: { tool_calls: [call()] }, finish_reason: "stop" })
				.finish_reason === "tool_calls",
		keepsFinishReasons:
			parse({}, finished("end_turn")).finishReason === "end_turn",
		readsFirstChoice: parse({ content: "a", refusal: "no" }).refusal === null,
		needsChoices: parse({}, { choices: undefined }).promptTokens !== 3,
		keepsAnnotations: cited.url_citation === undefined,
		takesTypedText: parse({ content: TYPED }).content === "a",
		streamsTypedText:
			choice({ delta: { content: structuredClone(TYPED) } }).delta.content ===
			"a",
		ignoresCacheWrites:
			parse({ content: "a" }, usage(written)).cacheCreationTokens === null &&
			parse({ content: "a" }, usage(created)).cacheCreationTokens === null,
		readsCacheCreation:
			extractTokenUsage(usage(created), transport).cacheCreationTokens === 7,
		addsOrchestration:
			extractTokenUsage(
				{
					usage: {
						prompt_tokens: 1,
						prompt_tokens_details: { orchestration_input_tokens: 4 },
					},
				},
				transport,
			).promptTokens === 5,
		logsClientCalls:
			extractToolCalls(calling, transport, event(structuredClone(calling)))[0]
				.type === "function",
		knowsTypedEvents: event({ type: "keepalive" }) === null,
		dropsFilterEvent:
			transformStreamingToOpenai(
				transport,
				"probe",
				{ id: "", object: "", model: "", choices: [] },
				[],
			) === null,
		readsSources:
			parse({ content: "a" }, { web_search: [{ link: "u" }] })
				.webSearchCount === 1,
		// They go to the client, and nobody else hears of them.
		ignoresImages:
			parse({ content: "a", images: [{ image_url: { url: "data:" } }] }).images
				.length === 0 || undefined,
	};
}

/** The same for a mapping, with what depends on its model. Merged into it as `answers`. */
export function describe(_model, mapping) {
	const transport = transportOf(mapping.providerId, mapping.apiFormat);
	const afterTool = parseProviderResponse(
		transport,
		"probe",
		{
			model: mapping.externalId,
			choices: [
				{
					index: 0,
					message: { tool_calls: [call()] },
					finish_reason: "tool_calls",
				},
			],
		},
		[{ role: "tool", content: "a" }],
	);
	const splitsThinking = mapping.splitTaggedReasoning === true;
	return {
		reasoning: mapping.reasoning === true,
		...answerTraits(mapping.providerId, mapping.apiFormat),
		takesBackCalls: afterTool.finishReason === "stop",
		splitsThinking,
		// `shouldHealNonStreaming` and `shouldBufferForHealing` in chat.ts, for any API.
		healsJson:
			splitsThinking ||
			mapping.healStreamingJsonOutput === true ||
			mapping.providerId === "novita",
	};
}
