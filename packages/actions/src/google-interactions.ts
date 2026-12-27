import type {
	ProviderId,
	ProviderModelMapping,
	ProviderRequestBody,
} from "@llmgateway/models";

/**
 * A complete call from a stream. Arguments cut off by the token limit become
 * an empty object, as the rest of the answer is still usable.
 */
function parseToolCallArguments(args: string): unknown {
	try {
		return JSON.parse(args);
	} catch {
		return {};
	}
}

/**
 * Google's Interactions API, reached by translating the `generateContent`
 * request and answer, so parsing, billing and signature replay stay the same.
 * Stateless: every request sends the whole conversation with `store: false`.
 */

interface GeneratePart {
	text?: string;
	thought?: boolean;
	thoughtSignature?: string;
	inline_data?: { mime_type: string; data: string };
	functionCall?: { name: string; args: Record<string, unknown> };
	functionResponse?: { name: string; response: { result: unknown } };
	/** The client's id of a call, or of the call a result answers. */
	callId?: string;
	/** Tools that become available after this part. */
	loadsTools?: string[];
}

interface GenerateContentBody {
	contents: Array<{ role: "user" | "model"; parts: GeneratePart[] }>;
	tools?: Array<{ functionDeclarations?: FunctionDeclaration[] }>;
	toolConfig?: {
		functionCallingConfig?: { mode: string; allowedFunctionNames?: string[] };
	};
	generationConfig?: Record<string, any>;
	safetySettings?: Array<{ category: string; threshold: string }>;
}

interface FunctionDeclaration {
	name: string;
	description?: string;
	parameters?: unknown;
}

type InteractionStep = { type: string } & Record<string, any>;

export interface GoogleInteractionsRequestBody {
	model: string;
	input: InteractionStep[];
	store: false;
	stream: boolean;
	tools?: Array<{ type: "function" } & FunctionDeclaration>;
	generation_config?: Record<string, unknown>;
	response_format?: Record<string, unknown>;
	safety_settings?: Array<{ type: string; threshold: string }>;
	service_tier?: string;
}

export function mappingTakesGoogleInteractions(
	mapping: ProviderModelMapping,
): boolean {
	return (
		mapping.providerId === "google-ai-studio" &&
		mapping.midConversationTools === true
	);
}

/**
 * Whether the translation covers what a request uses. Others stay on
 * `generateContent`.
 */
export function googleInteractionsCover(request: {
	webSearchTool?: unknown;
	imageGenerations?: boolean;
	image_config?: unknown;
	n?: number;
	reasoning_max_tokens?: number;
}): boolean {
	return (
		!request.webSearchTool &&
		!request.imageGenerations &&
		request.image_config === undefined &&
		(request.n ?? 1) === 1 &&
		request.reasoning_max_tokens === undefined
	);
}

/** Whether a prepared Google request goes to the Interactions API. */
export function isGoogleInteractionsRequest(
	provider: ProviderId,
	body: ProviderRequestBody | FormData,
): boolean {
	return (
		provider === "google-ai-studio" &&
		!(body instanceof FormData) &&
		"input" in body
	);
}

/** The Interactions endpoint for a `generateContent` one, key included. */
export function toGoogleInteractionsUrl(generateContentUrl: string): string {
	const url = new URL(generateContentUrl);
	url.pathname = url.pathname.replace(/\/models\/[^/]+$/, "/interactions");
	url.searchParams.delete("alt");
	return url.toString();
}

function toContent(part: GeneratePart): Record<string, unknown> {
	if (part.inline_data) {
		const { mime_type: mimeType, data } = part.inline_data;
		const kind = mimeType.split("/")[0]!;
		return {
			type: ["image", "audio", "video"].includes(kind) ? kind : "document",
			mime_type: mimeType,
			data,
		};
	}
	return { type: "text", text: part.text ?? "" };
}

function toResultContent(result: unknown): Record<string, unknown>[] {
	if (typeof result === "string") {
		return [{ type: "text", text: result }];
	}
	return [{ type: "text", text: JSON.stringify(result ?? "") }];
}

