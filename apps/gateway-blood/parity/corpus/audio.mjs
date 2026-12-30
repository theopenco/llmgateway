// speech/*: POST /v1/audio/speech, with every provider and every way it can end.
import {
	cut,
	dropBeforeHeaders,
	reply,
	silence,
	stream,
} from "../lib/answers.mjs";
import { casesWith } from "../lib/cases.mjs";
import { sleep } from "../lib/stack.mjs";
import { setting } from "./safety.mjs";

/** Who is let in, for the endpoints that have no chat behind them. */
export const DOORS = [
	["keyoff", 401],
	["keylimit", undefined],
	["keyperiod", undefined],
	["projectdeleted", 410],
	["projectspent", undefined],
	["memberspent", undefined],
	["developerout", undefined],
	["outsider", undefined],
	["orgoff", undefined],
	["iamprovider", undefined],
	["iamallow", undefined],
	["dev_fresh", 403],
	["chat_spent", undefined],
	["chat_plus", undefined],
	["lowcredits", undefined],
	["noretention", 200],
	["enterprise", 200],
	["byok_disabled", undefined],
];

const { call } = casesWith({ model: "tts-1", env: "all" });

const INPUT = "Zoë says \u{1f600} hello.";
const MP3 = Buffer.from([
	255,
	243,
	...Array.from({ length: 700 }, (_, i) => (i * 7) & 255),
]);
const base64 = (bytes) => Buffer.from(bytes).toString("base64");

function speak(name, body, options = {}) {
	const { more, ...rest } = options;
	call(`speech/${name}`, {
		path: "/v1/audio/speech",
		body:
			typeof body === "string"
				? body
				: { model: "tts-1", input: INPUT, ...body },
		...rest,
		...more,
	});
}

const audio = (bytes = MP3, type = "audio/mpeg", more = {}) =>
	reply(Buffer.from(bytes), {
		...more,
		headers: {
			"content-type": type,
			"x-request-id": "req_parity1",
			...more.headers,
		},
	});
const event = (data) => `data: ${JSON.stringify(data)}\n\n`;
const delta = (bytes = MP3) =>
	event({ type: "speech.audio.delta", audio: base64(bytes) });
const done = (usage) => event({ type: "speech.audio.done", usage });
const TOKENS = { input_tokens: 14, output_tokens: 101, total_tokens: 115 };

// Refused before anybody is asked ---------------------------------------------------------------

const refused = (name, body, expect = 400, more = {}) =>
	speak(`refused/${name}`, body, { expect, upstream: silence(), ...more });
refused("no-input", { input: undefined });
refused("wrong-types", {
	input: 5,
	voice: null,
	speed: 9,
	response_format: "ogg",
});
refused("not-an-object", "[1]");
refused("no-json", "{");
refused("empty", "");
refused("no-such-model", { model: "tts-9" });
refused("half-a-character", { model: "tts-\ud83d" });
refused("chat-model", { model: "gpt-4o-mini" });
refused("format", { model: "orpheus-v1-english", response_format: "mp3" });
refused("voice", { voice: "nobody" });
refused("voice-of-prompt-model", {
	model: "qwen-audio-3.1-tts-next",
	voice: "x",
});
refused("language", { model: "chatterbox-multilingual", language: "xx" });
refused("no-key", {}, 401, { headers: { Authorization: null } });
refused("unknown-key", {}, 401, {
	headers: { Authorization: "Bearer nobody" },
});
refused("source", {}, 400, { headers: { "x-source": "not a source!" } });

// Every provider, plain and as events -----------------------------------------------------------

const spoken = reply({ audio_data: base64(MP3) });
const inline = (mimeType) =>
	reply({
		candidates: [
			{
				content: {
					parts: [{ inlineData: { data: base64([1, 0, 2, 0]), mimeType } }],
				},
				finishReason: "STOP",
			},
		],
		usageMetadata: { promptTokenCount: 21, candidatesTokenCount: 333 },
	});
