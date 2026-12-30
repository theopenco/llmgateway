// What the compiled TypeScript reads out of the answers of image APIs, the completion it writes for them, and
// the drawings it finds in texts. Needs nothing running.
import { writeFileSync } from "node:fs";

const load = async (path) =>
	await import(new URL(`../../../../${path}`, import.meta.url).href);
const { logger } = await load("packages/logger/dist/index.js");
for (const level of ["debug", "info", "warn", "error"]) {
	logger[level] = () => {};
}
/** The counts in the warning that Alibaba drew more or fewer pictures than it says. */
let warned = null;
logger.warn = (_, fields) => {
	if (fields?.deliveredImages !== undefined) {
		warned = `${fields.reportedImages} ${fields.deliveredImages}`;
	}
};
const tool = async (name) => await load(`apps/gateway/dist/chat/tools/${name}`);
const { parseProviderResponse } = await tool("parse-provider-response.js");
const { transformResponseToOpenai } = await tool(
	"transform-response-to-openai.js",
);
const { collapseImageGenSse } = await tool("collapse-image-gen-sse.js");
const { readTencentImageBody } = await tool("read-tencent-image-body.js");
const { bufferedSseData } = await tool("extract-sse-event-data.js");
const { extractSvgImages } = await tool("extract-svg-images.js");
const { svgCanvas } = await load(
	"packages/actions/dist/prepare-svg-only-input.js",
);

const NOW = 1_700_000_000_123;
Date.now = () => NOW;

let state = 1;
const random = (below) => {
	state = (state * 48271) % 2147483647;
	return state % below;
};
const pick = (list) => list[random(list.length)];

const PNG = "iVBORw0KGgoAAAANSUhEUg==";
const JPEG = "/9j/4AAQSkZJRg==";
const SVG = Buffer.from("<svg xmlns='x'></svg>").toString("base64");
const USAGE = {
	input_tokens: 40,
	output_tokens: 1000,
	total_tokens: 1040,
	input_tokens_details: { text_tokens: 10, image_tokens: 30, cached_tokens: 5 },
	output_tokens_details: { image_tokens: 990 },
};
const url = (n) => ({ url: `https://a.example/${n}.png` });
const SHARED = [
	{},
	{ data: [] },
	{ data: null },
	{ data: {} },
	{ usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } },
	{ created: 5, data: [url(1)] },
	{ data: [url(1), { url: 5 }, {}, "x", url(2)] },
	{ data: [...Array(18).keys()].map(url) },
	{ created: "x", data: [url(1), url(2)], usage: USAGE },
	{ error: { message: "no" } },
];
const chunk = (rest) => ({ object: "image.chat.completion.chunk", ...rest });
const frame = (rest) =>
	chunk({
		choices: [{ delta: { image: url("t") }, finish_reason: "stop" }],
		...rest,
	});