const TURN_INPUT_STEPS = new Set(["user_input", "system_input"]);

/**
 * Builds the `input` steps. A tool added after a tool result is declared inside
 * that result, any other one in a `system_input` step: Google accepts one per
 * turn, right before a user step, and none in a turn with a tool result.
 * Tools with no such place are left out of `placed`.
 */
function toSteps(
	contents: GenerateContentBody["contents"],
	declarations: ReadonlyMap<string, Record<string, unknown>>,
): { steps: InteractionStep[]; placed: Set<string> } {
	const steps: InteractionStep[] = [];
	const placed = new Set<string>();
	// Tools added after a model turn, for the user step that follows.
	let pending: string[] = [];
	const openCalls: Array<{ id: string; callId?: string; name: string }> = [];
	let callCount = 0;

	const declare = (names: string[], into: Record<string, unknown>[]) => {
		for (const name of names) {
			const declaration = declarations.get(name);
			if (declaration && !placed.has(name)) {
				into.push(declaration);
				placed.add(name);
			}
		}
	};
	/** Declares tools for the turn whose last step so far is a user step. */
	const declareInTurn = (names: string[]) => {
		const userIndex = steps.length - 1;
		let index = userIndex;
		while (index >= 0 && TURN_INPUT_STEPS.has(steps[index]!.type)) {
			if (steps[index]!.type === "system_input") {
				declare(names, steps[index]!.added_tools);
				return;
			}
			index--;
		}
		if (steps[index]?.type === "function_result") {
			declare(names, steps[index]!.result);
			return;
		}
		const added: Record<string, unknown>[] = [];
		declare(names, added);
		if (added.length > 0) {
			steps.splice(userIndex, 0, { type: "system_input", added_tools: added });
		}
	};

	for (const { role, parts } of contents) {
		let current: InteractionStep | undefined;
		for (const part of parts) {
			if (part.functionResponse) {
				const { name, response } = part.functionResponse;
				const byId = openCalls.findIndex(
					(call) => part.callId !== undefined && call.callId === part.callId,
				);
				const index =
					byId === -1
						? openCalls.findIndex((call) => call.name === name)
						: byId;
				const [call] = index === -1 ? [] : openCalls.splice(index, 1);
				current = {
					type: "function_result",
					name,
					call_id: call?.id ?? name,
					result: toResultContent(response.result),
				};
				steps.push(current);
			} else if (role === "model") {
				if (part.thoughtSignature) {
					steps.push({ type: "thought", signature: part.thoughtSignature });
					current = undefined;
				}
				if (part.functionCall) {
					const id = `call_${callCount++}`;
					openCalls.push({
						id,
						callId: part.callId,
						name: part.functionCall.name,
					});
					steps.push({
						type: "function_call",
						id,
						name: part.functionCall.name,
						arguments: part.functionCall.args,
					});
					current = undefined;
				} else if (!part.thought && (part.inline_data || part.text)) {
					if (!current) {
						current = { type: "model_output", content: [] };
						steps.push(current);
					}
					current.content.push(toContent(part));
				}
			} else if (current?.type === "function_result" && part.inline_data) {
				// The image a tool returned follows its result.
				current.result.push(toContent(part));
			} else if (part.inline_data || part.text) {
				if (current?.type !== "user_input") {
					current = { type: "user_input", content: [] };
					steps.push(current);
					declareInTurn(pending);
					pending = [];
				}
				current.content.push(toContent(part));
			}
			if (!part.loadsTools) {
				continue;
			}
			if (current?.type === "function_result") {
				declare(part.loadsTools, current.result);
			} else if (current?.type === "user_input") {
				declareInTurn(part.loadsTools);
			} else if (role === "model") {
				pending.push(...part.loadsTools);
			}
		}
	}

	return { steps, placed };
}

