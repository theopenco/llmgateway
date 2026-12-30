import {
	type BaseMessage,
	type OpenAIRequestBody,
	type OpenAIResponsesRequestBody,
	type OpenAIToolInput,
	type ProviderId,
	type ProviderRequestBody,
	type ReasoningEffort,
	type ToolChoiceMode,
	type ToolChoiceType,
	type WebSearchTool,
	providers,
} from "@llmgateway/models";
import {
	assertSafeProviderUrl,
	safeOutboundLookup,
} from "@llmgateway/shared/url-safety-node";

import {
	createQueuedDecisionVerificationChecks,
	runDecisionKeySmokeTest,
	runDecisionVerification,
	decisionsEndpoint,
} from "./decision-verification.js";
import { getGcpServiceAccountAccessToken } from "./gcp-access-token.js";
import {
	getProviderEndpoint,
	ProviderConfigError,
} from "./get-provider-endpoint.js";
import { getProviderHeaders } from "./get-provider-headers.js";
import { requiresMessageContentVerification } from "./model-verification-compatibility.js";
import { catalogueMappingFor } from "./model-verification-target.js";
import { probePostQuantumTls } from "./post-quantum-tls-probe.js";
import { prepareRequestBody } from "./prepare-request-body.js";
import {
	getProviderApiTransport,
	getUpstreamModelId,
} from "./provider-api-format.js";
import {
	decryptProviderKey,
	encryptProviderKey,
} from "./provider-key/crypto.js";
import { redactToken } from "./provider-key/redact.js";
import { readProbeText } from "./read-probe-text.js";
import { logRefusedUrl } from "./refused-url-log.js";
import { requestProviderUrl } from "./request-provider-url.js";
import { RED_IMAGE_DATA_URL, RED_IMAGE_URL } from "./verification-image.js";
import {
	promptTokensShowSearchContext,
	reportedWebSearchCount,
} from "./web-search-format.js";

import type {
	ProviderKeyOptions,
	ProviderModelVerificationCheck,
	ProviderModelVerificationProbe,
	ProviderModelVerificationTarget,
} from "@llmgateway/db";
import type { Provider } from "@llmgateway/models";

/**
 * While false, a carrier endpoint without post-quantum TLS only gets a warning.
 * Set to true to fail the check and gate listings, claims and relists on it.
 */
export const POST_QUANTUM_TLS_REQUIRED = false;

export const POST_QUANTUM_TLS_CHECK = {
	id: "post_quantum_tls",
	label: "Post-quantum TLS",
} as const;

export type ModelVerificationCheckId =
	| "basic"
	| "message_content"
	| "streaming"
	| "vision"
	| "image_limit"
	| "audio"
	| "tools"
	| "json_output"
	| "structured_json"
	| "reasoning"
	| "reasoning_budget"
	| "web_search"
	| "context_size"
	| "max_output"
	| "prompt_caching";

export interface ModelVerificationRequest {
	model: string;
	messages: BaseMessage[];
	stream?: boolean;
	temperature?: number;
	max_tokens?: number;
	response_format?: OpenAIRequestBody["response_format"];
	tools?: OpenAIToolInput[];
	tool_choice?: ToolChoiceType;
	reasoning_effort?: ReasoningEffort;
}

interface ModelVerificationDefinition {
	id: ModelVerificationCheckId;
	label: string;
	request: ModelVerificationRequest;
	/** Only measures the reported input tokens; the response is not judged. */
	calibration?: boolean;
}

export interface RunModelVerificationOptions {
	target: ProviderModelVerificationTarget;
	token: string;
	baseUrl?: string;
	providerKeyOptions?: ProviderKeyOptions;
	/** Database credentials fully describe their endpoint and must not inherit env. */
	skipEnvVars?: boolean;
	onCheck?: (check: ProviderModelVerificationCheck) => Promise<void> | void;
	fetchImplementation?: typeof fetch;
	/** Overrides OPTIONAL_CHECKS_REQUIRED for this run. */
	requireOptionalChecks?: boolean;
	/**
	 * Adds the post-quantum TLS check for an endpoint without a hybrid ML-KEM
	 * key exchange: a failure while POST_QUANTUM_TLS_REQUIRED, else a warning.
	 * Carrier runs set it.
	 */
	checkPostQuantumTls?: boolean;
}

export interface ModelVerificationRunResult {
	passed: boolean;
	checks: ProviderModelVerificationCheck[];
	summary: string;
	/**
	 * `tool_choice` modes the tool check probed and the upstream did not
	 * honour. Present only when a weaker mode then worked, so the listing can
	 * narrow `supportedToolChoices` instead of keeping a mode that returns
	 * unusable responses.
	 */
	unsupportedToolChoices?: ToolChoiceMode[];
	/**
	 * Reasoning effort tiers the reasoning checks probed and the upstream refused.
	 * Present only when another tier then proved the model reasons, so the listing
	 * narrows its declared tiers instead of losing `reasoning` to a tier name the
	 * deployment happens not to accept.
	 */
	unsupportedReasoningEfforts?: ReasoningEffort[];
}

const COUNTRY_SCHEMA = {
	type: "object",
	properties: {
		name: { type: "string" },
		capital: { type: "string" },
		continent: { type: "string" },
	},
	required: ["name", "capital", "continent"],
	additionalProperties: false,
} as const;

export function createBasicVerificationRequest(
	model: string,
): ModelVerificationRequest {
	return {
		model,
		messages: [
			{ role: "system", content: "You are a helpful assistant." },
			{ role: "user", content: "Reply with exactly OK." },
		],
	};
}

export function createStreamingVerificationRequest(
	model: string,
): ModelVerificationRequest {
	return {
		...createBasicVerificationRequest(model),
		stream: true,
	};
}

export function createVisionVerificationRequest(
	model: string,
	imageUrl: string = RED_IMAGE_DATA_URL,
): ModelVerificationRequest {
	return {
		model,
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: "What color is this image?" },
					{
						type: "image_url",
						image_url: { url: imageUrl },
					},
				],
			},
		],
	};
}

/** One request with exactly the declared number of images. */
export function createImageLimitVerificationRequest(
	model: string,
	imageCount: number,
): ModelVerificationRequest {
	return {
		model,
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: "Reply with exactly OK." },
					...Array.from({ length: imageCount }, () => ({
						type: "image_url" as const,
						image_url: { url: RED_IMAGE_DATA_URL },
					})),
				],
			},
		],
		max_tokens: 64,
	};
}

function createToneWavBase64(): string {
	const sampleRate = 8_000;
	const sampleCount = sampleRate / 4;
	const bytesPerSample = 2;
	const dataSize = sampleCount * bytesPerSample;
	const wav = Buffer.alloc(44 + dataSize);
	wav.write("RIFF", 0);
	wav.writeUInt32LE(36 + dataSize, 4);
	wav.write("WAVEfmt ", 8);
	wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20);
	wav.writeUInt16LE(1, 22);
	wav.writeUInt32LE(sampleRate, 24);
	wav.writeUInt32LE(sampleRate * bytesPerSample, 28);
	wav.writeUInt16LE(bytesPerSample, 32);
	wav.writeUInt16LE(16, 34);
	wav.write("data", 36);
	wav.writeUInt32LE(dataSize, 40);
	for (let sample = 0; sample < sampleCount; sample++) {
		const amplitude = Math.sin((2 * Math.PI * 440 * sample) / sampleRate);
		const offset = sample * bytesPerSample;
		wav.writeInt16LE(Math.round(amplitude * 8_000), 44 + offset);
	}
	return wav.toString("base64");
}

export function createAudioVerificationRequest(
	model: string,
	audioBase64 = createToneWavBase64(),
): ModelVerificationRequest {
	return {
		model,
		messages: [
			{
				role: "user",
				content: [
					{
						type: "text",
						text: "What do you hear in this audio? Reply in one short sentence.",
					},
					{
						type: "input_audio",
						input_audio: { data: audioBase64, format: "wav" },
					},
				],
			},
		],
	};
}

const TOOL_VERIFICATION_NAME = "get_weather";

/**
 * The `tool_choice` modes the tool check probes, strongest first. A listing
 * declares `tools`, not a tool_choice mode, so a mode the upstream mishandles
 * must narrow the mapping rather than disprove tool calling itself. "none" is
 * never probed: it asks for no tool call at all.
 */
const TOOL_CHOICE_LADDER = ["required", "function", "auto"] as const;

export function toolVerificationChoice(mode: ToolChoiceMode): ToolChoiceType {
	return mode === "function"
		? { type: "function", function: { name: TOOL_VERIFICATION_NAME } }
		: mode;
}

/** The ladder narrowed to what the listing claims, strongest mode first. */
export function toolVerificationModes(
	supported: ToolChoiceMode[] | null | undefined,
): ToolChoiceMode[] {
	if (!supported || supported.length === 0) {
		return [...TOOL_CHOICE_LADDER];
	}
	const modes = TOOL_CHOICE_LADDER.filter((mode) => supported.includes(mode));
	return modes.length > 0 ? modes : ["auto"];
}

export function createToolVerificationRequest(
	model: string,
	mode: ToolChoiceMode = "required",
): ModelVerificationRequest {
	return {
		model,
		messages: [
			{
				role: "user",
				content: "Use get_weather to check the weather in San Francisco.",
			},
		],
		tools: [
			{
				type: "function",
				function: {
					name: TOOL_VERIFICATION_NAME,
					description: "Get the current weather for a city",
					parameters: {
						type: "object",
						properties: { city: { type: "string" } },
						required: ["city"],
					},
				},
			},
		],
		tool_choice: toolVerificationChoice(mode),
	};
}

export function createJsonOutputVerificationRequest(
	model: string,
): ModelVerificationRequest {
	return {
		model,
		messages: [
			{
				role: "system",
				content: "Respond with valid JSON and no markdown.",
			},
			{
				role: "user",
				content: 'Return an object with "message" set to "Hello World".',
			},
		],
		response_format: { type: "json_object" },
	};
}

