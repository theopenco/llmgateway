import { Worker } from "node:worker_threads";

import { logger, toError } from "@llmgateway/logger";
import { models } from "@llmgateway/models";

import type { CountReply, CountRequest } from "./count-prompt-tokens.worker.js";
import type { Pause } from "./prompt-digest.js";
import type { CompletionsRequest } from "@/chat/schemas/completions.js";

type Message = CompletionsRequest["messages"][number];

/** Small enough for a text without spaces, which takes the longest. */
const PIECE_CHARS = 512;
/** A longer prompt is counted in pieces spread evenly over it. */
const MAX_COUNTED_CHARS = 256 * 1024;
/** What the pieces say about the rest may be too high by this much. */
const SAMPLE_RATIO = 0.9;
/** For all counts of a canceled request together. */
const COUNT_TIMEOUT_MS = 10_000;
/** The longest count takes three seconds, most take milliseconds. */
const STUCK_MS = 5_000;
/** No request waits behind more. */
const MAX_PENDING = 8;
/** English has five, other languages have fewer. */
const FALLBACK_CHARS_PER_TOKEN = 6;
/** Of this tokenizer's count, for what the provider adds around text. */
const MOST_RATIO = 1.5;
/** For other tokenizers too. */
const MOST_RATIO_OTHERS = 2;

/** Models OpenAI has published its tokenizer `o200k` for. */
const PUBLISHED = /^(?:gpt-(?:4o|4\.1|5|oss)|o[134])(?!\d)/;
/** Families whose last public tokenizer needs more tokens in most languages. */
const DENSE_FAMILIES = new Set(["anthropic"]);

/** Whether the count is the provider's own, up to what it adds around text. */
export function hasPublishedTokenizer(modelId: string): boolean {
	return PUBLISHED.test(modelId);
}

function tokenizerOf(modelId: string): CountRequest["tokenizer"] {
	if (hasPublishedTokenizer(modelId)) {
		return "o200k";
	}
	const family = models.find(({ id }) => id === modelId)?.family;
	return family && DENSE_FAMILIES.has(family) ? "dense" : "other";
}

interface Pending {
	resolve: (reply: CountReply) => void;
	reject: (error: Error) => void;
}
let worker: Worker | undefined;
let lastId = 0;
/** What the worker has not answered, also when nobody waits for it anymore. */
const pending = new Map<number, Pending>();
/** When the worker last answered, or was asked while it had nothing to do. */
let activeAt = 0;

/** The next count starts another one. */
function stopWorker(stopped: Worker, error: Error) {
	if (worker === stopped) {
		worker = undefined;
		for (const { reject } of pending.values()) {
			reject(error);
		}
		pending.clear();
		void stopped.terminate();
	}
}

function stopStuckWorker() {
	if (worker && pending.size && performance.now() - activeAt >= STUCK_MS) {
		stopWorker(worker, new Error("Counting tokens got stuck"));
	}
}

/** Counting takes too long for the thread that serves requests. */
function startWorker(): Worker {
	// Tests run the source, the gateway its build.
	const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
	const started = new Worker(
		new URL(`./count-prompt-tokens.worker.${extension}`, import.meta.url),
	);
	started.on("message", (reply: CountReply) => {
		if (worker !== started) {
			return;
		}
		activeAt = performance.now();
		pending.get(reply.id)?.resolve(reply);
		pending.delete(reply.id);
		if (pending.size === 0) {
			// It must not keep the process alive.
			started.unref();
		}
	});
	started.on("error", (error) => stopWorker(started, toError(error)));
	started.on("exit", (code) =>
		stopWorker(started, new Error(`Worker exited with ${code}`)),
	);
	return started;
}

async function countPieces(
	pieces: Omit<CountRequest, "id">,
	deadline: number,
): Promise<CountReply> {
	const remaining = deadline - performance.now();
	if (remaining <= 0) {
		throw new Error("Counting tokens timed out");
	}
	if (pending.size >= MAX_PENDING) {
		stopStuckWorker();
		throw new Error("Too many prompts to count");
	}
	let timer: NodeJS.Timeout | undefined;
	try {
		return await new Promise<CountReply>((resolve, reject) => {
			worker ??= startWorker();
			if (pending.size === 0) {
				activeAt = performance.now();
			}
			const id = ++lastId;
			worker.postMessage({ id, ...pieces } satisfies CountRequest);
			worker.ref();
			pending.set(id, { resolve, reject });
			timer = setTimeout(() => {
				reject(new Error("Counting tokens timed out"));
				stopStuckWorker();
			}, remaining);
		});
	} finally {
		clearTimeout(timer);
	}
}

/** Where to end a piece so that it does not split a token, if possible. */
function pieceEnd(text: string, start: number) {
	const end = start + PIECE_CHARS;
	if (end >= text.length) {
		return { end: text.length, splits: false };
	}
	// A new token starts at the space after a word.
	const words = /^[^]*\S(?= )/.exec(text.slice(start, end + 1));
	if (words) {
		return { end: start + words[0].length, splits: false };
	}
	const isPair = /[\ud800-\udbff]/.test(text[end - 1]);
	return { end: isPair ? end - 1 : end, splits: true };
}

