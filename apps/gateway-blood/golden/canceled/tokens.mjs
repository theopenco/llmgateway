// What tiktoken makes of many texts, what JavaScript composes, and what `countTokens` counts, for `tokens_tests.blood`.
//   WT=<worktree with dist/> TESTDATA=<folder> node golden/canceled/tokens.mjs
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const { WT, TESTDATA } = process.env;
const load = createRequire(`${WT}/apps/gateway/package.json`);
const { Tiktoken } = load("tiktoken/lite");
const o200k = load("tiktoken/encoders/o200k_base.json");
const { countTokens, toolTexts } = await import(
	`${WT}/apps/gateway/dist/chat/tools/count-prompt-tokens.js`
);
const { createPause } = await import(
	`${WT}/apps/gateway/dist/chat/tools/prompt-digest.js`
);
const encoder = new Tiktoken(o200k.bpe_ranks, {}, o200k.pat_str);

let state = 23;
const below = (n) => {
	state = (state * 48271) % 2147483647;
	return state % n;
};
const pick = (list) => list[below(list.length)];
const many = (n, make) => Array.from({ length: n }, make);
const code = (from, to) => String.fromCodePoint(from + below(to - from + 1));

const SAMPLES = [
	" All human beings are born free and equal in dignity and rights. They are endowed with reason and conscience.",
	"Alle Menschen sind frei und gleich an Würde und Rechten geboren. Größe, Straße, ÄRGER, naïve Übermäßigkeit.",
	"人人生而自由，在尊严和权利上一律平等。他们赋有理性和良心，并应以兄弟关系的精神相对待。",
	"すべての人間は、生まれながらにして自由であり、かつ、尊厳と権利とについて平等である。カタカナＡＢＣ１２３",
	"모든 인간은 태어날 때부터 자유로우며 그 존엄과 권리에 있어 동등하다.",
	"يولد جميع الناس أحرارًا متساوين في الكرامة والحقوق. ١٢٣٤٥",
	"सभी मनुष्यों को गौरव और अधिकारों के मामले में जन्मजात स्वतन्त्रता और समानता प्राप्त है। १२३४",
	"Все люди рождаются свободными и равными в своем достоинстве и правах.",
	"Mọi người đều sinh ra tự do và bình đẳng về nhân phẩm và quyền lợi.",
	"มนุษย์ทั้งหลายเกิดมามีอิสระและเสมอภาคกันในเกียรติศักดิ์",
	"כל בני האדם נולדו בני חורין ושווים בערכם",
	"Όλοι οι άνθρωποι γεννιούνται ελεύθεροι και ίσοι",
	"👩‍👩‍👧‍👦 family 👨🏽‍💻 dev 🇩🇪🇫🇷 flags ❤️‍🔥 1️⃣ 🙂🙂🙂🏴󠁧󠁢󠁥󠁮󠁧󠁿",
	"function add(a, b) {\n\treturn a + b; // sum\n}\n\nexport const PI = 3.14159265358979;\n#include <stdio.h>\nif (x != NULL && *p->next == 0x7fff) { i++; }\n",
	'{"id":"call_1","items":[{"name":"look_up","ok":true,"n":1234567.891},{"name":null,"é":"\\u00e9"}],"empty":{}}',
	"| Name | Value | Notes |\n| ---- | ----: | :---- |\n| a    |     1 | first |\n| bcd  | 22.5% | https://example.com/a/b?c=d&e=f#g |\n",
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"I'm you're THEY'VE it's IT'S we'll he'd don't CAN'T it'ſ x'S'T 'tis o'clock l'eau d'accord 'llama rock'n'roll",
	"\t\tindented\r\n\r\n   three spaces\n \n\n    \u00a0\u2003wide\u3000ideographic   \n  end   ",
	"CamelCaseWord HTTPServer XMLHttpRequest iPhone ǅungla ǲ Ǆ ʰʷ ªº ﬁne ŒUVRE",
	"<|endoftext|><|endofprompt|><|im_start|>system",
	"0 1 12 123 1234 12345678901234567890 1,234,567.89 ½ ² Ⅷ ५६७८ ①②③ 𝟘𝟙𝟚𝟛",
	"!!! ??? ... ---/// \n/// //\n\n/* ** */ ;;\r\n/ $€£¥ ©®™ «quoted» „so“ — – … ‽",
	"\u0301\u0302a\u0301b\u0323\u0307 \u0301x !\u0301\u0301 \u0301\u0301A \u0301B中\u0301C 1\u03012",
	"\0\u0001\u001f\u007f\u0085\u009f\u200b\u200d\u2028\u2029\ufeff\ufffd\uffff\u{10ffff}\u{e000}",
	"a\ud83db \ude00c \ud83d\ud83d \ude00\ud83d end\ud83d",
];
const RANGES = [
	...[
		[0x20, 0x7e],
		[0x20, 0x7e],
		[0, 0x2ff],
		[0x300, 0x36f],
	],
	...[
		[0x370, 0x5ff],
		[0x600, 0x8ff],
		[0x900, 0x1fff],
		[0x2000, 0x2bff],
	],
	...[
		[0x3000, 0x30ff],
		[0x4e00, 0x9fff],
		[0xac00, 0xd7a3],
		[0x1100, 0x11ff],
	],
	...[
		[0xa000, 0xabff],
		[0xf900, 0xffff],
		[0x10000, 0x1ffff],
		[0x1f300, 0x1faff],
	],
	...[
		[0xd800, 0xdfff],
		[0x20000, 0x3ffff],
	],
];
const SHORT = [
	"'",
	"s",
	"S",
	"ſ",
	"t",
	"re",
	"VE",
	"ll",
	"D",
	" ",
	" ",
	"\n",
	"\r",
	"\t",
	"/",
	"!",
	".",
	"A",
	"a",
	"Z",
	"中",
	"ʰ",
	"\u0301",
	"1",
	"٣",
	"é",
	"ǅ",
	"\u00a0",
	"🙂",
];
const texts = [
	...SAMPLES,
	...SAMPLES.map((text) => text.normalize("NFD")),
	...["", " ", "\n", "a", "\u0301", "🙂", "\ud800"],
	...[
		"a",
		"-",
		" ",
		"\n",
		"=",
		"中",
		"🙂",
		"\t",
		"0",
		"\u0301",
		"\ud83d",
		"e\u0301",
		"ab",
		" x",
	].flatMap((part) =>
		[2, 3, 15, 16, 17, 47, 49, 130, 300].map((n) => part.repeat(n)),
	),
	...many(500, () => many(1 + below(14), () => pick(SHORT)).join("")),
	...many(220, () => {
		const [from, to] = pick(RANGES);
		return many(1 + below(24), () => code(from, to)).join("");
	}),
	...many(160, () => many(1 + below(30), () => code(...pick(RANGES))).join("")),
	...many(25, () => {
		const letters = pick([
			"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/",
			"abcdefghijklmnopqrstuvwxyz",
			"0123456789abcdef",
			"ab",
			"ACGT",
		]);
		return many(1 + below(500), () => letters[below(letters.length)]).join("");
	}),
];
writeFileSync(
	`${TESTDATA}/tokens-texts.json`,
	`${JSON.stringify(texts.map((text) => [text, Array.from(encoder.encode_ordinary(text)), text.normalize("NFC") === text ? 0 : text.normalize("NFC")]))}\n`,
);

