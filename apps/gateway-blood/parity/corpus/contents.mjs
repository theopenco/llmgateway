// contents/*: pictures, recordings and documents in messages, over every API: sent along, fetched by the gateway,
// turned away by it or by the provider, sent again to another one, billed and logged.
import { gzipSync } from "node:zlib";

import { dropBeforeHeaders, reply, silence, stream } from "../lib/answers.mjs";
import { casesWith, SYSTEM, WEATHER } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { textModels, textRoutes } from "../lib/providers.mjs";

// A young organization has its pictures judged first. An admin has vouched for these, so nobody looks at them.
const { chat, both } = casesWith({
	env: "all",
	coldOnly: true,
	tenant: "pinnedtier",
});

const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const GIF = "R0lGODlhAQABAAAAACw=";
const PDF = "JVBERi0xLjQKJeLjz9MK";
const WAV = "UklGRiQAAABXQVZFZm10IBAAAAABAAEA";
const HOST = "https://pictures.example";

const text = (said) => ({ type: "text", text: said });
const picture = (url, detail) => ({
	type: "image_url",
	image_url: { url, ...(detail && { detail }) },
});
const inline = (data = PNG, type = "image/png") =>
	picture(`data:${type};base64,${data}`);
const recording = (format = "wav", data = WAV) => ({
	type: "input_audio",
	input_audio: { data, format },
});
const file = (file_data, filename = "report.pdf") => ({
	type: "file",
	file: { filename, file_data },
});
const pdf = file(`data:application/pdf;base64,${PDF}`);
const base64 = (said) => Buffer.from(said).toString("base64");
const user = (...content) => ({ role: "user", content });

/** The hosts of pictures answer with `hosted`, by the end of the path, and providers with `answer`, in turn. */
function serving(answer = speak(), hosted = {}) {
	const answers = Array.isArray(answer) ? answer : [answer];
	return (call) => {
		if (call.target.host !== "pictures.example") {
			const next = answers.length > 1 ? call.record.nth : 0;
			return answers[Math.min(next, answers.length - 1)](call);
		}
		const name = call.target.path.slice(1);
		const special = hosted[name];
		return (
			special ??
			reply(Buffer.from(PNG, "base64"), {
				headers: { "content-type": "image/png" },
			})
		)(call);
	};
}

/** The first route of a provider, or of any, whose mapping `matches`. */
function routeOf(provider, matches) {
	const found = textRoutes.find(
		(route) =>
			(!provider || route.provider === provider) &&
			!route.model.stability &&
			!route.mapping.stability &&
			matches(route.mapping),
	);
	if (!found) {
		throw new Error(`no route of ${provider} fits`);
	}
	return `${found.provider}/${found.model.id}`;
}

const sees = ({ vision }) => vision === true;
const APIS = {
	chat: routeOf("openai", (m) => sees(m) && !m.supportsResponsesApi),
	inlined: routeOf(undefined, (m) => sees(m) && m.requiresBase64Images),
	mistral: routeOf("mistral", sees),
	alibaba: routeOf("alibaba", sees),
	responses: routeOf("openai", (m) => sees(m) && m.supportsResponsesApi),
	mantle: routeOf("aws-mantle", sees),
	anthropic: routeOf("anthropic", sees),
	"vertex-anthropic": routeOf("vertex-anthropic", sees),
	"bedrock-messages": routeOf(
		"aws-bedrock",
		(m) => sees(m) && m.apiFormat === "anthropic-messages",
	),
	converse: routeOf("aws-bedrock", (m) => sees(m) && !m.apiFormat),
	google: routeOf("google-ai-studio", sees),
	vertex: routeOf("google-vertex", sees),
};

// Pictures over every API ------------------------------------------------------------------------