export function createStructuredJsonVerificationRequest(
	model: string,
): ModelVerificationRequest {
	return {
		model,
		messages: [
			{ role: "system", content: "You are a helpful assistant." },
			{ role: "user", content: "Provide basic facts about France." },
		],
		response_format: {
			type: "json_schema",
			json_schema: {
				name: "country_facts",
				description: "Basic facts about a country",
				schema: COUNTRY_SCHEMA,
				strict: true,
			},
		},
	};
}

export function createReasoningVerificationRequest(
	model: string,
	effort: ModelVerificationRequest["reasoning_effort"] = "low",
): ModelVerificationRequest {
	return {
		model,
		messages: [{ role: "user", content: "What is 2/3 + 1/4 + 5/6?" }],
		reasoning_effort: effort,
	};
}

export function createWebSearchVerificationRequest(
	model: string,
): ModelVerificationRequest {
	return {
		model,
		messages: [
			{
				role: "user",
				content: "Search the web for today's date and state it briefly.",
			},
		],
		tools: [{ type: "web_search", search_context_size: "low" }],
		tool_choice: { type: "web_search" },
	};
}

// The probe is sized with the upstream's own chars/token, measured by a
// calibration request first. Without reported usage it falls back to 3, which
// stays under the declared window on any tokenizer.
const CONTEXT_FALLBACK_CHARS_PER_TOKEN = 3;
const CONTEXT_MIN_CHARS_PER_TOKEN = 2;
const CONTEXT_MAX_CHARS_PER_TOKEN = 6;
const CONTEXT_CALIBRATION_TOKENS = 10_000;
const CONTEXT_FILL_RATIO = 0.9;
// The processed input must reach this share of the probe (~80% of the window).
const CONTEXT_MIN_REPORTED_RATIO = 0.9;
const CONTEXT_FILLER_SENTENCE =
	"The quick brown fox jumps over the lazy dog near the riverbank, while curious sparrows watched from the old oak tree branches above. ";

// Bounds the prompt a declared window can make the worker allocate; a larger
// window is verified up to this many tokens.
const CONTEXT_MAX_PROBE_TOKENS = 2_000_000;

function contextSizeTargetTokens(contextSize: number): number {
	return Math.min(
		Math.floor(contextSize * CONTEXT_FILL_RATIO),
		CONTEXT_MAX_PROBE_TOKENS,
	);
}

function contextPromptRequest(
	model: string,
	chars: number,
): ModelVerificationRequest {
	const filler = CONTEXT_FILLER_SENTENCE.repeat(
		Math.ceil(chars / CONTEXT_FILLER_SENTENCE.length),
	).slice(0, chars);
	return {
		model,
		messages: [
			{
				role: "user",
				content: `Here is a long passage of text:\n\n${filler}\n\nNow reply with exactly OK.`,
			},
		],
		max_tokens: 64,
	};
}

/**
 * A prompt filling most of the declared context window, sized with the
 * upstream's measured chars/token.
 */
export function createContextSizeVerificationRequest(
	model: string,
	contextSize: number,
	charsPerToken: number = CONTEXT_FALLBACK_CHARS_PER_TOKEN,
): ModelVerificationRequest {
	return contextPromptRequest(
		model,
		Math.floor(contextSizeTargetTokens(contextSize) * charsPerToken),
	);
}

/** The filler length of the calibration request for a declared window. */
function contextCalibrationChars(contextSize: number): number {
	return (
		Math.min(CONTEXT_CALIBRATION_TOKENS, Math.floor(contextSize * 0.25)) *
		CONTEXT_FALLBACK_CHARS_PER_TOKEN
	);
}

// Above the minimum cacheable prefix of common serving stacks (1,024 tokens
// on OpenAI-style caches, up to 4,096 on some Anthropic models).
const PROMPT_CACHE_PREFIX_CHARS = 24_000;

/**
 * A long system prompt sent repeatedly, so a deployment that caches prompts
 * reports cached input tokens on a repeat. The run's nonce leads the prefix so
 * the first request starts cold.
 */
export function createPromptCachingVerificationRequest(
	model: string,
	nonce: string,
): ModelVerificationRequest {
	const filler = CONTEXT_FILLER_SENTENCE.repeat(
		Math.ceil(PROMPT_CACHE_PREFIX_CHARS / CONTEXT_FILLER_SENTENCE.length),
	).slice(0, PROMPT_CACHE_PREFIX_CHARS);
	return {
		model,
		messages: [
			{
				role: "system",
				content: `Verification run ${nonce}. Reference text follows.\n\n${filler}`,
			},
			{ role: "user", content: "Reply with exactly OK." },
		],
		max_tokens: 64,
	};
}

/**
 * Waits before each repeat of the prompt-caching request. Some stacks write
 * the cache asynchronously or spread requests across replicas, so one
 * immediate repeat is not enough evidence that caching is missing.
 */
export const PROMPT_CACHE_REPEAT_DELAYS_MS = [1_000, 3_000, 5_000, 10_000];

/**
 * Asks for the full declared output budget. An endpoint with a lower cap
 * refuses the request; one that clamps silently cannot be told apart.
 */
export function createMaxOutputVerificationRequest(
	model: string,
	maxOutput: number,
): ModelVerificationRequest {
	return {
		...createBasicVerificationRequest(model),
		max_tokens: maxOutput,
	};
}

/**
 * Effort tiers the reasoning checks probe, in the order they are tried. Every
 * non-`none` tier proves reasoning equally well, so `medium` leads as the tier
 * most deployments accept — that keeps the usual run at a single request. The
 * rest are ordered by how often a deployment turns out not to implement them, so
 * a sweep cut short by its time budget has still asked the doubtful ones.
 */
const REASONING_EFFORT_PROBE_ORDER = [
	"medium",
	"minimal",
	"low",
	"high",
	"xhigh",
	"max",
] as const satisfies readonly ReasoningEffort[];

/**
 * How long a reasoning check keeps sweeping tiers after it has already proven
 * reasoning. Preflight runs rarely enough that the extra billed requests do not
 * matter, so the sweep is exhaustive — but the whole run still has to finish
 * inside the worker's stale window, and a pathologically slow endpoint can spend
 * the per-request timeout on every tier. Past this point the check keeps what it
 * has learned and stops; the tiers it never reached stay declared and a later
 * re-verify can still rule them out. The budget never applies before a tier has
 * passed: curtailing the search must not turn into disproving reasoning.
 */
const REASONING_EFFORT_SWEEP_BUDGET_MS = 4 * 60 * 1000;

/**
 * The tiers a reasoning check may walk. Deployments commonly accept only a
 * subset of the unified tiers and reject the rest outright — Runware's DeepSeek
 * V4.1, for one, 400s `minimal` and `medium` while serving
 * `low`/`high`/`xhigh`/`max` — so a rejected tier has to be retried at another
 * rather than read as the model not reasoning at all. A listing that declares
 * its tiers is probed only within them; one that declares none is probed across
 * the ladder. `none` is excluded: it proves nothing about reasoning.
 */
function reasoningVerificationEfforts(
	target: ProviderModelVerificationTarget,
): ReasoningEffort[] {
	const declared = (target.reasoningEfforts ?? []).filter(
		(effort) => effort !== "none",
	);
	return declared.length > 0
		? REASONING_EFFORT_PROBE_ORDER.filter((effort) => declared.includes(effort))
		: [...REASONING_EFFORT_PROBE_ORDER];
}

function verificationDefinitions(
	target: ProviderModelVerificationTarget,
): ModelVerificationDefinition[] {
	const definitions: ModelVerificationDefinition[] = [
		{
			id: "basic",
			label: "Basic completion",
			request: createBasicVerificationRequest(target.modelName),
		},
	];
	if (target.streaming) {
		definitions.push({
			id: "streaming",
			label: "Streaming",
			request: createStreamingVerificationRequest(target.modelName),
		});
	}
	if (target.vision) {
		definitions.push({
			id: "vision",
			label: "Vision input",
			request: createVisionVerificationRequest(target.modelName),
		});
	}
	if (target.vision && target.maxChatInputImages) {
		definitions.push({
			id: "image_limit",
			label: "Images per request",
			request: createImageLimitVerificationRequest(
				target.modelName,
				target.maxChatInputImages,
			),
		});
	}
	if (target.audio) {
		definitions.push({
			id: "audio",
			label: "Audio input",
			request: createAudioVerificationRequest(target.modelName),
		});
	}
	if (target.tools) {
		definitions.push({
			id: "tools",
			label: "Tool calls",
			request: createToolVerificationRequest(
				target.modelName,
				toolVerificationModes(target.supportedToolChoices)[0],
			),
		});
	}
	if (target.jsonOutput) {
		definitions.push({
			id: "json_output",
			label: "JSON output",
			request: createJsonOutputVerificationRequest(target.modelName),
		});
	}
	if (target.jsonOutputSchema) {
		definitions.push({
			id: "structured_json",
			label: "Structured JSON",
			request: createStructuredJsonVerificationRequest(target.modelName),
		});
	}
	const [reasoningEffort] = reasoningVerificationEfforts(target);
	if (target.reasoning) {
		definitions.push({
			id: "reasoning",
			label: "Reasoning",
			request: createReasoningVerificationRequest(
				target.modelName,
				reasoningEffort,
			),
		});
	}
	if (target.reasoningMaxTokens) {
		definitions.push({
			id: "reasoning_budget",
			label: "Reasoning budget",
			request: createReasoningVerificationRequest(
				target.modelName,
				reasoningEffort,
			),
		});
	}
	if (target.webSearch) {
		definitions.push({
			id: "web_search",
			label: target.webSearchFormat
				? `Web search (${target.webSearchFormat})`
				: "Web search",
			request: createWebSearchVerificationRequest(target.modelName),
		});
	}
	const { contextSize } = target;
	if (contextSize) {
		// Built on first use: queueing a run lists the checks without allocating
		// the prompt.
		let request: ModelVerificationRequest | undefined;
		definitions.push({
			id: "context_size",
			label: "Context size",
			get request() {
				return (request ??= createContextSizeVerificationRequest(
					target.modelName,
					contextSize,
				));
			},
		});
	}
	if (target.promptCaching) {
		definitions.push({
			id: "prompt_caching",
			label: "Prompt caching",
			request: createPromptCachingVerificationRequest(
				target.modelName,
				crypto.randomUUID(),
			),
		});
	}
	if (target.maxOutput) {
		definitions.push({
			id: "max_output",
			label: "Max output",
			request: createMaxOutputVerificationRequest(
				target.modelName,
				target.maxOutput,
			),
		});
	}
	if (requiresMessageContentVerification(target)) {
		definitions.push({
			id: "message_content",
			label: "Message content compatibility",
			request: createBasicVerificationRequest(target.modelName),
		});
	}
	const { onlyChecks } = target;
	return onlyChecks
		? definitions.filter((definition) => onlyChecks.includes(definition.id))
		: definitions;
}

