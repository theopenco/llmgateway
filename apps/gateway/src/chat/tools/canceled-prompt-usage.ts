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
import { readImageInfo } from "@llmgateway/shared/image-dimensions";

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
	toolsJson,
} from "./prompt-digest.js";

import type { CompletionsRequest } from "@/chat/schemas/completions.js";

// A canceled request usually ends before the provider reports its usage. Its
// prompt is then priced from the conversation's last reported usage: what that
// turn left in the provider's cache is read back, the rest is new input. Whatever
// the provider may still have cached is priced as cached.

const KEY_PREFIX = "prompt_usage:";
const HMAC_DOMAIN = "llmgw:prompt-usage:v1:";
const RECALL_TIMEOUT_MS = 250;
/** How many messages a turn may add before its predecessor is not found. */
const MAX_NEW_MESSAGES = 64;
/** Caches start at this many tokens where the catalogue names no other. */
const MIN_CACHEABLE_TOKENS = 1024;
/** A smaller prompt says too little about the tokenizer to correct with. */
const MIN_RATIO_TOKENS = 1000;
/**
 * Providers that cache on their own usually keep a prompt for half an hour, some
 * for longer. Every completed request adds an entry, so it must not stay longer.
 */
const DEFAULT_TTL_SECONDS = 60 * 60;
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
const DATA_URL = /^data:[^,]{1,300};base64,/;
const BASE64 = /^(?:data:[^,]{1,300},)?[\w+/=-]{200}/;
/** An image block in JSON of Anthropic, OpenAI or Bedrock. */
const IMAGE = /"type":"(?:image|image_url|input_image)"|"image":\{/;

/** Holds the size in the header of an image, after a JPEG's metadata too. */
const IMAGE_HEADER_CHARS = 256 * 1024;
/** Providers scale larger images down to this length or a longer one. */
const MAX_IMAGE_EDGE = 1568;
/** What an image has at most where its size decides. */
const MAX_PATCH_IMAGE_TOKENS = 1500;
/** Of an image that is counted in tiles, at least. */
const TILE_PIXELS_PER_TOKEN = 1900;
/** The least that providers count for an image in low detail. */
const LOW_DETAIL_IMAGE_TOKENS = 70;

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
	tools: readonly object[] | undefined;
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
	/** Canceled with a search nothing reported, so a repeat pays for one again. */
	searched?: boolean;
}

interface Boundary {
	digest: string;
	/** Text up to here, in characters. */
	chars: number;
	/** Whether text is all there is up to here. */
	textOnly: boolean;
}

/** What a prompt can have in the provider's cache. */
interface Boundaries {
	/** One per message: the prompt up to and including it. */
	messages: Boundary[];
	/** The tools and system messages at the start, which conversations share. */
	instructions?: { digest: string; messageCount: number };
}

function leadingInstructions<T extends { role?: string }>(
	messages: readonly T[],
): readonly T[] {
	const end = messages.findIndex(
		({ role }) => role !== "system" && role !== "developer",
	);
	return end === -1 ? messages : messages.slice(0, end);
}

function isTextOnly({ content }: Message): boolean {
	return (
		!Array.isArray(content) ||
		content.every((part) => "text" in part && typeof part.text === "string")
	);
}

async function promptBoundaries(
	{ messages, tools, responseFormat, webSearchTool }: Prompt,
	pause: Pause,
): Promise<Boundaries> {
	const toolText = tools?.length ? toolsJson(tools) : "";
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
	const leading = leadingInstructions(messages).length;
	let instructions = tools?.length ? { digest, messageCount: 0 } : undefined;
	for (const message of messages) {
		digest = await digestMessage(digest, message, pause);
		for (const text of messageTexts([message])) {
			chars += text.length;
		}
		textOnly &&= isTextOnly(message);
		boundaries.push({ digest, chars, textOnly });
		if (boundaries.length === leading) {
			instructions = { digest, messageCount: leading };
		}
	}
	return { messages: boundaries, instructions };
}

