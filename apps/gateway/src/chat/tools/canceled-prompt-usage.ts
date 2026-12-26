import { createHash, createHmac } from "node:crypto";

import { redisClient } from "@llmgateway/cache";
import { logger, toError } from "@llmgateway/logger";
import {
	supportsOpenAIExplicitPromptCache,
	type ProviderModelMapping,
	type WebSearchTool,
} from "@llmgateway/models";
import { estimateChatMessageTokens } from "@llmgateway/shared";
import { getApiKeyHashSecret } from "@llmgateway/shared/api-key-hash";

import {
	countTokens,
	hasPublishedTokenizer,
	messageTexts,
	promptTexts,
} from "./count-prompt-tokens.js";
import {
	createPause,
	digestMessage,
	MAX_INLINE_CHARS,
	type Pause,
	withoutMarkers,
} from "./prompt-digest.js";

import type { CompletionsRequest } from "@/chat/schemas/completions.js";

// A canceled request usually ends before the provider reports its usage. Its
// prompt is then priced from the conversation's last reported usage: what that
// turn left in the provider's cache is read back, the rest is new input.

const KEY_PREFIX = "prompt_usage:";
const HMAC_DOMAIN = "llmgw:prompt-usage:v1:";
const RECALL_TIMEOUT_MS = 250;
/** How many messages a turn may add before its predecessor is not found. */
const MAX_NEW_MESSAGES = 64;
/** Caches start at this many tokens where the catalogue names no other. */
const MIN_CACHEABLE_TOKENS = 1024;
/** A smaller prompt says too little about the tokenizer to correct with. */
const MIN_RATIO_TOKENS = 1000;
const DEFAULT_TTL_SECONDS = 30 * 60;
const MARKED_TTL_SECONDS = 5 * 60;
const MARKED_1H_TTL_SECONDS = 60 * 60;