/**
 * The listing capability each check proves. A failed check disproves exactly
 * its own flag, so a listing can be demoted to what it actually does instead
 * of keeping a claim the endpoint just rejected. `basic` maps to nothing: a
 * model that cannot complete at all has no single flag to blame.
 */
export const MODEL_VERIFICATION_CHECK_CAPABILITY = {
	streaming: "streaming",
	vision: "vision",
	audio: "audio",
	tools: "tools",
	json_output: "jsonOutput",
	structured_json: "jsonOutputSchema",
	reasoning: "reasoning",
	reasoning_budget: "reasoningMaxTokens",
	web_search: "webSearch",
} as const satisfies Partial<Record<ModelVerificationCheckId, string>>;

export type ModelVerificationCapability =
	(typeof MODEL_VERIFICATION_CHECK_CAPABILITY)[keyof typeof MODEL_VERIFICATION_CHECK_CAPABILITY];

/** The capabilities a completed run disproved, from its failed checks only. */
export function disprovedCapabilities(
	checks: ProviderModelVerificationCheck[],
): ModelVerificationCapability[] {
	const capabilities: ModelVerificationCapability[] = [];
	for (const check of checks) {
		if (check.status !== "failed") {
			continue;
		}
		const capability =
			MODEL_VERIFICATION_CHECK_CAPABILITY[
				check.id as keyof typeof MODEL_VERIFICATION_CHECK_CAPABILITY
			];
		if (capability) {
			capabilities.push(capability);
		}
	}
	return capabilities;
}

function queuedCheck({
	id,
	label,
}: {
	id: string;
	label: string;
}): ProviderModelVerificationCheck {
	return { id, label, status: "queued" };
}

