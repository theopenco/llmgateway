// Whole requests to the compiled /v1/images/generations and /v1/images/edits with a chat that answers what this file makes
// up: what is refused and logged, which chat is asked, and what becomes of its answer. Pictures are data URLs only; the ones
// that have to be fetched are compared in parity/corpus/image-endpoints.mjs. Writes images-cases.json and
// src/images_rules.blood.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";

import { gateway, load, pick, random, stage } from "../audio/load.mjs";
import { exportSchemas } from "../zod/export.mjs";

let asked;
let reply;
globalThis.imagesApp = {
	request: async (_path, init) => {
		asked = init.body;
		return new Response(reply.text, { status: reply.status });
	},
};
registerHooks({
	load: (url, context, next) =>
		url.endsWith("/apps/gateway/dist/app.js")
			? {
					format: "module",
					shortCircuit: true,
					source: "export const app = globalThis.imagesApp;",
				}
			: next(url, context),
});

const { images, imageGenerationsRequestSchema, imageEditsRequestSchema } =
	await gateway("images/images");
const { GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE } = await load(
	"packages/shared/dist/index.js",
);
const { models } = await load("packages/models/dist/index.js");

writeFileSync(
	new URL("../../src/images_rules.blood", import.meta.url),
	exportSchemas({
		namespace: "gateway.images_rules",
		by: "golden/images/cases.mjs",
		schemas: {
			GENERATION: imageGenerationsRequestSchema,
			EDIT: imageEditsRequestSchema,
		},
		// `validateImageAnimation`, the only function in both; zod hides it behind one of its own.
		functions: { animation: (source) => source.includes("payload.addIssue") },
	}),
);

Object.assign(stage, {
	key: { id: "key", status: "active", projectId: "project", createdBy: "u" },
	project: {
		id: "project",
		organizationId: "org",
		status: "active",
		mode: "credits",
	},
	organization: {
		id: "org",
		kind: "default",
		status: "active",
		credits: "1",
		devPlan: "none",
		chatPlan: "none",
	},
});

const b64 = (text) => Buffer.from(text, "latin1").toString("base64");
const PNG = b64("\x89PNG\r\n\x1a\nxxxxxxxxxx");
const JPEG = b64("\xff\xd8\xff\xe0xxxxxxxxxxxx");
const WEBP = b64("RIFF1234WEBPxxxx");
const GIF = b64("GIF89axxxxxxx");
const SVG = b64('<?xml version="1.0"?><svg xmlns="x"></svg>');
const JUNK = b64("nothing of the kind");
const TYPES = { png: PNG, jpeg: JPEG, webp: WEBP, gif: GIF, "svg+xml": SVG };
const urlOf = (type) => `data:image/${type};base64,${TYPES[type] ?? JUNK}`;
const maybe = (chance, make) => (random(100) < chance ? make() : undefined);

const cases = [];
async function run(kind, headers, body, answer) {
	asked = undefined;
	reply = answer;
	stage.rows.length = 0;
	const response = await images.request(`/${kind}`, {
		method: "POST",
		headers: { authorization: "Bearer k", ...headers },
		body,
	});
	const text = await response.text();
	const row = stage.rows.at(-1);
	const isText = typeof body === "string";
	cases.push({
		kind,
		type: headers["content-type"],
		...(isText ? { body } : { bytes: Buffer.from(body).toString("base64") }),
		...(asked === undefined ? {} : { reply: [answer.status, answer.text] }),
		status: response.status,
		answer: text.replace(/"created":\d+/, '"created":0'),
		asked,
		row: row && {
			usedModel: row.usedModel,
			requestedModel: row.requestedModel,
			messages: row.messages,
			responseSize: row.responseSize,
			errorDetails: row.errorDetails,
			params: row.params,
		},
	});
}

const JSON_TYPE = { "content-type": "application/json" };
const generate = async (body, answer = good(), headers = JSON_TYPE) =>
	await run("generations", headers, JSON.stringify(body), answer);
const edit = async (body, answer = good(), headers = JSON_TYPE) =>
	await run("edits", headers, JSON.stringify(body), answer);

