// drawings-responses/*: models that draw over OpenAI's Responses API: those that write SVG in their text, streamed and
// not, and those that draw with a tool, through chat and through the image endpoints.
import { completion, reply, stream } from "../lib/answers.mjs";
import { casesWith, SYSTEM } from "../lib/cases.mjs";
import { fail } from "../lib/formats.mjs";

// A young organization has its pictures judged first. An admin has vouched for this one.
const { call, chat, both } = casesWith({
	env: "all",
	coldOnly: true,
	tenant: "pinnedtier",
});

const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const WEBP = "UklGRhYAAABXRUJQVlA4TAoAAAAvAAAAAP8B/wE=";
const SVG = '<svg viewBox="0 0 8 8"><path d="M0 0"/><title>é😀</title></svg>';
const FENCED = `\`\`\`svg\n${SVG}\n\`\`\``;
const LINK = "https://pictures.example/a.png";
const usage = {
	input_tokens: 40,
	output_tokens: 700,
	total_tokens: 740,
	input_tokens_details: { cached_tokens: 8, cache_write_tokens: 4 },
	output_tokens_details: { reasoning_tokens: 300 },
};

const user = (...content) => ({ role: "user", content });
const text = (said) => ({ type: "text", text: said });
const picture = (url) => ({ type: "image_url", image_url: { url } });
const inline = (data, type) => picture(`data:${type};base64,${data}`);
const DRAW = [SYSTEM, { role: "user", content: "Draw a circle." }];
const encoded = Buffer.from(SVG).toString("base64");

const message = (said, more = {}) => ({
	type: "message",
	id: "msg_1",
	role: "assistant",
	content: [{ type: "output_text", text: said, annotations: [] }],
	...more,
});
const drawing = (result = WEBP) => ({
	type: "image_generation_call",
	id: "ig_1",
	status: "completed",
	result,
});
const called = {
	type: "function_call",
	id: "fc_1",
	call_id: "call_1",
	name: "look",
	arguments: '{"at":1}',
};
const thought = {
	type: "reasoning",
	id: "rs_1",
	summary: [{ type: "summary_text", text: "A circle." }],
};
const response = (output, more = {}) => ({
	id: "resp_1",
	object: "response",
	created_at: 1_700_000_000,
	status: "completed",
	model: "upstream",
	output,
	usage,
	...more,
});

/** The same answer as events. */
const eventsOf = (body) => {
	const events = [
		{
			type: "response.created",
			response: { ...body, output: [], usage: null },
		},
	];
	body.output.forEach((item, output_index) => {
		events.push({ type: "response.output_item.added", output_index, item });
		const said = item.type === "message" ? item.content[0].text : undefined;
		if (said) {
			for (let at = 0; at < said.length; at += 24) {
				events.push({
					type: "response.output_text.delta",
					output_index,
					delta: said.slice(at, at + 24),
				});
			}
			events.push({
				type: "response.output_text.done",
				output_index,
				text: said,
			});
		}
		if (item.type === "function_call") {
			events.push({
				type: "response.function_call_arguments.delta",
				output_index,
				delta: item.arguments,
			});
		}
		events.push({ type: "response.output_item.done", output_index, item });
	});
	events.push({
		type:
			body.status === "incomplete"
				? "response.incomplete"
				: "response.completed",
		response: body,
	});
	return events
		.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
		.join("");
};
const answering = (output, more, options) => (request) => {
	const body = response(output, more);
	return (request.json.stream ? stream(eventsOf(body), options) : reply(body))(
		request,
	);
};

const ARROW = "quiver/arrow-2.5";
const MUSE = "meta/muse-image-1.0";
const written = answering([
	thought,
	message("I will draw it.", { phase: "commentary" }),
	message(FENCED, { phase: "final_answer" }),
]);
const drawn = answering([drawing()]);

// Drawings in the text ----------------------------------------------------------------------------

for (const model of [ARROW, "arrow-2.5-telos", "arrow-2", "arrow-2-telos"]) {
	both(
		`drawings-responses/svg/${model}`,
		{ model, messages: DRAW },
		{ upstream: written },
	);
}
const ANSWERS = {
	bare: [[message(SVG)]],
	two: [[message(`${FENCED}\nor\n${FENCED}`)]],
	split: [[message(FENCED), message(FENCED)]],
	"cut-off": [[message(FENCED.slice(0, 30))], { status: "incomplete" }],
	filtered: [
		[message(FENCED)],
		{
			status: "incomplete",
			incomplete_details: { reason: "content_filter" },
		},
	],
	"no-drawing": [[message("What shall I draw?")]],
	nothing: [[]],
	"no-counts": [[message(FENCED)], { usage: undefined }],
	calls: [[message(FENCED), called]],
	refused: [
		[
			{
				...message(""),
				content: [{ type: "refusal", refusal: `I will not. ${SVG}` }],
			},
		],
	],
	"drawn-with-a-tool": [[drawing(), message("Here.")]],
};
for (const [name, [output, more]] of Object.entries(ANSWERS)) {
	both(
		`drawings-responses/svg-answer/${name}`,
		{ model: ARROW, messages: DRAW },
		{ upstream: answering(output, more) },
	);
}
const FAILURES = {
	"error-400": fail(400, "The prompt could not be read."),
	"error-429": fail(429, "Too many requests."),
	"error-500": fail(500, "Internal error."),
	"no-json": reply("<html>", { headers: { "content-type": "text/html" } }),
	"no-object": reply("[]"),
	empty: reply({}),
	"error-inside": reply({ error: { message: "out of order", code: "x" } }),
	"failed-inside": reply(
		response([], { status: "failed", error: { code: "x", message: "oops" } }),
	),
};
for (const [name, upstream] of Object.entries(FAILURES)) {
	for (const [kind, model] of Object.entries({ svg: ARROW, tool: MUSE })) {
		both(
			`drawings-responses/${kind}-fail/${name}`,
			{ model, messages: DRAW },
			{ upstream },
		);
	}
}

