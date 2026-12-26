// drawings/*: chats with models that draw and are asked over an image API: every provider's body and answer, streams
// that are only pretended, pictures sent along and brought in, failures, prices and rows.
import { completion, reply, silence, stream } from "../lib/answers.mjs";
import { casesWith, SYSTEM } from "../lib/cases.mjs";
import { fail } from "../lib/formats.mjs";
import { imported, withRows } from "../lib/listings.mjs";
import { models } from "../lib/providers.mjs";

// A young organization has its pictures judged first. An admin has vouched for this one.
const { chat, both } = casesWith({
	env: "all",
	coldOnly: true,
	tenant: "pinnedtier",
});

const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==";
const HOST = "https://pictures.example";
const created = 1_700_000_000;

const picture = (url) => ({ type: "image_url", image_url: { url } });
const inline = (data = PNG, type = "image/png") =>
	picture(`data:${type};base64,${data}`);
const user = (...content) => ({ role: "user", content });
const text = (said) => ({ type: "text", text: said });
const DRAW = [SYSTEM, { role: "user", content: "Draw a circle." }];

const usage = {
	input_tokens: 40,
	output_tokens: 1100,
	total_tokens: 1140,
	input_tokens_details: { text_tokens: 40, image_tokens: 0, cached_tokens: 8 },
	output_tokens_details: { image_tokens: 1056, text_tokens: 44 },
};
const event = (value) =>
	`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;
const partial = event({
	type: "image_generation.partial_image",
	b64_json: PNG,
	partial_image_index: 0,
});
const completed = (extra = {}) =>
	event({
		type: "image_generation.completed",
		b64_json: PNG,
		created_at: created,
		usage,
		...extra,
	});
const listed = (count = 1, extra = {}) => ({
	created,
	data: Array.from({ length: count }, () => ({ b64_json: PNG })),
	usage,
	...extra,
});
const linked = (...urls) => ({ created, data: urls.map((url) => ({ url })) });

/** What a good answer of each provider looks like, given the request. */
export const ANSWERS = {
	openai: ({ json, record }) =>
		json.stream || record.body.includes('name="stream"')
			? stream(partial + completed())
			: reply(listed(json.n ?? 1)),
	xai: () => reply(linked(`${HOST}/a.png`)),
	zai: () => reply(linked(`${HOST}/a.png`)),
	bytedance: () => reply(linked(`${HOST}/a.png`)),
	meta: () => reply({ created, data: [{ b64_json: JPEG }], usage }),
	minimax: () =>
		reply({ created, data: [{ url: `${HOST}/a.png` }], usage, base_resp: {} }),
	alibaba: () =>
		reply({
			request_id: "req-1",
			output: {
				choices: [
					{
						finish_reason: "stop",
						message: {
							role: "assistant",
							content: [{ image: `${HOST}/a.png` }],
						},
					},
				],
			},
			usage: { image_count: 1, output_image_type: "qima_output_2k" },
		}),
	"fal-ai": () =>
		reply({
			images: [{ url: `${HOST}/a.png`, width: 1024, height: 1024 }],
			seed: 5,
			has_nsfw_concepts: [false],
			prompt: "Draw a circle.",
		}),
	tencent: () =>
		stream(
			[
				{ object: "image.chat.completion.chunk", choices: [{ delta: {} }] },
				{
					object: "image.chat.completion.chunk",
					id: "t1",
					created,
					choices: [{ delta: { image: { url: `${HOST}/a.png` } } }],
					tokenhub_usage: { total_tokens: 2048 },
				},
			]
				.map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
				.join(""),
		),
};
ANSWERS.azure = ANSWERS.openai;

/** Pictures come from `pictures.example`, by the end of the path; everything else is the provider's `answer`. */
export const serving = (answer, hosted = {}) => {
	const answers = Array.isArray(answer) ? answer : [answer];
	return (call) => {
		if (call.target.host !== "pictures.example") {
			return answers[Math.min(call.record.nth, answers.length - 1)](call);
		}
		const special = hosted[call.target.path.slice(1)];
		return (
			special ??
			reply(Buffer.from(PNG, "base64"), {
				headers: { "content-type": "image/png" },
			})
		)(call);
	};
};
export const good = (provider) => (call) => ANSWERS[provider](call)(call);

const isActive = ({ deactivatedAt }) =>
	!deactivatedAt || new Date(deactivatedAt) > new Date();
const ROUTES = models.flatMap((model) =>
	model.providers
		.filter(
			(mapping) =>
				mapping.imageGenerations &&
				!mapping.supportsResponsesApi &&
				isActive(mapping),
		)
		.map((mapping) => ({
			provider: mapping.providerId,
			id: model.id,
			mapping,
		})),
);

for (const { provider, id } of ROUTES) {
	both(
		`drawings/route/${provider}/${id}`,
		{ model: `${provider}/${id}`, messages: DRAW },
		{ upstream: serving(good(provider)) },
	);
}

export const first = (provider, matches = () => true) => {
	const found = ROUTES.find(
		(route) => route.provider === provider && matches(route),
	);
	return `${provider}/${found.id}`;
};

/** Settings, with what each provider takes and refuses of them. */
const CONFIGS = {
	size: { image_size: "1024x1536" },
	tier: { image_size: "2K", aspect_ratio: "16:9" },
	huge: { image_size: "4096x4096" },
	quality: { image_quality: "high", moderation: "low", background: "opaque" },
	several: { n: 2 },
	format: { output_format: "webp", output_compression: 60, seed: 7 },
	gif: { output_format: "gif", frame_count: 3, frame_duration_ms: 100 },
	ratio: { aspect_ratio: "32:18", n: 1 },
	empty: {},
};
for (const provider of Object.keys(ANSWERS)) {
	const model = first(provider);
	for (const [name, image_config] of Object.entries(CONFIGS)) {
		chat(
			`drawings/config/${provider}/${name}`,
			{ model, messages: DRAW, image_config },
			{ upstream: serving(good(provider)) },
		);
	}
	const edits = {
		inline: [user(text("Make it red."), inline())],
		fetched: [user(text("Make it red."), picture(`${HOST}/in.png`))],
		two: [
			user(text("An old one"), inline(JPEG, "image/jpeg")),
			{ role: "assistant", content: "Yes?" },
			user(inline(), text("Join"), picture(`${HOST}/in.jpg`), text("them")),
		],
		escaped: [user(text("Trace"), picture("data:image/svg+xml,%3Csvg%2F%3E"))],
		gone: [user(text("Make it red."), picture(`${HOST}/gone.png`))],
		"no-picture": [user(text("Hm"), inline("AAAA", "text/plain"))],
	};
	for (const [name, messages] of Object.entries(edits)) {
		chat(
			`drawings/edit/${provider}/${name}`,
			{ model, messages, ...(name === "inline" && { stream: true }) },
			{
				upstream: serving(good(provider), {
					"in.jpg": reply(Buffer.from(JPEG, "base64"), {
						headers: { "content-type": "image/jpeg" },
					}),
					"gone.png": reply("", { status: 404 }),
				}),
			},
		);
	}
	const failures = {
		"error-400": fail(400, "The image could not be generated."),
		"error-429": fail(429, "Too many requests."),
		"error-500": fail(500, "Internal error."),
		moderated: fail(400, "Your request was rejected by the safety system.", {
			code: "moderation_blocked",
		}),
		"no-json": reply("<html>", { headers: { "content-type": "text/html" } }),
		"no-object": reply("[]"),
		nothing: reply({}),
		"error-inside": reply({ error: { message: "out of order", code: "x" } }),
		"nothing-drawn": reply({ created, data: [], images: [], usage }),
	};
	for (const [name, answer] of Object.entries(failures)) {
		both(
			`drawings/fail/${provider}/${name}`,
			{ model, messages: DRAW },
			{ upstream: serving(answer) },
		);
	}
	chat(
		`drawings/client/${provider}/left`,
		{ model, messages: DRAW },
		{
			upstream: (call) =>
				call.target.host === "pictures.example"
					? serving(good(provider))(call)
					: new Promise((resolve) => {
							setTimeout(resolve, 1600);
						}).then(() => good(provider)(call)),
			hangUpAfter: { ms: 1000 },
			settleMs: 2000,
		},
	);
}

// The stream of one picture ----------------------------------------------------------------------

const openai = first("openai");
const STREAMS = {
	"ends-early": partial,
	blocked: event({
		type: "error",
		error: {
			type: "image_generation_user_error",
			code: "moderation_blocked",
			message: "Your request was rejected by the safety system.",
		},
	}),
	broken: event({
		type: "error",
		error: { type: "server_error", code: "oops", message: "It broke." },
	}),
	account: event({
		type: "error",
		error: {
			type: "insufficient_quota",
			code: "billing_hard_limit_reached",
			message: "Billing hard limit has been reached.",
		},
	}),
	"without-a-picture": completed({ b64_json: "" }),
	"without-counts": completed({ usage: undefined }),
	"after-an-error": `${event({ type: "error", error: { message: "wait" } })}${completed()}`,
};
for (const [name, body] of Object.entries(STREAMS)) {
	both(
		`drawings/stream/${name}`,
		{ model: openai, messages: DRAW },
		{ upstream: stream(body) },
	);
}

// Pictures the answer points to ------------------------------------------------------------------

const xai = first("xai");
const HOSTED = {
	"no-type": reply(Buffer.from(JPEG, "base64"), {
		headers: { "content-type": "binary/octet-stream" },
	}),
	"no-image": reply("hello", { headers: { "content-type": "text/plain" } }),
	forbidden: reply("", { status: 403 }),
	missing: reply("", { status: 404 }),
	moved: reply("", { status: 302, headers: { location: `${HOST}/b.png` } }),
	silent: silence(),
};
for (const [name, answer] of Object.entries(HOSTED)) {
	chat(
		`drawings/hosted/${name}`,
		{ model: xai, messages: DRAW },
		{
			upstream: serving(reply(linked(`${HOST}/a.png`, `${HOST}/b.png`)), {
				"a.png": answer,
			}),
		},
	);
}

// SVG written by another model, and markup -------------------------------------------------------

const svg = first("openai", ({ mapping }) => mapping.svgOutput);
const svgBody = Buffer.from(
	'<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>',
).toString("base64");
for (const [name, model] of Object.entries({
	known: "gpt-5.2",
	dated: "gpt-5.2-2026-01-31",
	unknown: "nobody",
})) {
	chat(
		`drawings/svg/${name}`,
		{
			model: svg,
			messages: DRAW,
			image_config: {
				output_format: "svg",
				svg: { model: "gpt-5.2", reasoning: { effort: "low" } },
			},
		},
		{
			upstream: reply({
				created,
				data: [{ b64_json: svgBody }],
				usage,
				svg_usage: {
					model,
					input_tokens: 1200,
					output_tokens: 3400,
					reasoning_tokens: 900,
				},
			}),
		},
	);
}

// Answers nobody expects of an image API ---------------------------------------------------------

const ODD = {
	"a-chat": completion({ content: "I cannot draw this." }),
	"a-chat-with-pictures": completion({
		content: "Here.",
		message: { images: [inline(), picture(`${HOST}/a.png`), { url: 1 }] },
	}),
	"a-chat-with-an-error": completion({
		content: "Late.",
		extra: { error: { message: "too late", code: "x" } },
	}),
	"no-choices": completion({ extra: { choices: [] } }),
	"odd-urls": {
		created,
		data: [{ url: `${HOST}/a.png` }, { url: 5 }, {}, "x"],
	},
	"nothing-second": { created, data: [{ url: `${HOST}/a.png` }, null] },
	"odd-choices": { created, choices: {} },
	"a-response": {
		id: "resp_1",
		created_at: created,
		status: "completed",
		output: [
			{
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: "No." }],
			},
		],
		usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
	},
};

// What is held for a limit that is no whole number.
for (const model of [
	first("openai"),
	first("azure"),
	first("meta"),
	"google-ai-studio/gemini-3-pro-image",
]) {
	for (const max_tokens of [100.5, 0.25]) {
		chat(
			`drawings/hold/${max_tokens}/${model}`,
			{ model, messages: DRAW, max_tokens },
			model.startsWith("google")
				? {}
				: { upstream: serving(good(model.split("/")[0])) },
		);
	}
}

for (const provider of [
	"azure",
	"xai",
	"zai",
	"bytedance",
	"meta",
	"minimax",
	"alibaba",
	"fal-ai",
]) {
	const model = first(
		provider,
		({ mapping }) => provider !== "azure" || mapping,
	);
	for (const [name, body] of Object.entries(ODD)) {
		if (provider === "azure" && name === "nothing-second") {
			// 500 without a row, so nothing says which id the request had: `stray/openai/null` is the same.
			continue;
		}
		both(
			`drawings/odd/${provider}/${name}`,
			{
				model,
				messages: DRAW,
				// A single picture comes as a stream from this one.
				...(provider === "azure" && { image_config: { n: 2 } }),
			},
			{ upstream: serving(reply(body)) },
		);
	}
}

for (const [name, image_url] of Object.entries({
	inline: `data:image/png;base64,${PNG}`,
	jpeg: `data:image/jpeg;base64,${JPEG}`,
	fetched: `${HOST}/markup.png`,
	"fetched-jpeg": `${HOST}/markup.jpg`,
	gone: `${HOST}/gone.png`,
})) {
	chat(
		`drawings/markup/${name}`,
		{
			model: openai,
			messages: [user(text("Change what is marked."), inline())],
			image_config: { markup: { image_url } },
		},
		{
			upstream: serving(good("openai"), {
				"markup.jpg": reply(Buffer.from(JPEG, "base64"), {
					headers: { "content-type": "image/jpeg" },
				}),
				"gone.png": reply("", { status: 404 }),
			}),
		},
	);
}

// A young organization: the filter sees the markup as well.
for (const [name, messages] of Object.entries({
	judged: [user(text("Change what is marked."), inline())],
	"judged-alone": DRAW,
})) {
	chat(
		`drawings/markup/${name}`,
		{
			model: openai,
			messages,
			image_config: {
				markup: {
					image_url: `data:image/png;base64,${PNG.replace("iVBORw0KGgo", "iVBORw0KGgr")}`,
				},
			},
		},
		{ tenant: "t01", upstream: serving(good("openai")) },
	);
}

// Another key and another provider ---------------------------------------------------------------

const shared = "gpt-image-2";
for (const [name, status] of Object.entries({ busy: 429, broken: 500 })) {
	both(
		`drawings/retry/${name}`,
		{ model: shared, messages: DRAW },
		{
			upstream: serving([fail(status), good("openai")]),
		},
	);
	chat(
		`drawings/retry/${name}-edit`,
		{
			model: shared,
			messages: [user(text("Red."), picture(`${HOST}/in.png`))],
		},
		{
			upstream: serving([fail(status), good("openai")]),
		},
	);
}

// Settings for Gemini, which draws in chats of its own -------------------------------------------

for (const [name, image_config] of Object.entries({
	size: { image_size: "2K", aspect_ratio: "16:9" },
	half: { image_size: "0.5K" },
	google: { image_size: "512" },
	layers: { output_format: "svg", background: "transparent" },
	other: { n: 1, seed: 5 },
})) {
	for (const model of [
		"google-ai-studio/gemini-nano-banana-3",
		"google-vertex/gemini-3.1-flash-image",
		"google-ai-studio/gemini-2.5-flash",
		"openai/gpt-5.2",
	]) {
		both(`drawings/settings/${name}/${model}`, {
			model,
			messages: DRAW,
			image_config,
		});
	}
}

// Listed by a carrier -----------------------------------------------------------------------------

for (const provider of Object.keys(ANSWERS)) {
	const route = ROUTES.find((one) => one.provider === provider);
	const listed = models.find(({ id }) => id === route.id);
	const columns = { streaming: Boolean(route.mapping.streaming) };
	for (const [name, prices] of Object.entries({
		same: {},
		cheap: { input_price: "0.00000001", output_price: "0.00000002" },
		dear: {
			input_price: "0.001",
			output_price: "0.002",
			request_price: "0.01",
		},
		withdrawn: { status: "inactive" },
	})) {
		for (const [asked, model] of [
			["bare", route.id],
			["pinned", `${provider}/${route.id}`],
		]) {
			chat(
				`drawings/listed/${provider}/${name}/${asked}`,
				{ model, messages: [user(text("Make it red."), inline())] },
				{
					upstream: serving(good(provider)),
					...withRows([imported(listed, provider, { ...columns, ...prices })]),
				},
			);
		}
	}
}

// The provider counts the pictures it reads and draws, which a listing makes TypeScript forget.
const TOLD = {
	promptTokenCount: 300,
	candidatesTokenCount: 1300,
	totalTokenCount: 1600,
	promptTokensDetails: [
		{ modality: "TEXT", tokenCount: 42 },
		{ modality: "IMAGE", tokenCount: 258 },
	],
	candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1290 }],
};
for (const id of ["gemini-3-pro-image", "gemini-3.1-flash-image"]) {
	const model = models.find((one) => one.id === id);
	const { providerId } = model.providers.find(isActive);
	const candidates = [
		{
			index: 0,
			content: {
				role: "model",
				parts: [{ inlineData: { mimeType: "image/png", data: PNG } }],
			},
			finishReason: "STOP",
		},
	];
	for (const [name, columns] of Object.entries({
		cheap: { input_price: "0.00000001", output_price: "0.00000002" },
		dear: { input_price: "0.001", output_price: "0.002" },
	})) {
		for (const image_config of [undefined, { image_size: "2K" }]) {
			both(
				`drawings/listed/${providerId}/${id}/${name}/${image_config ? "2k" : "usual"}`,
				{
					model: `${providerId}/${id}`,
					messages: [user(text("Make it red."), inline())],
					image_config,
				},
				{
					upstream: (call) =>
						(call.target.path.includes("stream")
							? stream(
									`data: ${JSON.stringify({ candidates, usageMetadata: TOLD })}\n\n`,
								)
							: reply({ candidates, usageMetadata: TOLD }))(call),
					...withRows([imported(model, providerId, columns)]),
				},
			);
		}
	}
}

// Who pays, and what is kept ---------------------------------------------------------------------

for (const tenant of ["guest_paying", "guest_poor"]) {
	for (const model of [
		openai,
		first("xai"),
		"google-ai-studio/gemini-3-pro-image",
	]) {
		chat(
			`drawings/wallet/${tenant}/${model}`,
			{ model, messages: DRAW },
			{
				tenant,
				leavesHeld: true,
				...(!model.startsWith("google") && {
					upstream: serving(good(model.split("/")[0])),
				}),
			},
		);
	}
}
for (const tenant of ["pinnednoretention", "nocredits", "byok", "hybrid"]) {
	both(
		`drawings/tenant/${tenant}`,
		{
			model: openai,
			messages: DRAW,
			image_config: { image_size: "1024x1024" },
		},
		{ tenant, upstream: serving(good("openai")) },
	);
}
