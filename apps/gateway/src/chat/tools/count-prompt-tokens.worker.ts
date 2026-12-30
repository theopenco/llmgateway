import { parentPort } from "node:worker_threads";

import o200k from "tiktoken/encoders/o200k_base.json" with { type: "json" };
import { Tiktoken } from "tiktoken/lite";

/** Consecutive or sampled pieces of a prompt, and how to count them. */
export interface CountRequest {
	id: number;
	/** The pieces, one after the other. */
	text: string;
	/** Where each piece ends. */
	ends: Uint32Array;
	/** Tokens each piece has too many, because it starts or ends in a word. */
	cuts: Uint8Array;
	/** How many pieces there are at the end of each sample, if sampled. */
	samples: Uint32Array;
	/** `dense`: more tokens for all but plain text, not fewer. */
	tokenizer: "o200k" | "dense" | "other";
}

export interface CountReply {
	id: number;
	/** What the model reads the pieces as at least. */
	least: number;
	/** What this tokenizer counts. */
	all: number;
	/** The standard deviation of `least`, were the samples picked by chance. */
	deviation: number;
}

const encoder = new Tiktoken(
	o200k.bpe_ranks,
	o200k.special_tokens,
	o200k.pat_str,
);

// Other tokenizers are not public, or count less than this one: the lowest of
// the public ones is taken, for text in ASCII, with accents or in other
// alphabets, and in Asian scripts or emoji.
const PLAIN_RATIO = 0.85;
const ACCENTED_RATIO = 0.75;
const ASIAN_RATIO = 0.6;
const ACCENTED = /[\u00c0-\u08ff\u1e00-\u1fff]/;
const ASIAN = / ?[\u0900-\u1dff\u2c00-\uffff]+/g;
/** Some tokenizers have one token for a long run of a character. */
const RUN = /([^])\1{15,}/g;

const count = (text: string) => encoder.encode_ordinary(text).length;

/** What a model with another tokenizer reads a piece as at least. */
function leastTokens(piece: string, counted: number, isDense: boolean) {
	// Some tokenizers do this first, so that an accent is not a token.
	const text = piece.replace(RUN, "$1").normalize("NFC");
	const all = text === piece ? counted : count(text);
	if (isDense) {
		return all * PLAIN_RATIO;
	}
	const asian = count((text.match(ASIAN) ?? []).join(""));
	const asianLeast = asian * ASIAN_RATIO;
	const ratio = ACCENTED.test(text) ? ACCENTED_RATIO : PLAIN_RATIO;
	const others = Math.max(0, all - asian) * ratio;
	return others + asianLeast;
}

function countPieces({ text, ends, cuts, samples, tokenizer }: CountRequest) {
	let least = 0;
	let all = 0;
	let start = 0;
	const leasts: number[] = [];
	for (const [index, end] of ends.entries()) {
		const piece = text.slice(start, end);
		const counted = count(piece);
		const pieceLeast =
			tokenizer === "o200k"
				? counted
				: leastTokens(piece, counted, tokenizer === "dense");
		all += counted;
		leasts.push(Math.max(0, pieceLeast - cuts[index]));
		least += leasts[index];
		start = end;
	}
	const perChar = least / text.length;
	let squares = 0;
	let piece = 0;
	start = 0;
	for (const sample of samples) {
		let difference = 0;
		for (; piece < sample; piece++) {
			const expected = (ends[piece] - start) * perChar;
			difference += leasts[piece] - expected;
			start = ends[piece];
		}
		squares += difference ** 2;
	}
	return { least, all, deviation: Math.sqrt(squares) };
}

parentPort?.on("message", (request: CountRequest) => {
	let reply: CountReply;
	try {
		reply = { id: request.id, ...countPieces(request) };
	} catch (error) {
		// Its message is logged, and could quote the prompt.
		const name = error instanceof Error ? error.name : typeof error;
		throw new Error(`Counting failed with ${name}`);
	}
	parentPort?.postMessage(reply);
});
