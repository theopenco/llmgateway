/**
 * What `count-prompt-tokens.ts` counts with, for `tokens.blood`: the tokens of `o200k_base`, the kinds of characters
 * its pattern tells apart, and what JavaScript's `normalize("NFC")` puts together. Both sides have a Unicode version of
 * their own, so the kinds are asked of tiktoken itself and the rest of this Node.js.
 */
import { createRequire } from "node:module";

const GATEWAY = new URL("../../../gateway/", import.meta.url);
const load = createRequire(new URL("package.json", GATEWAY));

const { Tiktoken } = load("tiktoken/lite");
const o200k = load("tiktoken/encoders/o200k_base.json");
const { hasPublishedTokenizer } = await import(
	new URL("dist/chat/tools/count-prompt-tokens.js", GATEWAY).href
);

/** The pattern `split` in `tokens.blood` does the work of. */
const PATTERN =
	"[^\\r\\n\\p{L}\\p{N}]?[\\p{Lu}\\p{Lt}\\p{Lm}\\p{Lo}\\p{M}]*[\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}]+(?i:'s|'t|'re|'ve|'m|'ll|'d)?|[^\\r\\n\\p{L}\\p{N}]?[\\p{Lu}\\p{Lt}\\p{Lm}\\p{Lo}\\p{M}]+[\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}]*(?i:'s|'t|'re|'ve|'m|'ll|'d)?|\\p{N}{1,3}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n/]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+";

/** `PUBLISHED`, of which TypeScript only exports what it says. None of them goes on with a digit. */
const PUBLISHED = [
	...["gpt-4o", "gpt-4.1", "gpt-5", "gpt-oss"],
	...["o1", "o3", "o4"],
];
/** `DENSE_FAMILIES`, which TypeScript does not export. */
const DENSE = new Set(["anthropic"]);

/** Which tokenizer the models have. */
export function describeTokenizers(models) {
	const isPublished = (name) =>
		PUBLISHED.some(
			(start) =>
				name.startsWith(start) && !/^\d/.test(name.slice(start.length)),
		);
	const names = [
		...models.map(({ id }) => id),
		...PUBLISHED.flatMap((start) => [
			...[start, `${start}-x`, `${start}1`, `x${start}`],
			start.slice(0, -1),
		]),
	];
	const wrong = names.find(
		(name) => isPublished(name) !== hasPublishedTokenizer(name),
	);
	if (wrong !== undefined) {
		throw new Error(`PUBLISHED in tokens.mjs is wrong about ${wrong}`);
	}
	return {
		published: PUBLISHED,
		dense: models.filter(({ family }) => DENSE.has(family)).map(({ id }) => id),
	};
}

const LAST = 0x10ffff;
const isHalf = (code) => code >= 0xd800 && code <= 0xdfff;
const isHangul = (code) => code >= 0xac00 && code <= 0xd7a3;
const textOf = (...codes) => String.fromCodePoint(...codes);
const codesOf = (text) => Array.from(text, (char) => char.codePointAt(0));

/** Tokens in the order of their ranks: one line per run of ranks, `! <first rank> <token> <token> …`. */
function readTokens() {
	const tokens = [];
	for (const line of o200k.bpe_ranks.split("\n").filter(Boolean)) {
		const [, first, ...encoded] = line.split(" ");
		for (const [index, token] of encoded.entries()) {
			tokens[Number(first) + index] = Buffer.from(token, "base64");
		}
	}
	if (tokens.some((token) => !token?.length || token.length > 255)) {
		throw new Error("o200k_base has a gap, or a token of more than 255 bytes");
	}
	return tokens;
}

/** The bits `tokens.blood` has for kinds of characters. */
const KINDS = [
	["\\p{Lu}\\p{Lt}\\p{Lm}\\p{Lo}\\p{M}", 1],
	["\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}", 2],
	["\\p{L}", 4],
	["\\p{N}", 8],
	["\\s", 16],
	["\\r\\n", 32],
	["^\\s\\p{L}\\p{N}", 64],
];
/** Characters that are not alone in NFC, or not what they are now. */
const RESTLESS = 128;

