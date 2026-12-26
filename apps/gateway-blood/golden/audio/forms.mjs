// How a form is read: `bufferToFormData` of Hono over undici, for bodies that are whole, odd and broken.
// Writes audio-forms.json, everything binary in Latin-1. Undici comes with Node.js and changes with it, so this needs the
// version in .tool-versions.
import { writeFileSync } from "node:fs";

import { load, pick, random } from "./load.mjs";

const { bufferToFormData } = await load(
	"apps/gateway/node_modules/hono/dist/utils/buffer.js",
);

const times = (count, make) => Array.from({ length: count }, make);
const TYPE = "multipart/form-data; boundary=";
const part = (head, value = "v") => `--B\r\n${head}\r\n\r\n${value}\r\n`;
const field = (rest, value) =>
	part(`Content-Disposition: form-data${rest}`, value);
const whole = (...parts) => `${parts.join("")}--B--\r\n`;
const cases = [];
const add = (body, type = `${TYPE}B`) => cases.push([type, body]);

for (const type of [
	...[
		"B",
		'"B"',
		'"B',
		'"\\B"',
		"B ",
		"B;x=1",
		"B;boundary=C",
		"B,C",
		"",
		'""',
	],
	...["b", "\xe9", "B,text/plain", "B, a/b;boundary=B", 'B,"a/b"', "B, a b/c"],
	...['"B,text/plain"', '"B" x;y', ";boundary=B", "B\t"],
].map((value) => TYPE + value)) {
	add(whole(field('; name="a"')), type);
	add(`--\r\nContent-Disposition: form-data; name=a\r\n\r\nx\r\n----`, type);
}
for (const type of [
	...["multipart/form-data", "Multipart/Form-Data;Boundary=B", "text/plain"],
	...["multipart/form-data ;boundary=B", "multipart/form-data;=1;boundary=B"],
	...["multipart/form-data;boundary;boundary=B", "multipart/;boundary=B", ""],
	...["multipart/form-data;a=;boundary = C;boundary=B", "/x;boundary=B", "x"],
]) {
	add(whole(field('; name="a"')), type);
}
for (const rest of [
	...["", ";", "; name", "; name=", ';name="a"', "; name=a", '; name="a', "x"],
	...[
		'; name="a";',
		'; name="a" ',
		'; name="a"; ;',
		'; name="a"  ; x=y z',
		"*",
	],
	...['; NAME="a"', '; name = "a"', '; name= "a"', '; name="a";filename=""'],
	...[
		'; name="a\\"b"',
		'; name="%22%0a%0D%0A%0d%41"',
		'; name="\xef\xbb\xbfa"',
	],
	...['; name="\xc3\xa9\xff"', '; filename="f"', '; name="a"; filename="\xe9"'],
	...["; name=a; filename*=utf-8''%C3%A9", "; name=a; filename*=UTF-8''%E9"],
	...["; name=a; filename*=utf-8''%C3x%A9", "; name=a; filename*=latin1''a"],
	...["; name=a; filename*=utf-8''x; filename=y", "; name=a; filename*=utf-8"],
	...[
		"; name=a; filename=y; filename*=utf-8''x; filename=z",
		"; name*=utf-8''b",
	],
	...["; name=a; filename*=utf-8'en'x'y", "; name=a; filename*=utf-8'x"],
	...["; name=a; filename*=utf-8", "; name=a; filename*='utf-8'x"],
	...["; name=a; filename*=utf-8''%", "; name=a; filename=x; filename=y"],
	...[
		"; name=a; name=b",
		"; name=a/b",
		"; name=a;filename=b.wav",
		"; name=`a`",
	],
]) {
	add(whole(field(rest, "RIFF\r\n\x00\xff")));
}
for (const head of [
	...["", "X", "X: y", ": y", "X y: z", " X : y", "X\xe9: y", "X`: y", "X:"],
	...[
		"Content-Type: Audio/WAV; Codecs=1",
		"content-type:audio/\xe9",
		"content-type:\t a \t",
	],
	...[
		"content-type: a\x01",
		"content-type:",
		"Content-Transfer-Encoding: base64",
	],
	...[
		"content-transfer-encoding: BASE64",
		"content-transfer-encoding: base64 ",
	],
	...[
		"Content-Disposition: attachment; name=q",
		"Content-Disposition: Form-Data; name=q",
	],
	...["Content-Disposition: form-data", "X: a\nb: c", "X: a\rb: c"],
]) {
	add(
		whole(
			part(
				`Content-Disposition: form-data; name=a; filename=b\r\n${head}`,
				"UklG Rg-_=x",
			),
		),
	);
	add(
		whole(part(`${head}\r\nContent-Disposition: form-data; name=a`, "UklGRg")),
	);
}
for (const body of [
	...[
		"",
		"--B",
		"--B--",
		"--B--x",
		"--B\r\n",
		"--B\n",
		"x--B--",
		"--B\r\n\r\n--B--",
	],
	`junk\r\n${whole(field("; name=a"))}more`,
	whole(
		field("; name=a", ""),
		field("; name=a", "\r\n"),
		field("; name=b", "--"),
	),
	`${field("; name=a")}--C--`,
	`${field("; name=a", "x B y")}--B--`,
	`${field("; name=a", "B")}--B--`,
	`${field("; name=a", "xxB")}--B--`,
	`${field("; name=a", "\r\n--")}--B--`,
	`${field("; name=a")}--B`,
	`${field("; name=a")}--B \r\n`,
	field("; name=a"),
	field("; name=a").slice(0, -2) + "--B--",
	field("; name=a").replaceAll("\r\n", "\n") + "--B--",
	whole(field("; name=a", "\xef\xbb\xbfx\xc3")),
	whole(...times(5, (_, i) => field(`; name=k${i % 2}[]`, `${i}`))),
]) {
	add(body);
}
// Pieces of forms at random.
const PIECES = [
	...[
		"--B",
		"--B",
		"--B\r\n",
		"\r\n--B",
		"\r\n",
		"\r\n\r\n",
		"--",
		"B",
		"\r",
		"\n",
		" ",
	],
	...[
		"Content-Disposition: form-data",
		"; name=a",
		'; name="b"',
		"; filename=c",
		";",
	],
	...["Content-Type: a/b\r\n", "x", ":", "\xe9", '"', "=", "*", "utf-8''%41"],
];
const good = whole(
	field("; name=a", "1"),
	field('; name="b"; filename="c.wav"', "2"),
);
for (const _ of times(500)) {
	const at = random(good.length);
	add(
		good.slice(0, at) +
			(random(2) ? pick(PIECES) : "") +
			good.slice(at + random(4)),
	);
}
for (const _ of times(300)) {
	add(`--B\r\n${times(2 + random(9), () => pick(PIECES)).join("")}--B--`);
}

const latin1 = (bytes) => Buffer.from(bytes).toString("latin1");
const recorded = [];
for (const [type, body] of cases) {
	let result;
	try {
		const form = await bufferToFormData(Buffer.from(body, "latin1"), type);
		result = [];
		for (const [name, value] of form) {
			result.push(
				typeof value === "string"
					? [name, value]
					: [name, latin1(await value.arrayBuffer()), value.name, value.type],
			);
		}
	} catch (error) {
		result = error.message;
	}
	recorded.push([type, body, result]);
}
writeFileSync(
	`${process.env.TESTDATA}/audio-forms.json`,
	`${JSON.stringify(recorded)}\n`,
);
