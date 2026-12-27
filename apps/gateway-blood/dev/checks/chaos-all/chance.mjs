// Chance with a seed, and the names by which answers are known.

export function chanceOf(seed) {
	let state = seed >>> 0;
	const rnd = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const int = (n) => Math.floor(rnd() * n);
	return {
		rnd,
		int,
		pick: (list) => list[int(list.length)],
		chance: (p) => rnd() < p,
	};
}

/**
 * Every question has a name, which its answer carries and no other does. Twelve bytes, so that base64 does not hide it
 * when it begins at a multiple of three.
 */
const NAME = /<q\d{9}>/g;
const HIDDEN = /PH[A-Za-z0-9+/]{14}/g;
/** Embeddings have only numbers to say it with. */
const COUNTED = /\[(\d{1,9})\.5,-0\.25/g;

export const nameOf = (number) => `<q${String(number).padStart(9, "0")}>`;
export const numberOf = (name) => Number(name.slice(2, -1));
export const lastNameIn = (text) => text.match(NAME)?.at(-1) ?? "";

export function namesIn(answer) {
	const shown = answer
		.replace(HIDDEN, (text) => Buffer.from(text, "base64").toString("latin1"))
		.replace(COUNTED, (_, number) => nameOf(number));
	return shown.match(NAME) ?? [];
}
