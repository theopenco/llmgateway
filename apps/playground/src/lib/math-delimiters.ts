const FENCE_OPEN =
	/^[ \t]*(?:>[ \t]*)*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^[ \t]*(?:>[ \t]*)*(`+|~+)[ \t]*$/;
const MATH_FENCE_CLOSE = /^[ \t]*(?:>[ \t]*)*(\$+)[ \t]*$/;
const LINE_PREFIX = /^[ \t]*(?:>[ \t]*)*$/;
const TABLE_ROW = /^[ \t]*(?:>[ \t]*)*\|/;
const TRAILING_SPACE = /^[ \t]*$/;
const LEADING_LINE_BREAK = /^[ \t]*\n/;
const WHITESPACE = /\s/;
const ALPHANUMERIC = /[A-Za-z0-9]/;
const INVALID_AFTER_CLOSE = /[\d$]/;
const CITATION = /^[\s\d,.–-]+$/;
const INDENTED = /^(?: {4}|\t)/;
const LIST_CONTEXT = /^(?:[ \t]|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))/;
const MAX_LOOKBACK_LINES = 100;

type Closer = ")" | "]";

interface Conversion {
	end: number;
	text: string;
}

interface ScanState {
	streaming: boolean;
	lineStart: number;
	lineEnd: number;
	tableRow: boolean;
	paragraphEnd: number;
	unclosedUntil: Record<Closer, number>;
}

function lineStartOf(text: string, index: number): number {
	return index === 0 ? 0 : text.lastIndexOf("\n", index - 1) + 1;
}

function lineEndOf(text: string, index: number): number {
	const end = text.indexOf("\n", index);
	return end === -1 ? text.length : end;
}

function isTableRow(text: string, index: number, state: ScanState): boolean {
	if (index < state.lineStart || index > state.lineEnd) {
		state.lineStart = lineStartOf(text, index);
		state.lineEnd = lineEndOf(text, index);
		state.tableRow = TABLE_ROW.test(text.slice(state.lineStart, state.lineEnd));
	}
	return state.tableRow;
}

function paragraphEndOf(text: string, start: number, state: ScanState): number {
	if (state.paragraphEnd < start) {
		const paragraphBreak =
			/\n[ \t]*(?:>[ \t]*)*(?:\n|$|`{3}|~{3}|\$\$[^$\n]*(?:\n|$))/g;
		paragraphBreak.lastIndex = start;
		state.paragraphEnd = paragraphBreak.exec(text)?.index ?? text.length;
	}
	return state.paragraphEnd;
}

function runLength(text: string, index: number): number {
	let end = index;
	while (end < text.length && text[end] === text[index]) {
		end++;
	}
	return end - index;
}

function findRun(
	text: string,
	from: number,
	size: number,
	limit: number,
): number {
	const char = text[from - 1]!;
	let index = text.indexOf(char, from);
	while (index !== -1 && index < limit) {
		const run = runLength(text, index);
		if (run === size) {
			return index;
		}
		index = text.indexOf(char, index + run);
	}
	return -1;
}

function fencedCodeEnd(text: string, start: number): number {
	let lineEnd = lineEndOf(text, start);
	const open = FENCE_OPEN.exec(text.slice(start, lineEnd));
	const fence = open?.[1];
	if (!fence || (fence.startsWith("`") && open[2]!.includes("`"))) {
		return start;
	}
	while (lineEnd < text.length) {
		const lineStart = lineEnd + 1;
		lineEnd = lineEndOf(text, lineStart);
		const close = FENCE_CLOSE.exec(text.slice(lineStart, lineEnd))?.[1];
		if (close?.[0] === fence[0] && close.length >= fence.length) {
			return lineEnd;
		}
	}
	return text.length;
}