// Texts of any length, as [index of a sample, how many units of it], one after the other. -1 - n is a character n often.
const RUNS = ["-", " ", "a", "中", "\n", "\ud83d"];
const PARTS = [
	...SAMPLES,
	...SAMPLES.slice(8, 9).map((text) => text.normalize("NFD")),
];
const grown = (recipe) =>
	recipe
		.map(([kind, length]) => {
			const part = kind < 0 ? RUNS[-1 - kind] : PARTS[kind];
			return part.repeat(Math.ceil(length / part.length)).slice(0, length);
		})
		.join("");
const kindOf = () =>
	below(5) === 0 ? -1 - below(RUNS.length) : below(PARTS.length);
const one = (most) => () => [kindOf(), 1 + below(most)];
const groups = [
	...PARTS.flatMap((_, index) => [
		[[[index, 3000]]],
		...(index % 3 === 0 ? [[[[index, 300_000]]]] : []),
	]),
	...RUNS.flatMap((_, index) => [
		[[[-1 - index, 3000]]],
		[[[-1 - index, 300_000]]],
	]),
	...[511, 512, 513, 514, 1024, 1025, 262_143, 262_144, 262_145, 262_656].map(
		(length) => [[[12, length]]],
	),
	...many(45, () => many(below(5), () => many(1 + below(4), one(1500)))),
	...many(6, () => many(3 + below(20), () => many(1 + below(5), one(20_000)))),
	many(700, () => [[0, 109]]),
	many(4000, () => [[pick([1, 2, 12, 25]), 20 + below(100)]]),
	many(900, () => [[pick([2, 12, 23]), 1 + below(900)]]),
	[
		[[13, 1_000_000]],
		[],
		[
			[2, 700_000],
			[12, 600_001],
		],
	],
];
const MODELS = ["gpt-5", "claude-sonnet-4-6", "gemini-3-flash"];
const counts = [];
for (const recipes of groups) {
	const list = recipes.map(grown);
	const found = [];
	for (const model of MODELS) {
		const [{ least, most }] = await countTokens([list], model, createPause());
		found.push([least, most]);
	}
	counts.push([recipes, found]);
}
writeFileSync(
	`${TESTDATA}/tokens-counts.json`,
	`${JSON.stringify({ parts: PARTS, runs: RUNS, counts })}\n`,
);