function redisKey(
	scope: PromptUsageScope,
	{ digest }: { digest: string },
): string {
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

/** Providers share these between sessions. */
const instructionsKey = (
	scope: PromptUsageScope,
	{ digest }: { digest: string },
) =>
	redisKey(
		{ ...scope, sessionId: undefined },
		{ digest: `instructions:${digest}` },
	);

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

function ttlSeconds(
	scope: PromptUsageScope,
	oneHour: boolean,
	explicitCacheUsed: boolean,
): number {
	return !cachesOnlyMarked(scope, explicitCacheUsed)
		? DEFAULT_TTL_SECONDS
		: oneHour
			? MARKED_1H_TTL_SECONDS
			: MARKED_TTL_SECONDS;
}

/** Never awaited, nor queued for a lost connection: no request depends on it. */
function write(
	addCommands: (pipeline: ReturnType<typeof redisClient.pipeline>) => void,
) {
	if (redisClient.status !== "ready") {
		return;
	}
	const pipeline = redisClient.pipeline();
	addCommands(pipeline);
	pipeline
		.exec()
		.then((results) => {
			const error = results?.find(([failure]) => failure)?.[0];
			if (error) {
				throw error;
			}
		})
		.catch((error: unknown) => {
			logger.warn("Failed to store a turn's prompt usage", toError(error));
		});
}

function store(
	scope: PromptUsageScope,
	{ messages, instructions }: Boundaries,
	turn: Turn,
	ttl: number,
	/** For an estimate, which must not replace what a provider reported. */
	onlyIfNew: boolean,
) {
	const key = redisKey(scope, messages.at(-1)!);
	const counts = `${turn.promptTokens}:${turn.coveredTokens}${turn.searched ? ":1" : ""}`;
	write((pipeline) => {
		if (onlyIfNew) {
			pipeline.set(key, counts, "EX", ttl, "NX");
		} else {
			pipeline.set(key, counts, "EX", ttl);
		}
		if (instructions && turn.coveredTokens > 0) {
			// Only that they were sent; a cancel counts them.
			const shared = instructionsKey(scope, instructions);
			pipeline.set(shared, "0:0", "EX", ttl, "NX");
			pipeline.expire(shared, ttl, "GT");
		}
	});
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
		const boundaries = await promptBoundaries(prompt, createPause());
		const end = boundaries.messages.at(-1)!;
		const promptTokens = searched
			? Math.min(usage.promptTokens, toTokens(end.chars))
			: usage.promptTokens;
		const coveredTokens = reportsCacheWrites(scope, explicitCacheUsed)
			? usage.cachedTokens + cacheWriteTokens
			: implicitlyCovered(scope, promptTokens);
		store(
			scope,
			boundaries,
			{
				promptTokens,
				coveredTokens: Math.min(promptTokens, coveredTokens),
			},
			ttlSeconds(
				scope,
				cacheWrite1hTokens > 0 && cacheWrite1hTokens >= cacheWriteTokens,
				explicitCacheUsed,
			),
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

/** What is known of a prompt the provider may have in its cache. */
type Recalled =
	| { turn: Turn; at: Boundary }
	/** Another conversation had the same instructions. */
	| "instructions"
	| "nothing"
	/** Redis failed or was too slow, so there may have been an earlier turn. */
	| "unknown";

/** The longest earlier turn of this conversation. */
async function recallTurn(
	scope: PromptUsageScope,
	{ messages, instructions }: Boundaries,
): Promise<Recalled> {
	const candidates = messages.slice(-1 - MAX_NEW_MESSAGES).reverse();
	if (candidates.length === 0) {
		return "nothing";
	}
	if (redisClient.status !== "ready") {
		return "unknown";
	}
	const keys = candidates.map((boundary) => redisKey(scope, boundary));
	if (instructions) {
		keys.push(instructionsKey(scope, instructions));
	}
	let timer: NodeJS.Timeout | undefined;
	try {
		const results = await Promise.race([
			redisClient.pipeline().mget(keys).exec(),
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), RECALL_TIMEOUT_MS);
			}),
		]);
		if (!results) {
			return "unknown";
		}
		const [error, values] = results[0];
		if (error) {
			throw error;
		}
		for (const [index, value] of (values as (string | null)[]).entries()) {
			const counts = value?.match(/^(\d+):(\d+)(:1)?$/);
			if (counts && index === candidates.length) {
				return "instructions";
			}
			if (counts) {
				return {
					turn: {
						promptTokens: Number(counts[1]),
						coveredTokens: Number(counts[2]),
						searched: counts[3] !== undefined,
					},
					at: candidates[index],
				};
			}
		}
	} catch (error) {
		logger.warn("Failed to read a turn's prompt usage", toError(error));
		return "unknown";
	} finally {
		clearTimeout(timer);
	}
	return "nothing";
}