function indentedCodeEnd(text: string, start: number): number {
	let end = lineEndOf(text, start);
	const line = text.slice(start, end);
	if (!INDENTED.test(line) || TRAILING_SPACE.test(line)) {
		return start;
	}
	if (start > 0) {
		const previousStart = lineStartOf(text, start - 1);
		if (!TRAILING_SPACE.test(text.slice(previousStart, start - 1))) {
			return start;
		}
		let cursor = previousStart;
		for (let lines = 0; cursor > 0; lines++) {
			if (lines === MAX_LOOKBACK_LINES) {
				return start;
			}
			const baseStart = lineStartOf(text, cursor - 1);
			const base = text.slice(baseStart, cursor - 1);
			if (!TRAILING_SPACE.test(base) && !INDENTED.test(base)) {
				if (LIST_CONTEXT.test(base)) {
					return start;
				}
				break;
			}
			cursor = baseStart;
		}
	}
	while (end < text.length) {
		const nextEnd = lineEndOf(text, end + 1);
		const next = text.slice(end + 1, nextEnd);
		if (!TRAILING_SPACE.test(next) && !INDENTED.test(next)) {
			break;
		}
		end = nextEnd;
	}
	return end;
}

function linkDestinationEnd(text: string, start: number): number {
	let depth = 0;
	for (let index = start + 1; index < text.length; index++) {
		const char = text[index]!;
		if (WHITESPACE.test(char)) {
			return index;
		}
		if (char === "\\") {
			if (!WHITESPACE.test(text[index + 1] ?? "")) {
				index++;
			}
		} else if (char === "(") {
			depth++;
		} else if (char === ")") {
			depth--;
			if (depth === 0) {
				return index + 1;
			}
		}
	}
	return text.length;
}

function codeSpanEnd(text: string, start: number, state: ScanState): number {
	const paragraphEnd = paragraphEndOf(text, start, state);
	const size = runLength(text, start);
	const close = findRun(text, start + size, size, paragraphEnd);
	return close === -1 ? paragraphEnd : close + size;
}

function existingMathEnd(
	text: string,
	start: number,
	size: number,
	state: ScanState,
): number {
	let lineEnd = lineEndOf(text, start);
	const block =
		LINE_PREFIX.test(text.slice(lineStartOf(text, start), start)) &&
		!text.slice(start + size, lineEnd).includes("$");
	if (!block) {
		const limit = paragraphEndOf(text, start, state);
		const close = findRun(text, start + size, size, limit);
		return close === -1 ? start + size : close + size;
	}
	while (lineEnd < text.length) {
		const lineStart = lineEnd + 1;
		lineEnd = lineEndOf(text, lineStart);
		const close = MATH_FENCE_CLOSE.exec(text.slice(lineStart, lineEnd))?.[1];
		if (close && close.length >= size) {
			return lineEnd;
		}
	}
	return text.length;
}

function dollarMathEnd(text: string, start: number, state: ScanState): number {
	const first = text[start + 1];
	const before = text[start - 1] ?? "";
	if (
		first === undefined ||
		WHITESPACE.test(first) ||
		before === "$" ||
		(ALPHANUMERIC.test(before) && first !== "_" && first !== "^")
	) {
		return -1;
	}
	for (let index = start + 1; index < text.length; index++) {
		const char = text[index]!;
		if (char === "\\") {
			if (text[index + 1] !== "\n") {
				index++;
			}
		} else if (
			char === "\n" ||
			char === "`" ||
			(char === "|" && isTableRow(text, start, state))
		) {
			return -1;
		} else if (char === "$") {
			const after = text[index + 1];
			const previous = text[index - 1]!;
			const closes =
				!WHITESPACE.test(previous) &&
				previous !== "$" &&
				(after === undefined
					? !state.streaming
					: !INVALID_AFTER_CLOSE.test(after));
			return closes ? index : -1;
		}
	}
	return -1;
}

function bracketMathEnd(
	text: string,
	start: number,
	closer: Closer,
	state: ScanState,
): number {
	if (start < state.unclosedUntil[closer]) {
		return -1;
	}
	let firstLine = true;
	for (let index = start + 2; index < text.length; index++) {
		const char = text[index]!;
		if (char === "\\") {
			if (text[index + 1] === closer) {
				return index;
			}
			if (text[index + 1] !== "\n") {
				index++;
			}
		} else if (
			char === "`" ||
			(char === "|" && firstLine && isTableRow(text, start, state)) ||
			(char === "\n" &&
				(closer === ")" ||
					LINE_PREFIX.test(text.slice(index + 1, lineEndOf(text, index + 1)))))
		) {
			state.unclosedUntil[closer] = index;
			return -1;
		} else if (char === "\n") {
			firstLine = false;
		}
	}
	state.unclosedUntil[closer] = text.length;
	return -1;
}

