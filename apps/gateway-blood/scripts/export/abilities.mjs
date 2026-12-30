/**
 * What `src/refuse.blood` has to know about a mapping to refuse what it cannot do, beyond the flags the
 * catalogue carries anyway. TypeScript is asked about a model with this mapping alone.
 */
const { validateModelCapabilities } = await import(
	new URL(
		"../../../gateway/dist/chat/tools/validate-model-capabilities.js",
		import.meta.url,
	).href
);
const { mappingSupportsAnthropicSafeguards } = await import(
	new URL(
		"../../../gateway/dist/chat/tools/anthropic-safeguards.js",
		import.meta.url,
	).href
);

const { validateModelOutput } = await import(
	new URL("../../../gateway/dist/lib/validate-model-output.js", import.meta.url)
		.href
);
const { supportsWebSearch } = await import(
	new URL("../../../../packages/models/dist/index.js", import.meta.url).href
);

/** `ReasoningMode`, a type and therefore not in the compiled packages. */
const REASONING_MODES = ["standard", "pro"];

/** Fails for a model that writes neither text nor images, which chat completions refuse as a whole. */
function takes(model, mapping, asked) {
	try {
		validateModelCapabilities(
			{ ...model, providers: [mapping] },
			model.id,
			mapping.providerId,
			asked,
		);
		return true;
	} catch {
		return false;
	}
}

export function describe(model, mapping) {
	return {
		verbosity: takes(model, mapping, { verbosity: "low" }),
		reasoningBudget: takes(model, mapping, { reasoning_max_tokens: 1024 }),
		reasoningModes: REASONING_MODES.filter((mode) =>
			takes(model, mapping, { reasoning_mode: mode }),
		),
		vision: takes(model, mapping, { hasImages: true }),
		mostImages: mapping.maxChatInputImages,
		// Whether a `web_search` tool works, be it that the gateway searches.
		search: supportsWebSearch(mapping),
		searchOnDemand: mapping.webSearchForcedOnly === true,
		// Read by routing alone.
		audio: mapping.audio === true,
		documents: takes(model, mapping, { hasDocuments: true }),
		// chat.ts looks this up itself, once it has chosen the mapping.
		effort: mapping.supportedParameters?.includes("effort") ?? false,
		safeguards: mappingSupportsAnthropicSafeguards(mapping),
		adaptive: mapping.reasoningMode === "adaptive",
	};
}
/**
 * What a chat with `model` is told when it writes neither text nor images, `{model}` where its name goes, or
 * `undefined`. `chat.ts` has no function for the models of the WebSocket endpoints, so their words are here.
 */
export function refusesChat(model, active) {
	if (
		active.length > 0 &&
		active.every((p) => p.realtime === true || p.realtimeTranscription === true)
	) {
		const endpoint = active.some((p) => p.realtimeProtocol === "live")
			? "/v1/live/sessions"
			: "/v1/realtime";
		return `Model {model} is a realtime model and cannot be used with /v1/chat/completions. Connect to the ${endpoint} WebSocket endpoint instead.`;
	}
	try {
		validateModelOutput(model, "{model}", ["text", "image"]);
	} catch (error) {
		return error.message;
	}
	return undefined;
}