const call = {
	id: "call_1",
	type: "function",
	function: { name: "get_weather", arguments: '{"city":"Paris"}' },
};
const CONVERSATIONS = {
	"data-url": [SYSTEM, user(text("What is this?"), inline())],
	fetched: [user(text("What is this?"), picture(`${HOST}/cat`))],
	mixed: [
		SYSTEM,
		user(text("One"), inline(GIF, "image/gif"), picture(`${HOST}/a`)),
		{ role: "assistant", content: "Two pictures." },
		user(
			picture(`${HOST}/b`, "high"),
			picture(`${HOST}/c?size=1&x=%20`, "low"),
			text("Two"),
		),
	],
	"escaped-data-url": [user(picture("data:image/svg+xml,%3Csvg%2F%3E"))],
	"generic-type": [user(inline(GIF, "application/octet-stream"))],
	"no-url": [user(text("Nothing here"), picture(""))],
};
const ANSWERED = [
	user(text("Look at the weather.")),
	{ role: "assistant", content: null, tool_calls: [call] },
	{
		role: "tool",
		tool_call_id: "call_1",
		content: [text("From the camera:"), inline(), picture(`${HOST}/sky`)],
	},
];
/** What the gateway refuses, or not, depending on whether the API gets the picture or its URL. */
const REFUSED = {
	"no-base64": picture("data:image/png;base64"),
	"no-picture": picture(`data:text/plain;base64,${base64("hello")}`),
	"unknown-bytes": picture(
		`data:application/octet-stream;base64,${base64("hello, this is a text")}`,
	),
	"bad-escape": picture("data:image/png,%zz"),
	"plain-http": picture("http://pictures.example/cat"),
	"with-login": picture("https://ann:pw@pictures.example/cat"),
	"with-name": picture("https://ann@pictures.example/cat"),
	"with-empty-login": picture("https://@pictures.example/cat"),
	"no-url-at-all": picture("cat.png"),
	"too-large": inline("A".repeat(1_500_000)),
};
const HOSTS = {
	missing: reply("not here", { status: 404 }),
	page: reply("<html>", { headers: { "content-type": "text/html" } }),
	moved: reply("", { status: 302, headers: { location: `${HOST}/cat` } }),
	large: reply(Buffer.alloc(1_200_000), {
		headers: { "content-type": "image/png" },
	}),
	"large-unannounced": stream("x".repeat(1_200_000), {
		headers: { "content-type": "image/png" },
		size: 100_000,
	}),
	generic: reply(Buffer.from(GIF, "base64"), {
		headers: { "content-type": "binary/octet-stream" },
	}),
	untyped: reply("hello, this is a text", {
		headers: { "content-type": "" },
	}),
	odd: reply(Buffer.from(PNG, "base64"), {
		headers: { "content-type": "IMAGE/PNG; charset=binary" },
	}),
	packed: reply(gzipSync(Buffer.from(PNG, "base64")), {
		headers: { "content-type": "image/png", "content-encoding": "gzip" },
	}),
	silent: silence(),
	dropped: dropBeforeHeaders(),
	cut: reply(Buffer.from(PNG, "base64"), {
		headers: { "content-type": "image/png" },
		cutAt: 20,
	}),
};

const hosted = serving(speak(), HOSTS);
for (const [api, model] of Object.entries(APIS)) {
	for (const [name, messages] of Object.entries(CONVERSATIONS)) {
		both(`contents/${api}/${name}`, { model, messages }, { upstream: hosted });
	}
	both(
		`contents/${api}/from-a-tool`,
		{ model, messages: ANSWERED, tools: [WEATHER] },
		{ upstream: hosted },
	);
	for (const [name, part] of Object.entries(REFUSED)) {
		chat(
			`contents/${api}/${name}`,
			{ model, messages: [user(text("What is this?"), part)] },
			{ upstream: hosted },
		);
	}
	chat(
		`contents/${api}/host-missing`,
		{ model, messages: [user(picture(`${HOST}/missing`))], stream: true },
		{ upstream: hosted },
	);
}
for (const name of Object.keys(HOSTS)) {
	for (const api of ["anthropic", "google", "converse", "inlined"]) {
		chat(
			`contents/host/${name}/${api}`,
			{
				model: APIS[api],
				messages: [user(text("What is this?"), picture(`${HOST}/${name}`))],
			},
			{ upstream: hosted },
		);
	}
}
// The first host that fails decides, and the pictures of a later message are not asked for.
chat(
	"contents/host/several-fail",
	{
		model: APIS.anthropic,
		messages: [
			user(picture(`${HOST}/a`), picture(`${HOST}/missing`)),
			{ role: "assistant", content: "Hm." },
			user(picture(`${HOST}/page`)),
		],
	},
	{ upstream: hosted },
);
chat(
	"contents/host/refused-after-a-good-one",
	{
		model: APIS.anthropic,
		messages: [
			user(picture(`${HOST}/a`)),
			{ role: "assistant", content: "Hm." },
			user(REFUSED["no-picture"]),
		],
	},
	{ upstream: hosted },
);