/** A tool, message or content block of a request body. */
interface PromptItem {
	role?: string;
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
	/** Whether the tools and system messages are cached on their own too. */
	cachesInstructions: boolean;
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
		return {
			unwritten: [],
			unwrittenImages: false,
			oneHour: false,
			cachesInstructions: true,
		};
	}
	// In the order the provider reads them.
	const messages = asList(body.messages ?? body.input);
	const start = [
		body.tools,
		body.toolConfig,
		body.system,
		body.instructions,
	].flatMap(asList);
	const items = [...start, ...messages];
	const instructions = [...start, ...leadingInstructions(messages.map(asItem))];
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
		cachesInstructions: instructions.flatMap(markersIn).length > 0,
	};
}

/** Pixels of an image sent along, scaled down as providers do. */
function imagePixels(url: string): number | undefined {
	if (!DATA_URL.test(url)) {
		return undefined;
	}
	const start = url.indexOf(",") + 1;
	const header = url.slice(start, start + IMAGE_HEADER_CHARS);
	const info = readImageInfo(Buffer.from(header, "base64"));
	if (!info) {
		return undefined;
	}
	const { width, height } = info;
	const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(width, height));
	return width * height * scale * scale;
}

/**
 * Tokens of the images in messages, at most what the provider counts where
 * their size is known. Remote images are not: those are `unknown`, or the
 * model's usual number.
 */
function imageTokens(
	{ model, mapping }: PromptUsageScope,
	messages: readonly Message[],
	unknown?: number,
): number {
	// Models can price images apart from the prompt.
	if (mapping?.imageInputPrice !== undefined) {
		return 0;
	}
	// These count patches of up to 32 by 32 pixels, others tiles.
	const countsPatches =
		supportsOpenAIExplicitPromptCache(model) || model.startsWith("claude-");
	let tokens = 0;
	for (const { content } of messages) {
		for (const part of Array.isArray(content) ? content : []) {
			if (part.type !== "image_url") {
				continue;
			}
			const { url, detail } = part.image_url;
			const usual = estimateChatMessageTokens([{ content: [part] }], model);
			const pixels = imagePixels(url);
			const counted =
				pixels === undefined
					? (unknown ?? usual)
					: countsPatches
						? Math.min(MAX_PATCH_IMAGE_TOKENS, Math.floor(pixels / 1024))
						: Math.min(usual, Math.floor(pixels / TILE_PIXELS_PER_TOKEN));
			tokens +=
				detail === "low" ? Math.min(LOW_DETAIL_IMAGE_TOKENS, counted) : counted;
		}
	}
	return tokens;
}

/** Tokens of files, audio and video, for which nothing better is known. */
function fileTokens(
	{ model, mapping }: PromptUsageScope,
	messages: readonly Message[],
): number {
	if (mapping?.imageInputPrice !== undefined) {
		return 0;
	}
	const files = messages.map(({ content }) => ({
		content: Array.isArray(content)
			? content.filter(({ type }) => type !== "text" && type !== "image_url")
			: null,
	}));
	return estimateChatMessageTokens(files, model);
}

/** OpenAI adds to its cache in larger steps than marked text. */
const withoutSmallWrites = (scope: PromptUsageScope, tokens: number) =>
	supportsOpenAIExplicitPromptCache(scope.model) &&
	tokens < MIN_CACHEABLE_TOKENS
		? 0
		: tokens;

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
 * whether its conversation has, or may have, an earlier turn.
 */