const USAGE = {
	prompt_tokens: 12,
	completion_tokens: 1300,
	total_tokens: 1312,
	prompt_tokens_details: { cached_tokens: 0, image_tokens: 5 },
	completion_tokens_details: { image_tokens: 1290 },
	cost: 0.0391,
	cost_details: {
		total_cost: 0.0391,
		input_cost: 0.0001,
		web_search_cost: null,
	},
};
function completion(message, more = {}) {
	return {
		id: "c-1",
		object: "chat.completion",
		created: 1,
		model: "m",
		choices: [
			{
				index: 0,
				message: { role: "assistant", content: null, ...message },
				finish_reason: "stop",
			},
		],
		usage: USAGE,
		metadata: { used_provider: "openai" },
		...more,
	};
}
const ok = (value) => ({ status: 200, text: JSON.stringify(value) });
const pictures = (...urls) => ({
	images: urls.map((url) => ({ type: "image_url", image_url: { url } })),
});
const GOOD = Array.from({ length: 14 }, () =>
	ok(
		completion(
			pictures(
				...Array.from({ length: 1 + random(3) }, () =>
					urlOf(pick(["png", "png", "jpeg", "webp", "svg+xml", "gif", "x"])),
				),
			),
			{
				metadata: {
					used_provider: pick(["openai", "azure", "google-ai-studio", "meta"]),
				},
				...(random(5) ? {} : { usage: undefined }),
			},
		),
	),
);
const good = () => pick(GOOD);

// Every model that draws, asked for everything its mappings limit ----------------------------------

const drawing = models.filter((model) => model.output?.includes("image"));
const SIZES = [
	"1024x1024",
	"1536x1024",
	"1024x1536",
	"1792x1024",
	"1024x1792",
].concat(
	...[["2K", "4k", "0.5K", "auto", "", "1K", "8K", "1000*1000", "100X200"]],
	...[["1024 x 1024", "small", "2048x2048", "007x7", "٣x٣", "2.K"]],
);
const RATIOS = ["1:1", "16:9", "4:5", "9:21", "", "auto", "7:3"];
const QUALITIES = [
	"standard",
	"hd",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"auto",
];
const FORMATS = ["png", "jpeg", "webp", "svg", "gif"];
const SVG_OPTIONS = [
	null,
	{ model: "author" },
	{ model: "author", reasoning: { effort: "low" }, more: 1 },
	{ model: "author", reasoning: { effort: null } },
	{ model: "author", reasoning: null },
];
const wish = (isEdit) => {
	const format = maybe(35, () => pick(FORMATS));
	return {
		n: maybe(35, () => 1 + random(4)),
		size: maybe(50, () => pick(SIZES)),
		quality: maybe(35, () => pick(isEdit ? QUALITIES.slice(2) : QUALITIES)),
		aspect_ratio: maybe(25, () => pick(RATIOS)),
		complexity: maybe(8, () => pick(["low", "medium", "high"])),
		moderation: maybe(10, () => pick(["auto", "low"])),
		background: maybe(20, () => pick(["transparent", "opaque", "auto"])),
		output_format: format,
		svg: maybe(format === "svg" ? 60 : 4, () => pick(SVG_OPTIONS)),
		frame_count: format === "gif" ? maybe(60, () => 2 + random(15)) : undefined,
		frame_duration_ms: format === "gif" ? maybe(40, () => 100) : undefined,
		output_compression: maybe(format === "gif" ? 5 : 12, () => random(101)),
		service_tier: maybe(8, () => pick(["auto", "default", "flex", "priority"])),
		safety_identifier: maybe(8, () =>
			pick(["user-1", "", null, "😀".repeat(128)]),
		),
		user: maybe(12, () => pick(["user-2", 5, "x".repeat(129), ""])),
	};
};
const PROMPTS = ["A cat", 'Zoë 😀\n"two"', "a\ud83d", " "];
for (const model of drawing) {
	const providers = model.providers.map(({ providerId }) => providerId);
	const names = [model.id, `${pick(providers)}/${model.id}`];
	for (let n = 0; n < 4; n++) {
		const name = pick(names) + (random(12) ? "" : ":us-east-1");
		await generate({
			prompt: pick(PROMPTS),
			model: name,
			...(n === 0 ? {} : wish(false)),
			style: maybe(20, () => pick(["vivid", "natural"])),
		});
		await edit({
			images: Array.from({ length: random(16) ? 1 + random(3) : 15 }, () => ({
				image_url: urlOf(pick(["png", "jpeg"])),
			})),
			prompt: pick(PROMPTS),
			model: name,
			...(n === 0 ? {} : wish(true)),
			input_fidelity: maybe(15, () => pick(["high", "low"])),
			markup: maybe(10, () => ({ image_url: urlOf("png"), more: 1 })),
		});
	}
}

