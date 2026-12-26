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
/** What the pieces say about the rest may be too high by this much, */
const SAMPLE_MARGIN = 0.1;
/** or by this many standard deviations where the pieces differ a lot, */
const SAMPLE_DEVIATIONS = 4;
/** but not without limit: a prompt could be made cheap that way. */
const MAX_SAMPLE_MARGIN = 0.5;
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
				// It may not have had the time to answer yet.
				setTimeout(stopStuckWorker, STUCK_MS).unref();
			}, remaining);
		});
	} finally {
		clearTimeout(timer);
	}
}

type Pieces = Omit<CountRequest, "id" | "tokenizer">;

/** The index itself, or the next where it would cut a surrogate pair. */
const wholeIndex = (text: string, index: number) =>
	/^[\ud800-\udbff][\udc00-\udfff]/.test(text.slice(index - 1, index + 1))
		? index + 1
		: index;

/** Copying one string to the worker is faster than copying many. */
function collectPieces() {
	let sent = "";
	const ends: number[] = [];
	const cuts: number[] = [];
	return {
		add(text: string, cut: number) {
			sent += text;
			ends.push(sent.length);
			cuts.push(cut);
		},
		pieceCount: () => ends.length,
		finish: (samples: number[]): Pieces => ({
			text: sent,
			ends: Uint32Array.from(ends),
			cuts: Uint8Array.from(cuts),
			samples: Uint32Array.from(samples),
		}),
	};
}

async function cutTexts(
	texts: readonly string[],
	pause: Pause,
): Promise<Pieces> {
	const pieces = collectPieces();
	for (const text of texts) {
		for (let start = 0; start < text.length;) {
			let end = Math.min(text.length, start + PIECE_CHARS);
			let cut = 0;
			if (end < text.length) {
				// A new token starts at the space after a word.
				const words = /^[^]*\S(?= )/.exec(text.slice(start, end + 1));
				end = words ? start + words[0].length : wholeIndex(text, end);
				// A token cut in two is up to two more than it was.
				cut = words ? 0 : 2;
			}
			pieces.add(text.slice(start, end), cut);
			start = end;
			await pause();
		}
	}
	return pieces.finish([]);
}

/** Evenly spread, but in no rhythm that a text could have too. */
const spread = (index: number) => (index * 0.618034) % 1;

/**
 * Samples of one length, spread over all texts as if they were one: where a
 * short text ends, a sample goes on in the next, or long ones would count more.
 */
async function sampleTexts(
	texts: readonly string[],
	chars: number,
	pause: Pause,
): Promise<Pieces> {
	const pieces = collectPieces();
	const samples: number[] = [];
	const gap = (chars - MAX_COUNTED_CHARS) * (PIECE_CHARS / MAX_COUNTED_CHARS);
	const nextGap = () => gap * 2 * spread(samples.length + 1);
	let sampleStart = Math.floor(nextGap() / 2);
	let textStart = 0;
	for (const text of texts) {
		const textEnd = textStart + text.length;
		while (sampleStart < textEnd) {
			const sampleEnd = sampleStart + PIECE_CHARS;
			const start = wholeIndex(text, Math.max(0, sampleStart - textStart));
			const end = wholeIndex(
				text,
				Math.min(text.length, sampleEnd - textStart),
			);
			// Both ends can be inside a token.
			pieces.add(
				text.slice(start, end),
				(start > 0 ? 1 : 0) + (end < text.length ? 2 : 0),
			);
			if (sampleEnd > textEnd) {
				break;
			}
			samples.push(pieces.pieceCount());
			sampleStart = sampleEnd + Math.floor(nextGap());
			await pause();
		}
		textStart = textEnd;
		await pause();
	}
	return pieces.finish(samples);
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
	tokenizer: CountRequest["tokenizer"],
	pause: Pause,
	deadline: number,
): Promise<TokenCount> {
	const isSampled = chars > MAX_COUNTED_CHARS;
	const pieces = isSampled
		? await sampleTexts(texts, chars, pause)
		: await cutTexts(texts, pause);
	const { least, all, deviation } = await countPieces(
		{ ...pieces, tokenizer },
		deadline,
	);
	const perCounted = chars / pieces.text.length;
	const margin = Math.min(
		least * MAX_SAMPLE_MARGIN,
		Math.max(least * SAMPLE_MARGIN, deviation * SAMPLE_DEVIATIONS),
	);
	const mostRatio = tokenizer === "o200k" ? MOST_RATIO : MOST_RATIO_OTHERS;
	return {
		// Adding fractions can end just below a whole number.
		least: isSampled
			? Math.floor((least - margin) * perCounted)
			: Math.floor(least + 1e-6),
		most: Math.ceil(all * perCounted * mostRatio),
	};
}

/**
 * Counts each group of texts. When one count fails, all are estimated from
 * their length: their differences are priced. The same goes for texts that can
 * not all be read, or the request would be neither logged nor charged.
 */
export async function countTokens(
	groups: readonly Iterable<string>[],
	modelId: string,
	pause: Pause,
): Promise<TokenCount[]> {
	const deadline = performance.now() + COUNT_TIMEOUT_MS;
	const collected = groups.map((texts) => ({
		source: texts,
		texts: [] as string[],
		chars: 0,
	}));
	const tokenizer = tokenizerOf(modelId);
	const counts: TokenCount[] = [];
	try {
		for (const group of collected) {
			for (const text of group.source) {
				if (text) {
					group.texts.push(text);
					group.chars += text.length;
				}
				await pause();
			}
		}
		for (const { texts, chars } of collected) {
			counts.push(
				chars > 0
					? await countTexts(texts, chars, tokenizer, pause, deadline)
					: { least: 0, most: 0 },
			);
		}
		return counts;
	} catch (error) {
		logger.warn("Failed to count a prompt's tokens", toError(error));
		return collected.map(({ chars }) => ({
			least: Math.floor(chars / FALLBACK_CHARS_PER_TOKEN),
			most: chars,
		}));
	}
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

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null;

/** A part of a tool, and how far it is read. */
function toolPart(value: object, key?: string) {
	const isList = Array.isArray(value);
	return {
		value: value as Record<string, unknown>,
		// Collecting the values too would take three times as long, in one go.
		keys: isList ? null : Object.keys(value),
		length: isList ? value.length : 0,
		next: 0,
		// Its keys are the names of parameters.
		isSchemaMap: key === "properties" && !isList,
		isEnum: key === "enum" && isList,
	};
}

/**
 * Names, descriptions and allowed values of tools. Each provider writes a
 * schema in its own way, with less around these than JSON has. Yields an empty
 * text for every value, so that the caller can pause where there are no texts.
 */
export function* toolTexts(tools: unknown): Generator<string> {
	// A schema can be nested deeper than functions can call each other.
	const open = isObject(tools) ? [toolPart(tools)] : [];
	for (let part = open.at(-1); part; part = open.at(-1)) {
		const { keys, isSchemaMap, isEnum } = part;
		if (part.next >= (keys?.length ?? part.length)) {
			open.pop();
			continue;
		}
		const key = keys?.[part.next];
		const value = part.value[key ?? part.next];
		part.next++;
		if (isEnum) {
			yield isObject(value) ? JSON.stringify(value) : String(value);
			continue;
		}
		yield isSchemaMap && key ? key : "";
		if (isObject(value)) {
			open.push(toolPart(value, isSchemaMap ? undefined : key));
		} else if (
			!isSchemaMap &&
			typeof value === "string" &&
			(key === "name" || key === "description")
		) {
			yield value;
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