/** Providers that cache only what the request marks, for five minutes or 1h. */
const MARKED_CACHE_PROVIDERS = new Set([
	"anthropic",
	"azure-anthropic",
	"vertex-anthropic",
	"aws-bedrock",
]);
/** Fields of an image or file, which can hold megabytes of base64. */
const DATA_FIELDS = new Set(["data", "bytes", "url", "image_url", "file_data"]);
const BASE64 = /^(?:data:[^,]{1,300},)?[\w+/=-]{200}/;
/** An image block in JSON of Anthropic, OpenAI or Bedrock. */
const IMAGE = /"type":"(?:image|image_url|input_image)"|"image":\{/;

/** Only for what is not worth counting, or not possible to count. */
const toTokens = (chars: number) => Math.round(chars / 4);

/** Whose provider cache a prompt is in. Nothing is shared across scopes. */
export interface PromptUsageScope {
	organizationId: string;
	/** Id of the customer's own key; undefined for the platform's. */
	providerKeyId: string | undefined;
	sessionId: string | undefined;
	provider: string;
	/** The API the provider is called through, e.g. "anthropic" for a carrier. */
	transport: string;
	region: string | undefined;
	model: string;
	mapping: ProviderModelMapping | undefined;
}

type Message = CompletionsRequest["messages"][number];

export interface Prompt {
	messages: readonly Message[];
	tools: readonly unknown[] | undefined;
	responseFormat?: CompletionsRequest["response_format"];
	/** The native search tool, which is not part of `tools`. */
	webSearchTool?: WebSearchTool;
}

/** `promptTokens` is the whole prompt; the other counts are parts of it. */
export interface PromptUsage {
	promptTokens: number;
	cachedTokens: number;
	cacheWriteTokens: number;
	cacheWrite1hTokens: number;
}

interface Turn {
	promptTokens: number;
	/** The part of the prompt the provider's cache holds after the turn. */
	coveredTokens: number;
}

interface Boundary {
	digest: string;
	/** Text up to here, in characters. */
	chars: number;
	/** Whether text is all there is up to here. */
	textOnly: boolean;
}

function isTextOnly({ content }: Message): boolean {
	return (
		!Array.isArray(content) ||
		content.every((part) => "text" in part && typeof part.text === "string")
	);
}

/** One boundary per message: the prompt up to and including it. */
async function promptBoundaries(
	{ messages, tools, responseFormat, webSearchTool }: Prompt,
	pause: Pause,
): Promise<Boundary[]> {
	const toolText = tools?.length ? JSON.stringify(tools, withoutMarkers) : "";
	let digest = createHash("sha256")
		.update(toolText)
		.update("\n")
		.update(
			JSON.stringify([
				// Plain text is what a provider answers in anyway.
				responseFormat?.type === "text" ? null : responseFormat,
				// Demanding a search changes the tool choice, not the tool.
				webSearchTool && { ...webSearchTool, forced: undefined },
			]),
		)
		.digest("hex");
	let chars = toolText.length;
	let textOnly = true;
	const boundaries: Boundary[] = [];
	for (const message of messages) {
		digest = await digestMessage(digest, message, pause);
		for (const text of messageTexts([message])) {
			chars += text.length;
		}
		textOnly &&= isTextOnly(message);
		boundaries.push({ digest, chars, textOnly });
	}
	return boundaries;
}

function redisKey(scope: PromptUsageScope, { digest }: Boundary): string {
	const owner = JSON.stringify([
		scope.organizationId,
		scope.providerKeyId ?? null,
		scope.sessionId ?? null,
		scope.provider,
		scope.region ?? null,
		scope.model,
	]);
	return (
		KEY_PREFIX +
		createHmac("sha256", getApiKeyHashSecret())
			.update(HMAC_DOMAIN)
			.update(owner)
			.update(digest)
			.digest("hex")
	);
}

function cachesOnlyMarked(
	{ transport, mapping }: PromptUsageScope,
	explicitCacheUsed: boolean,
): boolean {
	return (
		// Others speak the Anthropic format too, and cache on their own.
		(MARKED_CACHE_PROVIDERS.has(transport) &&
			mapping?.cacheWriteInputPrice !== undefined) ||
		(transport === "alibaba" && explicitCacheUsed)
	);
}

/** Whether the provider reports what it adds to its cache. */
function reportsCacheWrites(
	scope: PromptUsageScope,
	explicitCacheUsed: boolean,
): boolean {
	return (
		supportsOpenAIExplicitPromptCache(scope.model) ||
		cachesOnlyMarked(scope, explicitCacheUsed)
	);
}

const minimumTokens = ({ mapping }: PromptUsageScope) =>
	mapping?.minCacheableTokens ?? MIN_CACHEABLE_TOKENS;

/** What a provider that caches on its own holds after reading a prompt. */
function implicitlyCovered(
	scope: PromptUsageScope,
	promptTokens: number,
	/** For an estimate: what the prompt may have been read as. */
	mostTokens = promptTokens,
): number {
	return scope.mapping?.cachedInputPrice !== undefined &&
		mostTokens >= minimumTokens(scope)
		? promptTokens
		: 0;
}

function store(
	scope: PromptUsageScope,
	at: Boundary,
	turn: Turn,
	written1h: boolean,
	explicitCacheUsed: boolean,
	/** For an estimate, which must not replace what a provider reported. */
	onlyIfNew: boolean,
) {
	const ttl = !cachesOnlyMarked(scope, explicitCacheUsed)
		? DEFAULT_TTL_SECONDS
		: written1h
			? MARKED_1H_TTL_SECONDS
			: MARKED_TTL_SECONDS;
	// Never awaited, nor queued for a lost connection: no request depends on it.
	if (redisClient.status === "ready") {
		const key = redisKey(scope, at);
		const counts = `${turn.promptTokens}:${turn.coveredTokens}`;
		const pipeline = redisClient.pipeline();
		(onlyIfNew
			? pipeline.set(key, counts, "EX", ttl, "NX")
			: pipeline.set(key, counts, "EX", ttl)
		)
			.exec()
			.then((results) => {
				const error = results?.[0]?.[0];
				if (error) {
					throw error;
				}
			})
			.catch((error: unknown) => {
				logger.warn("Failed to store a turn's prompt usage", toError(error));
			});
	}
}

/** Keep the usage a provider reported for a turn until its cache expires. */
export function rememberPromptUsage(
	scope: PromptUsageScope,
	prompt: Prompt,
	usage: PromptUsage,
	/** Whether a search added text that the next turn does not send. */
	searched: boolean,
	explicitCacheUsed: boolean,
): void {
	if (!prompt.messages.length || usage.promptTokens <= 0) {
		return;
	}
	const { cacheWriteTokens, cacheWrite1hTokens } = usage;
	const remember = async () => {
		const end = (await promptBoundaries(prompt, createPause())).at(-1)!;
		const promptTokens = searched
			? Math.min(usage.promptTokens, toTokens(end.chars))
			: usage.promptTokens;
		const coveredTokens = reportsCacheWrites(scope, explicitCacheUsed)
			? usage.cachedTokens + cacheWriteTokens
			: implicitlyCovered(scope, promptTokens);
		store(
			scope,
			end,
			{
				promptTokens,
				coveredTokens: Math.min(promptTokens, coveredTokens),
			},
			cacheWrite1hTokens > 0 && cacheWrite1hTokens >= cacheWriteTokens,
			explicitCacheUsed,
			// Without the search's text it is an estimate.
			promptTokens < usage.promptTokens,
		);
	};
	// The response goes first.
	setImmediate(() => {
		remember().catch((error: unknown) => {
			logger.warn("Failed to keep a turn's prompt usage", toError(error));
		});
	});
}

/** The longest earlier turn of this conversation, unless Redis is slow. */
async function recallTurn(
	scope: PromptUsageScope,
	boundaries: Boundary[],
): Promise<{ turn: Turn; at: Boundary } | null> {
	const candidates = boundaries.slice(-1 - MAX_NEW_MESSAGES).reverse();
	if (candidates.length === 0 || redisClient.status !== "ready") {
		return null;
	}
	let timer: NodeJS.Timeout | undefined;
	try {
		const results = await Promise.race([
			redisClient
				.pipeline()
				.mget(candidates.map((boundary) => redisKey(scope, boundary)))
				.exec(),
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), RECALL_TIMEOUT_MS);
			}),
		]);
		const [error, values] = results?.[0] ?? [null, []];
		if (error) {
			throw error;
		}
		for (const [index, value] of (values as (string | null)[]).entries()) {
			const counts = value?.match(/^(\d+):(\d+)$/);
			if (counts) {
				return {
					turn: {
						promptTokens: Number(counts[1]),
						coveredTokens: Number(counts[2]),
					},
					at: candidates[index],
				};
			}
		}
	} catch (error) {
		logger.warn("Failed to read a turn's prompt usage", toError(error));
	} finally {
		clearTimeout(timer);
	}
	return null;
}