const dash = (content, finish_reason, usage) => ({
	output: { choices: [{ message: { content }, finish_reason }] },
	usage,
});
const ANSWERS = {
	openai: [
		{ created: 7, data: [{ b64_json: PNG }], usage: USAGE },
		{ data: [{ b64_json: JPEG, url: "x" }, { b64_json: SVG }, url(3)] },
		{ data: [{ b64_json: "AAAA" }], usage: { input_tokens: 3 } },
		{ data: [{ revised_prompt: "a" }], usage: USAGE },
		...[
			{ model: "m", input_tokens: 5, output_tokens: 6.5 },
			{ input_tokens: 0, output_tokens: 1, reasoning_tokens: 2 },
			{ model: "m", input_tokens: 0, output_tokens: -1 },
			{ model: 3, input_tokens: "4", output_tokens: 1 },
			"x",
		].map((svg_usage) => ({ data: [{ b64_json: SVG }], svg_usage })),
	],
	minimax: [
		{ data: [url(1), { error: { code: 1026 } }], usage: USAGE },
		{ data: [{ error: { code: "1027" } }], usage: USAGE },
		{ data: [{ error: { code: 1 } }, null, { url: "" }, { url: 3 }] },
	],
	alibaba: [
		dash([{ image: "https://a.example/q.png" }, { text: "t" }], "stop", {
			output_image_type: "qima_output_2k",
		}),
		dash([{ image: "https://a.example/q.png" }], null, {
			output_image_type: "_4k",
		}),
		dash([{ image: "https://a.example/q.png" }], "length", {
			output_image_type: "x2k",
		}),
		// Qwen puts every picture into one choice, Wan has a choice for each.
		dash(
			[1, 2, 3].map((n) => ({ image: `https://a.example/${n}.png` })),
			"stop",
		),
		{
			output: {
				choices: [
					{ finish_reason: "failed", message: { content: [{ text: "no" }] } },
					...[1, 2].map((n) => ({
						finish_reason: "stop",
						message: { content: [{ image: `https://a.example/${n}.png` }] },
					})),
					{ finish_reason: "failed", message: {} },
				],
			},
			request_id: "r-2",
		},
		...[{ output_image_count: 1 }, { image_count: 1 }, { image_count: 2 }].map(
			(usage) => dash([{ image: "https://a.example/q.png" }], "stop", usage),
		),
		dash([{ image: "https://a.example/q.png" }], "stop", {
			output_image_count: 2,
			image_count: 1,
		}),
		dash([{ text: "no" }], "stop", { output_image_count: 1 }),
		dash([{ text: "only " }, { text: "words" }], "stop"),
		dash([], "stop"),
		dash("text", "stop"),
		{ output: { choices: [] }, request_id: "r-1" },
	],
	"fal-ai": [
		{ images: [url(1), url(2)], has_nsfw_concepts: [false, true] },
		{ images: [url(1)], has_nsfw_concepts: [true] },
		{ images: [url(1)], has_nsfw_concepts: ["true"] },
		{ images: [{ url: null }, null], has_nsfw_concepts: [] },
		{ images: [] },
	],
	tencent: [
		frame({ tokenhub_usage: { total_tokens: 20000 } }),
		frame({ usage: { total_tokens: 7 } }),
		frame({}),
		chunk({ error: { code: "content_filter" }, choices: [] }),
		chunk({ error: { code: "x" }, usage: { total_tokens: 5 } }),
		chunk({ choices: [{ delta: {} }] }),
	],
	xai: [],
	zai: [],
	bytedance: [],
	meta: [{ created: 7, data: [{ b64_json: JPEG }], usage: USAGE }],
};

const read = (provider, json, edit) => {
	warned = null;
	const content = edit ? [{ type: "image_url", image_url: url(0) }] : "a";
	const parsed = parseProviderResponse(provider, "m", json, [
		{ role: "user", content },
	]);
	const served =
		provider === "alibaba" && typeof json.usage?.output_image_type === "string"
			? json.usage.output_image_type.match(/_(\d+k)$/i)?.[1]?.toUpperCase()
			: undefined;
	const written = transformResponseToOpenai(
		provider,
		"m",
		structuredClone(json),
		parsed.content,
		parsed.reasoningContent,
		parsed.finishReason,
		...[parsed.promptTokens, parsed.completionTokens, parsed.totalTokens],
		...[parsed.reasoningTokens, parsed.cachedTokens, parsed.toolResults],
		...[parsed.images, "m", provider, "m"],
	);
	const { id, object, created, choices } = written;
	return {
		images: parsed.images.map((image) => image.image_url.url),
		content: parsed.content,
		finish: parsed.finishReason,
		counts: [
			...[parsed.promptTokens, parsed.completionTokens, parsed.totalTokens],
			parsed.cachedTokens,
			...[parsed.imageInputTokens, parsed.imageOutputTokens],
		],
		author: parsed.svgAuthorUsage,
		served,
		warned,
		written: choices
			? JSON.stringify({
					...{ id, object, created, model: null, choices },
					...{ usage: null, metadata: null },
				})
			: null,
	};
};

const answers = [];
for (const [provider, own] of Object.entries(ANSWERS)) {
	for (const json of [...SHARED, ...own]) {
		const edit = answers.length % 2 === 1;
		const body = JSON.stringify(json);
		answers.push({ provider, body, edit, ...read(provider, json, edit) });
	}
}