/** Tokens a model reads texts as, as far as that is known. */
export interface TokenCount {
	/** To price them: a canceled request must not cost more than completed. */
	least: number;
	/** To tell whether they can reach a provider's cache minimum. */
	most: number;
}

async function countTexts(
	texts: readonly string[],
	chars: number,
	modelId: string,
	pause: Pause,
	deadline: number,
): Promise<TokenCount> {
	const isSampled = chars > MAX_COUNTED_CHARS;
	const pieceCount = MAX_COUNTED_CHARS / PIECE_CHARS;
	const gap = isSampled ? (chars - MAX_COUNTED_CHARS) / pieceCount : 0;
	// Copying one string to the worker is faster than copying many.
	let sent = "";
	const ends: number[] = [];
	const cuts: number[] = [];
	// Skipped characters carry over, so that many short texts are sampled too.
	let skip = 0;
	for (const text of texts) {
		let start = skip;
		while (start < text.length) {
			const from = Math.floor(start);
			const { end, splits } = pieceEnd(text, from);
			sent += text.slice(from, end);
			// What a sampled piece starts with can be the rest of a word.
			const startsInWord =
				isSampled && from > 0 && /^\S\S/.test(text.slice(from - 1, from + 1));
			// A token cut in two is up to two more than it was.
			cuts.push((splits ? 2 : 0) + (startsInWord ? 1 : 0));
			ends.push(sent.length);
			start = end + gap;
			await pause();
		}
		skip = start - text.length;
	}
	const tokenizer = tokenizerOf(modelId);
	const { least, all } = await countPieces(
		{
			text: sent,
			ends: Uint32Array.from(ends),
			cuts: Uint8Array.from(cuts),
			tokenizer,
		},
		deadline,
	);
	const perCounted = chars / sent.length;
	const mostRatio = tokenizer === "o200k" ? MOST_RATIO : MOST_RATIO_OTHERS;
	const leastOfAll = isSampled ? least * perCounted * SAMPLE_RATIO : least;
	return {
		// Adding fractions can end just below a whole number.
		least: Math.floor(leastOfAll + 1e-6),
		most: Math.ceil(all * perCounted * mostRatio),
	};
}

export type TokenCounter = (texts: Iterable<string>) => Promise<TokenCount>;

/**
 * Use one counter per request: when a count fails, the later ones are estimated
 * the same way, since their differences are priced.
 */
export function createTokenCounter(
	modelId: string,
	pause: Pause,
): TokenCounter {
	const deadline = performance.now() + COUNT_TIMEOUT_MS;
	let failed = false;
	return async (texts) => {
		const counted: string[] = [];
		let chars = 0;
		for (const text of texts) {
			if (text) {
				counted.push(text);
				chars += text.length;
			}
			await pause();
		}
		if (chars > 0 && !failed) {
			try {
				return await countTexts(counted, chars, modelId, pause, deadline);
			} catch (error) {
				failed = true;
				logger.warn("Failed to count a prompt's tokens", toError(error));
			}
		}
		return {
			least: Math.floor(chars / FALLBACK_CHARS_PER_TOKEN),
			most: chars,
		};
	};
}

/** Text the provider reads from messages, tool call arguments included. */
export function* messageTexts(messages: readonly Message[]): Generator<string> {
	for (const { content, tool_calls: calls } of messages) {
		for (const part of Array.isArray(content) ? content : [content]) {
			if (typeof part === "string") {
				yield part;
			} else if (part && "text" in part) {
				yield part.text;
			}
		}
		for (const { function: call } of calls ?? []) {
			yield call.name;
			yield call.arguments;
		}
	}
}

/**
 * Names, descriptions and allowed values of tools. Each provider writes a
 * schema in its own way, with less around these than JSON has.
 */
export function* toolTexts(
	tools: unknown,
	isSchemaMap = false,
): Generator<string> {
	if (Array.isArray(tools)) {
		for (const item of tools) {
			yield* toolTexts(item);
		}
	} else if (tools && typeof tools === "object") {
		for (const [key, value] of Object.entries(tools)) {
			if (isSchemaMap) {
				yield key;
				yield* toolTexts(value);
			} else if (key === "enum" && Array.isArray(value)) {
				for (const allowed of value) {
					yield String(allowed);
				}
			} else if (typeof value !== "string") {
				yield* toolTexts(value, key === "properties");
			} else if (key === "name" || key === "description") {
				yield value;
			}
		}
	}
}

/** What the provider reads from tools and messages. */
export function* promptTexts(
	tools: unknown,
	messages: readonly Message[],
): Generator<string> {
	yield* toolTexts(tools);
	yield* messageTexts(messages);
}