// Which models -------------------------------------------------------------------------------------

const MODEL = "gemini-3-pro-image";
const cat = { prompt: "A cat" };
const picture = { images: [{ image_url: urlOf("png") }] };
for (const model of [
	...[
		"auto",
		"llmgateway/auto",
		"",
		"llmgateway/custom",
		"custom",
		"openai/auto",
	],
	...["dynamic/route", "dynamic/", "nobody/gpt-image-2.6-flare", `/${MODEL}`],
	...[
		"gpt-4o-mini",
		"openai/gpt-4o-mini",
		"openai/gpt-4o-mini:eu",
		"gpt-4o-mini:eu",
	],
	...[
		"text-embedding-3-small",
		"sora-2",
		"no-such-model",
		"openai/no-such-model",
	],
	...[
		`google-vertex/${MODEL}:a:b`,
		`openai/${MODEL}`,
		"omni-moderation-latest",
	],
	...["openai/openai/gpt-image-2.6-flare", "a\ud83db", null, 5, undefined],
]) {
	await generate({ ...cat, model });
	await edit({ ...cat, ...picture, model });
	await edit({ ...cat, ...picture, model, output_format: "webp" });
}

// Bodies that are not what they should be ----------------------------------------------------------

const WRONG = [
	...[[], {}, null, "text", 5],
	{ prompt: "" },
	{
		prompt: 5,
		model: 5,
		n: 0,
		size: 5,
		quality: "best",
		response_format: "url",
	},
	{ ...cat, n: 11, style: "dull", moderation: "high", background: "red" },
	{ ...cat, n: 1.5, output_format: "tiff", output_compression: 101 },
	{ ...cat, frame_count: 3 },
	{ ...cat, frame_count: 1, frame_duration_ms: 5000, output_format: "gif" },
	{
		...cat,
		frame_duration_ms: 100,
		output_format: "png",
		output_compression: 3,
	},
	{ ...cat, frame_count: 3, output_format: "gif", output_compression: 3 },
	{ ...cat, svg: {}, output_format: "svg" },
	{ ...cat, svg: { model: "", reasoning: { effort: "most" } } },
	{ ...cat, safety_identifier: "😀".repeat(129), service_tier: "slow" },
	{ ...cat, safety_identifier: 5, user: "x", n: "2", aspect_ratio: null },
];
const OTHER_TYPES = [
	{},
	{ "content-type": "text/plain" },
	{ "content-type": "application/json;" },
	{ "content-type": "application/vnd.api+json" },
	{ "content-type": "text/plain; application/json" },
];
for (const body of WRONG) {
	await generate(body);
	await edit(body);
	await edit({ ...picture, ...body });
}
for (const headers of [JSON_TYPE, ...OTHER_TYPES]) {
	for (const kind of ["generations", "edits"]) {
		for (const body of ["", "{", "undefined", "\ufeff{}"]) {
			// Not as a string, which `Request` would give a content type.
			await run(kind, headers, Buffer.from(body), good());
		}
	}
	await generate({ ...cat, model: MODEL }, good(), headers);
	await edit({ ...cat, ...picture, model: MODEL }, good(), headers);
}
for (const image_url of [
	...[
		"",
		"text",
		"http://example.com/a.png",
		"HTTPS://",
		"https://",
		"ftp://a/b",
	],
	...[
		"data:image/png;base64,",
		"data:image/png;base64,%%",
		`data:image/png,${PNG}`,
	],
	...[`DATA:image/png;base64,${PNG}`, `data:text/plain;base64,${PNG}`],
	...[`data:image/png;base64, ${PNG}\n`, `data:image/PNG;base64,${PNG}`],
	...[
		`data:image/x!;base64,${PNG}`,
		`data:image/${"x".repeat(130)};base64,${PNG}`,
	],
	...[`data:image/svg+xml;base64,${SVG}`, `data:image/png;x=1;base64,${PNG}`],
	...[`data:image/png;base64,${PNG}é`, `data:image/a,b;base64,${PNG}`, null, 5],
	`data:image/png;base64,${"A".repeat(200)}`,
]) {
	await edit({ ...cat, images: [picture.images[0], { image_url }] });
}
await edit({ ...cat, images: [] });
await edit({
	...cat,
	images: Array.from({ length: 17 }, () => picture.images[0]),
});
for (const markup of [{ image_url: "" }, {}, null, { image_url: "x" }]) {
	await edit({
		...cat,
		...picture,
		markup,
		model: "openai/gpt-image-2.6-flare",
	});
}

