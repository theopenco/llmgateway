// Texts that are nearly JSON: what models write, what broken providers send, and variations of both.
const SEEDS = [
	'{"a": 1, "b": [true, null, -1.5e3], "c": {"d": "x \\" \\u00e9 😀"}}',
	'```json\n{"a": 1}\n```',
	'Here you go:\n```json\n{"a": 1,}\n```\nBye',
	"```\n[1, 2]\n```",
	"```\nplain\n```",
	"{a: 1, 'b': 'it\\'s \"so\"', c_1 : [1,2,],}",
	'Sure! {"note": "a}b", "n": [1, {"x": 2}]} and [3]',
	'{"a": [1, 2, {"b": "c',
	"[1, 2, 3",
	'{"a": 1}}',
	"[[[[",
	"{} {} {",
	"\u00a0{\u00a0a\u2003:1\u3000}",
	"'single'",
	"<html><body>\r\n<h1>502 Bad Gateway</h1>\r\n</body></html>",
	"upstream connect error or disconnect/reset before headers",
	"undefined",
	"NaN",
	"Infinity",
	"[object Object]",
	"-",
	"-0",
	"01",
	"1.",
	"1e+",
	"truth",
	"nul",
	"",
	" ",
	'"open',
	'"bad \\x escape"',
	'"bad \\u12G4 escape"',
	'"tab\there"',
	'"half \\',
	"é😀é😀é😀é😀é😀é😀é😀",
	'{"a":1,"b":2}\n{"a":3}',
	"{'a': 'b\\\nc'}",
	'{"k": word, other: "v"}',
	"{,}",
	"{:1}",
	"[1,,2]",
	`${"[".repeat(60)}{"a":1}`,
];

// The same small damage every time: drop, double or replace one character.
let state = 7;
const draw = (n) => {
	state = (state * 1103515245 + 12345) % 2147483648;
	return state % n;
};
const ODD = [
	'"',
	"{",
	"}",
	"[",
	"]",
	",",
	":",
	"\\",
	"'",
	"`",
	"\n",
	"é",
	"1",
	"x",
	" ",
];
const damaged = (text) => {
	const characters = [...text];
	const at = draw(Math.max(1, characters.length));
	const kind = draw(3);
	const odd = ODD[draw(ODD.length)];
	characters.splice(at, kind === 1 ? 0 : 1, ...(kind === 0 ? [] : [odd]));
	return characters.join("");
};

export const jsonTexts = [
	...new Set([
		...SEEDS,
		...SEEDS.flatMap((seed) =>
			Array.from({ length: 24 }, (_, i) =>
				i % 3 === 0 ? damaged(damaged(seed)) : damaged(seed),
			),
		),
	]),
];