function toGenerationConfig(
	config: Record<string, any>,
	toolConfig: GenerateContentBody["toolConfig"],
): Record<string, unknown> {
	const { mode, allowedFunctionNames } =
		toolConfig?.functionCallingConfig ?? {};
	const toolChoice = mode?.toLowerCase();
	const thinking = config.thinkingConfig;
	return Object.fromEntries(
		Object.entries({
			temperature: config.temperature,
			top_p: config.topP,
			max_output_tokens: config.maxOutputTokens,
			stop_sequences: config.stopSequences,
			seed: config.seed,
			thinking_level: thinking?.thinkingLevel?.toLowerCase(),
			thinking_summaries: thinking?.includeThoughts ? "auto" : undefined,
			tool_choice: allowedFunctionNames
				? { allowed_tools: { mode: toolChoice, tools: allowedFunctionNames } }
				: toolChoice,
		}).filter(([, value]) => value !== undefined),
	);
}

export function toGoogleInteractionsBody(
	body: GenerateContentBody,
	model: string,
	stream: boolean,
): GoogleInteractionsRequestBody {
	const declarations = new Map(
		(body.tools ?? [])
			.flatMap((tool) => tool.functionDeclarations ?? [])
			.map((declaration) => [
				declaration.name,
				{ type: "function" as const, ...declaration },
			]),
	);
	const { steps, placed } = toSteps(body.contents, declarations);
	const tools = [...declarations.values()].filter(
		(tool) => !placed.has(tool.name),
	);
	const config = body.generationConfig ?? {};
	return {
		model,
		input: steps,
		store: false,
		stream,
		...(tools.length > 0 && { tools }),
		generation_config: toGenerationConfig(config, body.toolConfig),
		...(config.responseMimeType && {
			response_format: {
				type: "text",
				mime_type: config.responseMimeType,
				...(config.responseJsonSchema && { schema: config.responseJsonSchema }),
			},
		}),
		...(body.safetySettings && {
			safety_settings: body.safetySettings.map(({ category, threshold }) => ({
				type: category.replace("HARM_CATEGORY_", "").toLowerCase(),
				threshold: threshold.toLowerCase(),
			})),
		}),
	};
}

function toTokenDetails(
	details: Array<{ modality: string; tokens: number }> | undefined,
) {
	return details?.map(({ modality, tokens }) => ({
		modality: modality.toUpperCase(),
		tokenCount: tokens,
	}));
}

function toUsageMetadata(
	usage: Record<string, any> | undefined,
	serviceTier: string | undefined,
) {
	if (!usage) {
		return undefined;
	}
	return {
		promptTokenCount: usage.total_input_tokens,
		candidatesTokenCount: usage.total_output_tokens,
		thoughtsTokenCount: usage.total_thought_tokens,
		toolUsePromptTokenCount: usage.total_tool_use_tokens,
		cachedContentTokenCount: usage.total_cached_tokens,
		totalTokenCount: usage.total_tokens,
		promptTokensDetails: toTokenDetails(usage.input_tokens_by_modality),
		cacheTokensDetails: toTokenDetails(usage.cached_tokens_by_modality),
		candidatesTokensDetails: toTokenDetails(usage.output_tokens_by_modality),
		serviceTier,
	};
}

/**
 * Calls and finished answers are both `STOP` in `generateContent`. Every status
 * without a finish reason here is a failure.
 */
const FINISH_REASONS: Record<string, string | undefined> = {
	completed: "STOP",
	requires_action: "STOP",
	incomplete: "MAX_TOKENS",
	requires_continuation: "MAX_TOKENS",
};

/** Puts a thought's signature on the part it led to, as `generateContent` does. */
function createPartBuilder() {
	let signature: string | undefined;
	const sign = (part: Record<string, unknown>) => {
		const signed = signature ? { ...part, thoughtSignature: signature } : part;
		signature = undefined;
		return signed;
	};
	const flush = () => (signature ? [sign({ text: "" })] : []);
	return {
		sign,
		flush,
		thought(next: string | undefined) {
			const unused = next ? flush() : [];
			signature = next ?? signature;
			return unused;
		},
	};
}