// Forms --------------------------------------------------------------------------------------------

const BOUNDARY = "----golden";
const FORM = { "content-type": `multipart/form-data; boundary=${BOUNDARY}` };
function form(entries) {
	const parts = entries.flatMap(([name, value, type]) =>
		typeof value === "string"
			? [
					`--${BOUNDARY}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n`,
					value,
					"\r\n",
				]
			: [
					`--${BOUNDARY}\r\ncontent-disposition: form-data; name="${name}"; filename="a.png"\r\n`,
					type === undefined ? "\r\n" : `content-type: ${type}\r\n\r\n`,
					value,
					"\r\n",
				],
	);
	return Buffer.concat(
		[...parts, `--${BOUNDARY}--\r\n`].map((part) => Buffer.from(part)),
	);
}
const file = Buffer.from(PNG, "base64");
const image = ["image", file, "image/png"];
const prompt = ["prompt", "A cat"];
const GPT = ["model", "gpt-image-2.6-flare"];
const send = async (entries, headers = FORM) =>
	await run("edits", headers, form(entries), good());
for (const entries of [
	[],
	[prompt],
	[image],
	[["prompt", ""], image],
	[["prompt", file, "text/plain"], image],
	[["prompt", ""], ["prompt", "second"], image],
	[prompt, ["image", "text"]],
	[prompt, ["image", "text"], ["image[]", file, "image/png"]],
	[prompt, ["image[]", file, "image/png"], ["image[]", file, "image/jpeg"]],
	[prompt, ["file", file, "image/webp"]],
	[prompt, ["images", file, "image/png"]],
	[prompt, image, image],
	[prompt, ["image", file]],
	[prompt, ["image", file, ""]],
	[prompt, ["image", file, "IMAGE/PNG"]],
	[prompt, ["image", file, "application/octet-stream"]],
	[prompt, ["image", file, "image/png; x=1"]],
	[prompt, ["image", Buffer.alloc(0), "image/png"]],
	[prompt, image, ["mask", file, "image/png"]],
	[prompt, image, ["mask", "text"]],
	[prompt, image, GPT, ["markup", file, "image/png"]],
	[prompt, image, ["markup", file, "image/png"]],
	[prompt, image, GPT, ["markup", "text"]],
	[
		prompt,
		image,
		GPT,
		["markup", file, "image/png"],
		["mask", file, "image/png"],
	],
	[prompt, image, GPT, ["markup", file, "image/png"], ["mask", "text"]],
	[
		prompt,
		image,
		["model", ""],
		["n", ""],
		["size", ""],
		["output_compression", ""],
	],
	[
		prompt,
		image,
		["model", file, "text/plain"],
		["model", "x"],
		["n", file, "text/plain"],
	],
	...[
		"2",
		" 3px",
		"+2",
		"-1",
		"x",
		"0",
		"1e1",
		"2.9",
		"11",
		"0x2",
		"\u00a02",
	].map((n) => [prompt, image, GPT, ["n", n]]),
	...["80", "x", "1e1", " 5 ", "0x10", "101", "-0", "1.5", "Infinity", " "].map(
		(value) => [
			...[prompt, image, GPT, ["output_format", "jpeg"]],
			["output_compression", value],
		],
	),
	...["3", "x", "1", "0b11"].flatMap((value) =>
		["gif", "png"].map((format) => [
			...[prompt, image, GPT, ["output_format", format]],
			...[
				["frame_count", value],
				["frame_duration_ms", "100"],
			],
		]),
	),
	...[
		[
			["size", "1024x1024"],
			["quality", "high"],
			["moderation", "low"],
		],
		[
			["quality", "hd"],
			["complexity", "low"],
			["background", "red"],
		],
		[
			["background", "transparent"],
			["output_format", "png"],
			["aspect_ratio", "1:1"],
		],
		[
			["size", "1024x1024"],
			["size", "auto"],
			["service_tier", "flex"],
			["input_fidelity", "high"],
		],
		[
			["output_format", "svg"],
			["svg[model]", "author"],
			["svg[reasoning][effort]", "low"],
		],
		[
			["output_format", "svg"],
			["svg[model]", "author"],
			["svg[model]", "other"],
		],
		[
			["output_format", "svg"],
			["svg[reasoning][effort]", "most"],
		],
		[
			["output_format", "svg"],
			["svg[model]", file, "text/plain"],
		],
		[
			["output_format", "svg"],
			["svg[model]", "a"],
			["svg[reasoning][effort]", file, "text/plain"],
		],
		[["svg[model]", "author"]],
		[["user", "me"]],
		[
			["user", "me"],
			["safety_identifier", ""],
		],
		[
			["user", file, "text/plain"],
			["safety_identifier", "x"],
		],
		[["safety_identifier", "x".repeat(129)]],
	].map((more) => [prompt, image, GPT, ...more]),
]) {
	await send(entries);
}
for (const type of [
	`multipart/form-data;boundary="${BOUNDARY}"`,
	`Multipart/Form-Data; boundary=${BOUNDARY}`,
	`text/plain; multipart/form-data; boundary=${BOUNDARY}`,
	"multipart/form-data",
	"multipart/form-data; boundary=another",
	`application/json; multipart/form-data`,
]) {
	await send([prompt, image], { "content-type": type });
}
for (const body of [
	"prompt=a&image=b",
	"prompt=&prompt=x",
	"",
	"image=b",
	"prompt",
]) {
	await run(
		"edits",
		{
			"content-type": "application/x-www-form-urlencoded; multipart/form-data",
		},
		body,
		good(),
	);
	await run(
		"edits",
		{ "content-type": "application/x-www-form-urlencoded" },
		body,
		good(),
	);
}

