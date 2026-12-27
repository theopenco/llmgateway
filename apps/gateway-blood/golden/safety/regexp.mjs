// What V8 makes of regular expressions without the flag `u`: which patterns it takes, and all that they match with every
// group. Patterns people write, the odd corners of the grammar, and thousands made up at random, always the same ones.
//   node golden/safety/regexp.mjs <file> [how many made up]
import { readFileSync, writeFileSync } from "node:fs";

const [, , out, count = "2400"] = process.argv;
let state = Number(process.env.GOLDEN_SEED ?? 20261225);
const random = () => {
	state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
	return state / 2_147_483_648;
};
const below = (n) => Math.floor(random() * n);
const pick = (list) => list[below(list.length)];

function matchesOf(pattern, flags, text) {
	let regex;
	try {
		regex = new RegExp(pattern, `${flags}dg`);
	} catch {
		return null;
	}
	const found = [];
	for (const match of text.matchAll(regex)) {
		found.push(match.indices.flatMap((span) => span ?? [-1, -1]));
		if (found.length === 6) {
			break;
		}
	}
	return found;
}

const cases = [];
const add = (pattern, flags, ...texts) => {
	for (const text of texts) {
		cases.push([pattern, flags, text, matchesOf(pattern, flags, text)]);
	}
};

// Case, in all of the first plane.
const letters = [];
for (let unit = 0; unit < 0x10000; unit++) {
	const char = String.fromCharCode(unit);
	const upper = char.toUpperCase();
	if (upper !== char && upper.length === 1 && unit >= 128) {
		letters.push(char);
	}
}
for (let i = 0; i < letters.length; i += 200) {
	const some = letters.slice(i, i + 200);
	add(
		`[${some.join("")}]{9,}`,
		"i",
		some.map((char) => char.toUpperCase()).join(""),
	);
}
for (const char of [
	"ß",
	"ŉ",
	"ǰ",
	"ΐ",
	"ᾀ",
	"ᾳ",
	"ﬁ",
	"İ",
	"ı",
	"ſ",
	"K",
	"Å",
	"µ",
	"ÿ",
	"ς",
	"Ǆ",
	"ǅ",
	"ẞ",
	"Ω",
	"ϴ",
	"Ꭰ",
	"ꭰ",
	"Ა",
]) {
	const forms = `${char}${char.toUpperCase()}${char.toLowerCase()}SsKkIiΣσςÅåμΜθΘωΩǆǄǅაß`;
	add(char, "i", forms);
	add(`[${char}]`, "i", forms);
	add(`[^${char}]`, "i", forms);
	add(
		`(${char})\\1`,
		"i",
		char + char.toUpperCase() + char.toLowerCase() + char,
	);
}

for (const [pattern, ...texts] of JSON.parse(
	readFileSync(new URL("regexp-patterns.json", import.meta.url), "utf8"),
)) {
	for (const flags of ["", "i", "m", "s"]) {
		add(pattern, flags, ...texts);
	}
}

const ATOMS = [
	"a",
	"b",
	"A",
	"1",
	" ",
	"-",
	"é",
	"É",
	".",
	"\\w",
	"\\W",
	"\\d",
	"\\s",
	"\\S",
	"[ab]",
	"[^a]",
	"[a-z1]",
	"[^\\W1]",
	"\\1",
	"\\2",
	"\\b",
	"\\B",
	"^",
	"$",
];
const COUNTS = [
	"",
	"",
	"",
	"*",
	"+",
	"?",
	"*?",
	"+?",
	"??",
	"{2}",
	"{1,2}",
	"{0,2}?",
	"{2,}",
	"{1,}?",
];

function pattern(depth) {
	const branches = [];
	for (let i = 1 + (below(4) === 0) + (below(8) === 0); i > 0; i--) {
		let branch = "";
		for (let j = below(4) + (depth === 3); j > 0; j--) {
			const atom =
				depth > 0 && below(3) === 0
					? `(${pick(["", "", "?:", "?:", "?=", "?!", "?<=", "?<!", "?i:"])}${pattern(depth - 1)})`
					: pick(ATOMS);
			branch +=
				atom + (/^(?:\\b|\\B|\^|\$|\(\?<)/i.test(atom) ? "" : pick(COUNTS));
		}
		branches.push(branch);
	}
	return branches.join("|");
}

const TEXT = [
	"a",
	"a",
	"a",
	"b",
	"b",
	"A",
	"B",
	"1",
	" ",
	"-",
	"_",
	"é",
	"É",
	"\n",
];
const SOUP = [
	..."ab1 _-^$.*+?{},[]()|\\<>=!:dwWsbBkcxu0289iK",
	"(?:",
	"(?<",
	"(?=",
	"\\k<",
	"[^",
	"{1,",
	"\\u",
	"\\c",
	"😀",
];
const text = () => Array.from({ length: below(11) }, () => pick(TEXT)).join("");
for (let i = 0; i < Number(count); i++) {
	if (i % 3 === 2) {
		const soup = Array.from({ length: 1 + below(9) }, () => pick(SOUP)).join(
			"",
		);
		add(
			soup,
			pick(["", "i"]),
			Array.from({ length: below(9) }, () => pick(SOUP)).join(""),
		);
	} else {
		add(pattern(3), pick(["", "", "i", "m", "s"]), text());
	}
}
writeFileSync(out, JSON.stringify(cases));
