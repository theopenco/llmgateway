import type { CompletionsRequest } from "@/chat/schemas/completions.js";
import type {
	ProviderModelMapping,
	ProviderRequestBody,
} from "@llmgateway/models";

type Message = CompletionsRequest["messages"][number];

const TEMPLATE_ALLOWANCE = 512;
const REQUEST_ENVELOPE_ALLOWANCE = 512;
const INVALID_TOOLS =
	"Every assistant tool call needs exactly one adjacent result with a matching ID.";

export function compressionInputError(
	request: CompletionsRequest,
	rawBody: unknown,
): string | undefined {
	if (
		request.plugins?.filter((p) => p.id === "context-compression").length !== 1
	) {
		return "Specify the plugin only once.";
	}
	if (
		request.max_tokens !== undefined &&
		(!Number.isSafeInteger(request.max_tokens) || request.max_tokens < 1)
	) {
		return "max_tokens must be a positive integer.";
	}
	if (
		rawBody &&
		typeof rawBody === "object" &&
		("max_completion_tokens" in rawBody || "max_output_tokens" in rawBody)
	) {
		return "Use max_tokens to set the output limit.";
	}
	if (request.messages.length > 8192 || (request.tools?.length ?? 0) > 128) {
		return "At most 8192 messages and 128 tools are supported.";
	}
	if (
		request.image_config ||
		request.tools?.some((tool) => tool.type !== "function")
	) {
		return "Only text chat with optional function tools is supported.";
	}
	if (tokenCeiling(request) > 8 * 1024 * 1024) {
		return "The request exceeds the 8 MiB compression limit.";
	}
	const pending = new Set<string>();
	for (const message of request.messages) {
		if (
			message.role === "function" ||
			message.anthropic_native_blocks?.length ||
			(Array.isArray(message.content) &&
				message.content.some((part) => part.type !== "text"))
		) {
			return "Only text messages and function tool calls and results are supported.";
		}
		if (message.role === "tool") {
			if (
				message.tool_calls?.length ||
				!message.tool_call_id ||
				!pending.delete(message.tool_call_id)
			) {
				return INVALID_TOOLS;
			}
			continue;
		}
		if (pending.size || message.tool_call_id !== undefined) {
			return INVALID_TOOLS;
		}
		for (const call of message.tool_calls ?? []) {
			if (
				message.role !== "assistant" ||
				!call.id.trim() ||
				pending.has(call.id) ||
				pending.size >= 128
			) {
				return INVALID_TOOLS;
			}
			pending.add(call.id);
		}
	}
	return pending.size ? INVALID_TOOLS : undefined;
}

export function compressionWindow(
	mapping: ProviderModelMapping | undefined,
	limit: number | undefined,
): number {
	const size = mapping?.contextSize;
	return size && Number.isSafeInteger(size) && !mapping.imageGenerations
		? Math.min(size, limit ?? size)
		: 0;
}

function instruction(message: Message) {
	return message.role === "system" || message.role === "developer";
}

// Like promptTokensShowSearchContext, budget one token per UTF-8 byte for
// text, including JSON framing. Never substitute this ceiling for usage.
function tokenCeiling(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value));
}

export function fitChatContext(
	messages: Message[],
	inputBudget: number,
	{
		tools,
		tool_choice,
		response_format,
	}: Pick<CompletionsRequest, "tools" | "tool_choice" | "response_format">,
): Message[] | undefined {
	let remaining =
		inputBudget -
		TEMPLATE_ALLOWANCE -
		REQUEST_ENVELOPE_ALLOWANCE -
		tokenCeiling({ tools, tool_choice, response_format });
	let latestUser = -1;
	for (const [index, message] of messages.entries()) {
		if (message.role === "user") {
			latestUser = index;
		}
		if (instruction(message)) {
			remaining -= tokenCeiling(message) + 1;
		}
	}

	// Commit a suffix only at a user boundary. An assistant and every tool
	// result in that turn are either all retained or all dropped.
	let start = messages.length;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (!instruction(message)) {
			remaining -= tokenCeiling(message) + 1;
		}
		if (remaining < 0) {
			break;
		}
		if (message.role === "user" || i === 0) {
			start = i;
		}
	}
	if (start > latestUser) {
		return undefined;
	}
	return start === 0
		? messages
		: messages.filter((message, i) => i >= start || instruction(message));
}

export async function refitPreparedContext(
	messages: Message[],
	prepare: (candidate: Message[]) => Promise<ProviderRequestBody | FormData>,
	mapping: ProviderModelMapping | undefined,
	limit: number,
) {
	let low =
		messages.find((message) => !instruction(message))?.role === "user" ? 2 : 1;
	let high = messages.filter((message) => message.role === "user").length;
	let best;
	while (low <= high) {
		const firstTurn = Math.floor((low + high) / 2);
		const retain = (history: Message[]) => {
			let turn = 0;
			return history.filter((message) => {
				if (message.role === "user") {
					turn++;
				}
				return turn >= firstTurn || instruction(message);
			});
		};
		const body = await prepare(retain(messages));
		if (preparedContextFits(body, mapping, limit)) {
			best = { body, retain };
			high = firstTurn - 1;
		} else {
			low = firstTurn + 1;
		}
	}
	return best;
}

interface OutputLimits {
	max_tokens?: number;
	max_completion_tokens?: number;
	max_output_tokens?: number;
	generationConfig?: { maxOutputTokens?: number };
	inferenceConfig?: { maxTokens?: number };
}

// Providers can raise the limit (e.g. a thinking budget), expand schemas or
// switch formats. Check the actual body on every attempt, including fallback.
export function preparedContextFits(
	body: ProviderRequestBody | FormData,
	mapping: ProviderModelMapping | undefined,
	limit: number | undefined,
): boolean {
	if (body instanceof FormData) {
		return false;
	}
	const limits: OutputLimits = body;
	const output =
		limits.max_tokens ??
		limits.max_completion_tokens ??
		limits.max_output_tokens ??
		limits.generationConfig?.maxOutputTokens ??
		limits.inferenceConfig?.maxTokens;
	return (
		output !== undefined &&
		Number.isSafeInteger(output) &&
		output > 0 &&
		(mapping?.maxOutput === undefined || output <= mapping.maxOutput) &&
		tokenCeiling(body) + TEMPLATE_ALLOWANCE + output <=
			compressionWindow(mapping, limit)
	);
}