/** A tool, message or content block of a request body. */
interface PromptItem {
	content?: unknown;
	/** A tool result of the OpenAI Responses API. */
	output?: unknown;
	tool_calls?: unknown;
	cache_control?: { type?: string; ttl?: string };
	cachePoint?: { type?: string; ttl?: string };
	prompt_cache_breakpoint?: { mode?: string; ttl?: string };
}

const asItem = (value: unknown): PromptItem =>
	typeof value === "object" && value !== null ? value : {};

const asList = (value: unknown): unknown[] =>
	Array.isArray(value) ? value : value === undefined ? [] : [value];

/** The marker that caches the prompt up to the end of this item. */
function markerOf(item: PromptItem): { ttl?: string } | undefined {
	return item.cache_control?.type === "ephemeral"
		? item.cache_control
		: item.cachePoint?.type === "default"
			? item.cachePoint
			: item.prompt_cache_breakpoint?.mode === "explicit"
				? item.prompt_cache_breakpoint
				: undefined;
}

/** The blocks in an item, or its text. */
const blocksOf = (item: PromptItem) => asList(item.content ?? item.output);

/** Markers of an item and of the blocks in it, a tool result's included. */
function markersIn(value: unknown): { ttl?: string }[] {
	const item = asItem(value);
	const own = markerOf(item);
	const nested = blocksOf(item).flatMap(markersIn);
	return own ? [...nested, own] : nested;
}

