// image-endpoints/*: POST /v1/images/generations and /v1/images/edits with JSON and forms: what is refused and logged, the chat
// that is asked, the pictures that are fetched, and what becomes of its answer.
import { dropBeforeHeaders, reply, silence, stream } from "../lib/answers.mjs";
import { casesWith, fill } from "../lib/cases.mjs";
import { fail } from "../lib/formats.mjs";
import { orgId } from "../lib/seed.mjs";

// A young organization has its pictures judged first. An admin has vouched for this one.
const { call } = casesWith({
	env: "all",
	coldOnly: true,
	tenant: "pinnedtier",
});

const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==";
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString(
	"base64",
);
const HOST = "https://pictures.example";
const created = 1_700_000_000;
const usage = {
	input_tokens: 40,
	output_tokens: 1100,
	total_tokens: 1140,
	input_tokens_details: { text_tokens: 30, image_tokens: 10, cached_tokens: 8 },
	output_tokens_details: { image_tokens: 1056, text_tokens: 44 },
};
const isPicture = ({ target }) => target.host === "pictures.example";

/** What each API answers with good pictures. OpenAI is asked for a stream when it is one. */
const drawn = ({ json, record }) =>
	json.stream || record.body.includes('name="stream"')
		? stream(
				`event: image_generation.completed\ndata: ${JSON.stringify({
					type: "image_generation.completed",
					b64_json: PNG,
					created_at: created,
					usage,
				})}\n\n`,
			)
		: reply({
				created,
				data: Array.from(
					{
						length:
							json.n ?? (record.body.includes('name="n"\r\n\r\n2') ? 2 : 1),
					},
					() => ({ b64_json: PNG }),
				),
				usage,
			});
const linked = () => reply({ created, data: [{ url: `${HOST}/a.png` }] });
const gemini =
	(...parts) =>
	() =>
		reply({
			candidates: [
				{ index: 0, content: { role: "model", parts }, finishReason: "STOP" },
			],
			usageMetadata: {
				promptTokenCount: 9,
				candidatesTokenCount: 1300,
				totalTokenCount: 1309,
				candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1290 }],
			},
		});
const inline = (data = PNG, mimeType = "image/png") => ({
	inlineData: { mimeType, data },
});

/** Pictures come from `pictures.example`, by the end of the path; everything else is the provider's `answer`. */
const serving =
	(answer, hosted = {}) =>
	(call) => {
		if (!isPicture(call)) {
			return answer(call)(call);
		}
		const special = hosted[call.target.path.slice(1)];
		return (
			special ??
			reply(Buffer.from(PNG, "base64"), {
				headers: { "content-type": "image/png" },
			})
		)(call);
	};

const GPT = "openai/gpt-image-2.6-flare";
const GEMINI = "google-ai-studio/gemini-3-pro-image";
const picture = (image_url = `data:image/png;base64,${PNG}`) => ({ image_url });

const post = (path, name, body, { answer = drawn, hosted, ...more } = {}) =>
	call(`image-endpoints/${name}`, {
		path: `/v1/images/${path}`,
		body,
		upstream: serving(answer, hosted),
		...more,
	});
const generate = (name, body, options) =>
	post(
		"generations",
		`generate/${name}`,
		{ prompt: "A cat", model: GPT, ...body },
		options,
	);
const edit = (name, body, options) =>
	post(
		"edits",
		`edit/${name}`,
		{ prompt: "Make it red", model: GPT, images: [picture()], ...body },
		options,
	);

// Good ones ----------------------------------------------------------------------------------------

const gem = { answer: gemini({ text: "Here you are." }, inline()) };
generate("plain", {});
generate("auto", { model: undefined }, gem);
generate("auto-by-name", { model: "llmgateway/auto" }, gem);
generate(
	"gemini",
	{ model: GEMINI, size: "2K", aspect_ratio: "16:9", quality: "hd" },
	gem,
);
generate(
	"vertex",
	{ model: "google-vertex/gemini-3.1-flash-image", output_format: "webp" },
	gem,
);
generate("several", {
	n: 2,
	size: "1024x1536",
	quality: "standard",
	style: "vivid",
	moderation: "low",
});
generate("format", {
	output_format: "jpeg",
	output_compression: 60,
	background: "opaque",
});
generate("frames", {
	output_format: "gif",
	frame_count: 3,
	frame_duration_ms: 100,
});
generate(
	"svg",
	{ model: "google-ai-studio/gemini-nano-banana-3", output_format: "svg" },
	{ answer: gemini(inline(), inline(SVG, "image/svg+xml")) },
);
generate("linked", { model: "xai/grok-imagine-image" }, { answer: linked });
generate("seedream", { model: "seedream-4-5", size: "2K" }, { answer: linked });
generate(
	"linked-gone",
	{ model: "xai/grok-imagine-image" },
	{ answer: linked, hosted: { "a.png": reply("", { status: 403 }) } },
);
generate("half-a-character", {
	prompt: "a\ud83d",
	safety_identifier: "user-7",
});
generate("user", { user: "me", unknown: { a: 1 } });
generate(
	"in-text",
	{ model: GEMINI },
	{ answer: gemini({ text: `![a](data:image/png;base64,${PNG}) there` }) },
);