/** Every character's kinds, from what tiktoken finds when a class is its whole pattern. */
function readKinds() {
	const kinds = new Uint8Array(LAST + 1);
	const bytes = Array.from({ length: 256 }, (_, byte) =>
		Buffer.from([byte]).toString("base64"),
	);
	let all = "";
	for (let code = 0; code <= LAST; code++) {
		all += isHalf(code) ? "" : textOf(code);
	}
	for (const [set, bit] of KINDS) {
		const encoder = new Tiktoken(`! 0 ${bytes.join(" ")}`, {}, `[${set}]`);
		const found = new TextDecoder().decode(
			encoder.decode(encoder.encode_ordinary(all)),
		);
		encoder.free();
		for (const char of found) {
			kinds[char.codePointAt(0)] |= bit;
		}
	}
	return kinds;
}

/** The order marks have after a letter, 0 for what is no mark. Only which comes first matters, not the numbers Unicode has. */
function readMarks() {
	const isSwapped = (one, other) =>
		textOf(one, other).normalize("NFD") === textOf(other, one);
	/** The first class there is and the last. */
	const [OVERLAY, IOTA] = [0x334, 0x345];
	const marks = [];
	for (let code = 0x300; code <= LAST; code++) {
		const isMark =
			!isHalf(code) &&
			textOf(code).normalize("NFD") === textOf(code) &&
			(code === IOTA || isSwapped(IOTA, code) || isSwapped(code, OVERLAY));
		if (isMark) {
			marks.push(code);
		}
	}
	const classes = [];
	for (const mark of marks) {
		let at = 0;
		while (at < classes.length && isSwapped(mark, classes[at][0])) {
			at++;
		}
		if (at < classes.length && !isSwapped(classes[at][0], mark)) {
			classes[at].push(mark);
		} else {
			classes.splice(at, 0, [mark]);
		}
	}
	return classes
		.flatMap((members, index) => members.map((mark) => [mark, index + 1]))
		.sort(([a], [b]) => a - b);
}

/** What each character is taken apart into, and which two make one. Hangul follows a rule and is left out. */
function readForms() {
	const apart = [];
	const together = [];
	for (let code = 0xc0; code <= LAST; code++) {
		const text = isHalf(code) || isHangul(code) ? "" : textOf(code);
		const parts = text.normalize("NFD");
		if (parts === text) {
			continue;
		}
		const codes = codesOf(parts);
		apart.push([code, codes]);
		if (text.normalize("NFC") === text) {
			const last = codes.at(-1);
			const first = codesOf(textOf(...codes.slice(0, -1)).normalize("NFC"));
			if (
				first.length !== 1 ||
				textOf(first[0], last).normalize("NFC") !== text
			) {
				throw new Error(`U+${code.toString(16)} is not made of two`);
			}
			together.push([first[0], last, code]);
		}
	}
	together.sort(([a, b], [c, d]) => a - c || b - d);
	return { apart, together };
}

/** Everything as numbers of four bytes, then the lengths of the tokens and the tokens. */
export function tokensFile() {
	if (o200k.pat_str !== PATTERN) {
		throw new Error(
			"o200k_base has another pattern, see split in tokens.blood",
		);
	}
	const tokens = readTokens();
	const kinds = readKinds();
	const marks = readMarks();
	const { apart, together } = readForms();
	const composed = new Set(together.map(([, , code]) => code));
	const changing = apart.filter(([code]) => !composed.has(code));
	for (const [code] of [...marks, ...changing]) {
		kinds[code] |= RESTLESS;
	}
	for (const [, last] of together) {
		kinds[last] |= RESTLESS;
	}
	// The vowels and last consonants of Hangul.
	kinds.fill(kinds[0x1161] | RESTLESS, 0x1161, 0x1176);
	kinds.fill(kinds[0x11a8] | RESTLESS, 0x11a8, 0x11c3);
	const runs = [];
	for (let code = 0; code <= LAST; code++) {
		if (kinds[code] !== kinds[code - 1]) {
			runs.push([code, kinds[code]]);
		}
	}
	const numbers = [
		...[runs.length, ...runs.flat()],
		...[marks.length, ...marks.flat()],
		...[
			apart.length,
			...apart.flatMap(([code, codes]) => [code, codes.length, ...codes]),
		],
		...[together.length, ...together.flat()],
		tokens.length,
	];
	const body = Buffer.concat([
		Buffer.from(Uint32Array.from(numbers).buffer),
		Buffer.from(tokens.map(({ length }) => length)),
		...tokens,
	]);
	const head = Buffer.alloc(12, "tokens 1");
	head.writeUInt32LE(head.length + body.length, 8);
	return Buffer.concat([head, body]);
}