export function createQueuedModelVerificationChecks(
	target: ProviderModelVerificationTarget,
	options: { postQuantumTls?: boolean } = {},
): ProviderModelVerificationCheck[] {
	return [
		...(target.decisions
			? createQueuedDecisionVerificationChecks(target)
			: verificationDefinitions(target).map(queuedCheck)),
		...(options.postQuantumTls ? [queuedCheck(POST_QUANTUM_TLS_CHECK)] : []),
	];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function atPath(value: unknown, path: string[]): unknown {
	let current = value;
	for (const key of path) {
		if (Array.isArray(current) && /^\d+$/.test(key)) {
			current = current[Number(key)];
			continue;
		}
		if (!isRecord(current)) {
			return undefined;
		}
		current = current[key];
	}
	return current;
}

function textFromContent(value: unknown): string {
	if (typeof value === "string") {
		return value;
	}
	if (!Array.isArray(value)) {
		return "";
	}
	return value
		.map((part) => {
			if (!isRecord(part)) {
				return "";
			}
			return typeof part.text === "string"
				? part.text
				: typeof part.output_text === "string"
					? part.output_text
					: "";
		})
		.join("");
}

export function extractAssistantText(body: unknown): string {
	const candidates = [
		atPath(body, ["choices", "0", "message", "content"]),
		atPath(body, ["candidates", "0", "content", "parts"]),
		atPath(body, ["output", "message", "content"]),
		isRecord(body) ? body.content : undefined,
	];
	for (const candidate of candidates) {
		const text = textFromContent(candidate).trim();
		if (text) {
			return text;
		}
	}
	if (isRecord(body) && Array.isArray(body.output)) {
		for (const item of body.output) {
			if (!isRecord(item)) {
				continue;
			}
			const text = textFromContent(item.content).trim();
			if (text) {
				return text;
			}
		}
	}
	return "";
}

function containsNamedTool(value: unknown, name: string): boolean {
	if (Array.isArray(value)) {
		return value.some((entry) => containsNamedTool(entry, name));
	}
	if (!isRecord(value)) {
		return false;
	}
	if (
		(value.type === "tool_use" ||
			value.type === "function_call" ||
			value.type === "function") &&
		value.name === name
	) {
		return true;
	}
	if (isRecord(value.function) && value.function.name === name) {
		return true;
	}
	if (isRecord(value.functionCall) && value.functionCall.name === name) {
		return true;
	}
	return Object.values(value).some((entry) => containsNamedTool(entry, name));
}

function isCompletedSearchStatus(value: unknown): boolean {
	return (
		typeof value === "string" &&
		["completed", "succeeded", "success"].includes(value.toLowerCase())
	);
}

function containsWebSearchEvidence(value: unknown): boolean {
	if (Array.isArray(value)) {
		return value.some(containsWebSearchEvidence);
	}
	if (!isRecord(value)) {
		return false;
	}
	if (typeof value.type === "string") {
		if (value.type.includes("search_result")) {
			return Object.keys(value).some((key) => key !== "type");
		}
		if (value.type.includes("web_search_call")) {
			return isCompletedSearchStatus(value.status);
		}
	}
	return Object.entries(value).some(([key, entry]) => {
		if (key === "web_search_call") {
			return isRecord(entry) && isCompletedSearchStatus(entry.status);
		}
		if (
			[
				"annotations",
				"citations",
				"groundingMetadata",
				"search_results",
			].includes(key) &&
			((Array.isArray(entry) && entry.length > 0) ||
				(isRecord(entry) && Object.keys(entry).length > 0))
		) {
			return true;
		}
		return containsWebSearchEvidence(entry);
	});
}

const REASONING_TEXT_KEYS = new Set([
	"reasoning",
	"reasoning_content",
	"reasoning_details",
	"reasoningContent",
]);
const REASONING_TOKEN_KEYS = new Set([
	"reasoning_tokens",
	"reasoning_output_tokens",
	"thinking_tokens",
	"thoughtsTokenCount",
]);
const REASONING_BLOCK_TYPES = new Set([
	"reasoning",
	"thinking",
	"redacted_thinking",
]);

/**
 * Whether a response shows the model reasoned: reasoning text, a reasoning or
 * thinking block, or a positive reasoning token count. An endpoint that accepts
 * `reasoning_effort` but ignores it answers without any of these.
 */
function containsReasoningEvidence(value: unknown): boolean {
	if (Array.isArray(value)) {
		return value.some(containsReasoningEvidence);
	}
	if (!isRecord(value)) {
		return false;
	}
	if (
		(typeof value.type === "string" && REASONING_BLOCK_TYPES.has(value.type)) ||
		value.thought === true
	) {
		return true;
	}
	return Object.entries(value).some(([key, entry]) => {
		if (REASONING_TOKEN_KEYS.has(key)) {
			return typeof entry === "number" && entry > 0;
		}
		// An object under `reasoning` is the Responses request echo
		// ({effort, summary}), not output — except Bedrock's reasoningContent.
		if (
			REASONING_TEXT_KEYS.has(key) &&
			((typeof entry === "string" && entry.trim()) ||
				(Array.isArray(entry) && entry.length > 0) ||
				(key === "reasoningContent" && isRecord(entry)))
		) {
			return true;
		}
		if (key === "content" && typeof entry === "string") {
			return entry.includes("<think>");
		}
		return containsReasoningEvidence(entry);
	});
}

/**
 * Whether optional checks fail their check. While false a check that misses
 * one still passes, with the miss listed as an optional warning.
 */
const OPTIONAL_CHECKS_REQUIRED = false;

/**
 * Protocol defects in an otherwise served response that no other probe variant
 * would fix: the gateway passes them straight through to developers, or bills
 * from them.
 */
function responseDefect(
	id: ModelVerificationCheckId,
	body: unknown,
): string | null {
	const choice = atPath(body, ["choices", "0"]);
	const chatCompletion = isRecord(body) && isRecord(choice);
	if (id === "basic") {
		if (chatCompletion && typeof body.id !== "string") {
			return "The response has no id. Chat Completions responses must include id, object and created.";
		}
		return usageDefect(reportedUsage(body), "The response");
	}
	if (
		(id === "reasoning" || id === "reasoning_budget") &&
		!containsReasoningEvidence(body)
	) {
		return "The response showed no reasoning: no reasoning content and no reasoning tokens in usage. reasoning_effort must turn reasoning on.";
	}
	return null;
}

/**
 * Tool calls that finish with anything but "tool_calls" make clients stop
 * instead of running the tool, so this fails the check outright rather than
 * being optional. A named tool_choice
 * legitimately finishes with "stop" on OpenAI itself.
 */
function toolFinishDefect(
	body: unknown,
	request: ModelVerificationRequest,
): string | null {
	const choice = atPath(body, ["choices", "0"]);
	if (!isRecord(choice) || typeof request.tool_choice === "object") {
		return null;
	}
	const toolCalls = atPath(choice, ["message", "tool_calls"]);
	return Array.isArray(toolCalls) &&
		toolCalls.length > 0 &&
		choice.finish_reason !== "tool_calls"
		? `The response contains tool_calls but finish_reason is ${JSON.stringify(choice.finish_reason ?? null)}. It must be "tool_calls", or clients stop instead of running the tool.`
		: null;
}

function parseJsonOutput(text: string): unknown {
	const trimmed = text
		.trim()
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```$/, "");
	return JSON.parse(trimmed) as unknown;
}

function validateStructuredCountry(value: unknown): boolean {
	return (
		isRecord(value) &&
		typeof value.name === "string" &&
		typeof value.capital === "string" &&
		typeof value.continent === "string" &&
		Object.keys(value).every((key) => key in COUNTRY_SCHEMA.properties)
	);
}

function tokenCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function optionalCount(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

/** Token counts the gateway bills from; a field is undefined when unreported. */
interface ReportedUsage {
	/** Every processed input token, cached ones included. */
	input?: number;
	/** Every generated token, reasoning included where reported separately. */
	output?: number;
	cached?: number;
}

/**
 * The usage a response body or stream event reports, across the usage shapes
 * of the supported protocols.
 */
function reportedUsage(body: unknown): ReportedUsage {
	const google = atPath(body, ["usageMetadata"]);
	if (isRecord(google)) {
		const candidates = optionalCount(google.candidatesTokenCount);
		return {
			input: optionalCount(google.promptTokenCount),
			output:
				candidates === undefined
					? undefined
					: candidates + tokenCount(google.thoughtsTokenCount),
			cached: optionalCount(google.cachedContentTokenCount),
		};
	}
	// Responses stream events nest it under `response`, Anthropic's
	// message_start under `message`.
	const usage =
		atPath(body, ["usage"]) ??
		atPath(body, ["response", "usage"]) ??
		atPath(body, ["message", "usage"]);
	if (!isRecord(usage)) {
		return {};
	}
	if (
		usage.prompt_tokens !== undefined ||
		usage.completion_tokens !== undefined
	) {
		return {
			input: optionalCount(usage.prompt_tokens),
			output: optionalCount(usage.completion_tokens),
			cached: optionalCount(
				atPath(usage, ["prompt_tokens_details", "cached_tokens"]),
			),
		};
	}
	if (usage.inputTokens !== undefined || usage.outputTokens !== undefined) {
		const input = optionalCount(usage.inputTokens);
		return {
			input:
				input === undefined
					? undefined
					: input +
						tokenCount(usage.cacheReadInputTokens) +
						tokenCount(usage.cacheWriteInputTokens),
			output: optionalCount(usage.outputTokens),
			cached: optionalCount(usage.cacheReadInputTokens),
		};
	}
	// Anthropic Messages and OpenAI Responses. Only Anthropic reports cache
	// reads and writes outside input_tokens.
	const input = optionalCount(usage.input_tokens);
	return {
		input:
			input === undefined
				? undefined
				: input +
					tokenCount(usage.cache_read_input_tokens) +
					tokenCount(usage.cache_creation_input_tokens),
		output: optionalCount(usage.output_tokens),
		cached: optionalCount(
			usage.cache_read_input_tokens ??
				atPath(usage, ["input_tokens_details", "cached_tokens"]),
		),
	};
}

/**
 * The usage the gateway bills a stream at: like the gateway, the last value a
 * stream reports for a field replaces every earlier one.
 */
function mergeStreamUsage(events: unknown[]): ReportedUsage {
	const merged: ReportedUsage = {};
	for (const event of events) {
		const usage = reportedUsage(event);
		merged.input = usage.input ?? merged.input;
		merged.output = usage.output ?? merged.output;
		merged.cached = usage.cached ?? merged.cached;
	}
	return merged;
}

/**
 * Why the reported usage cannot be billed, or null. Every listing is billed
 * from these counts, so a response without them is a failed check rather than
 * something the gateway papers over with an estimate.
 */
function usageDefect(usage: ReportedUsage, source: string): string | null {
	if (usage.input === undefined && usage.output === undefined) {
		return `${source} did not report token usage. Input and output token counts are needed for billing.`;
	}
	for (const [kind, count] of Object.entries(usage)) {
		if (count !== undefined && (!Number.isInteger(count) || count < 0)) {
			return `${source} reported ${count} ${kind} tokens. Token counts must be non-negative integers.`;
		}
	}
	if (!usage.input || usage.input <= 0) {
		return `${source} reported ${usage.input ?? "no"} input tokens. A positive input token count is needed for billing.`;
	}
	if (!usage.output || usage.output <= 0) {
		return `${source} reported ${usage.output ?? "no"} output tokens. A positive output token count is needed for billing.`;
	}
	if (usage.cached !== undefined && usage.cached > usage.input) {
		return `${source} reported ${usage.cached} cached input tokens out of ${usage.input} input tokens. Cached tokens must be counted within the input tokens.`;
	}
	return null;
}

// The streaming and basic checks send the same prompt, so their input counts
// should agree; the slack only absorbs serving-stack differences.
const STREAM_INPUT_TOLERANCE_RATIO = 0.25;
const STREAM_INPUT_TOLERANCE_TOKENS = 4;

function streamInputMismatch(
	streamed: number,
	basic: number | undefined,
): string | null {
	if (basic === undefined) {
		return null;
	}
	const tolerance = Math.max(
		STREAM_INPUT_TOLERANCE_TOKENS,
		basic * STREAM_INPUT_TOLERANCE_RATIO,
	);
	return Math.abs(streamed - basic) > tolerance
		? `The stream reported ${streamed} input tokens for the prompt the non-streaming request reported ${basic} input tokens for. A stream must report the same totals; usage sent per chunk as increments is billed at its last value.`
		: null;
}

/** Input tokens the upstream says it processed, cached ones included. */
function reportedInputTokens(body: unknown): number | undefined {
	return reportedUsage(body).input;
}

/** A 200 can still carry a failed operation, e.g. a Responses envelope. */
function failedOperation(body: unknown): string | null {
	if (!isRecord(body) || !(body.error || body.status === "failed")) {
		return null;
	}
	const message = isRecord(body.error) ? body.error.message : body.error;
	return typeof message === "string" && message
		? message.slice(0, 500)
		: "The provider reported a failed response.";
}

function validateContextSize(
	body: unknown,
	contextSize: number,
): string | null {
	const failed = failedOperation(body);
	if (failed) {
		return failed;
	}
	const reported = reportedInputTokens(body);
	const expected = Math.floor(
		contextSizeTargetTokens(contextSize) * CONTEXT_MIN_REPORTED_RATIO,
	);
	return reported !== undefined && reported < expected
		? `The provider reported ${reported} input tokens for a prompt of at least ${expected}; the input may have been truncated.`
		: null;
}

function validateResponse(
	id: ModelVerificationCheckId,
	body: unknown,
	target: ProviderModelVerificationTarget,
	/** The prompt grew past what the request could encode to: see `promptTokensShowSearchContext`. */
	searchContext = false,
): string | null {
	const assistantText = extractAssistantText(body);
	switch (id) {
		// Accepting the prompt is the proof; a small output budget can leave a
		// reasoning model with no visible text.
		case "context_size":
			return validateContextSize(body, target.contextSize ?? 0);
		case "image_limit":
			return failedOperation(body);
		case "prompt_caching":
			return null;
		case "vision":
			return /\bred\b/i.test(assistantText)
				? null
				: "The response did not identify the red image.";
		case "audio":
			return /\b(?:tone|beep|sine(?: wave)?|440(?:\s*(?:hz|hertz))?|a4)\b/i.test(
				assistantText,
			)
				? null
				: "The response did not identify the test tone.";
		case "tools":
			return containsNamedTool(body, "get_weather")
				? null
				: "The response did not contain the required get_weather tool call.";
		case "json_output":
			try {
				const parsed = parseJsonOutput(assistantText);
				return isRecord(parsed) && typeof parsed.message === "string"
					? null
					: "The response was JSON but did not match the requested object.";
			} catch {
				return "The response was not valid JSON.";
			}
		case "structured_json":
			try {
				return validateStructuredCountry(parseJsonOutput(assistantText))
					? null
					: "The response did not match the requested JSON schema.";
			} catch {
				return "The structured response was not valid JSON.";
			}
		case "web_search":
			if (!assistantText) {
				return "The provider returned no assistant content.";
			}
			return containsWebSearchEvidence(body) ||
				reportedWebSearchCount(body) > 0 ||
				searchContext
				? null
				: "The response did not contain evidence of a web search.";
		default:
			return assistantText
				? null
				: "The provider returned no assistant content.";
	}
}

function parseStreamEvents(body: string): unknown[] | null {
	const data = body
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.startsWith("data:"))
		.map((line) => line.slice("data:".length).trim())
		.filter((value) => value && value !== "[DONE]");
	if (data.length === 0) {
		return null;
	}
	return data.flatMap((value) => {
		try {
			return [JSON.parse(value) as unknown];
		} catch {
			return [];
		}
	});
}

/** Visible text one stream event adds, across the supported protocols. */
function streamEventText(event: unknown): string {
	if (!isRecord(event)) {
		return "";
	}
	if (event.type === "response.output_text.delta") {
		return typeof event.delta === "string" ? event.delta : "";
	}
	if (event.type === "content_block_delta") {
		return textFromContent([event.delta]);
	}
	return (
		textFromContent(atPath(event, ["choices", "0", "delta", "content"])) ||
		textFromContent(atPath(event, ["candidates", "0", "content", "parts"]))
	);
}

function isStreamEnd(event: unknown): boolean {
	if (!isRecord(event)) {
		return false;
	}
	if (event.type === "response.completed" || event.type === "message_stop") {
		return true;
	}
	return Boolean(
		atPath(event, ["delta", "stop_reason"]) ||
		atPath(event, ["candidates", "0", "finishReason"]) ||
		(Array.isArray(event.choices) &&
			event.choices.some((choice) => isRecord(choice) && choice.finish_reason)),
	);
}

/** Why a stream is unusable, or null: it needs text and a finish reason. */
function invalidStream(events: unknown[]): string | null {
	if (!events.some((event) => streamEventText(event).trim())) {
		return "The stream did not contain any assistant text.";
	}
	return events.some(isStreamEnd)
		? null
		: "The stream ended without a finish reason.";
}

/**
 * A stream is billed from the usage it reports, so it must be complete and
 * agree with the non-streaming request for the same prompt.
 */
function streamDefect(
	events: unknown[],
	basicUsage: ReportedUsage | undefined,
): string | null {
	const usage = mergeStreamUsage(events);
	const defect = usageDefect(usage, "The stream");
	if (defect) {
		return usage.input === undefined && usage.output === undefined
			? `${defect} OpenAI-compatible streams must honour stream_options.include_usage with a final usage chunk.`
			: defect;
	}
	// Chat Completions usage counted before the finish chunk misses the output
	// generated after it.
	let lastEnd = events.length - 1;
	while (!isStreamEnd(events[lastEnd])) {
		lastEnd--;
	}
	if (
		events.some((event) => isRecord(event) && Array.isArray(event.choices)) &&
		!events
			.slice(lastEnd)
			.some((event) => reportedUsage(event).output !== undefined)
	) {
		return "The stream reported usage only before its finish reason. OpenAI-compatible streams must send the final usage in or after the chunk that carries finish_reason.";
	}
	return streamInputMismatch(usage.input ?? 0, basicUsage?.input);
}

function upstreamErrorMessage(body: string, status: number): string {
	try {
		const parsed = JSON.parse(body) as unknown;
		if (isRecord(parsed)) {
			const nested = isRecord(parsed.error) ? parsed.error.message : undefined;
			if (typeof nested === "string") {
				return nested.slice(0, 500);
			}
			if (typeof parsed.message === "string") {
				return parsed.message.slice(0, 500);
			}
		}
	} catch {
		// Fall through to the bounded plain-text response.
	}
	return body.trim().slice(0, 500) || `Provider returned HTTP ${status}.`;
}

function splitTools(
	tools: OpenAIToolInput[] | undefined,
	toolChoice: ModelVerificationRequest["tool_choice"],
): {
	functionTools: OpenAIToolInput[] | undefined;
	webSearchTool: WebSearchTool | undefined;
} {
	if (!tools) {
		return { functionTools: undefined, webSearchTool: undefined };
	}
	const functionTools = tools.filter((tool) => tool.type !== "web_search");
	const search = tools.find((tool) => tool.type === "web_search");
	return {
		functionTools: functionTools.length > 0 ? functionTools : undefined,
		webSearchTool:
			search?.type === "web_search"
				? {
						type: "web_search",
						search_context_size: search.search_context_size,
						max_uses: search.max_uses,
						// As the gateway does: a web_search tool_choice demands the search.
						forced:
							typeof toolChoice === "object" &&
							toolChoice?.type === "web_search",
					}
				: undefined,
	};
}

function isGoogleQueryTokenProvider(provider: ProviderId): boolean {
	return [
		"google-ai-studio",
		"google-vertex",
		"quartz",
		"vertex-anthropic",
	].includes(provider);
}

function redactSecrets(text: string, secrets: Iterable<string>): string {
	let redacted = text;
	for (const secret of secrets) {
		redacted = redactToken(redacted, secret);
	}
	return redacted;
}

interface CheckFailure {
	message: string;
	/**
	 * The upstream refused the request itself (4xx) rather than failing to serve
	 * it. Only a refusal is evidence about what the deployment supports; a 5xx or
	 * a transport error says nothing and must never narrow a listing.
	 */
	rejected: boolean;
	/** Not the upstream's verdict (timeout, 5xx, auth): never narrows a listing. */
	transient?: boolean;
	/** A local configuration defect cannot be fixed by another probe. */
	configuration?: boolean;
	/**
	 * The response was served but carries a protocol defect no other probe
	 * variant would fix, so a ladder stops instead of narrowing the listing.
	 */
	conclusive?: boolean;
}

interface CheckContext {
	secrets: Set<string>;
	/** Optional checks the current check missed, while they only warn. */
	optionalWarnings: Set<string>;
	requireOptionalChecks?: boolean;
	/** What the basic completion reported, for the streaming check to match. */
	basicUsage?: ReportedUsage;
	/** A key smoke test proves the key works; optional checks are preflight's. */
	keyOnly?: boolean;
	/** Input tokens the last parsed response reported. */
	lastInputTokens?: number;
	/** Cached input tokens the last parsed response reported. */
	lastCachedTokens?: number;
}

/**
 * Tries a request that timed out gets. A slow response says nothing about what
 * the deployment supports, so it is retried rather than failing the check.
 */
const CHECK_TIMEOUT_ATTEMPTS = 3;

/** Called before a timed-out request is retried, with the attempt that failed. */
type TimeoutReporter = (attempt: number) => Promise<void> | void;

function isTimeoutError(error: unknown): boolean {
	return error instanceof Error && error.name === "TimeoutError";
}

function checkTimeoutMs(definition: ModelVerificationDefinition): number {
	return definition.id === "web_search" || definition.id === "context_size"
		? 300_000
		: 120_000;
}

async function attemptCheck(
	definition: ModelVerificationDefinition,
	options: RunModelVerificationOptions,
	context: CheckContext,
	onTimeout?: TimeoutReporter,
): Promise<CheckFailure | null> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await executeCheck(definition, options, context);
		} catch (error) {
			const timedOut = isTimeoutError(error);
			const configuration = error instanceof ProviderConfigError;
			logRefusedUrl(error);
			if (timedOut && attempt < CHECK_TIMEOUT_ATTEMPTS) {
				await onTimeout?.(attempt);
				continue;
			}
			const message = redactSecrets(
				(error instanceof Error
					? error.message
					: "Verification request failed."
				).slice(0, 500),
				context.secrets,
			);
			return {
				message: timedOut
					? `The provider endpoint did not respond within ${checkTimeoutMs(definition) / 1000} seconds (timed out on all ${CHECK_TIMEOUT_ATTEMPTS} attempts).`
					: message,
				rejected: false,
				transient: !configuration,
				...(configuration ? { configuration: true } : {}),
			};
		}
	}
}

interface CheckOutcome {
	failure: CheckFailure | null;
	/** Probed `tool_choice` modes the upstream did not honour. */
	unsupportedToolChoices?: ToolChoiceMode[];
	/** Probed reasoning effort tiers the upstream refused. */
	unsupportedReasoningEfforts?: ReasoningEffort[];
	/** Replaces the generic "Passed" once a probe found something worth saying. */
	feedback?: string;
	/** Per-request breakdown for checks that probe more than one variant. */
	probes?: ProviderModelVerificationProbe[];
}

/**
 * Publishes the probes a running check has made so far, so a ladder that takes
 * several billed requests shows its progress instead of one opaque spinner.
 */
type ProbeReporter = (
	probes: ProviderModelVerificationProbe[],
) => Promise<void> | void;

function probeResult(
	label: string,
	failure: CheckFailure | null,
): ProviderModelVerificationProbe {
	return failure
		? { label, status: "failed", feedback: failure.message }
		: { label, status: "passed" };
}

/** Probe labels of the vision check; regression history matches on them. */
export const INLINE_IMAGE_PROBE = "image: data URL";
export const IMAGE_URL_PROBE = "image: https URL";

/**
 * Proves vision with an inline image, then probes whether the endpoint also
 * fetches an https image URL. A refused URL does not fail the check: the
 * listing is marked `requiresBase64Images` and the gateway inlines images.
 */
async function runVisionCheck(
	definition: ModelVerificationDefinition,
	options: RunModelVerificationOptions,
	context: CheckContext,
	reportProbes: ProbeReporter,
	onTimeout: TimeoutReporter,
): Promise<CheckOutcome> {
	const inline = await attemptCheck(definition, options, context, onTimeout);
	if (options.target.requiresBase64Images) {
		return { failure: inline };
	}
	const probes = [probeResult(INLINE_IMAGE_PROBE, inline)];
	await reportProbes(probes);
	if (inline) {
		return { failure: inline, probes };
	}
	const remote = await attemptCheck(
		{
			...definition,
			request: createVisionVerificationRequest(
				options.target.modelName,
				RED_IMAGE_URL,
			),
		},
		options,
		context,
		onTimeout,
	);
	// A timeout or 5xx says nothing about URL support, so it never marks the
	// listing; only a refusal or a wrong answer does.
	const inconclusive = Boolean(remote?.transient || remote?.configuration);
	probes.push({
		...probeResult(IMAGE_URL_PROBE, remote),
		...(inconclusive ? { inconclusive: true } : {}),
	});
	await reportProbes(probes);
	if (!remote) {
		return { failure: null, probes };
	}
	return {
		failure: null,
		probes,
		feedback: inconclusive
			? "Passed with an inline image; the image URL probe was inconclusive."
			: "Passed with inline images only: the endpoint refused an https image URL, so the gateway sends images as data URLs.",
	};
}

/** A vision check that passed inline but refused an image URL. */
export function requiresInlineImages(
	checks: ProviderModelVerificationCheck[],
): boolean {
	const vision = checks.find((check) => check.id === "vision");
	return (
		vision?.status === "passed" &&
		(vision.probes ?? []).some(
			(probe) =>
				probe.label === IMAGE_URL_PROBE &&
				probe.status === "failed" &&
				!probe.inconclusive,
		)
	);
}

/**
 * Walk the effort ladder so a tier the deployment refuses narrows the listing's
 * declared tiers instead of disproving reasoning altogether.
 *
 * A deployment that takes the first tier accepts the unified enum and the check
 * stops there — one request, as before. Once a tier is refused every remaining
 * tier is probed instead, because the tiers left declared are the ones the
 * gateway will forward verbatim: leaving an untried tier in the list only moves
 * the 4xx from preflight to a developer's request. Refusals are the only
 * evidence used, so a 5xx or a transport error stops the sweep without taking a
 * tier away.
 */
async function runReasoningCheck(
	definition: ModelVerificationDefinition,
	options: RunModelVerificationOptions,
	context: CheckContext,
	knownUnsupported: ReasoningEffort[],
	reportProbes: ProbeReporter,
	onTimeout: TimeoutReporter,
): Promise<CheckOutcome> {
	const efforts = reasoningVerificationEfforts(options.target).filter(
		(effort) => !knownUnsupported.includes(effort),
	);
	const probes: ProviderModelVerificationProbe[] = knownUnsupported.map(
		(effort) => ({
			label: `reasoning_effort: ${effort}`,
			status: "failed",
			feedback: "Refused by an earlier reasoning check.",
		}),
	);
	const unsupportedReasoningEfforts: ReasoningEffort[] = [];
	let passedEffort: ReasoningEffort | undefined;
	let lastFailure: CheckFailure | null = null;
	const startedAt = Date.now();
	for (const effort of efforts) {
		if (
			passedEffort &&
			Date.now() - startedAt > REASONING_EFFORT_SWEEP_BUDGET_MS
		) {
			break;
		}
		const failure = await attemptCheck(
			{
				...definition,
				request: { ...definition.request, reasoning_effort: effort },
			},
			options,
			context,
			onTimeout,
		);
		probes.push(probeResult(`reasoning_effort: ${effort}`, failure));
		await reportProbes(probes);
		if (!failure) {
			passedEffort ??= effort;
			if (unsupportedReasoningEfforts.length === 0) {
				break;
			}
			continue;
		}
		lastFailure = failure;
		if (!failure.rejected) {
			break;
		}
		unsupportedReasoningEfforts.push(effort);
	}
	if (!passedEffort) {
		return { failure: lastFailure, probes };
	}
	return {
		failure: null,
		unsupportedReasoningEfforts,
		probes,
		feedback: unsupportedReasoningEfforts.length
			? `Passed at ${passedEffort} effort. Refused: ${unsupportedReasoningEfforts.join(", ")}.`
			: undefined,
	};
}

/**
 * An upstream refusal of a limit probe is worded for whoever sent the request
 * ("your messages resulted in…"), which reads as nonsense to a carrier who sent
 * nothing. Say what the probe was before quoting the answer.
 */
function explainLimitRefusal(
	id: ModelVerificationCheckId,
	target: ProviderModelVerificationTarget,
	failure: CheckFailure | null,
): CheckFailure | null {
	if (!failure?.rejected) {
		return failure;
	}
	const tokens = (count: number) => count.toLocaleString("en-US");
	let probe: string;
	if (id === "context_size" && target.contextSize) {
		const sent = contextSizeTargetTokens(target.contextSize);
		probe =
			sent === CONTEXT_MAX_PROBE_TOKENS
				? `a test prompt of about ${tokens(sent)} tokens, the most preflight sends for the declared ${tokens(target.contextSize)}-token context size`
				: `a test prompt filling about ${CONTEXT_FILL_RATIO * 100}% of the declared ${tokens(target.contextSize)}-token context size`;
	} else if (id === "max_output" && target.maxOutput) {
		probe = `a request for the declared max output of ${tokens(target.maxOutput)} tokens`;
	} else if (id === "image_limit" && target.maxChatInputImages) {
		probe = `a test request with ${tokens(target.maxChatInputImages)} ${target.maxChatInputImages === 1 ? "image" : "images"}`;
	} else {
		return failure;
	}
	return {
		...failure,
		message: `Your endpoint refused ${probe}. It answered: "${failure.message}"`,
	};
}

/**
 * Measure the upstream's chars/token on a small prompt of the same filler, then
 * send a probe that really fills ~90% of the declared window: a static
 * chars/token guess either overflows dense tokenizers or under-fills sparse
 * ones.
 */
async function runContextSizeCheck(
	definition: ModelVerificationDefinition,
	options: RunModelVerificationOptions,
	context: CheckContext,
	contextSize: number,
	onTimeout: TimeoutReporter,
): Promise<CheckFailure | null> {
	const calibrationChars = contextCalibrationChars(contextSize);
	context.lastInputTokens = undefined;
	const calibrationFailure = await attemptCheck(
		{
			...definition,
			request: contextPromptRequest(options.target.modelName, calibrationChars),
			calibration: true,
		},
		options,
		context,
		onTimeout,
	);
	if (calibrationFailure) {
		return calibrationFailure;
	}
	const measured = context.lastInputTokens;
	const charsPerToken = measured
		? Math.min(
				Math.max(calibrationChars / measured, CONTEXT_MIN_CHARS_PER_TOKEN),
				CONTEXT_MAX_CHARS_PER_TOKEN,
			)
		: CONTEXT_FALLBACK_CHARS_PER_TOKEN;
	return explainLimitRefusal(
		definition.id,
		options.target,
		await attemptCheck(
			{
				...definition,
				request: createContextSizeVerificationRequest(
					options.target.modelName,
					contextSize,
					charsPerToken,
				),
			},
			options,
			context,
			onTimeout,
		),
	);
}

/**
 * A listing with a cached input price is routed and billed as caching, so a
 * deployment that never reports cached tokens bills every request at the full
 * input price while routing ranks it on the cached one. Repeats one prompt
 * until a response reports cached input tokens.
 */
async function runPromptCachingCheck(
	definition: ModelVerificationDefinition,
	options: RunModelVerificationOptions,
	context: CheckContext,
	reportProbes: ProbeReporter,
	onTimeout: TimeoutReporter,
): Promise<CheckOutcome> {
	const probes: ProviderModelVerificationProbe[] = [];
	const delays = [0, ...PROMPT_CACHE_REPEAT_DELAYS_MS];
	for (const [index, delay] of delays.entries()) {
		if (delay > 0) {
			await new Promise((resolve) => setTimeout(resolve, delay));
		}
		context.lastInputTokens = undefined;
		context.lastCachedTokens = undefined;
		const failure = await attemptCheck(definition, options, context, onTimeout);
		const label = `Request ${index + 1}`;
		if (failure) {
			probes.push(probeResult(label, failure));
			await reportProbes(probes);
			return { failure, probes };
		}
		const cached = context.lastCachedTokens ?? 0;
		const input = context.lastInputTokens;
		probes.push({
			label,
			status: "passed",
			feedback: `${cached} of ${input ?? "unreported"} input tokens cached.`,
		});
		await reportProbes(probes);
		if (cached > 0) {
			return {
				failure: null,
				probes,
				feedback: `Request ${index + 1} reported ${cached} cached input tokens.`,
			};
		}
	}
	return {
		failure: {
			message: `The listing declares a cached input price, but ${delays.length} identical requests reported no cached input tokens. Report cache hits in usage (prompt_tokens_details.cached_tokens for Chat Completions), or remove the cached input price.`,
			rejected: false,
			conclusive: true,
		},
		probes,
	};
}

async function runCheck(
	definition: ModelVerificationDefinition,
	options: RunModelVerificationOptions,
	context: CheckContext,
	knownUnsupportedReasoningEfforts: ReasoningEffort[],
	reportProbes: ProbeReporter,
	onTimeout: TimeoutReporter,
): Promise<CheckOutcome> {
	if (definition.id === "message_content") {
		return await runMessageContentCheck(
			definition,
			options,
			context,
			reportProbes,
			onTimeout,
		);
	}
	if (definition.id === "reasoning" || definition.id === "reasoning_budget") {
		return await runReasoningCheck(
			definition,
			options,
			context,
			knownUnsupportedReasoningEfforts,
			reportProbes,
			onTimeout,
		);
	}
	if (definition.id === "vision") {
		return await runVisionCheck(
			definition,
			options,
			context,
			reportProbes,
			onTimeout,
		);
	}
	if (definition.id === "prompt_caching") {
		return await runPromptCachingCheck(
			definition,
			options,
			context,
			reportProbes,
			onTimeout,
		);
	}
	if (definition.id === "context_size" && options.target.contextSize) {
		return {
			failure: await runContextSizeCheck(
				definition,
				options,
				context,
				options.target.contextSize,
				onTimeout,
			),
		};
	}
	if (definition.id !== "tools") {
		return {
			failure: explainLimitRefusal(
				definition.id,
				options.target,
				await attemptCheck(definition, options, context, onTimeout),
			),
		};
	}
	// Several OpenAI-compatible serving stacks mishandle the forcing modes and
	// answer "required" with the model's raw tool markup as assistant content.
	// Walk down the ladder so a mishandled mode narrows the mapping instead of
	// disproving tool calling, and so each narrowing rests on a real probe.
	const modes = toolVerificationModes(options.target.supportedToolChoices);
	const unsupportedToolChoices: ToolChoiceMode[] = [];
	const probes: ProviderModelVerificationProbe[] = [];
	let failure: CheckFailure | null = null;
	for (const mode of modes) {
		failure = await attemptCheck(
			{
				...definition,
				request: {
					...definition.request,
					tool_choice: toolVerificationChoice(mode),
				},
			},
			options,
			context,
			onTimeout,
		);
		probes.push(probeResult(`tool_choice: ${mode}`, failure));
		await reportProbes(probes);
		if (!failure) {
			return { failure: null, unsupportedToolChoices, probes };
		}
		if (failure.transient || failure.configuration) {
			return { failure, probes };
		}
		if (failure.conclusive) {
			break;
		}
		unsupportedToolChoices.push(mode);
	}
	return { failure, probes };
}

async function executeCheck(
	definition: ModelVerificationDefinition,
	options: RunModelVerificationOptions,
	context: CheckContext,
): Promise<CheckFailure | null> {
	const { endpoint, headers, payload, requestToken } =
		await prepareProviderModelVerificationRequest(
			definition.request,
			options,
			definition.id === "reasoning_budget" ? 256 : undefined,
		);
	context.secrets.add(requestToken);
	const init: RequestInit = {
		method: "POST",
		redirect: "error",
		headers,
		body: payload instanceof FormData ? payload : JSON.stringify(payload),
		signal: AbortSignal.timeout(checkTimeoutMs(definition)),
	};
	const response = await requestProviderUrl(endpoint, options.baseUrl, (send) =>
		(options.fetchImplementation ?? send)(endpoint, init),
	);
	const bodyText = await readProbeText(response);
	if (!response.ok) {
		return {
			message: redactSecrets(
				upstreamErrorMessage(bodyText, response.status),
				context.secrets,
			),
			rejected: response.status === 400 || response.status === 422,
			transient: response.status !== 400 && response.status !== 422,
		};
	}
	if (definition.request.stream) {
		const events = parseStreamEvents(bodyText);
		if (!events) {
			return {
				message: "The response did not contain any streaming events.",
				rejected: false,
			};
		}
		const invalid = invalidStream(events);
		if (invalid) {
			return { message: invalid, rejected: false };
		}
		return optionalDefect(streamDefect(events, context.basicUsage), context);
	}
	let body: unknown;
	try {
		body = JSON.parse(bodyText) as unknown;
	} catch {
		return {
			message: "The provider returned a non-JSON response.",
			rejected: false,
		};
	}
	if (definition.id === "basic") {
		context.basicUsage = reportedUsage(body);
	}
	context.lastInputTokens = reportedInputTokens(body);
	context.lastCachedTokens = reportedUsage(body).cached;
	if (definition.calibration) {
		return null;
	}
	const invalid = validateResponse(
		definition.id,
		body,
		options.target,
		definition.id === "web_search" &&
			promptTokensShowSearchContext(reportedInputTokens(body), payload),
	);
	if (invalid) {
		return { message: invalid, rejected: false };
	}
	const toolFinish =
		definition.id === "tools"
			? toolFinishDefect(body, definition.request)
			: null;
	if (toolFinish) {
		return { message: toolFinish, rejected: false, conclusive: true };
	}
	return optionalDefect(responseDefect(definition.id, body), context);
}

/** Fails on a missed optional check once they are required; until then, warns. */
function optionalDefect(
	defect: string | null,
	context: CheckContext,
): CheckFailure | null {
	if (!defect || context.keyOnly) {
		return null;
	}
	if (context.requireOptionalChecks) {
		return { message: defect, rejected: false, conclusive: true };
	}
	context.optionalWarnings.add(defect);
	return null;
}

async function runModelChecks(
	options: RunModelVerificationOptions,
): Promise<ModelVerificationRunResult> {
	const definitions = verificationDefinitions(options.target);
	const checks = definitions.map(queuedCheck);
	const context: CheckContext = {
		secrets: new Set([options.token]),
		optionalWarnings: new Set(),
		requireOptionalChecks:
			options.requireOptionalChecks ?? OPTIONAL_CHECKS_REQUIRED,
	};
	let unsupportedToolChoices: ToolChoiceMode[] | undefined;
	let unsupportedReasoningEfforts: ReasoningEffort[] | undefined;
	for (let index = 0; index < definitions.length; index++) {
		const definition = definitions[index];
		const running: ProviderModelVerificationCheck = {
			id: definition.id,
			label: definition.label,
			status: "running",
		};
		checks[index] = running;
		await options.onCheck?.(running);
		context.optionalWarnings.clear();
		let progress = running;
		const report = async (update: Partial<ProviderModelVerificationCheck>) => {
			progress = { ...progress, ...update };
			checks[index] = progress;
			await options.onCheck?.(progress);
		};
		let timeouts = 0;
		const outcome = await runCheck(
			definition,
			options,
			context,
			unsupportedReasoningEfforts ?? [],
			async (probes) => await report({ probes: [...probes] }),
			async (attempt) => {
				timeouts++;
				await report({
					warning: `Timed out; retrying (attempt ${attempt + 1} of ${CHECK_TIMEOUT_ATTEMPTS}).`,
				});
			},
		);
		const failure = outcome.failure;
		if (outcome.unsupportedToolChoices?.length) {
			unsupportedToolChoices = outcome.unsupportedToolChoices;
		}
		if (outcome.unsupportedReasoningEfforts?.length) {
			unsupportedReasoningEfforts = [
				...(unsupportedReasoningEfforts ?? []),
				...outcome.unsupportedReasoningEfforts.filter(
					(effort) => !unsupportedReasoningEfforts?.includes(effort),
				),
			];
		}
		const completed: ProviderModelVerificationCheck = failure
			? {
					id: definition.id,
					label: definition.label,
					status: "failed",
					feedback: failure.message,
					...(outcome.probes?.length ? { probes: outcome.probes } : {}),
				}
			: {
					id: definition.id,
					label: definition.label,
					status: "passed",
					feedback: outcome.feedback ?? "Passed",
					...(timeouts > 0
						? {
								warning: `Passed after ${timeouts} timed-out ${timeouts === 1 ? "request" : "requests"}; the endpoint may be slow or overloaded.`,
							}
						: {}),
					...(context.optionalWarnings.size > 0
						? { optionalWarnings: [...context.optionalWarnings] }
						: {}),
					...(outcome.probes?.length ? { probes: outcome.probes } : {}),
				};
		checks[index] = completed;
		await options.onCheck?.(completed);
		// A missed optional check means the endpoint served the request, so the
		// capability checks still have something to verify.
		if (
			failure &&
			(failure.configuration ||
				(definition.id === "basic" && !failure.conclusive))
		) {
			for (let rest = index + 1; rest < definitions.length; rest++) {
				const skipped: ProviderModelVerificationCheck = {
					id: definitions[rest].id,
					label: definitions[rest].label,
					status: "skipped",
					feedback: failure.configuration
						? "Skipped because provider configuration is incomplete."
						: "Skipped because the basic completion failed.",
				};
				checks[rest] = skipped;
				await options.onCheck?.(skipped);
			}
			break;
		}
	}
	const failed = checks.filter((check) => check.status === "failed").length;
	const passed = checks.filter((check) => check.status === "passed").length;
	const warned = checks.filter(
		(check) =>
			check.status === "passed" &&
			(check.warning || check.optionalWarnings?.length),
	).length;
	return {
		passed: failed === 0 && passed === checks.length,
		checks,
		unsupportedToolChoices,
		unsupportedReasoningEfforts,
		summary:
			failed === 0 && passed === checks.length
				? `${passed} verification check${passed === 1 ? "" : "s"} passed${warned ? ` (${warned} with a warning)` : ""}.`
				: `${failed} of ${checks.length} verification checks failed.`,
	};
}

/**
 * One basic completion through the listing's own API format — enough to prove
 * a key authenticates and can call the model, without a full preflight.
 * Resolves to the failure message, or null when the key works.
 */
export async function runProviderKeySmokeTest(
	options: Omit<RunModelVerificationOptions, "onCheck">,
): Promise<string | null> {
	if (options.target.decisions) {
		return await runDecisionKeySmokeTest(options);
	}
	const outcome = await runCheck(
		{
			id: "basic",
			label: "Basic completion",
			request: createBasicVerificationRequest(options.target.modelName),
		},
		options,
		{
			secrets: new Set([options.token]),
			optionalWarnings: new Set(),
			keyOnly: true,
		},
		[],
		() => undefined,
		() => undefined,
	);
	return outcome.failure?.message ?? null;
}

function verificationCredentialRowId(id: string): string {
	return `model-verification:${id}`;
}

async function verificationEndpoint(
	options: RunModelVerificationOptions,
): Promise<string> {
	if (options.target.decisions) {
		if (options.baseUrl) {
			await assertSafeProviderUrl(options.baseUrl);
		}
		return decisionsEndpoint(options).url;
	}
	const { endpoint } = await prepareProviderModelVerificationRequest(
		createBasicVerificationRequest(options.target.modelName),
		options,
	);
	return endpoint;
}

async function runPostQuantumTlsCheck(
	options: RunModelVerificationOptions,
): Promise<ProviderModelVerificationCheck> {
	const { id, label } = POST_QUANTUM_TLS_CHECK;
	let feedback = "Passed";
	let failure: string | undefined;
	try {
		const probe = await probePostQuantumTls(
			await verificationEndpoint(options),
			// A tenant-supplied host stays pinned to public addresses.
			options.baseUrl ? { lookup: safeOutboundLookup } : {},
		);
		switch (probe.status) {
			case "post-quantum":
				feedback = `${probe.host} negotiated ${probe.group}.`;
				break;
			case "classical":
				failure = `${probe.host} negotiated only ${probe.group} over ${probe.protocol} and refused every post-quantum hybrid key exchange. Enable X25519MLKEM768 on TLS 1.3, for example with OpenSSL 3.5 or later, or a CDN or load balancer that offers it.`;
				break;
			case "unreachable":
				failure = `Could not complete a TLS handshake with ${probe.host} (${probe.error}).`;
				break;
			case "insecure":
				failure = `${probe.host} is not served over HTTPS.`;
				break;
		}
	} catch (error) {
		logRefusedUrl(error);
		failure = redactSecrets(
			(error instanceof Error
				? error.message
				: "The endpoint could not be resolved."
			).slice(0, 500),
			new Set([options.token]),
		);
	}
	if (!failure) {
		return { id, label, status: "passed", feedback };
	}
	return POST_QUANTUM_TLS_REQUIRED
		? { id, label, status: "failed", feedback: failure }
		: {
				id,
				label,
				status: "passed",
				feedback: "Not required yet.",
				warning: failure,
			};
}

export async function runProviderModelVerification(
	options: RunModelVerificationOptions,
): Promise<ModelVerificationRunResult> {
	const result = options.target.decisions
		? await runDecisionVerification(options)
		: await runModelChecks(options);
	if (!options.checkPostQuantumTls) {
		return result;
	}
	await options.onCheck?.({ ...POST_QUANTUM_TLS_CHECK, status: "running" });
	const postQuantum = await runPostQuantumTlsCheck(options);
	await options.onCheck?.(postQuantum);
	const checks = [...result.checks, postQuantum];
	const allPassed = result.passed && postQuantum.status === "passed";
	const failed = checks.filter((check) => check.status === "failed").length;
	const passed = checks.filter((check) => check.status === "passed").length;
	const warned = checks.filter(
		(check) =>
			check.status === "passed" &&
			(check.warning || check.optionalWarnings?.length),
	).length;
	return {
		...result,
		passed: allPassed,
		checks,
		summary: allPassed
			? `${passed} verification check${passed === 1 ? "" : "s"} passed${warned ? ` (${warned} with a warning)` : ""}.`
			: `${failed} of ${checks.length} verification checks failed.`,
	};
}

/** Gates listings once required; older runs without the check must then be repeated. */
export function hasPostQuantumTlsVerification(
	checks: ProviderModelVerificationCheck[],
): boolean {
	return (
		!POST_QUANTUM_TLS_REQUIRED ||
		checks.some(
			(check) =>
				// A warning-only pass from before the requirement does not count.
				check.id === POST_QUANTUM_TLS_CHECK.id &&
				check.status === "passed" &&
				!check.warning,
		)
	);
}

// Admin-initiated runs belong to no carrier, so they get their own fixed
// encryption scope instead of a company id.
const ADMIN_VERIFICATION_SCOPE = "admin-verification";

function verificationCredentialScope(providerCompanyId: string | null): string {
	return providerCompanyId
		? `provider-company:${providerCompanyId}`
		: ADMIN_VERIFICATION_SCOPE;
}

export function encryptModelVerificationCredential(
	plaintext: string,
	id: string,
	providerCompanyId: string | null,
): string {
	return encryptProviderKey(
		plaintext,
		verificationCredentialRowId(id),
		verificationCredentialScope(providerCompanyId),
	);
}

export function decryptModelVerificationCredential(
	ciphertext: string,
	id: string,
	providerCompanyId: string | null,
): string {
	return decryptProviderKey(
		ciphertext,
		verificationCredentialRowId(id),
		verificationCredentialScope(providerCompanyId),
	);
}

// The carrier's saved verification key lives on the claim, so it is scoped to
// the claim row rather than to a single run.
function claimVerificationKeyRowId(claimId: string): string {
	return `provider-claim:${claimId}`;
}

export function encryptClaimVerificationKey(
	plaintext: string,
	claimId: string,
	providerCompanyId: string,
): string {
	return encryptProviderKey(
		plaintext,
		claimVerificationKeyRowId(claimId),
		verificationCredentialScope(providerCompanyId),
	);
}

export function decryptClaimVerificationKey(
	ciphertext: string,
	claimId: string,
	providerCompanyId: string,
): string {
	return decryptProviderKey(
		ciphertext,
		claimVerificationKeyRowId(claimId),
		verificationCredentialScope(providerCompanyId),
	);
}
async function runMessageContentCheck(
	definition: ModelVerificationDefinition,
	options: RunModelVerificationOptions,
	context: CheckContext,
	reportProbes: ProbeReporter,
	onTimeout: TimeoutReporter,
): Promise<CheckOutcome> {
	const probes: ProviderModelVerificationProbe[] = [];
	let firstFailure: CheckFailure | null = null;
	for (const stream of options.target.streaming ? [false, true] : [false]) {
		for (const role of ["system", "assistant", "user"] as const) {
			const label = `${role} text array (${stream ? "streaming" : "non-streaming"})`;
			const messages: BaseMessage[] =
				role === "assistant"
					? [
							{ role: "user", content: "Reply with exactly OK." },
							{
								role,
								content: [
									{ type: "text", text: "O" },
									{ type: "text", text: "K" },
								],
							},
							{ role: "user", content: "Repeat your previous answer." },
						]
					: [
							{
								role,
								content: [
									{ type: "text", text: "Reply with " },
									{ type: "text", text: "exactly OK." },
								],
							},
							...(role === "system"
								? [{ role: "user" as const, content: "Proceed." }]
								: []),
						];
			const failure = await attemptCheck(
				{
					...definition,
					request: { model: options.target.modelName, messages, stream },
				},
				options,
				{ ...context, basicUsage: undefined },
				onTimeout,
			);
			probes.push(probeResult(label, failure));
			await reportProbes(probes);
			if (failure) {
				firstFailure ??= {
					...failure,
					message: `${label}: ${failure.message}`,
				};
				if (failure.transient || failure.configuration) {
					return { failure: firstFailure, probes };
				}
			}
		}
	}
	return { failure: firstFailure, probes };
}
export function hasMessageContentVerification(
	target: ProviderModelVerificationTarget,
	checks: ProviderModelVerificationCheck[],
): boolean {
	return (
		!requiresMessageContentVerification(target) ||
		checks.some(
			(check) => check.id === "message_content" && check.status === "passed",
		)
	);
}
export async function prepareProviderModelVerificationRequest(
	request: ModelVerificationRequest,
	options: RunModelVerificationOptions,
	reasoningBudget?: number,
) {
	const knownProvider = providers.some(
		(provider) => provider.id === options.target.providerId,
	);
	if (!knownProvider && !options.baseUrl) {
		throw new ProviderConfigError(
			`Provider ${options.target.providerId} has no registered endpoint.`,
		);
	}
	if (options.baseUrl) {
		await assertSafeProviderUrl(options.baseUrl);
	}
	const provider = (
		knownProvider ? options.target.providerId : "custom"
	) as ProviderId;
	const transportProvider = getProviderApiTransport(
		provider,
		options.target.apiFormat,
	);
	let requestToken = options.token;
	if (
		provider === "vertex-anthropic" ||
		provider === "vertex-openai" ||
		(provider === "google-vertex" && options.token.trim().startsWith("{"))
	) {
		requestToken = await getGcpServiceAccountAccessToken(options.token);
	}
	const endpoint = getProviderEndpoint(
		provider,
		options.baseUrl,
		options.target.externalId,
		isGoogleQueryTokenProvider(provider) ||
			transportProvider === "google-vertex"
			? requestToken
			: undefined,
		request.stream ?? false,
		options.target.reasoning,
		false,
		options.providerKeyOptions,
		undefined,
		false,
		options.target.region ?? undefined,
		options.skipEnvVars,
		"__airside_verification_snapshot__",
		transportProvider === "google-vertex" && provider !== "google-vertex"
			? "api-key"
			: undefined,
		undefined,
		options.target.apiFormat,
	);
	const useResponsesApi = options.target.apiFormat === "openai-responses";
	const { functionTools, webSearchTool } = splitTools(
		request.tools,
		request.tool_choice,
	);
	// The gateway forces the tool shape with "required"; a listing that does not
	// take that mode is probed the way it will be served, unforced.
	const declaredToolChoices = options.target.supportedToolChoices;
	if (
		webSearchTool?.forced &&
		options.target.webSearchFormat === "web_search_tool" &&
		declaredToolChoices?.length &&
		!declaredToolChoices.includes("required")
	) {
		webSearchTool.forced = false;
	}
	// Claude on AWS Bedrock is shaped as Anthropic from its own mapping, and
	// its Messages API takes the inference profile in the body.
	const awsBedrockMessages =
		provider === "aws-bedrock" &&
		options.target.apiFormat === "anthropic-messages";
	const requestOptions: Parameters<typeof prepareRequestBody> = [
		transportProvider,
		options.target.modelName,
		options.target.region ?? null,
		awsBedrockMessages
			? getUpstreamModelId(
					provider,
					options.target.modelName,
					options.target.externalId,
					options.target.region,
					{
						providerKeyOptions: options.providerKeyOptions,
						skipEnvVars: options.skipEnvVars,
					},
				)
			: options.target.externalId,
		request.messages,
		request.stream ?? false,
		request.temperature,
		request.max_tokens,
		undefined,
		undefined,
		undefined,
		request.response_format,
		functionTools,
		request.tool_choice,
		request.reasoning_effort,
		options.target.reasoning,
		false,
		20,
		null,
	];
	requestOptions[23] = webSearchTool;
	requestOptions[24] = reasoningBudget;
	requestOptions[25] = useResponsesApi;
	// Catalogue flags the target does not freeze (reasoningMode, …) shape the
	// probe exactly as the gateway serves the mapping.
	const catalogueMapping = knownProvider
		? catalogueMappingFor({
				modelId: options.target.modelName,
				providerId: options.target.providerId,
				region: options.target.region,
			})
		: undefined;
	requestOptions[36] = {
		...catalogueMapping,
		providerId: awsBedrockMessages ? provider : (transportProvider as Provider),
		externalId: options.target.externalId,
		streaming: options.target.streaming,
		vision: options.target.vision,
		tools: options.target.tools,
		jsonOutput: options.target.jsonOutput,
		jsonOutputSchema: options.target.jsonOutputSchema,
		reasoning: options.target.reasoning,
		reasoningMaxTokens: options.target.reasoningMaxTokens,
		reasoningEfforts:
			(options.target.reasoningEfforts as ReasoningEffort[] | null) ??
			catalogueMapping?.reasoningEfforts,
		supportedToolChoices:
			options.target.supportedToolChoices ??
			catalogueMapping?.supportedToolChoices,
		// The image URL probe must reach the endpoint as a URL.
		requiresBase64Images: options.target.requiresBase64Images ?? false,
		webSearch: options.target.webSearch,
		webSearchFormat:
			options.target.webSearchFormat ?? catalogueMapping?.webSearchFormat,
		region: options.target.region ?? undefined,
	};
	requestOptions[40] =
		options.target.webSearchFormat ?? catalogueMapping?.webSearchFormat;
	// Slot [36] carries the transport id, so a carrier on another provider's
	// transport opts out of the OpenAI/Azure tool `strict` default here, as
	// the gateway does for it.
	requestOptions[42] = transportProvider !== provider;
	let payload = await prepareRequestBody(...requestOptions);
	// The OpenAI Responses body always carries a reasoning block (every OpenAI
	// model on that surface reasons). A carrier listing that declares no
	// reasoning runs against an endpoint that rejects it, so drop it — and the
	// encrypted reasoning payload it would return — from the preflight.
	if (
		useResponsesApi &&
		!options.target.reasoning &&
		!(payload instanceof FormData)
	) {
		const {
			reasoning: _reasoning,
			include: _include,
			...withoutReasoning
		} = payload as OpenAIResponsesRequestBody;
		payload = withoutReasoning as ProviderRequestBody;
	}
	const headers = getProviderHeaders(transportProvider, requestToken, {
		providerKeyOptions: options.providerKeyOptions,
		skipEnvVars: options.skipEnvVars,
		tokenType:
			transportProvider === "google-vertex" && provider !== "google-vertex"
				? "api-key"
				: undefined,
	});
	if (!(payload instanceof FormData)) {
		headers["Content-Type"] = "application/json";
	}
	if (
		provider === "anthropic" &&
		request.response_format?.type === "json_schema"
	) {
		headers["anthropic-beta"] = "structured-outputs-2025-11-13";
	}
	return { endpoint, headers, payload, requestToken };
}