const SETTINGS = {
	size: { image_config: { image_size: "1536x1024" } },
	ratio: { image_config: { aspect_ratio: "16:9", image_size: "1024x1024" } },
	quality: { image_config: { image_quality: "high" } },
	"quality-auto": { image_config: { image_quality: "auto" } },
	"quality-and-effort": {
		image_config: { image_quality: "high" },
		reasoning_effort: "low",
	},
	"quality-without-effort": {
		image_config: { image_quality: "max" },
		reasoning_effort: "none",
	},
	effort: { reasoning_effort: "xhigh" },
	limits: { max_tokens: 5, temperature: 0.5, prompt_cache_key: "mine" },
	tools: {
		tools: [{ type: "function", function: { name: "look" } }],
		tool_choice: "required",
		parallel_tool_calls: false,
	},
	schema: {
		response_format: {
			type: "json_schema",
			json_schema: { name: "n", schema: { type: "object" } },
		},
	},
};
const sealed = {
	type: "reasoning.encrypted",
	data: "sealed",
	id: "rs_1",
	format: "openai-responses-v1",
	index: 0,
};
const CONVERSATIONS = {
	svg: [user(text("Make it red."), inline(encoded, "image/svg+xml"))],
	picture: [user(text("Trace it."), inline(PNG, "image/png"), picture(LINK))],
	reasoning: [
		{ role: "user", content: "Draw." },
		{ role: "assistant", content: null, reasoning_details: [sealed] },
		{ role: "assistant", content: FENCED, reasoning_details: [sealed] },
		{ role: "user", content: "Bigger." },
	],
	results: [
		{ role: "user", content: "Draw what you see." },
		{
			role: "assistant",
			content: null,
			tool_calls: [
				{
					id: "call_1",
					type: "function",
					function: { name: "look", arguments: "{}" },
				},
			],
		},
		{ role: "tool", tool_call_id: "call_1", content: "a circle" },
	],
	"lost-result": [
		{ role: "user", content: "Draw." },
		{ role: "tool", tool_call_id: "call_9", content: "a circle" },
	],
};
for (const [kind, [model, upstream]] of Object.entries({
	svg: [ARROW, written],
	tool: [MUSE, drawn],
})) {
	for (const [name, settings] of Object.entries(SETTINGS)) {
		both(
			`drawings-responses/${kind}-asked/${name}`,
			{ model, messages: DRAW, ...settings },
			{ upstream },
		);
	}
	for (const [name, messages] of Object.entries(CONVERSATIONS)) {
		both(
			`drawings-responses/${kind}-told/${name}`,
			{ model, messages, image_config: { image_size: "1024x1024" } },
			{ upstream },
		);
	}
	for (const tenant of ["pinnednoretention", "nocredits", "byok"]) {
		both(
			`drawings-responses/${kind}-tenant/${tenant}`,
			{ model, messages: DRAW },
			{ tenant, upstream },
		);
	}
	for (const streamed of [false, true]) {
		chat(
			`drawings-responses/${kind}-client/left-${streamed ? "stream" : "plain"}`,
			{ model, messages: DRAW, stream: streamed },
			{
				upstream: (request) =>
					new Promise((resolve) => {
						setTimeout(resolve, 1600);
					}).then(() => upstream(request)),
				hangUpAfter: { ms: 1000 },
				settleMs: 2000,
			},
		);
	}
}
chat(
	"drawings-responses/svg-client/left-in-the-middle",
	{ model: ARROW, messages: DRAW, stream: true },
	{
		upstream: answering([message(FENCED)], undefined, {
			size: 300,
			gapMs: 120,
		}),
		hangUpAfter: { ms: 700 },
		settleMs: 2500,
	},
);
for (const cutAfter of [10, 700, 1900]) {
	chat(
		`drawings-responses/svg-stream/cut-after-${cutAfter}`,
		{ model: ARROW, messages: DRAW, stream: true },
		{ upstream: answering([message(FENCED)], undefined, { cutAfter }) },
	);
}

// Drawings of a tool ------------------------------------------------------------------------------