// Recordings -------------------------------------------------------------------------------------

const hears = ({ audio }) => audio === true;
const HEARING = {
	google: routeOf("google-ai-studio", hears),
	vertex: routeOf("google-vertex", hears),
	chat: routeOf("deepinfra", hears),
	alibaba: routeOf("alibaba", hears),
};
for (const [api, model] of Object.entries(HEARING)) {
	both(
		`contents/${api}/recording`,
		{ model, messages: [user(text("What was said?"), recording())] },
		{ upstream: speak({ usage: { audio: 30 } }) },
	);
	for (const format of ["aiff", "webm", "mp3"]) {
		chat(
			`contents/${api}/recording-${format}`,
			{ model, messages: [user(recording(format))] },
			{ upstream: speak() },
		);
	}
}
both(
	"contents/google/recording-cached",
	{ model: HEARING.google, messages: [user(text("Again"), recording())] },
	{ upstream: speak({ usage: { audio: 40, cacheRead: 30, cachedAudio: 20 } }) },
);
both(
	"contents/google/recording-priced",
	{
		model: "google-ai-studio/gemini-2.5-flash",
		messages: [user(text("Again"), recording())],
	},
	{ upstream: speak({ usage: { audio: 40, cacheRead: 30, cachedAudio: 20 } }) },
);
chat(
	"contents/recording/nobody-hears",
	{ model: APIS.anthropic, messages: [user(recording())] },
	{ upstream: speak() },
);
chat("contents/recording/unpinned", {
	model: APIS.anthropic.split("/")[1],
	messages: [user(recording())],
});

// Documents --------------------------------------------------------------------------------------

const reads = ({ document }) => document === true;
const READING = {
	anthropic: routeOf("anthropic", reads),
	"vertex-anthropic": routeOf("vertex-anthropic", reads),
	google: routeOf("google-ai-studio", reads),
	vertex: routeOf("google-vertex", reads),
};
const DOCUMENTS = {
	pdf,
	text: file(`data:text/markdown;base64,${base64("# Title\n\nWords.")}`, " "),
	"text-empty": file(`data:text/plain;base64,${base64("  \n")}`),
	word: file(`data:application/msword;base64,${PDF}`),
	"not-a-url": file(PDF),
	"by-id": { type: "file", file: { file_id: "file-123" } },
	video: file(`data:video/mp4;base64,${WAV}`, "clip.mp4"),
};
for (const [api, model] of Object.entries(READING)) {
	for (const [name, part] of Object.entries(DOCUMENTS)) {
		chat(
			`contents/${api}/document-${name}`,
			{ model, messages: [user(text("Sum it up."), part)] },
			{ upstream: speak() },
		);
	}
	both(
		`contents/${api}/document-turned-away`,
		{ model, messages: [user(text("Sum it up."), pdf)] },
		{ upstream: fail(400, "Unsupported MIME type: application/pdf.") },
	);
	both(
		`contents/${api}/document-failed`,
		{ model, messages: [user(text("Sum it up."), pdf)] },
		{ upstream: fail(400, "The document has no pages.") },
	);
}
chat("contents/document/nobody-reads", {
	model: APIS.chat,
	messages: [user(pdf)],
});

// Which provider can have it ---------------------------------------------------------------------

const LIMITED = textModels.find(
	({ stability, providers }) =>
		!stability &&
		providers.some(({ maxChatInputImages }) => maxChatInputImages),
);
const LIMIT = LIMITED.providers.find(
	({ maxChatInputImages }) => maxChatInputImages,
);
const many = Array.from({ length: LIMIT.maxChatInputImages + 1 }, () =>
	inline(),
);
both("contents/count/pinned", {
	model: `${LIMIT.providerId}/${LIMITED.id}`,
	messages: [user(...many)],
});
both(
	"contents/count/unpinned",
	{ model: LIMITED.id, messages: [user(...many)] },
	{ upstream: speak() },
);
both("contents/count/with-documents", {
	model: LIMITED.id,
	messages: [user(...many, pdf)],
});
const BLIND = textModels.find(
	({ stability, providers }) =>
		!stability && !providers.some(({ vision }) => vision),
);
chat("contents/blind/unpinned", {
	model: BLIND.id,
	messages: [user(inline())],
});
chat("contents/blind/pinned", {
	model: `${BLIND.providers[0].providerId}/${BLIND.id}`,
	messages: [user(inline())],
});
for (const [name, content] of Object.entries({
	picture: [text("What is this?"), inline()],
	recording: [text("What was said?"), recording()],
	document: [text("Sum it up."), pdf],
	all: [inline(), recording(), pdf],
})) {
	both(
		`contents/auto/${name}`,
		{ model: "auto", messages: [user(...content)] },
		{ upstream: speak() },
	);
}