const ANSWERS = {
	"openai/tts-1": audio(),
	"azure/tts-1-hd": audio(),
	"openai/gpt-4o-mini-tts": stream(delta() + delta([1, 2]) + done(TOKENS)),
	"azure/gpt-4o-mini-tts": stream(delta() + done(TOKENS)),
	"groq/orpheus-v1-english": audio(MP3, "audio/wav"),
	"together-ai/qwen3-tts-1.7b": audio(),
	"deepinfra/qwen3-tts-1.7b": audio(),
	"elevenlabs/eleven-v3": audio(),
	"mistral/voxtral-mini-tts-3-0": spoken,
	"deepinfra/chatterbox-multilingual": reply({
		audio: `data:audio/mp3;base64,${base64(MP3)}`,
	}),
	"google-ai-studio/gemini-3.8-flash-tts": inline("audio/L16;rate=24000"),
	"google-vertex/gemini-3.8-flash-tts": inline("audio/L16;rate=16000"),
	"google-ai-studio/lyria-3-pro-preview": reply({
		steps: [
			{
				content: [
					{ type: "audio", data: base64(MP3), mime_type: "audio/mpeg" },
				],
			},
		],
		usage: { total_input_tokens: 11, total_output_tokens: 222 },
	}),
	"google-vertex/lyria-002": reply({
		predictions: [{ bytesBase64Encoded: base64(MP3), mimeType: "audio/wav" }],
	}),
};
for (const [model, upstream] of Object.entries(ANSWERS)) {
	speak(
		`good/${model}`,
		{ model, instructions: "Be calm" },
		{ upstream, expect: 200 },
	);
	speak(
		`good/${model}-events`,
		{ model, speed: 1.5, stream_format: "sse" },
		{ upstream, expect: 200, coldOnly: true },
	);
}
/** DashScope: the first request makes the file, the second fetches it. */
const pointing = (extra = {}) =>
	reply({
		output: { audio: { url: "http://files.oss-cn.aliyuncs.com/a.wav?s=1" } },
		usage: { characters: 31, input_tokens: 9, output_tokens: 77 },
		...extra,
	});
for (const [name, model, file, expect] of [
	["characters", "qwen-audio-3.0-tts-plus", audio(MP3, "audio/wav"), 200],
	["tokens", "qwen-audio-3.1-tts-flash", audio(MP3, "audio/wav"), 200],
	["prompt", "qwen-audio-3.1-tts-next", audio(MP3, "audio/wav"), 200],
	["gone", "qwen-audio-3.0-tts-plus", reply("gone", { status: 404 }), 502],
	[
		"page",
		"qwen-audio-3.0-tts-plus",
		reply("<html></html>", { headers: { "content-type": "text/html" } }),
		502,
	],
	[
		"moved",
		"qwen-audio-3.0-tts-plus",
		reply("", {
			status: 302,
			headers: { location: "https://elsewhere.example/" },
		}),
		400,
	],
	["dropped", "qwen-audio-3.0-tts-plus", dropBeforeHeaders(), 502],
]) {
	speak(
		`dashscope/${name}`,
		{ model },
		{ upstream: [pointing(), file], expect },
	);
}
speak(
	"dashscope/no-url",
	{ model: "qwen-audio-3.0-tts-plus" },
	{
		upstream: reply({ message: "Voice is asleep", code: "Sleep" }),
		expect: 502,
	},
);

// What the caller can choose --------------------------------------------------------------------

speak(
	"ask/voice-in-any-case",
	{ voice: "NOVA", speed: 0.5 },
	{ upstream: audio(), expect: 200 },
);
speak(
	"ask/raw-voice",
	{
		model: "eleven-v3",
		voice: "abcdefghij0123456789",
		response_format: "opus",
	},
	{ upstream: audio(MP3, "audio/opus"), expect: 200 },
);
speak(
	"ask/pcm-of-one-byte",
	{ response_format: "pcm" },
	{ upstream: audio([65], "audio/pcm"), expect: 200 },
);
speak(
	"ask/own-request-id",
	{},
	{
		upstream: audio(),
		expect: 200,
		headers: {
			"x-request-id": "mine-1",
			"x-source": "example.com",
			"X-LLMGateway-Team": "a",
		},
	},
);

// Failures of the provider ----------------------------------------------------------------------