edit("plain", {});
edit(
	"gemini",
	{ model: GEMINI, background: "transparent", input_fidelity: "high" },
	gem,
);
edit("several", {
	n: 2,
	images: [picture(), picture(`data:image/jpeg;base64,${JPEG}`)],
	quality: "high",
	size: "1536x1024",
});
edit("options", {
	background: "opaque",
	output_format: "webp",
	output_compression: 0,
	size: "auto",
	quality: "auto",
});
edit("markup", { markup: picture() });
edit("fetched", { images: [picture(`${HOST}/in.png`)] });
edit("fetched-two", {
	images: [picture(`${HOST}/one.png`), picture(), picture(`${HOST}/two.png`)],
});
edit(
	"fetched-binary",
	{ images: [picture(`${HOST}/raw`)] },
	{
		hosted: {
			raw: reply(Buffer.from(JPEG, "base64"), {
				headers: { "content-type": "application/octet-stream" },
			}),
		},
	},
);
edit("white-space", {
	images: [
		picture(`data:image/png;base64,${PNG.slice(0, 40)}\n ${PNG.slice(40)}`),
	],
});

// Forms --------------------------------------------------------------------------------------------

const BOUNDARY = "----parity7MA4YWxk";
const file = (type = "image/png", data = PNG) => ({
	type,
	data: Buffer.from(data, "base64"),
});
function form(name, entries, { headers, ...options } = {}) {
	const pieces = entries.flatMap(([key, value]) =>
		typeof value === "string"
			? [
					`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`,
				]
			: [
					`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${key}"; filename="a.png"\r\nContent-Type: ${value.type}\r\n\r\n`,
					value.data,
					"\r\n",
				],
	);
	const body = Buffer.concat(
		[...pieces, `--${BOUNDARY}--\r\n`].map((piece) => Buffer.from(piece)),
	);
	post("edits", `form/${name}`, options.body ?? body, {
		headers: {
			"Content-Type": `multipart/form-data; boundary=${BOUNDARY}`,
			...headers,
		},
		...options,
	});
}
const BASE = [
	["prompt", "Make it red"],
	["model", GPT],
	["image", file()],
];
form("plain", BASE);
form("list", [
	...BASE.slice(0, 2),
	["image[]", file()],
	["image[]", file("image/jpeg", JPEG)],
]);
form("mask", [...BASE, ["mask", file()]]);
form("markup", [...BASE, ["markup", file()]]);
form("options", [
	...BASE,
	...[
		["n", "2"],
		["size", "1024x1024"],
		["quality", "low"],
		["output_format", "jpeg"],
	],
	...[
		["output_compression", "50"],
		["user", "me"],
		["background", "auto"],
	],
]);
form(
	"gemini",
	[
		["prompt", "Zoë \u{1f600}"],
		["model", GEMINI],
		["file", file()],
	],
	gem,
);
form("no-prompt", BASE.slice(1), { expect: 400 });
form("no-picture", BASE.slice(0, 2), { expect: 400 });
form("text-for-picture", [...BASE.slice(0, 2), ["image", "text"]], {
	expect: 400,
});
form("other-type", [...BASE.slice(0, 2), ["image", file("text/plain")]], {
	expect: 400,
});
form(
	"wrong-values",
	[...BASE, ["n", "20"], ["output_compression", "x"], ["user", "me"]],
	{ expect: 400 },
);
form("markup-and-mask", [...BASE, ["mask", file()], ["markup", file()]], {
	expect: 400,
});
form("no-form", [], { body: "nothing of the kind", expect: 500 });
form("cut-off", [], {
	body: `--${BOUNDARY}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\nA`,
	expect: 500,
});
form("without-key", BASE, { headers: { Authorization: null }, expect: 401 });
form("wrong-without-key", [], {
	headers: { Authorization: null },
	expect: 400,
});