// What the chat answers ----------------------------------------------------------------------------

const ANSWERS = [
	completion(
		pictures(urlOf("png"), urlOf("svg+xml"), urlOf("svg+xml"), urlOf("jpeg")),
	),
	completion(pictures(urlOf("svg+xml"))),
	completion(pictures(urlOf("png"), urlOf("jpeg"))),
	completion(
		pictures("data:image/png,abc", "data:image/png;base64,", "ftp://x", "", 5),
	),
	completion({
		images: [{}, { image_url: null }, { image_url: { url: urlOf("gif") } }],
	}),
	completion({
		images: "text",
		content: `![a](${urlOf("png")}) and ${urlOf("jpeg")}é`,
	}),
	completion({
		images: [],
		content: `data:image/png;base64,! data:image/${urlOf("png")}`,
	}),
	completion({ content: `x data:image/png,abc;base64,${PNG}==` }),
	completion({ content: "No picture." }),
	completion({ content: "" }),
	completion({ content: ["a"] }),
	completion({ content: null, images: null }),
	{ choices: [] },
	{},
	{ choices: [{ finish_reason: "content_filter" }] },
	{
		choices: [{ finish_reason: "content_filter", message: { content: "no" } }],
		usage: USAGE,
	},
	{
		choices: [
			{
				finish_reason: "content_filter",
				message: { content: GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE },
			},
		],
	},
	...[
		undefined,
		{},
		null,
		{ prompt_tokens: 3 },
		{
			prompt_tokens: 3,
			prompt_tokens_details: { image_tokens: 9 },
			completion_tokens: 2,
		},
		{
			prompt_tokens: null,
			completion_tokens: 4,
			total_tokens: null,
			cost: null,
		},
		{
			prompt_tokens: 1,
			completion_tokens_details: null,
			cost_details: {},
			cost: 1e-7,
		},
	].map((usage) => completion(pictures(urlOf("png")), { usage })),
	completion(pictures(urlOf("png")), { metadata: undefined }),
	completion(pictures(urlOf("png")), { metadata: { used_provider: "meta" } }),
].map(ok);
const error = (status, value) => ({
	status,
	text: typeof value === "string" ? value : JSON.stringify(value),
});
const FAILURES = [
	error(400, {
		error: { message: "No", type: "invalid_request_error", code: "x" },
	}),
	error(500, { error: { message: "No", type: "upstream_error" } }),
	error(500, { error: { message: "No", type: "gateway_error" } }),
	error(500, { error: { message: "No", type: null, code: "error" } }),
	error(500, {
		error: { message: "No", type: "other", code: "upstream_error" },
	}),
	error(500, { error: { message: "Error from provider x: 429" } }),
	error(500, { error: { message: "Broken", type: "server_error" } }),
	error(500, { error: "text", message: "outer" }),
	error(500, { error: { type: "upstream_error" } }),
	error(502, "<html>"),
	error(429, { message: "Slow down" }),
	error(503, "null"),
	error(404, "[]"),
	error(402, '"text"'),
	error(401, ""),
];
for (const answer of [...ANSWERS, ...FAILURES]) {
	await generate({ ...cat, model: MODEL }, answer);
	await edit({ ...cat, ...picture, model: MODEL }, answer);
	if (answer.status !== 200) {
		continue;
	}
	for (const output_format of FORMATS) {
		const isSvg = output_format === "svg";
		const model = isSvg ? "gemini-nano-banana-3" : MODEL;
		const more = { model, output_format, background: "opaque" };
		await generate({ ...cat, ...more, n: isSvg ? 1 : 2 }, answer);
		await edit(
			{ ...cat, ...picture, ...more, n: isSvg ? undefined : 3 },
			answer,
		);
	}
}
for (const background of ["transparent", "auto"]) {
	await edit({ ...cat, ...picture, background, quality: "auto", size: "auto" });
	await edit({ ...cat, ...picture, background, quality: "max", size: "2K" });
}

