// What the chat handler does to a request before it builds the body, out of its compiled parts. The few
// lines chat.ts has no function for are written again here; verify.mjs compares the result with the
// whole gateway.
const dist = async (path) =>
	await import(new URL(`../../../../${path}`, import.meta.url).href);
const { logger } = await dist("packages/logger/dist/index.js");
for (const level of ["debug", "info", "warn"]) {
	logger[level] = () => {};
}
export const { models, providers, expandAllProviderRegions } = await dist(
	"packages/models/dist/index.js",
);
const { dropEmptyAssistantTurns, dropUnnamedToolCalls, hashPromptCacheKey } =
	await dist("packages/actions/dist/index.js");
const { send } = await dist("apps/gateway-blood/scripts/export/openai.mjs");
const { getClientSafetyIdentifierParams } = await dist(
	"apps/gateway/dist/lib/safety-identifier.js",
);
const tool = async (name) =>
	await dist(`apps/gateway/dist/chat/tools/${name}.js`);
const { completionsRequestSchema } = await dist(
	"apps/gateway/dist/chat/schemas/completions.js",
);
const { foldAssistantRefusals } = await tool("fold-assistant-refusals");
export const { messagesEndWithAssistant } = await tool(
	"messages-end-with-assistant",
);
const { clampTemperature } = await tool("clamp-temperature");
const { validateModelCapabilities } = await tool("validate-model-capabilities");
const { encodeChatMessages, messageContentToString } = await tool("tokenizer");

/** What the start of the handler makes of a body, or `undefined` when the schema refuses it. */
export function read(body) {
	const raw = JSON.parse(body);
	const { success, data } = completionsRequestSchema.safeParse(raw);
	if (!success) {
		return undefined;
	}
	return {
		...data,
		messages: foldAssistantRefusals(data.messages),
		reasoning_effort: data.reasoning?.effort ?? data.reasoning_effort,
		reasoning_max_tokens: data.reasoning?.max_tokens,
		session_id: data.prompt_cache_key || data.user || undefined,
		safety_identifier: getClientSafetyIdentifierParams(raw).safety_identifier,
	};
}

/** What the Blood path has to know about a request besides the plain numbers. */
export function reading(data) {
	const { messages, tools } = data;
	const json = (value) =>
		value === undefined ? undefined : JSON.stringify(value);
	return {
		messages: json(messages),
		history: json(
			dropEmptyAssistantTurns(dropUnnamedToolCalls(messages).messages).messages,
		),
		prompt: messages
			.map((message) => messageContentToString(message.content))
			.join("\n"),
		tokens:
			encodeChatMessages(messages) +
			(tools?.length > 0 ? Math.round(JSON.stringify(tools).length / 4) : 0),
		endsWithAssistant: messagesEndWithAssistant(messages),
		stop: json(data.stop),
		seed: data.seed,
		format: json(data.response_format),
		tools: json(tools),
		choice: json(data.tool_choice),
		effort: data.reasoning_effort,
		budget: data.reasoning_max_tokens,
		session: data.session_id,
		safetyIdentifier: data.safety_identifier,
	};
}

export function cacheKeyOf({ prompt_cache_key, session_id }) {
	const key = prompt_cache_key ?? session_id;
	return key === undefined ? undefined : hashPromptCacheKey(key);
}

/** The order of `strippedParameters` in the routing metadata. */
const SAMPLING = [
	...["temperature", "top_p", "frequency_penalty", "presence_penalty"],
	"max_tokens",
];

/** The request without the sampling parameters the mapping does not take, and the names of those. */
export function strip(mapping, data) {
	const supported = mapping.supportedParameters ?? [];
	const kept = { ...data };
	const stripped = SAMPLING.filter(
		(name) =>
			data[name] !== undefined &&
			supported.length > 0 &&
			!supported.includes(name),
	);
	for (const name of stripped) {
		kept[name] = undefined;
	}
	kept.temperature = clampTemperature(
		kept.temperature,
		mapping.providerId,
		mapping,
	);
	return { kept, stripped };
}

/** The body for `provider/model`, or `undefined` when TypeScript refuses the request. */
export async function sent(model, mapping, data) {
	const pinned = { ...model, providers: [mapping] };
	try {
		validateModelCapabilities(pinned, model.id, mapping.providerId, {
			...data,
			hasAssistantPrefill: messagesEndWithAssistant(data.messages),
		});
		if (data.effort && !mapping.supportedParameters?.includes("effort")) {
			return undefined;
		}
		return JSON.stringify(
			await send(model, mapping, strip(mapping, data).kept),
		);
	} catch {
		return undefined;
	}
}