function inlineMath(content: string): string {
	const pad = content.startsWith("$") || content.endsWith("$") ? " " : "";
	return `$$${pad}${content}${pad}$$`;
}

function displayMath(content: string, prefix: string): string {
	const head = LEADING_LINE_BREAK.test(content)
		? content
		: `\n${prefix}${content.trimStart()}`;
	const lastLine = head.slice(head.lastIndexOf("\n") + 1);
	const body = LINE_PREFIX.test(lastLine)
		? head
		: `${head.trimEnd()}\n${prefix}`;
	return `$$${body}$$`;
}

function bracketMath(
	text: string,
	start: number,
	state: ScanState,
): Conversion | null {
	const closer = text[start + 1] === "(" ? ")" : "]";
	const close = bracketMathEnd(text, start, closer, state);
	if (close === -1) {
		return null;
	}
	const content = text.slice(start + 2, close);
	if (
		!content.trim() ||
		content.includes("$$") ||
		(closer === "]" && CITATION.test(content))
	) {
		return null;
	}
	const end = close + 2;
	if (closer === "]") {
		const prefix = text.slice(lineStartOf(text, start), start);
		if (
			LINE_PREFIX.test(prefix) &&
			TRAILING_SPACE.test(text.slice(end, lineEndOf(text, end)))
		) {
			return { end, text: displayMath(content, prefix) };
		}
		if (content.includes("\n")) {
			return null;
		}
	}
	return { end, text: inlineMath(content) };
}

function scan(
	text: string,
	index: number,
	state: ScanState,
): number | Conversion {
	if (index === 0 || text[index - 1] === "\n") {
		const codeEnd = Math.max(
			fencedCodeEnd(text, index),
			indentedCodeEnd(text, index),
		);
		if (codeEnd > index) {
			return codeEnd;
		}
	}
	switch (text[index]) {
		case "\\": {
			const next = text[index + 1];
			const converted =
				next === "(" || next === "[" ? bracketMath(text, index, state) : null;
			return converted ?? index + 2;
		}
		case "`":
			return codeSpanEnd(text, index, state);
		case "]":
			return text[index + 1] === "("
				? linkDestinationEnd(text, index)
				: index + 1;
		case "$": {
			const size = runLength(text, index);
			if (size > 1) {
				return existingMathEnd(text, index, size, state);
			}
			const close = dollarMathEnd(text, index, state);
			return close === -1
				? index + 1
				: { end: close + 1, text: inlineMath(text.slice(index + 1, close)) };
		}
		default:
			return index + 1;
	}
}

/**
 * Streamdown only parses `$$…$$` as math, so single dollars stay free for
 * prices. Rewrites the `$…$`, `\(…\)` and `\[…\]` math models also emit into
 * `$$` form, using Pandoc's rules to tell `$x$` apart from `$5 and $10`.
 * While `streaming`, a `$` that ends the text does not close math yet, so
 * `$5–$` does not flash as a formula before `10` arrives.
 */
export function normalizeMathDelimiters(
	markdown: string,
	streaming = false,
): string {
	const state: ScanState = {
		streaming,
		lineStart: 0,
		lineEnd: -1,
		tableRow: false,
		paragraphEnd: -1,
		unclosedUntil: { ")": -1, "]": -1 },
	};
	let output = "";
	let written = "";
	let copied = 0;
	let index = 0;
	while (index < markdown.length) {
		const result = scan(markdown, index, state);
		if (typeof result === "number") {
			index = result;
		} else {
			const before = index > copied ? markdown[index - 1] : written;
			const lead = before === "$" ? " " : "";
			const trail = markdown[result.end] === "$" ? " " : "";
			output += markdown.slice(copied, index) + lead + result.text + trail;
			written = trail || "$";
			index = result.end;
			copied = index;
		}
	}
	return output + markdown.slice(copied);
}