stage.organization = { ...stage.organization, kind: "devpass", devPlan: "pro" };
await generate(cat);
await edit({ ...cat, ...picture });
stage.organization = { ...stage.organization, devPlan: "none" };
await generate(cat);

// Every answer of a chat is in the file once, and most long texts as eight digits of their SHA-256. GOLDEN_FULL=1 writes them all.
const replies = [];
const short = (text, index) =>
	text === undefined ||
	text.length < 120 ||
	index % 16 === 0 ||
	process.env.GOLDEN_FULL
		? text
		: `#${createHash("sha256").update(text).digest("hex").slice(0, 8)}`;
const lines = cases.map((one, index) => {
	const text = one.reply && JSON.stringify(one.reply);
	if (text && !replies.includes(text)) {
		replies.push(text);
	}
	return JSON.stringify({
		...one,
		type: one.type === JSON_TYPE["content-type"] ? undefined : (one.type ?? ""),
		reply: text && replies.indexOf(text),
		asked: short(one.asked, index),
		answer: short(one.answer, index),
		row: short(one.row && JSON.stringify(one.row), index),
	});
});
writeFileSync(
	`${process.env.TESTDATA}/images-cases.json`,
	`{"at":${Date.now()},"replies":[\n${replies.join(",\n")}\n],"cases":[\n${lines.join(",\n")}\n]}\n`,
);
const count = (status) => cases.filter((one) => one.status === status).length;
process.stdout.write(
	`${cases.length} requests: ${count(200)} good, ${count(400)} refused, ${count(500)} broken; ${cases.filter(({ asked }) => asked).length} chats asked\n`,
);
process.exit(0);