const DRAWN = {
	two: [[drawing(), drawing(PNG)]],
	told: [
		[thought, drawing(), message("Here it is.", { phase: "final_answer" })],
	],
	undrawn: [[drawing(""), drawing(null)]],
	"text-alone": [[message("I cannot draw this.")]],
	"cut-off": [[drawing()], { status: "incomplete" }],
	filtered: [
		[],
		{ status: "incomplete", incomplete_details: { reason: "content_filter" } },
	],
	failed: [[], { status: "failed" }],
	"no-counts": [[drawing()], { usage: undefined }],
	"error-beside": [[drawing()], { error: { message: "late", code: "x" } }],
};
for (const [name, [output, more]] of Object.entries(DRAWN)) {
	both(
		`drawings-responses/tool-answer/${name}`,
		{ model: MUSE, messages: DRAW },
		{ upstream: answering(output, more) },
	);
}
both(
	"drawings-responses/tool-answer/of-the-image-api",
	{ model: MUSE, messages: DRAW },
	{
		upstream: reply({ created: 5, data: [{ b64_json: PNG }], usage }),
	},
);

// Pictures beside the text of a chat completion ---------------------------------------------------

const LISTS = {
	linked: [picture(LINK), inline(PNG, "image/png")],
	gone: [picture("https://pictures.example/gone.png")],
	inline: [inline(PNG, "image/png")],
	odd: [
		null,
		"x",
		{},
		{ image_url: "x" },
		{ image_url: { url: 5 } },
		{ index: 0, image_url: { url: LINK, detail: "high" }, type: "other" },
		{ index: 1, image_url: { url: `data:image/png;base64,${PNG}` } },
	],
	"no-list": { a: 1 },
	text: "x",
	null: null,
	none: [],
};
const listing =
	(images, extra = {}) =>
	(request) => {
		if (request.target.host !== "pictures.example") {
			return reply(
				completion({ content: "Here.", message: { images }, extra }),
			)(request);
		}
		return request.target.path === "/gone.png"
			? reply("", { status: 403 })(request)
			: reply(Buffer.from(PNG, "base64"), {
					headers: { "content-type": "image/png" },
				})(request);
	};
for (const [name, images] of Object.entries(LISTS)) {
	for (const model of [
		"openai/gpt-4o-mini",
		"alibaba/deepseek-v4-pro",
		"mistral/deepseek-v4.1-flash-1017",
		"groq/gpt-oss-120b",
	]) {
		chat(
			`drawings-responses/listed/${name}/${model}`,
			{ model, messages: DRAW },
			{ upstream: listing(images) },
		);
	}
	chat(
		`drawings-responses/listed/${name}/custom`,
		{ model: "acme/m", messages: DRAW },
		{ tenant: "custom_own", upstream: listing(images) },
	);
}
// Of more than one link TypeScript fetches several at once, in any order. `tenant-response-images.spec.ts` has the limit.
chat(
	"drawings-responses/listed/after-a-picture",
	{
		model: "openai/gpt-4o-mini",
		messages: [user(text("Again."), inline(PNG, "image/png"))],
	},
	{ upstream: listing(LISTS.inline) },
);
for (const model of ["openai/gpt-4o-mini", "groq/gpt-oss-120b"]) {
	chat(
		`drawings-responses/listed/without-id/${model}`,
		{ model, messages: DRAW },
		{ upstream: listing(LISTS.inline, { id: undefined }) },
	);
}
chat(
	"drawings-responses/listed/pictures-alone",
	{ model: "openai/gpt-4o-mini", messages: DRAW },
	{
		upstream: reply(
			completion({
				content: "",
				message: { images: LISTS.inline },
				usage: null,
			}),
		),
	},
);

for (const image_size of ["1024x1536", "2048x2048", "auto", ""]) {
	both(
		`drawings-responses/tool-size/${image_size || "empty"}`,
		{ model: MUSE, messages: DRAW, image_config: { image_size } },
		{ upstream: drawn },
	);
}

// The image endpoints -----------------------------------------------------------------------------

const post = (path, name, body, upstream) =>
	call(`drawings-responses/${path}/${name}`, {
		path: `/v1/images/${path}`,
		body,
		upstream,
	});
for (const [name, model, upstream] of [
	["svg", "arrow-2.5", written],
	["svg-bare", ARROW, answering([message(SVG)])],
	["svg-nothing", ARROW, answering([message("No.")])],
	["svg-broken", ARROW, FAILURES["error-500"]],
	["tool", MUSE, drawn],
	["tool-nothing", MUSE, answering([])],
	["tool-refused", MUSE, FAILURES["error-400"]],
]) {
	post(
		"generations",
		name,
		{ prompt: "A cat", model, size: "1024x1024", quality: "high" },
		upstream,
	);
	post(
		"edits",
		name,
		{
			prompt: "Make it red",
			model,
			images: [{ image_url: `data:image/png;base64,${PNG}` }],
		},
		upstream,
	);
}
post(
	"edits",
	"svg-of-svg",
	{
		prompt: "Make it red",
		model: ARROW,
		output_format: "svg",
		images: [{ image_url: `data:image/svg+xml;base64,${encoded}` }],
	},
	written,
);
post(
	"generations",
	"tool-size",
	{ prompt: "A cat", model: MUSE, size: "2048x2048" },
	drawn,
);
