import { createHash } from "node:crypto";

import { jsonOutline } from "./json-outline.js";

import type { CompletionsRequest } from "@/chat/schemas/completions.js";

type Message = CompletionsRequest["messages"][number];

/** Hashing shares the event loop with every live request: at most this long. */
const MAX_BLOCK_MS = 1;
const SLICE_CHARS = 64 * 1024;
const MAX_JSON_CHARS = 8 * 1024;
/** How much of an image or file is read. A smaller one is read completely. */
const SAMPLE_CHARS = 256 * 1024;
/** Read completely: a PNG ends with the checksum of its pixels. */
const END_CHARS = 4 * 1024;
/** Longer strings are hashed as they are instead of being serialized. */
export const MAX_INLINE_CHARS = 256;
const DATA_URL = /^data:[\w.+-]+\/[\w.+-]+(?:;[^;,]{1,100}){0,5};base64,/;
const MARKER_FIELDS = new Set([
	"cache_control",
	"tool_result_cache_control",
	"prompt_cache_breakpoint",
]);

const withoutMarkers = (key: string, value: unknown) =>
	MARKER_FIELDS.has(key) ? undefined : value;

/**
 * Tools as JSON without their cache markers, which only a tool itself has: in
 * its schema the name is a parameter's. A replacer would be called for every
 * value of the schema, which takes many times as long.
 */
export const toolsJson = (tools: readonly object[]) =>
	JSON.stringify(tools.map((tool) => ({ ...tool, cache_control: undefined })));

/** Hands the event loop back once the caller has held it for long enough. */
export type Pause = () => Promise<void>;

export function createPause(): Pause {
	let since = performance.now();
	return async () => {
		if (performance.now() - since >= MAX_BLOCK_MS) {
			await new Promise((resolve) => setImmediate(resolve));
			since = performance.now();
		}
	};
}

/**
 * Characters spread evenly over an image or file, and its end. Closely enough
 * that a small change shows: a JPEG can stay the same everywhere else.
 */
function* sample(data: string): Generator<string | Buffer> {
	const step = data.length / SAMPLE_CHARS;
	for (let start = 0; start < SAMPLE_CHARS; start += SLICE_CHARS) {
		const chars = Buffer.allocUnsafe(SLICE_CHARS);
		for (let index = 0; index < SLICE_CHARS; index++) {
			chars[index] = data.charCodeAt(Math.floor((start + index) * step));
		}
		yield chars;
	}
	yield data.slice(-END_CHARS);
}

function* slices(text: string): Generator<string> {
	for (let start = 0; start < text.length; start += SLICE_CHARS) {
		yield text.slice(start, start + SLICE_CHARS);
	}
}

interface LongText {
	value: string;
	isData: boolean;
}

/**
 * A message as short JSON in pieces, which holds the length of every longer
 * string, and those strings. Cache markers are left out, they move on to later
 * messages. Neighboring texts count as one: they may have been sent apart only
 * to mark the last.
 */
function* outline(
	{ content, ...message }: Message,
	strings: LongText[],
): Generator<string> {
	let json = "[[";
	function* write(value: object, isPart: boolean) {
		const onLong = (text: string) =>
			strings.push({ value: text, isData: isPart || DATA_URL.test(text) });
		for (const piece of jsonOutline(
			value,
			withoutMarkers,
			MAX_INLINE_CHARS,
			onLong,
		)) {
			// A string in the JSON around it. A piece never ends within a character.
			json += JSON.stringify(piece).slice(1, -1);
			if (json.length > MAX_JSON_CHARS) {
				yield json;
				json = "";
			}
		}
	}
	let texts: string[] = [];
	const endText = () => {
		const isData = DATA_URL.test(texts[0] ?? "");
		for (const value of isData ? [texts.join("")] : texts) {
			strings.push({ value, isData });
		}
		json += texts.reduce((sum, text) => sum + text.length, 0);
		texts = [];
	};
	for (const part of Array.isArray(content) ? content : [content ?? ""]) {
		if (typeof part === "string") {
			texts.push(part);
		} else if (part.type === "text") {
			texts.push(part.text);
		} else {
			endText();
			json += ',"';
			yield* write(part, true);
			json += '",';
		}
	}
	endText();
	json += '],"';
	yield* write(message, false);
	yield `${json}"]`;
}

/** The digest of a prompt that goes on with `message` after `previous`. */
export async function digestMessage(
	previous: string,
	message: Message,
	pause: Pause,
): Promise<string> {
	const hash = createHash("sha256").update(previous);
	const strings: LongText[] = [];
	for (const piece of outline(message, strings)) {
		hash.update(piece);
		await pause();
	}
	for (const { value, isData } of strings) {
		const sampled = isData && value.length > SAMPLE_CHARS;
		for (const chunk of sampled ? sample(value) : slices(value)) {
			if (typeof chunk === "string") {
				// UTF-16, so that it does not matter where a text is cut.
				hash.update(chunk, "utf16le");
			} else {
				hash.update(chunk);
			}
			await pause();
		}
	}
	await pause();
	return hash.digest("hex");
}