const wrong = (status, error, headers) => reply(error, { status, headers });
for (const [name, status, error, expect] of [
	["bad-request", 400, { error: { message: "Voice is too loud" } }, 400],
	["bad-key", 401, { error: { message: "Incorrect API key" } }, 502],
	["no-funds", 402, { error: { message: "Payment required" } }, 502],
	["limit", 429, { error: { message: "Slow down" } }, 502],
	["broken", 500, "oops", 500],
	["overloaded", 503, { error: { message: "Overloaded" } }, 503],
	[
		"filtered",
		400,
		{ error: { message: "x", code: "content_filter" } },
		undefined,
	],
]) {
	speak(
		`failed/${name}`,
		{},
		{ upstream: wrong(status, error), expect, poisons: status === 401 },
	);
}
speak(
	"failed/second-key-works",
	{},
	{
		env: "keys",
		upstream: [wrong(500, "oops"), audio()],
		expect: 200,
		poisons: true,
	},
);
speak(
	"failed/no-connection",
	{},
	{ upstream: dropBeforeHeaders(), expect: 502 },
);
speak("failed/timeout", {}, { upstream: silence(), expect: 504 });
speak(
	"failed/json-instead",
	{},
	{ upstream: reply({ error: { message: "no" } }), expect: 502 },
);
speak(
	"failed/page-instead",
	{},
	{
		upstream: audio(Buffer.from("<html><body>No</body></html>".padEnd(90))),
		expect: 502,
	},
);
speak("failed/no-audio", {}, { upstream: audio([]), expect: 502 });
speak(
	"failed/no-base64",
	{ model: "voxtral-mini-tts-3-0" },
	{ upstream: reply({ audio_data: "%" }), expect: 502 },
);
speak(
	"failed/gemini-filtered",
	{ model: "gemini-3.8-flash-tts" },
	{
		upstream: reply({ candidates: [{ finishReason: "SAFETY" }] }),
		expect: 500,
	},
);
speak(
	"failed/gemini-cut",
	{ model: "gemini-3.8-flash-tts" },
	{ upstream: reply({ candidates: [] }, { cutAt: 5 }), expect: 502 },
);
const denied = wrong(403, {
	detail: { code: "voice_access_denied", message: "Not yours" },
});
speak("failed/voice-denied", { model: "eleven-v3" }, { upstream: denied });
speak(
	"failed/raw-voice-denied",
	{ model: "eleven-v3", voice: "abcdefghij0123456789" },
	{ upstream: denied, expect: 403 },
);

// The content filter ----------------------------------------------------------------------------

const JUDGED = { classifier: "internal", internalScope: "latest_turn" };
const LOGS = { ...JUDGED, providerIds: ["openai"] };
const BLOCKS = { ...JUDGED, enforceProviderIds: ["openai"] };
for (const [name, body, value, tenant = "pinnedtier"] of [
	["logs-harmful", { input: "classify:harmful" }, LOGS],
	["logs-harmless", { input: "Say hello." }, LOGS],
	["logs-gone-away", { input: "classify:reset" }, LOGS],
	["blocks-harmful", { input: "classify:harmful" }, BLOCKS],
	["blocks-harmless", { input: "Say hello." }, BLOCKS],
	["blocks-gone-away", { input: "classify:reset" }, BLOCKS],
	[
		"blocks-instructions",
		{ input: "Say hello.", instructions: "classify:harmful" },
		BLOCKS,
	],
	[
		"blocks-without-retention",
		{ input: "classify:harmful" },
		BLOCKS,
		"pinnednoretention",
	],
	[
		"blocks-another-provider",
		{ input: "classify:harmful" },
		{ ...JUDGED, enforceProviderIds: ["groq"] },
	],
	[
		"openai-harmful",
		{ input: "judge:harmful" },
		{ classifier: "openai", enforceProviderIds: ["openai"] },
	],
]) {
	speak(`filter/${name}`, body, {
		tenant,
		upstream: audio(),
		coldOnly: true,
		...setting(value),
	});
}
speak(
	"filter/logs-stream",
	{
		...{ model: "gpt-4o-mini-tts", input: "classify:harmful" },
		stream_format: "sse",
	},
	{
		tenant: "pinnedtier",
		upstream: stream(delta() + done(TOKENS)),
		coldOnly: true,
		...setting(LOGS),
	},
);
speak(
	"filter/logs-failure",
	{ input: "classify:harmful" },
	{
		tenant: "pinnedtier",
		upstream: wrong(500, "oops"),
		coldOnly: true,
		poisons: true,
		...setting(LOGS),
	},
);

// Streams ---------------------------------------------------------------------------------------

