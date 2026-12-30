// The bodies the compiled TypeScript builds for every kind of image API, and what it makes of data URLs,
// base64 and the first bytes of pictures. Needs nothing running.
import { writeFileSync } from "node:fs";

import { describe, imageBody } from "../../scripts/export/images.mjs";

const load = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);
const { models, expandAllProviderRegions } = await load("models/dist/index.js");
const { logger } = await load("logger/dist/index.js");
const { parseDataUrl } = await load("actions/dist/parse-data-url.js");
const { imageFormatFromBase64, imageMimeType, sniffRasterImageMimeType } =
	await load("actions/dist/image-format.js");
for (const level of ["debug", "info", "warn", "error"]) {
	logger[level] = () => {};
}

/** The same numbers in every run. */
let state = 1;
const random = (below) => {
	state = (state * 48271) % 2147483647;
	return state % below;
};
const pick = (list) => list[random(list.length)];

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const JPEG = "data:image/jpeg;base64,/9j/4AAQ";
const picture = (url) => ({ type: "image_url", image_url: { url } });
const text = (value) => ({ type: "text", text: value });
const user = (content) => [{ role: "user", content }];

const MESSAGES = {
	plain: user("a cat"),
	empty: user(""),
	"no user": [{ role: "system", content: "x" }],
	"last user counts": [
		...user([text("first"), picture(PNG)]),
		{ role: "assistant", content: "ok" },
		...user('second "é"\r\nline\rthree\u2028 \ud83d'),
		{ role: "assistant", content: "done" },
	],
	parts: user([text("one"), text(""), text("two\n")]),
	"one picture": user([text("edit"), picture(PNG)]),
	"two pictures": user([picture(JPEG), text("mix"), picture(PNG), text("b")]),
	"many pictures": user([text("many"), ...Array(11).fill(picture(PNG))]),
	"picture alone": user([picture(PNG), picture("")]),
};
/** Not for Meta, which gets pictures of the `contents` area's making, nor what would be fetched. */
const ODD = {
	"odd types": user([
		text("x"),
		...[
			"data:IMAGE/SVG+xml;charset=utf-8;base64,PHN2Zz4=",
			"DATA:,a%20b%C3%A9%F0%9F%98%80c",
			"data:image;base64,YQ",
			"data:image/;base64,YWJj ZGVm",
			'data:image/a"b/c;base64,YWJj-_=x',
			"data:imagé/ü,plain",
			"data:image/png;BASE64,Y",
		].map(picture),
	]),
	"bad escape": user([picture("data:image/png,%zz")]),
	"cut escape": user([picture("data:image/png,a%2")]),
	"half a character escaped": user([picture("data:image/png,%C3x%A9")]),
	"half a pair escaped": user([picture("data:image/png,%ED%A0%80")]),
};
const REMOTE = {
	remote: user([text("r"), picture("https://a.example/x.png?a=1&b")]),
	"two remote": user([
		picture("http://a.example/1"),
		picture("https://a.example/2"),
	]),
};

const SIZES = [
	...["", "auto", "1K", "2k", "4K", "1.5K", "0.5K", " 2K ", "4\u212a"],
	...["1024x1024", "1536x1024", "1024X1536", "1024*768", "2048x2048"],
	...["2049x2048", "3840x2160", "4096x4096", "1537 x 10", "10 * 1537"],
	...["99999999999999999999x3", "0x0", "x", "12x", "1024x1024x2", "768x1344"],
	...["3000X2000", "2048X2048"],
];
const RATIOS = [
	...["", "auto", "1:1", "16:9", "3840:2160", "0:4", "4:0", "1.5:1", "7:5"],
	...["1400:1000", ":", "9999999999999999999999:3", "a:b", "2:1", "1:3"],
];
const OPTIONS = {
	aspect_ratio: RATIOS,
	image_size: SIZES,
	image_quality: ["low", "medium", "high", "xhigh", "max", "auto"],
	moderation: ["auto", "low"],
	complexity: ["low", "medium", "high"],
	background: ["auto", "opaque", "transparent", "red", ""],
	output_format: ["png", "jpeg", "jpg", "webp", "svg", "gif", "PNG", ""],
	frame_count: [2, 16],
	frame_duration_ms: [20, 2000],
	svg: [
		null,
		{ model: "m" },
		{ model: 'é"', reasoning: null },
		{ model: "m", reasoning: { effort: "high" } },
		{ model: "m", reasoning: { effort: null } },
	],
	output_compression: [0, 55.5, -1],
	n: [0, 1, 2, 4, 1.5, -1],
	seed: [0, 42, -7, 1e21],
};
const configs = [undefined, {}];
for (const [key, values] of Object.entries(OPTIONS)) {
	for (const value of values) {
		configs.push({ [key]: value });
	}
}
for (let i = 0; i < 14; i++) {
	const config = {};
	for (const [key, values] of Object.entries(OPTIONS)) {
		if (random(3) === 0) {
			config[key] = pick(values);
		}
	}
	configs.push(config);
}