export async function estimateCanceledPromptUsage(
	scope: PromptUsageScope,
	prompt: Prompt,
	requestBody: unknown,
	explicitCacheUsed: boolean,
	/** Whether a search is charged that no provider reported. */
	searches: boolean,
): Promise<PromptUsage & { fromEarlierTurn: boolean }> {
	const pause = createPause();
	const boundaries = await unlessItFails(promptBoundaries(prompt, pause), {
		messages: [],
	});
	const { instructions } = boundaries;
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
		// Free cached input must not make the request free. Providers never read
		// the very end of a prompt from their cache either.
		cachedTokens:
			Number(scope.mapping?.cachedInputPrice) === 0
				? Math.min(cachedTokens, promptTokens - 1)
				: cachedTokens,
		cacheWriteTokens,
		cacheWrite1hTokens: written?.oneHour ? cacheWriteTokens : 0,
	});

	const ttl = ttlSeconds(scope, written?.oneHour ?? false, explicitCacheUsed);

	const recalled = await recallTurn(scope, boundaries);
	if (typeof recalled === "string") {
		const images =
			imageTokens(scope, prompt.messages) + fileTokens(scope, prompt.messages);
		const isShared =
			recalled === "instructions" && (!written || written.cachesInstructions);
		const [text, unwritten, shared] = await countTokens(
			[
				promptTexts(prompt.tools, prompt.messages),
				written?.unwritten ?? [],
				isShared
					? promptTexts(
							prompt.tools,
							prompt.messages.slice(0, instructions?.messageCount),
						)
					: [],
			],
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
		// What the provider may hold once it has read the prompt.
		const coveredTokens = reportsCacheWrites(scope, explicitCacheUsed)
			? mostWritable >= minimum
				? Math.max(0, writable)
				: 0
			: implicitlyCovered(scope, promptTokens, mostTokens);
		const cachedTokens =
			recalled === "unknown"
				? coveredTokens
				: shared.most >= minimum
					? Math.min(coveredTokens, shared.least)
					: 0;
		const added = writable >= minimum ? writable - cachedTokens : 0;
		const usage = withWrites(
			promptTokens,
			cachedTokens,
			cachedTokens > 0 ? withoutSmallWrites(scope, added) : added,
		);
		if (boundaries.messages.length > 0) {
			// A repeat finds the prompt cached and does not pay for it in full.
			store(
				scope,
				boundaries,
				{ promptTokens, coveredTokens, searched: searches },
				ttl,
				// Redis may only have been too slow to return a reported turn.
				true,
			);
		}
		return { ...usage, fromEarlierTurn: recalled === "unknown" };
	}

	const { turn, at } = recalled;
	const next = boundaries.messages.indexOf(at) + 1;
	const addedMessages = prompt.messages.slice(next);
	// A canceled request must not cost more than the completed one, so that
	// images of unknown size count as small ones. Files are left out.
	const images = imageTokens(scope, addedMessages, LOW_DETAIL_IMAGE_TOKENS);
	const needsRatio = at.textOnly && !hasPublishedTokenizer(scope.model);
	const [counted, unwritten, before] = await countTokens(
		[
			messageTexts(addedMessages),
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
	const addedText = Math.floor(counted.least * ratio);
	const added = addedText + images;
	const markedImages = written?.unwrittenImages ? 0 : images;
	const marked = written
		? Math.max(0, addedText - Math.ceil(unwritten.least * ratio)) + markedImages
		: 0;
	const mostMarked = written ? counted.most - unwritten.most + markedImages : 0;
	// The minimum counts from the start of the prompt.
	const writable =
		turn.coveredTokens + marked >= minimumTokens(scope) ? marked : 0;
	const usage = withWrites(
		turn.promptTokens + added,
		turn.coveredTokens,
		withoutSmallWrites(scope, writable),
	);
	// The provider keeps what it reads for longer.
	write((pipeline) => {
		pipeline.expire(redisKey(scope, at), ttl, "GT");
		if (instructions) {
			pipeline.expire(instructionsKey(scope, instructions), ttl, "GT");
		}
	});
	if (added > 0) {
		// The provider has read the addition too: a repeat finds it cached.
		store(
			scope,
			boundaries,
			{
				promptTokens: usage.promptTokens,
				searched: turn.searched,
				coveredTokens: reportsCacheWrites(scope, explicitCacheUsed)
					? marked > 0 && turn.promptTokens + mostMarked >= minimumTokens(scope)
						? // A cache holds everything before its marker.
							turn.promptTokens + marked
						: turn.coveredTokens
					: implicitlyCovered(
							scope,
							usage.promptTokens,
							turn.promptTokens + counted.most + images,
						),
			},
			ttl,
			// The provider may have reported this turn in the meantime.
			true,
		);
	}
	return { ...usage, fromEarlierTurn: !turn.searched };
}