/** Translates a finished interaction into a `generateContent` answer. */
export function fromGoogleInteraction(interaction: Record<string, any>) {
	const finishReason = FINISH_REASONS[interaction.status];
	if (!finishReason) {
		// An empty answer is handled as an upstream failure and not billed.
		return { candidates: [], modelVersion: interaction.model };
	}
	const builder = createPartBuilder();
	const parts = (interaction.steps ?? []).flatMap((step: InteractionStep) => {
		switch (step.type) {
			case "thought":
				return [
					...builder.thought(step.signature),
					...(step.summary ?? [])
						.filter((item: { text?: string }) => item.text)
						.map((item: { text: string }) => ({
							text: item.text,
							thought: true,
						})),
				];
			case "function_call":
				return [
					builder.sign({
						functionCall: { name: step.name, args: step.arguments ?? {} },
					}),
				];
			case "model_output":
				return (step.content ?? [])
					.filter((item: { text?: string }) => item.text)
					.map((item: { text: string }) => builder.sign({ text: item.text }));
			default:
				return [];
		}
	});
	return {
		candidates: [
			{
				index: 0,
				content: { role: "model", parts: [...parts, ...builder.flush()] },
				finishReason,
			},
		],
		usageMetadata: toUsageMetadata(interaction.usage, interaction.service_tier),
		modelVersion: interaction.model,
	};
}

/**
 * Translates the events of a streamed interaction into `generateContent`
 * chunks. A tool call becomes one chunk once its arguments are complete.
 */
export function createGoogleInteractionStreamConverter(
	responseId: string,
	maxArgumentBytes = Infinity,
) {
	const builder = createPartBuilder();
	let call: { name: string; args: string; bytes: number } | undefined;
	const chunk = (parts: Record<string, unknown>[], extra = {}) => ({
		candidates: [{ index: 0, content: { role: "model", parts }, ...extra }],
		responseId,
	});
	const chunks = (parts: Record<string, unknown>[]) =>
		parts.length > 0 ? [chunk(parts)] : [];

	return (event: Record<string, any>): Record<string, unknown>[] => {
		if (event.error) {
			return [{ error: event.error }];
		}
		switch (event.event_type) {
			case "step.start":
				call =
					event.step?.type === "function_call"
						? { name: event.step.name, args: "", bytes: 0 }
						: undefined;
				return [];
			case "step.delta": {
				const delta = event.delta ?? {};
				switch (delta.type) {
					case "thought_signature":
						return chunks(builder.thought(delta.signature));
					case "thought_summary":
						return delta.content?.text
							? chunks([{ text: delta.content.text, thought: true }])
							: [];
					case "text":
						return delta.text
							? chunks([builder.sign({ text: delta.text })])
							: [];
					case "arguments_delta":
						if (call) {
							const text = delta.arguments ?? "";
							call.args += text;
							call.bytes += Buffer.byteLength(text);
							if (call.bytes > maxArgumentBytes) {
								throw new Error("Streamed tool call arguments are too large");
							}
						}
						return [];
					default:
						return [];
				}
			}
			case "step.stop": {
				if (!call) {
					return [];
				}
				const { name, args } = call;
				call = undefined;
				return chunks([
					builder.sign({
						functionCall: { name, args: parseToolCallArguments(args) },
					}),
				]);
			}
			case "interaction.completed": {
				const {
					status,
					usage,
					service_tier: tier,
					model,
				} = event.interaction ?? {};
				const finishReason = FINISH_REASONS[status];
				if (!finishReason) {
					const { message, code } = event.interaction?.errors?.[0] ?? {};
					return [
						{
							error: {
								message: message ?? `The interaction ended as ${status}`,
								code: code ?? "upstream_error",
							},
						},
					];
				}
				return [
					{
						...chunk(builder.flush(), { finishReason }),
						usageMetadata: toUsageMetadata(usage, tier),
						modelVersion: model,
					},
				];
			}
			default:
				return [];
		}
	};
}
