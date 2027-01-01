import { describe, expect, it } from "vitest";

import { unsentText } from "./elevenlabs-deltas.js";

/** The deltas of one item, each partial seen twice. */
function deltasOf(partials: string[]): string[] {
	let sent = "";
	return partials.map((partial) => {
		const delta = unsentText(sent, partial);
		sent += delta;
		expect(unsentText(sent, partial)).toBe("");
		return delta;
	});
}

describe("unsentText", () => {
	it.each<[string, Array<[partial: string, delta: string]>]>([
		[
			"plain growth",
			[
				["he", "he"],
				["hello", "llo"],
				["hello wörld 😀", " wörld 😀"],
			],
		],
		[
			"dropped punctuation",
			[
				["Hello,", "Hello,"],
				["Hello world.", " world."],
				["Hello world. How are", " How are"],
				["Hello world. How are you doing today?", " you doing today?"],
			],
		],
		[
			"punctuation that goes and comes back",
			[
				["Hello,", "Hello,"],
				["Hello", ""],
				["Hello.", ""],
				["Hello,", ""],
				["Hello. World", " World"],
				["Hello, World", ""],
				["Hello world! Hi", "! Hi"],
				["Hello, World. Hi all", " all"],
			],
		],
		[
			"capital letters after other punctuation",
			[
				["Wait. Über", "Wait. Über"],
				["Wait, über uns", " uns"],
			],
		],
		[
			"a shorter text and back",
			[
				["So, hello world", "So, hello world"],
				["So", ""],
				["So hello", ""],
				["So hello world again", " again"],
			],
		],
		[
			"repeated words",
			[
				["no no", "no no"],
				["no, no", ""],
				["no, no no", " no"],
				["No no no. No", ". No"],
			],
		],
		[
			"a cut word",
			[
				["Oh, wor", "Oh, wor"],
				["Oh world how", "ld how"],
				["Oh world however", "ever"],
				["Oh world however, I can", ", I can"],
				["Oh world however I can't", "'t"],
			],
		],
		[
			"numbers",
			[
				["So, 10,", "So, 10,"],
				["So 10,000 people", "000 people"],
				["So 10.000 people now", ""],
			],
		],
		[
			"blanks and punctuation on its own",
			[
				["Hi, you ", "Hi, you "],
				["Hi you. There", "There"],
				["Hi you there ... “Yes”", " ... “Yes”"],
				["Hi you there “yes” ¿no?", " ¿no?"],
			],
		],
		[
			"Unicode",
			[
				["Café, 👩‍👩‍👧", "Café, 👩‍👩‍👧"],
				["Café 👩‍👩‍👧 ça va", " ça va"],
				["Café 👩‍👩‍👧 ça va ΟΔΟΣ", " ΟΔΟΣ"],
				["Café, 👩‍👩‍👧 ça va οδος, ναι", ", ναι"],
			],
		],
	])("sends new words once after %s", (_name, steps) => {
		expect(deltasOf(steps.map(([partial]) => partial))).toEqual(
			steps.map(([, delta]) => delta),
		);
	});

	it.each([
		["I can go", "I can't go today"],
		["I can, go", "I can't go today"],
		["I can,", "I can't go"],
		["cannot", "can not go"],
		["can not", "cannot go now"],
		["I want to", "I wanted to go"],
		["go home", "go back home now"],
		["one two three", "one three four"],
		["It is .5", "It is 5 percent"],
		["It is -5", "It is 5 degrees"],
		["wor,", "world how"],
		["...", "Hello"],
		["你好，", "你好世界"],
	])("pauses while a sent word is revised: %s, %s", (sent, revised) => {
		expect(unsentText(sent, revised)).toBe("");
		expect(unsentText(sent, `${revised} and more`)).toBe("");
		expect(unsentText(sent, `${sent} again`)).toBe(" again");
	});
});