/** What follows the last marked block. Everything when nothing is marked. */
function afterLastMarker(items: readonly unknown[]): unknown[] {
	const last = items
		.map((item) => markersIn(item).length > 0)
		.lastIndexOf(true);
	const after = items.slice(last + 1);
	const marked = asItem(items[last]);
	return last === -1 || markerOf(marked)
		? after
		: [
				...afterLastMarker(blocksOf(marked)),
				...asList(marked.tool_calls),
				...after,
			];
}

/**
 * What a request asks the provider to write to its cache: the prompt up to the
 * last marked block, without the `unwritten` text after it. Null when it writes
 * nothing.
 */
async function cacheWriteScope(
	scope: PromptUsageScope,
	requestBody: unknown,
	explicitCacheUsed: boolean,
	pause: Pause,
): Promise<{
	unwritten: string[];
	unwrittenImages: boolean;
	oneHour: boolean;
} | null> {
	if (
		scope.mapping?.cacheWriteInputPrice === undefined ||
		!reportsCacheWrites(scope, explicitCacheUsed) ||
		typeof requestBody !== "object" ||
		requestBody === null
	) {
		return null;
	}
	const body = requestBody as Record<string, unknown>;
	const options = body.prompt_cache_options as { mode?: string } | undefined;
	if (
		supportsOpenAIExplicitPromptCache(scope.model) &&
		options?.mode !== "explicit"
	) {
		return { unwritten: [], unwrittenImages: false, oneHour: false };
	}
	// In the order the provider reads them.
	const items = [
		body.tools,
		body.toolConfig,
		body.system,
		body.instructions,
		body.messages ?? body.input,
	].flatMap(asList);
	const markers = items.flatMap(markersIn);
	if (markers.length === 0) {
		return null;
	}
	const unwritten: string[] = [];
	let unwrittenImages = false;
	for (const item of afterLastMarker(items)) {
		const json = JSON.stringify(item, (key, value: unknown) => {
			if (key === "input" && value && typeof value === "object") {
				// Arguments of a tool call are text, encoded data in them too.
				unwritten.push(JSON.stringify(value));
				return "";
			}
			if (typeof value !== "string" || value.length <= MAX_INLINE_CHARS) {
				return value;
			}
			if (!DATA_FIELDS.has(key) || !BASE64.test(value)) {
				// As it is, without the escapes of JSON.
				unwritten.push(value);
			}
			return "";
		});
		unwritten.push(json);
		unwrittenImages ||= IMAGE.test(json);
		await pause();
	}
	return {
		unwritten,
		unwrittenImages,
		oneHour: markers.every(({ ttl }) => ttl === "1h"),
	};
}

/** A request that is too odd to be read in full is still logged and priced. */
async function unlessItFails<T>(step: Promise<T>, otherwise: T): Promise<T> {
	try {
		return await step;
	} catch (error) {
		logger.warn("Failed to read a canceled prompt in full", toError(error));
		return otherwise;
	}
}

/**
 * The prompt usage of a canceled request the provider reported none for, and
 * whether an earlier turn of its conversation was found.
 */