const cases = [];
const add = (kind, group, config, safety) => {
	for (const [name, messages] of Object.entries(group)) {
		cases.push({ kind, name, messages, config, safety });
	}
};
add("all", MESSAGES, { image_size: "1024x1024" });
add("odd", ODD, undefined);
add("remote", REMOTE, { image_size: "2K", n: 1 });
for (const [at, config] of configs.entries()) {
	const name = pick(["plain", "one picture", "two pictures", "parts"]);
	cases.push({
		kind: "all",
		name: `config ${at}, ${name}`,
		messages: MESSAGES[name],
		config,
		safety: at % 5 === 0 ? "user-1" : undefined,
	});
}
for (const messages of [MESSAGES.plain, MESSAGES["one picture"]]) {
	for (const [at, size] of SIZES.entries()) {
		const config = { image_size: size, aspect_ratio: RATIOS[at % 15] };
		cases.push({ kind: "all", name: `size ${size}`, messages, config });
	}
}
// A markup is only sent along with a picture to edit.
cases.push({
	kind: "all",
	name: "markup",
	messages: MESSAGES["one picture"],
	config: { markup: { image_url: PNG }, frame_count: 3, n: 2 },
});

const kinds = new Map();
for (const model of models) {
	for (const mapping of expandAllProviderRegions(model.providers)) {
		const traits = await describe(model, mapping);
		// The Responses API has its bodies from `responses`, which has a part of its own.
		if (!traits || traits.api === "responses") {
			continue;
		}
		const key = JSON.stringify(traits);
		if (!kinds.has(key)) {
			kinds.set(key, { model, mapping, traits: JSON.parse(key) });
		}
	}
}

const written = async (body) => {
	if (!(body instanceof FormData)) {
		return { json: JSON.stringify(body) };
	}
	const request = new Request("http://a.example", { method: "POST", body });
	const boundary = request.headers.get("content-type").split("boundary=")[1];
	const bytes = Buffer.from(await request.arrayBuffer());
	// The number undici draws would change the file with every run.
	const form = bytes
		.toString("latin1")
		.replaceAll(boundary, "----formdata-undici-000000000042");
	return { form: Buffer.from(form, "latin1").toString("base64") };
};

const bodies = [];
for (const { model, mapping, traits } of kinds.values()) {
	const isFetching = traits.api === "openai" || traits.api === "meta";
	const results = [];
	for (const { kind, messages, config, safety } of cases) {
		if (
			(kind === "odd" && traits.api === "meta") ||
			(kind === "remote" && isFetching) ||
			// Only chat's own checks keep this from the others.
			(config?.markup && traits.api !== "openai")
		) {
			results.push(null);
			continue;
		}
		try {
			const body = await imageBody(model, mapping, messages, config, safety);
			results.push(await written(body));
		} catch (error) {
			results.push({ refused: error.message, name: error.name });
		}
	}
	bodies.push({
		provider: mapping.providerId,
		model: model.id,
		external: mapping.externalId,
		traits,
		results,
	});
}

const latin = (value) => Buffer.from(value, "latin1").toString("base64");
const b64 = (value) => Buffer.from(value).toString("base64");
const heads = [
	...["\x89PNG\r\n\x1a\n", "\x89PNG\r\n\x1a", "\xff\xd8\xff", "\xff\xd8"],
	...["RIFFabcdWEBP", "RIFFabcdWEBx", "GIF87a", "GIF89a!", "GIF88a", "BM", ""],
].map(latin);
const documents = [
	...["<svg>", "<SVG ", "<svg/", "<svgx>", "<svg", "\ufeff<svg>", " \n<svg\t"],
	"<?xml version='1.0'?><svg>",
	"<?xml version='1.0'><svg>",
	"<?xml?>\n<!-- a > b --><!DOCTYPE svg PUBLIC 'x'>\u00a0<svg >",
	...["<!-- a <svg>", "<!--><svg>-->", "<!--> --> <svg>", "<!DOCTYPE<svg>"],
	...["<?XML ?><svg>", "<html><svg>", "<?xml", "<!--", "<!DOCTYPE"],
	`<!--${"x".repeat(1600)}--><svg>`,
	`<!--${"x".repeat(1520)}--><svg>`,
].map(b64);
const formats = [...heads, ...documents].map((data) => [
	data,
	imageFormatFromBase64(data)
		? imageMimeType(imageFormatFromBase64(data))
		: null,
	sniffRasterImageMimeType(Buffer.from(data, "base64")) ?? null,
]);

const ALPHABET = "ABCabcxyz0189+/-_=\n !é\u0141\u013d\u4141\u{1f600}";
const base64 = Array.from({ length: 220 }, (_, at) => {
	const letters = [...ALPHABET].slice(0, at % 3 === 0 ? 17 : undefined);
	let value = "";
	for (let left = random(24); left > 0; left--) {
		value += pick(letters);
	}
	return [value, Buffer.from(value, "base64").toString("hex")];
});
const urls = [
	...["data:,", "data:", "dat", "daté,x", "DATA:a;b;BASE64,x,y", "https://a,b"],
	...["data:;base64,x", "data:base64,x", "data:a;base64;b,x", "data:é;é,é"],
].map((url) => [url, parseDataUrl(url)]);

writeFileSync(
	`${process.env.TESTDATA}/image-bodies.json`,
	`${JSON.stringify({ cases: cases.map(({ name, messages, config, safety }) => ({ name, messages, config, safety })), bodies, formats, base64, urls })}\n`,
);