// Refused before a chat is asked -------------------------------------------------------------------

const no = { expect: 400, upstream: silence() };
const refuse = (name, body, more) => {
	generate(`refused/${name}`, body, { ...no, ...more });
	edit(`refused/${name}`, body, { ...no, ...more });
};
refuse("wrong-types", { prompt: 5, n: 0, size: 5, quality: "best" });
refuse("empty-prompt", { prompt: "", user: "me" });
refuse("frames", { frame_count: 3 });
refuse("svg", { output_format: "svg", model: "xai/grok-imagine-image" });
refuse("svg-several", {
	output_format: "svg",
	n: 2,
	model: "gemini-nano-banana-3",
});
refuse("svg-options", { svg: { model: "a" } });
refuse("size", {
	model: "xai/grok-imagine-image",
	size: "8K",
	aspect_ratio: "5:1",
	user: "me",
	moderation: "low",
});
refuse("dynamic", { model: "dynamic/route" });
refuse("custom", { model: "myproxy/gpt-image-2.6-flare" });
refuse("chat-model", { model: "gpt-4o-mini", safety_identifier: "me" });
refuse("no-such-model", { model: "gpt-image-99" });
refuse("no-such-model-named", { model: "openai/gpt-image-99" });
edit("refused/markup", { model: GEMINI, markup: picture() }, no);
edit(
	"refused/http",
	{ images: [picture(), picture("http://pictures.example/a.png")] },
	no,
);
edit("refused/no-pictures", { images: [] }, no);
edit(
	"refused/upper-case",
	{ images: [picture("HTTPS://pictures.example/a.png")] },
	no,
);
edit("refused/private", { images: [picture("https://127.0.0.1/a.png")] }, no);
edit(
	"refused/login",
	{ images: [picture(), picture("https://ann:pw@pictures.example/a.png")] },
	no,
);
edit("refused/percent", { images: [picture("data:image/png;base64,%41")] }, no);
const HOSTED = {
	gone: reply("", { status: 404 }),
	moved: reply("", { status: 302, headers: { location: `${HOST}/in.png` } }),
	text: reply("Hello", { headers: { "content-type": "text/plain" } }),
	unknown: reply("Hello", {
		headers: { "content-type": "application/octet-stream" },
	}),
	large: reply("x", {
		headers: { "content-type": "image/png", "content-length": "30000000" },
	}),
	dropped: dropBeforeHeaders(),
};
for (const name of Object.keys(HOSTED)) {
	edit(
		`refused/${name}`,
		{ images: [picture(), picture(`${HOST}/${name}`)] },
		{ hosted: HOSTED, expect: 400 },
	);
}

for (const path of ["generations", "edits"]) {
	const send = (name, body, options) =>
		post(path, `body/${path}/${name}`, body, {
			upstream: silence(),
			...options,
		});
	send("no-json", "{", { expect: 400 });
	send("not-an-object", "[1]", { expect: 400 });
	send("empty", "", { expect: 400 });
	send("empty-without-type", "", {
		expect: 400,
		headers: { "Content-Type": null },
	});
	send("without-type", "{}", {
		expect: 415,
		headers: { "Content-Type": null },
	});
	send("text", "{}", {
		expect: 415,
		headers: { "Content-Type": "text/plain" },
	});
	send("behind", "{}", {
		expect: 415,
		headers: { "Content-Type": "text/plain; application/json" },
	});
	send("urlencoded", "prompt=a", {
		expect: 415,
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
	});
	send("mentions-forms", "{}", {
		headers: { "Content-Type": "text/plain; multipart/form-data" },
	});
	send("nul", '{"prompt":"a\\u0000"}', { expect: 400 });
	call(`image-endpoints/body/${path}/get`, {
		method: "GET",
		path: `/v1/images/${path}`,
		expect: 404,
		upstream: silence(),
	});
}

// Who asks -----------------------------------------------------------------------------------------

