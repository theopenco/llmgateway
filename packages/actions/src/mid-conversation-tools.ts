import { mappingTakesGoogleInteractions } from "./google-interactions.js";

import type {
	AnthropicMessage,
	BaseMessage,
	OpenAIToolInput,
	ProviderId,
	ProviderModelMapping,
	ToolChoiceType,
} from "@llmgateway/models";

/** Lets a `tool_addition` block carry the whole tool definition. */
export const INLINE_TOOLS_BETA = "inline-tools-2026-09-15";

/**
 * Whether the upstream can add a tool at a point in the conversation, so that
 * neither the cached prefix nor the earlier turns change.
 *
 * - OpenAI's Responses API takes an `additional_tools` item on every model.
 *   Other hosts of the API are unverified.
 * - Claude takes a `tool_addition` block that carries the definition, on
 *   mappings that declare `midConversationTools`. AWS Bedrock and Vertex accept
 *   only references to a tool declared in `tools`, and declaring it there
 *   changes the prefix.
 */
export function addsToolsInPlace(
	usedProvider: ProviderId,
	mapping: ProviderModelMapping | undefined,
	usesResponsesApi: boolean,
): boolean {
	if (mapping?.providerId !== usedProvider) {
		return false;
	}
	if (usedProvider === "openai") {
		return usesResponsesApi;
	}
	return (
		(usedProvider === "anthropic" || usedProvider === "azure-anthropic") &&
		mapping.midConversationTools === true
	);
}

/**
 * `addsToolsInPlace` for a routing candidate.
 *
 * @param googleInteractions - The request can use Google's Interactions API.
 */
export function mappingAddsToolsInPlace(
	mapping: ProviderModelMapping,
	googleInteractions = false,
): boolean {
	return (
		(googleInteractions && mappingTakesGoogleInteractions(mapping)) ||
		addsToolsInPlace(
			mapping.providerId as ProviderId,
			mapping,
			mapping.supportsResponsesApi === true,
		)
	);
}

/** Some models only take a forced tool from the top-level `tools`. */
export function getForcedToolName(
	toolChoice: ToolChoiceType | undefined,
): string | undefined {
	return typeof toolChoice === "object" && "function" in toolChoice
		? toolChoice.function.name
		: undefined;
}

/** Whether the request adds a tool that some upstreams can take in place. */
export function requestLoadsTools(
	messages: BaseMessage[],
	tools: OpenAIToolInput[] | undefined,
	toolChoice: ToolChoiceType | undefined,
): boolean {
	const forced = getForcedToolName(toolChoice);
	const loadable = new Set(
		(tools ?? []).flatMap((tool) =>
			tool.type === "function" && tool.function.name !== forced
				? [tool.function.name]
				: [],
		),
	);
	return filterToolLoads(messages, (name) => loadable.has(name)).some(
		(message) => message.loads_tools !== undefined,
	);
}

/**
 * Drops the `loads_tools` names `keep` rejects, and those of tools the
 * conversation already called: they are not new. Such tools load eagerly.
 */
export function filterToolLoads(
	messages: BaseMessage[],
	keep: (name: string) => boolean,
): BaseMessage[] {
	const called = new Set<string>();
	return messages.map((message) => {
		message.tool_calls?.forEach((call) => called.add(call.function.name));
		if (message.loads_tools === undefined) {
			return message;
		}
		const { loads_tools: names, ...rest } = message;
		const kept = names.filter((name) => !called.has(name) && keep(name));
		return kept.length > 0 ? { ...rest, loads_tools: kept } : rest;
	});
}

/**
 * Turns `loads_tools` into `tool_addition` system messages. Anthropic accepts
 * one only right after a user turn and before an assistant turn or the end, so
 * an addition moves on to the next such place.
 *
 * @returns The messages, and the names placed: every other tool still has to go
 *   in the top-level `tools`.
 */
export function placeAnthropicToolAdditions(
	messages: Array<AnthropicMessage & { loads_tools?: string[] }>,
	definitions: ReadonlyMap<string, Record<string, unknown>>,
): { messages: AnthropicMessage[]; placed: Set<string> } {
	const result: AnthropicMessage[] = [];
	const placed = new Set<string>();
	let pending: string[] = [];

	const placePending = () => {
		if (
			pending.length === 0 ||
			result.filter((message) => message.role !== "system").at(-1)?.role !==
				"user"
		) {
			return;
		}
		result.push({
			role: "system",
			content: pending.map((name) => ({
				type: "tool_addition",
				tool: { type: "tool_definition", definition: definitions.get(name) },
			})),
		});
		pending.forEach((name) => placed.add(name));
		pending = [];
	};

	for (const { loads_tools: names, ...message } of messages) {
		if (message.role === "assistant") {
			placePending();
		}
		result.push(message);
		for (const name of names ?? []) {
			if (
				definitions.has(name) &&
				!placed.has(name) &&
				!pending.includes(name)
			) {
				pending.push(name);
			}
		}
	}
	placePending();

	return { messages: result, placed };
}
