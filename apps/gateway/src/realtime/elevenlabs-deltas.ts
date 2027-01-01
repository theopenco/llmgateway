/** Punctuation that a revision may add or drop before and after a word. */
const OPENING = '"“„«¿¡';
const CLOSING = '.,!?;:…"“”»。，、！？；：،؟؛।';

interface Word {
	/** The word without the punctuation around it, in lower case. */
	folded: string;
	start: number;
	end: number;
}

function wordsOf(text: string): Word[] {
	const words: Word[] = [];
	for (const { 0: token, index } of text.matchAll(/[^ \t\r\n]+/g)) {
		let start = 0;
		let end = token.length;
		while (start < end && OPENING.includes(token[start]!)) {
			start++;
		}
		while (end > start && CLOSING.includes(token[end - 1]!)) {
			end--;
		}
		if (end > start) {
			words.push({
				folded: token.slice(start, end).toLowerCase(),
				start: index + start,
				end: index + end,
			});
		}
	}
	return words;
}

/**
 * What a client that has `sent` appends for `partial`, the whole text so far.
 * A revision of punctuation or capital letters is left to the completed
 * transcript and the new words go on after it. While an already sent word
 * itself differs, nothing is sent: text appended to it could say something
 * else ("I can go" revised to "I can't go today").
 * The Blood gateway has the same rule in realtime_scribe_deltas.blood.
 */
export function unsentText(sent: string, partial: string): string {
	if (partial.startsWith(sent)) {
		return partial.slice(sent.length);
	}
	const before = wordsOf(sent);
	const now = wordsOf(partial);
	const last = before.at(-1);
	const same = now[before.length - 1];
	if (
		!last ||
		!same ||
		before.slice(0, -1).some((word, i) => word.folded !== now[i]!.folded)
	) {
		return "";
	}
	const tail = sent.slice(last.start);
	if (partial.startsWith(tail, same.start)) {
		// The last word may also have been cut and go on now.
		return partial.slice(same.start + tail.length);
	}
	if (last.folded !== same.folded) {
		return "";
	}
	if (last.end === sent.length) {
		return partial.slice(same.end);
	}
	// Other punctuation follows the last word now. Keep what was sent and go on
	// with the blank before the next word.
	const next = now[before.length];
	if (!next) {
		return "";
	}
	const gap = partial.slice(same.end, next.start);
	const rest = partial.slice(same.end + gap.search(/[ \t\r\n]+[^ \t\r\n]*$/));
	return /[ \t\r\n]$/.test(sent) ? rest.replace(/^[ \t\r\n]+/, "") : rest;
}