const small = { prompt: "A cat", model: GPT };
const wrong = { ...small, output_format: "svg", n: 2 };
for (const [name, headers] of Object.entries({
	"no-key": { Authorization: null },
	"unknown-key": { Authorization: "Bearer nobody" },
	"api-key-header": { Authorization: null, "x-api-key": "nobody" },
})) {
	generate(`caller/${name}`, {}, { headers, expect: 401, upstream: silence() });
	generate(`caller/${name}-refused`, wrong, {
		headers,
		expect: 400,
		upstream: silence(),
	});
	edit(
		`caller/${name}`,
		{ images: [picture(`${HOST}/in.png`)] },
		{ headers, expect: 401, upstream: silence() },
	);
}
for (const [tenant, expect] of Object.entries({
	keyoff: 401,
	projectdeleted: 410,
	orgdeleted: 410,
	nocredits: 402,
})) {
	edit(
		`caller/${tenant}`,
		{ images: [picture(`${HOST}/in.png`)] },
		{ tenant, expect, upstream: silence() },
	);
}
for (const tenant of [
	"dev_fresh",
	"dev_ended",
	"nocredits",
	"pinnednoretention",
	"byok",
	"hybrid",
	"enterprise",
	"chat_starter",
]) {
	generate(`tenant/${tenant}`, {}, { tenant });
	edit(`tenant/${tenant}`, {}, { tenant });
	generate(`tenant/${tenant}-refused`, wrong, {
		tenant,
		upstream: silence(),
		expect: tenant === "dev_fresh" ? 403 : 400,
	});
}
generate(
	"headers",
	{},
	{
		headers: {
			"x-request-id": "own-id-1",
			"x-source": "https://www.example.com/a",
			"HTTP-Referer": "https://example.com",
			"x-llmgateway-team": "blue",
			"X-LLMGateway-Thinking-Type": "enabled",
			"x-no-fallback": "true",
			Origin: "https://app.example",
		},
	},
);
generate("headers-refused", wrong, {
	...no,
	headers: {
		"x-request-id": "own-id-2",
		"x-source": "tool",
		"x-llmgateway-team": "blue",
		"x-debug": "true",
	},
});
generate(
	"bad-source",
	{},
	{ headers: { "x-source": "no source!" }, expect: 400, upstream: silence() },
);

for (const [name, count] of Object.entries({ free: 1, full: 2_000 })) {
	generate(
		`slots/${name}`,
		{},
		{
			before: fill(
				`rate_limit:org_inflight_images:${orgId("t01")}`,
				count,
				5_000,
			),
			tenant: "t01",
			leavesHeld: true,
		},
	);
}

// What the chat behind them is told of the request ------------------------------------------------

for (const ask of [generate, edit]) {
	for (const service_tier of ["flex", "priority", "default", "auto", "scale"]) {
		ask(`tier/${service_tier}/gemini`, { model: GEMINI, service_tier }, gem);
		ask(
			`tier/${service_tier}/vertex`,
			{ model: "google-vertex/gemini-3-pro-image", service_tier },
			gem,
		);
		ask(`tier/${service_tier}/gpt`, { service_tier });
	}
	ask(
		"tier/turned-away",
		{ model: GEMINI, service_tier: "flex" },
		{
			answer: ({ record }) =>
				record.nth === 0
					? fail(429, "Resource has been exhausted.", {
							status: "RESOURCE_EXHAUSTED",
						})
					: gem.answer(),
		},
	);
}

// The chat fails -----------------------------------------------------------------------------------

const FAILURES = {
	"error-400": fail(400, "The image could not be generated."),
	"error-429": fail(429, "Too many requests."),
	"error-500": fail(500, "Internal error."),
	moderated: fail(400, "Your request was rejected by the safety system.", {
		code: "moderation_blocked",
	}),
	nothing: reply({}),
	"nothing-drawn": reply({ created, data: [], usage }),
	dropped: dropBeforeHeaders(),
};
for (const [name, answer] of Object.entries(FAILURES)) {
	generate(`fail/${name}`, {}, { answer: () => answer });
	edit(
		`fail/${name}`,
		{},
		{ answer: () => answer, env: "keys", poisons: true },
	);
}
generate(
	"fail/no-picture",
	{ model: GEMINI },
	{ answer: gemini({ text: "I would rather not." }) },
);
generate(
	"fail/no-picture-kept",
	{ model: GEMINI },
	{ answer: gemini({ text: "No." }), tenant: "pinnednoretention" },
);
generate(
	"fail/filtered",
	{ model: GEMINI },
	{
		answer: () =>
			reply({
				candidates: [{ index: 0, finishReason: "IMAGE_SAFETY" }],
				usageMetadata: { promptTokenCount: 9, totalTokenCount: 9 },
			}),
	},
);

const late = (call) =>
	new Promise((resolve) => {
		setTimeout(resolve, 1600);
	}).then(() => drawn(call)(call));
for (const [name, post] of Object.entries({ generate, edit })) {
	post(
		"left",
		{},
		{ upstream: late, hangUpAfter: { ms: 1000 }, settleMs: 2000 },
	);
}