const TOKENED = { model: "gpt-4o-mini-tts" };
for (const [name, text, expect] of [
	[
		"error-first",
		event({ type: "error", error: { message: "Out of voice", code: "x" } }),
		502,
	],
	["no-audio", done(TOKENS), 502],
	["nothing", "", 502],
	["without-usage", delta() + done(), 200],
	["ended-early", delta(), undefined],
	["error-later", null, undefined],
]) {
	const upstream =
		text === null
			? stream(delta() + event({ type: "error", error: { message: "Boom" } }), {
					at: [delta().length],
					gapMs: 60,
				})
			: stream(text);
	speak(`stream/${name}`, TOKENED, { upstream, expect });
	speak(
		`stream/${name}-events`,
		{ ...TOKENED, stream_format: "sse" },
		{ upstream, expect, coldOnly: true },
	);
}
/** Audio in pieces, with a pause between them. */
const trickle =
	({ pieces = 8, gapMs = 40, type = "audio/mpeg", cutAtEnd = false } = {}) =>
	async ({ res, record }) => {
		res.writeHead(200, { "content-type": type });
		for (let i = 0; i < pieces && !res.destroyed; i++) {
			res.write(MP3);
			await sleep(gapMs);
		}
		if (cutAtEnd) {
			cut(record, res);
			return;
		}
		res.end();
	};
speak("stream/pieces", {}, { upstream: trickle(), expect: 200 });
speak(
	"stream/pieces-events",
	{ stream_format: "sse" },
	{ upstream: trickle(), expect: 200 },
);
speak("stream/cut", {}, { upstream: trickle({ cutAtEnd: true }) });
speak("stream/too-long", {}, { upstream: trickle({ pieces: 9, gapMs: 300 }) });
speak(
	"stream/client-leaves",
	{},
	{
		upstream: trickle({ pieces: 9, gapMs: 200 }),
		hangUpAfter: { ms: 500 },
		settleMs: 700,
	},
);
speak("stream/client-leaves-tokens", TOKENED, {
	upstream: stream(delta() + delta() + delta() + done(TOKENS), {
		at: [delta().length, 2 * delta().length, 3 * delta().length],
		gapMs: 150,
	}),
	hangUpAfter: { ms: 250 },
	settleMs: 900,
});

// Who pays --------------------------------------------------------------------------------------

const ORPHEUS = { model: "orpheus-v1-english" };
const WAV = audio(MP3, "audio/wav");
speak(
	"pays/nobody",
	{},
	{ tenant: "nocredits", upstream: audio(), expect: 402 },
);
speak(
	"pays/own-key-missing",
	{},
	{ tenant: "byok_none", upstream: audio(), expect: 400 },
);
speak(
	"pays/platform-for-hybrid",
	{},
	{ tenant: "hybrid_none", upstream: audio(), expect: 200 },
);
speak("pays/own-groq", ORPHEUS, {
	tenant: "byok_foreign",
	upstream: WAV,
	expect: 200,
});
speak("pays/hybrid-groq", ORPHEUS, {
	tenant: "hybrid_foreign",
	upstream: WAV,
	expect: 200,
});
speak(
	"pays/own-azure",
	{ model: "azure/tts-1" },
	{ tenant: "byok_settings", upstream: audio(), expect: 200 },
);
speak(
	"pays/own-vertex",
	{ model: "google-vertex/gemini-3.8-flash-tts" },
	{
		tenant: "byok_settings",
		upstream: ANSWERS["google-vertex/gemini-3.8-flash-tts"],
		expect: 200,
	},
);
speak("pays/own-key-refused", ORPHEUS, {
	tenant: "byok_foreign",
	upstream: wrong(401, { error: { message: "Bad key" } }),
	expect: 502,
	poisons: true,
});
for (const [tenant, expect] of DOORS) {
	speak(
		`pays/${tenant}`,
		{},
		{ tenant, upstream: audio(), expect, coldOnly: true },
	);
}
speak(
	"pays/own-address",
	{},
	{ tenant: "byok", upstream: audio(), expect: 200 },
);
speak(
	"pays/own-address-errs",
	{},
	{
		tenant: "byok",
		upstream: wrong(500, "x".repeat(5000)),
		expect: 500,
		poisons: true,
	},
);
speak("pays/own-stream-breaks", ORPHEUS, {
	tenant: "byok_foreign",
	upstream: audio([]),
	expect: 502,
});