// Another key or provider ------------------------------------------------------------------------

const SHARED = textModels.find(
	({ stability, providers }) =>
		!stability &&
		providers.filter((m) => sees(m) && !m.stability && !m.regions).length >= 3,
);
/** A host that has the picture only until a provider was called. */
const fleeting = (one) =>
	(one.record.nth > 0
		? HOSTS.missing
		: reply(Buffer.from(PNG, "base64"), {
				headers: { "content-type": "image/png" },
			}))(one);
const keyed = casesWith({ env: "keys", coldOnly: true, tenant: "pinnedtier" });
for (const [name, content] of Object.entries({
	inline: [text("What is this?"), inline()],
	fetched: [text("What is this?"), picture(`${HOST}/cat`)],
	fleeting: [text("What is this?"), picture(`${HOST}/fleeting`)],
	document: [text("Sum it up."), pdf],
	recording: [text("What was said?"), recording()],
})) {
	const messages = [user(...content)];
	const model =
		{ document: READING, recording: HEARING }[name]?.google.split("/")[1] ??
		SHARED.id;
	for (const [failure, answers] of Object.entries({
		500: [fail(500), speak()],
		429: [fail(429), speak()],
		"in-vain": fail(500),
	})) {
		both(
			`contents/retry/${name}-${failure}`,
			{ model, messages },
			{ upstream: serving(answers, { fleeting }) },
		);
	}
	keyed.both(
		`contents/keys/${name}`,
		{ model: name === "recording" ? HEARING.google : APIS.anthropic, messages },
		{ upstream: serving([fail(401), speak()], { fleeting }) },
	);
}

// Money and the log ------------------------------------------------------------------------------

for (const tenant of ["pinnednoretention", "pinnedpro"]) {
	both(
		`contents/${tenant}/fetched`,
		{ model: APIS.anthropic, messages: CONVERSATIONS.fetched },
		{ tenant, upstream: hosted },
	);
	chat(
		`contents/${tenant}/refused`,
		{ model: APIS.anthropic, messages: [user(REFUSED["no-picture"])] },
		{ tenant, upstream: hosted },
	);
	chat(
		`contents/${tenant}/too-large`,
		{ model: APIS.anthropic, messages: [user(REFUSED["too-large"])] },
		{ tenant, upstream: hosted },
	);
	chat(
		`contents/${tenant}/too-many`,
		{ model: `${LIMIT.providerId}/${LIMITED.id}`, messages: [user(...many)] },
		{ tenant },
	);
}
for (const id of ["gemini-3-pro-image", "gemini-2.5-flash-image"]) {
	for (const [name, usage] of Object.entries({
		reported: { pictures: 258 },
		unreported: {},
		uncounted: null,
	})) {
		both(
			`contents/edit/${id}/${name}`,
			{
				model: `google-ai-studio/${id}`,
				messages: [user(text("Make it blue."), inline()), user(inline())],
			},
			{ upstream: speak({ images: [{ data: PNG }], usage }) },
		);
	}
}
chat(
	"contents/hang-up/while-fetching",
	{ model: APIS.anthropic, messages: CONVERSATIONS.fetched, stream: true },
	{
		upstream: serving(speak(), {
			cat: reply(Buffer.from(PNG, "base64"), {
				headers: { "content-type": "image/png" },
				delayMs: 700,
			}),
		}),
		hangUpAfter: { ms: 300 },
		settleMs: 1200,
	},
);
chat(
	"contents/parameters",
	{
		model: APIS.anthropic,
		messages: [user(REFUSED["no-picture"])],
		temperature: 0.4,
		top_p: 0.5,
		max_tokens: 200,
		stream: true,
		user: "somebody",
		tools: [WEATHER],
	},
	{ upstream: hosted },
);