const property = (name) => ({
	type: pick(["string", "number"]),
	description: `The ${name}.`,
});
const TOOLS = [
	[],
	[
		{
			type: "function",
			function: {
				name: "read",
				description: "Reads a file",
				parameters: {
					$schema: "https://json-schema.org/draft-07/schema",
					type: "object",
					required: ["description"],
					properties: {
						description: { type: "string", description: "Why" },
						mode: { enum: ["text", 1] },
					},
				},
			},
		},
	],
	[
		{
			parameters: {
				enum: [
					"a",
					1,
					null,
					true,
					-0,
					1e21,
					0.1,
					"",
					"\ud83d",
					{ toString: "x", 2: "\ud83d", 1: [] },
					[{ valueOf: 2 }],
				],
			},
		},
	],
	[
		{
			properties: {
				properties: {
					name: "n",
					properties: {
						description: "d",
						"": { description: "of nothing" },
						10: { name: "ten" },
						9: { description: "nine" },
					},
				},
				name: { name: "inner" },
				enum: ["x"],
			},
		},
	],
	[
		{
			properties: [{ name: "in a list" }],
			name: 5,
			description: ["list", { description: "deep" }],
		},
		"text",
		null,
		7,
	],
	[{ enum: { name: "no list", enum: [[["x"]]] }, name: "after" }],
	{ name: "an object", tools: [{ description: "é\u0301" }] },
	many(6, (_, index) => ({
		type: "function",
		function: {
			name: `tool_${index}`,
			parameters: {
				type: "object",
				properties: Object.fromEntries(
					many(5, (_, at) => [
						pick(["path", "query", "é", `${at}`]),
						property(at),
					]),
				),
			},
		},
	})),
];
const tools = TOOLS.map((value) => [
	JSON.stringify(value),
	Array.from(toolTexts(JSON.parse(JSON.stringify(value)))).filter(Boolean),
]);
writeFileSync(`${TESTDATA}/tokens-tools.json`, `${JSON.stringify(tools)}\n`);
process.stdout.write(
	`${texts.length} texts, ${counts.length} counts, ${tools.length} lists of tools\n`,
);
process.exit(0);