export async function estimateCanceledPromptUsage(
	scope: PromptUsageScope,
	prompt: Prompt,
	requestBody: unknown,
	explicitCacheUsed: boolean,
	/** A repeat has to pay for its search again, so it must not be recognized. */
	searches: boolean,
): Promise<PromptUsage & { fromEarlierTurn: boolean }> {
	const pause = createPause();
	const boundaries = await unlessItFails(promptBoundaries(prompt, pause), []);
	const end = boundaries.at(-1);
	const written = await unlessItFails(
		cacheWriteScope(scope, requestBody, explicitCacheUsed, pause),
		null,
	);
	const withWrites = (
		promptTokens: number,
		cachedTokens: number,
		cacheWriteTokens: number,
	) => ({
		promptTokens,
		cachedTokens,
		cacheWriteTokens,
		cacheWrite1hTokens: written?.oneHour ? cacheWriteTokens : 0,
	});

	const recalled = await recallTurn(scope, boundaries);
	if (!end || !recalled) {
		// Images are part of the prompt unless the model prices them apart.
		const images =
			scope.mapping?.imageInputPrice === undefined
				? estimateChatMessageTokens([...prompt.messages], scope.model) -
					estimateChatMessageTokens([...prompt.messages])
				: 0;
		const [text, unwritten] = await countTokens(
			[promptTexts(prompt.tools, prompt.messages), written?.unwritten ?? []],
			scope.model,
			pause,
		);
		const promptTokens = Math.max(1, text.least + images);
		const mostTokens = text.most + images;
		const minimum = minimumTokens(scope);
		const unwrittenImages = written?.unwrittenImages ? images : 0;
		const writable = written
			? promptTokens - unwritten.least - unwrittenImages
			: 0;
		const mostWritable = written
			? mostTokens - unwritten.most - unwrittenImages
			: 0;
		const usage = withWrites(
			promptTokens,
			0,
			writable >= minimum ? writable : 0,
		);
		if (end && !searches) {
			// A repeat finds the prompt cached and does not pay for it in full.
			store(
				scope,
				end,
				{
					promptTokens,
					coveredTokens: reportsCacheWrites(scope, explicitCacheUsed)
						? mostWritable >= minimum
							? Math.max(0, writable)
							: 0
						: implicitlyCovered(scope, promptTokens, mostTokens),
				},
				written?.oneHour ?? false,
				explicitCacheUsed,
				// Redis may only have been too slow to return a reported turn.
				true,
			);
		}
		return { ...usage, fromEarlierTurn: false };
	}

	const { turn, at } = recalled;
	const next = boundaries.indexOf(at) + 1;
	// Added images are left out: their size is unknown, and a canceled request
	// must not cost more than the completed one.
	const needsRatio = at.textOnly && !hasPublishedTokenizer(scope.model);
	const [counted, unwritten, before] = await countTokens(
		[
			messageTexts(prompt.messages.slice(next)),
			written?.unwritten ?? [],
			needsRatio && next < prompt.messages.length
				? promptTexts(prompt.tools, prompt.messages.slice(0, next))
				: [],
		],
		scope.model,
		pause,
	);
	// Lowered where the provider counted less than this for the earlier turn.
	const ratio =
		before.least >= MIN_RATIO_TOKENS
			? Math.min(1, Math.max(0.25, turn.promptTokens / before.least))
			: 1;
	const added = Math.floor(counted.least * ratio);
	const marked = written
		? Math.max(0, added - Math.ceil(unwritten.least * ratio))
		: 0;
	const mostMarked = written ? counted.most - unwritten.most : 0;
	// The minimum counts from the start of the prompt.
	const writable =
		turn.coveredTokens + marked >= minimumTokens(scope) ? marked : 0;
	const usage = withWrites(
		turn.promptTokens + added,
		turn.coveredTokens,
		// OpenAI adds to its cache in larger steps than marked text.
		supportsOpenAIExplicitPromptCache(scope.model) &&
			writable < MIN_CACHEABLE_TOKENS
			? 0
			: writable,
	);
	if (added > 0) {
		// The provider has read the addition too: a repeat finds it cached.
		store(
			scope,
			end,
			{
				promptTokens: usage.promptTokens,
				coveredTokens: reportsCacheWrites(scope, explicitCacheUsed)
					? marked > 0 && turn.promptTokens + mostMarked >= minimumTokens(scope)
						? // A cache holds everything before its marker.
							turn.promptTokens + marked
						: turn.coveredTokens
					: implicitlyCovered(
							scope,
							usage.promptTokens,
							turn.promptTokens + counted.most,
						),
			},
			written?.oneHour ?? false,
			explicitCacheUsed,
			// The provider may have reported this turn in the meantime.
			true,
		);
	}
	return { ...usage, fromEarlierTurn: true };
}