const event = (json) => `data: ${JSON.stringify(json)}\n\n`;
const partial = { type: "image_generation.partial_image", b64_json: PNG };
const done = {
	type: "image_generation.completed",
	b64_json: PNG,
	created_at: 9,
	usage: USAGE,
};
const collapsed = [
	event(partial) + event(done),
	`event: x\r\ndata: ${JSON.stringify(done)}\r\n\r\ndata: [DONE]\r\n\r\n`,
	event({ ...done, type: "image_edit.completed", created_at: "9" }),
	event({ ...done, usage: 3 }),
	event({ ...done, b64_json: "" }),
	event({ type: "image_generation.completed" }),
	event({ type: "error", message: "m", code: 5 }) + event(partial),
	event({ type: "error", error: { message: 'é"', code: "c", type: "t" } }),
	event({ error: "text" }),
	event({ type: "error", error: "" }),
	event({ error: { code: "c" } }) + event(done),
	event({ ...partial, error: { message: "in a partial" } }),
	event(partial),
	": ping\n\ndata: {broken\n\n",
	"data: [1]\n\ndata: 3\n\ndata: null\n\n",
	JSON.stringify(done),
	`data: {"type":"image_generation.completed",\ndata: "b64_json":"${JPEG}"}\n`,
	"",
].map((text, at) => {
	const result = collapseImageGenSse(text);
	return "error" in result
		? { text, failed: JSON.stringify(result.error) }
		: {
				text,
				edit: at % 2 === 1,
				size: result.size,
				...read("openai", result.json, at % 2 === 1),
			};
});

const tencent = [
	`\n ${JSON.stringify(frame({ usage: { total_tokens: 4 } }))} `,
	event(chunk({ choices: [{ delta: {} }] })) + event(frame({})),
	event(frame({ usage: { total_tokens: 1 } })) +
		event(chunk({ usage: { total_tokens: 8 }, choices: [] })) +
		event(chunk({ tokenhub_usage: { total_tokens: 9 } })),
	event(chunk({ error: { code: "content_filter" } })) + event(chunk({})),
	event(frame({})) + event(chunk({ error: { code: "late" } })),
	`${event(chunk({ usage: { total_tokens: 5 } }))}data: [DONE]\n\n`,
	"",
	"data: {broken\n\n",
	": only a comment\n\n",
].map((text) => {
	try {
		return { text, ...read("tencent", readTencentImageBody(text), false) };
	} catch {
		return { text, fails: true };
	}
});

const LINES = [
	...["data: {", 'data: {"a":1}', "data: [", "data:]", 'data: "b":2', "data:"],
	...["", "", "data: }", "data: [DONE]", "data:  1,", "event: x", ": c"],
	...['data: "a":', "data: [2]", " data: 1", "data: é\u00a0", "data"],
];
const streams = Array.from({ length: 160 }, () => {
	let text = "";
	for (let left = random(9); left > 0; left--) {
		text += pick(LINES) + pick(["\n", "\n", "\r\n", "\r"]);
	}
	return [text, [...bufferedSseData(text)]];
});

const PIECES = [
	...[
		"<svg>",
		"<svg a='1'>",
		"<SVG/>",
		"<svg/>",
		"</svg>",
		"</svg >",
		"</SVG>",
	],
	...["<!--", "-->", "<![CDATA[", "]]>", "\n```\n", "\n```svg\n", "\n````\n"],
	...["x", "é", "<svg", ">", "<", "\n", " ``` a`\n", "<g>", "<svgx>", "\ud83d"],
];
const drawings = Array.from({ length: 260 }, () => {
	let text = "";
	for (let left = 2 + random(12); left > 0; left--) {
		text += pick(PIECES);
	}
	return [text, extractSvgImages(text).map((image) => image.image_url.url)];
});
const canvases = [];
for (const size of [undefined, "1024x768", "10X20", "0x0", "1920*1080", "1K"]) {
	for (const ratio of [
		...[undefined, "16:9", "4:3", "1:0", "0.5:1", "1.:2", "auto", "3:7", "1:2"],
	]) {
		const canvas = svgCanvas(size, ratio);
		canvases.push([
			size ?? null,
			ratio ?? null,
			canvas ? [canvas.width, canvas.height] : null,
		]);
	}
}

writeFileSync(
	`${process.env.TESTDATA}/image-answers.json`,
	`${JSON.stringify({ answers, collapsed, tencent, streams, drawings, canvases })}\n`,
);
process.exit(0);
