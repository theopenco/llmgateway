// What V8 makes of regular expressions without the flag `u`: which patterns it takes, and all that they match with every
// group. Patterns people write, the odd corners of the grammar, and thousands made up at random, always the same ones.
//   node golden/safety/regexp.mjs <file> [how many made up]
import { writeFileSync } from "node:fs";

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

for (const [pattern, ...texts] of [
	["", "ab", ""],
	["a|ab", "abab"],
	["(a|ab)(c|bcd)(d*)", "abcd"],
	["(z)((a+)?(b+)?(c))*", "zaacbbbcac"],
	["(?=(a+))a*b\\1", "baaabac"],
	["(.*?)a(?!(a+)b\\2c)\\2(.*)", "baaabaac"],
	["(?:(a)|b)*", "ab", "ba", "aab"],
	["(?:a*?)*?b", "aaab"],
	["(a?)*", "aab"],
	["(a?)*?b", "aab"],
	["(?:a?){3}", "aaaaa"],
	["(?:a?){2,}?b", "aab"],
	["(?:|a)*", "aa"],
	["(?:|a)+", "aa"],
	["(\\2a)(\\1)", "aaa"],
	["(?<=(\\d+)(\\d+))$", "1053"],
	["(?<=\\1(\\d+))$", "1053"],
	["(?<=(\\w){3})d", "abcdef"],
	["(?<=^|\\s)a", "a ba a"],
	["(?<!\\$)\\b\\d+", "$1 2 33"],
	["(?<!a|bc)d", "ad bcd cd"],
	["(?<=a{2,3})b", "ab aab aaaab"],
	["(?<=(a|b)*?)c", "abc"],
	["(?<=([ab]+))c", "abc"],
	["(?<=(?=a)ab)c", "abc"],
	["(?<=(?<!b)a)b", "ab bab"],
	["(?=a)*", "a"],
	["(?=a){2}a", "a"],
	["(?=(a))?a", "aa"],
	["(?!a)+b", "ab"],
	["(?<=a)*", "a"],
	["^*", "a"],
	["$+", "a"],
	["\\b+", "a"],
	["^a|b$", "ab", "ba"],
	["\\bfoo\\b", "foo food foo-bar"],
	["\\Boo", "foo oo"],
	["[a-c]+?", "abc"],
	["[]", "a"],
	["[^]", "a\n"],
	["[]a]", "]a"],
	["[a-]", "-a"],
	["[-a]", "-a"],
	["[a-z-9]", "-9b"],
	["[\\w-a]", "-_ "],
	["[a-\\w]", "-_ "],
	["[\\d-\\w]", "-_ "],
	["[%--]", "&-"],
	["[--0]", "./-"],
	["[z-a]", "a"],
	["[b-aa]", "a"],
	["[\\b]", "\b b"],
	["[\\B]", "B"],
	["[\\c]", "\\c"],
	["[\\c1]", "\u0011 1c\\"],
	["[\\c_]", "\u001f_"],
	["[\\ca]", "\u0001"],
	["\\c", "\\c"],
	["\\c1", "\\c1"],
	["\\cA\\cz", "\u0001\u001a"],
	["\\", "\\"],
	["[\\", "\\"],
	["[\\]", "]"],
	["[a", "a"],
	["a]", "a]"],
	["a}", "a}"],
	["a{", "a{"],
	["a{1", "a{1"],
	["a{1,", "a{1,"],
	["a{,1}", "a{,1}"],
	["a{ 1}", "a{ 1}"],
	["a{1}{2}", "aa"],
	["{1}", "{1}"],
	["{a}", "{a}"],
	["a{2,1}", "aa"],
	["a{0}b", "ab"],
	["(a){0}b\\1", "ab"],
	["a{99999999999}", "a"],
	["a{99999999999,99999999998}", "a"],
	["a{2}?a", "aaaa"],
	["a**", "a"],
	["a+*", "a"],
	["a+?+", "a"],
	["a???", "a"],
	["(", "("],
	[")", ")"],
	["(?", "("],
	["(?)", "("],
	["(?a)", "a"],
	["(?:", "a"],
	["(*a)", "a"],
	["()*b", "b"],
	["\\1(a)", "aa"],
	["(a\\1)", "aa"],
	["(a)\\2", "a\u0002"],
	["\\8\\9", "89"],
	["(a)\\10", "a\b", "aa0"],
	["\\0\\00\\000", "\0\0\0"],
	["\\012\\12", "\n\n"],
	["\\377\\400\\477", "\u00ff 0'7"],
	["[\\1\\8\\012]+", "\u00018\n"],
	["\\x41\\x4\\x", "Ax4x"],
	["\\u0041\\u041\\u", "Au041u"],
	["\\u{41}", "u".repeat(41)],
	["\\ud83d\\ude00", "😀"],
	["\ud83d", "😀"],
	["😀{2}", "😀\ude00", "😀😀"],
	["[😀]", "😀"],
	[".", "😀\n\r\u2028\u2029\u0085"],
	["\\p{L}\\P{L}\\p", "p{L}P{L}p"],
	["\\k", "k"],
	["\\k<a>", "k<a>"],
	["[\\k]", "k"],
	["(?<a>.)\\k<a>", "xx xy"],
	["\\k<a>(?<a>.)", "x"],
	["(?<a>.)\\k", "xk"],
	["(?<a>.)\\k<b>", "xx"],
	["(?<a>.)[\\k]", "xk"],
	["(?<a>x)|(?<a>y)", "xy"],
	["(?:(?<a>x)|(?<a>y))\\k<a>", "xxyyxy"],
	["(?<a>x)(?<a>y)", "xy"],
	["(?:(?<a>x)|y)(?<a>z)", "xz"],
	["(?<a>(?<a>x))", "x"],
	["(?<>x)", "x"],
	["(?<1>x)", "x"],
	["(?<$_a1>x)", "x"],
	["(?<é>x)\\k<\\u00e9>", "xx"],
	["(?<\\u{61}>x)\\k<a>", "xx"],
	["(?<\\ud835\\udc9c>x)", "x"],
	["(?<a-b>x)", "x"],
	["(?<a", "x"],
	["(?i:a)b", "Ab AB"],
	["(?-i:a)b", "Ab aB"],
	["(?i-i:a)", "a"],
	["(?ii:a)", "a"],
	["(?-:a)", "a"],
	["(?i-:a)", "A"],
	["(?ims:^.a)", "x\n\na"],
	["(?-ims:^.a)", "x\n\na"],
	["(?i)a", "a"],
	["(?g:a)", "a"],
	["a(?i:(b)\\1)(?s:.)", "abB\n"],
	[
		"\\s+",
		"\t\n\v\f\r \u00a0\u1680\u2000\u200a\u2028\u2029\u202f\u205f\u3000\ufeff\u180e\u200b",
	],
	["\\S+", "\u180e\u200b \u0085"],
	["\\w+", "aZ09_é"],
	["\\W+", "aé b"],
	["\\d\\D", "1a22"],
	["(?:(\\d{1,3})\\.){3}(\\d{1,3})", "10.0.255.1 1.2.3"],
	["(a*)*b", "aaaaaaaaaaaaab"],
	["(?:a|a)*c", "aaaaaaab"],
	["([\\w.]+)@([\\w.]+)\\.(\\w{2,4})", "say a.b@c.d.com. or x@y"],
	["(\"[^\"]*\"|'[^']*'|\\S+)", "a \"b c\" 'd' e"],
	["(?:\\/\\*[\\s\\S]*?\\*\\/)|\\/\\/.*$", "a /* b */ // c\n"],
	["^\\s*$", "a\n\nb"],
	["\\$\\{([^}]+)\\}", "${a} ${} ${b c}"],
	["(\\w)(?=\\1)", "aabbc"],
	["((((((((((a))))))))))\\10", "aa"],
	["x{2,3}y", "xxxxy xy"],
	["[^a-z]+", "ABCdef"],
	["\\/", "/"],
	["\\-\\_\\~\\é", "-_~é"],
	["(?:ab|a)(?:bc|c)?", "abc"],
	["a.c", "a\nc abc"],
	["^.*$", "ab\ncd\r\nef"],
	["(?:){2000000000}a", "a"],
	["(?:\\b){99999999999}a", "a"],
	[`${"(?:".repeat(330)}a${")".repeat(330)}+`, "aa"],
	[`${"(".repeat(12)}${"(?=".repeat(200)}a${")".repeat(212)}`, "a"],
]) {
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
