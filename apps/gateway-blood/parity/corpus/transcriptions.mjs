// transcriptions/*: POST /v1/audio/transcriptions, with every provider and every way it can end.
import { dropBeforeHeaders, reply, silence } from "../lib/answers.mjs";
import { casesWith } from "../lib/cases.mjs";
import { DOORS } from "./audio.mjs";

const { call } = casesWith({ env: "all" });

const BOUNDARY = "----parity-form-0123456789abcdef";
const TYPE = `multipart/form-data; boundary=${BOUNDARY}`;
const WAV = Buffer.from([82, 73, 70, 70, 0, 13, 10, 255, 45, 45, 1, 2, 3]);
const FILE = {
	name: "file",
	filename: "talk.wav",
	type: "audio/wav",
	value: WAV,
};
const URL_FIELD = { name: "url", value: "https://files.example.com/a.ogg?x=1" };
const field = (name, value) => ({ name, value });

function formOf(parts) {
	return Buffer.concat([
		...parts.flatMap(({ name, value, filename, type }) => [
			Buffer.from(
				`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"${
					filename === undefined ? "" : `; filename="${filename}"`
				}${type ? `\r\nContent-Type: ${type}` : ""}\r\n\r\n`,
			),
			Buffer.from(value),
			Buffer.from("\r\n"),
		]),
		Buffer.from(`--${BOUNDARY}--\r\n`),
	]);
}

/** `parts` are the fields after the model, or a whole body. */
function transcribe(name, model, parts, { headers, ...options } = {}) {
	call(`transcriptions/${name}`, {
		path: "/v1/audio/transcriptions",
		body: Buffer.isBuffer(parts)
			? parts
			: formOf([...(model ? [field("model", model)] : []), ...parts]),
		headers: { "Content-Type": TYPE, ...headers },
		...options,
	});
}

const GROQ = "groq/whisper-large-v3-turbo";
const heard = (body, more = {}) =>
	reply(body, {
		...more,
		headers: { "x-request-id": "req_parity1", ...more.headers },
	});
const PLAIN = heard({
	text: " Hello there. ",
	language: "English",
	duration: 7.25,
	words: [{ word: " Hello", start: 0, end: 0.5 }],
});

// Refused before anybody is asked ---------------------------------------------------------------

const refused = (name, model, parts, expect = 400, more = {}) =>
	transcribe(`refused/${name}`, model, parts, {
		expect,
		upstream: silence(),
		...more,
	});
refused("json", GROQ, Buffer.from('{"model":"x"}'), 400, {
	headers: { "Content-Type": "application/json" },
});
refused("no-type", GROQ, [FILE], 400, { headers: { "Content-Type": null } });
refused("type-with-charset", GROQ, [FILE], 415, {
	headers: { "Content-Type": `${TYPE}; charset=utf-8` },
});
refused("no-boundary", GROQ, [FILE], 400, {
	headers: { "Content-Type": "multipart/form-data" },
});
refused("other-boundary", GROQ, [FILE], 400, {
	headers: { "Content-Type": "multipart/form-data; boundary=x" },
});
refused("cut", GROQ, formOf([field("model", GROQ), FILE]).subarray(0, -20));
refused("empty", GROQ, Buffer.alloc(0));
refused("no-model", null, [FILE]);
refused("empty-model", "", [field("model", ""), FILE]);
refused("model-is-a-file", null, [{ ...FILE, name: "model" }, FILE]);
refused("two-models", GROQ, [field("model", "b"), FILE]);
refused("no-audio", GROQ, []);
refused("two-keyterms", "xai/grok-stt-2-0", [
	FILE,
	field("keyterm", "a"),
	field("keyterm", "b"),
]);
refused("long-identifier", GROQ, [
	FILE,
	field("safety_identifier", "s".repeat(129)),
]);
refused("nul", GROQ, [FILE, field("language", "e\0n"), field("user", "u-1")]);
refused("no-such-model", "whisper-9", [FILE, field("user", "u-1")]);
refused("chat-model", "gpt-4o-mini", [FILE]);
refused("no-such-provider", "nobody/whisper-large-v3-turbo", [FILE]);
refused("diarize", GROQ, [FILE, field("diarize", "true")]);
refused("url-for-deepinfra", "deepinfra/whisper-large-v3-turbo", [URL_FIELD]);
refused("keyterm-for-elevenlabs", "elevenlabs/scribe-v3", [
	FILE,
	field("keyterm", "a"),
]);
refused("url-without-scheme", GROQ, [
	field("url", "data:audio/wav;base64,AAAA"),
]);
for (const [name, url] of [
	["http", "http://files.example.com/a.ogg"],
	["internal", "https://metadata.google.internal/a.ogg"],
	["private", "https://10.0.0.1/a.ogg"],
	["this-machine", "https://localhost./a.ogg"],
	["ipv6", "https://[2606:4700:4700::1111]/a.ogg"],
	["no-host", "https://nobody.invalid/a.ogg"],
	["broken", "https://a b/"],
]) {
	refused(`url-${name}`, GROQ, [field("url", url)], 400, {
		env: "guarded",
		coldOnly: true,
	});
}
refused("no-key", GROQ, [FILE], 401, { headers: { Authorization: null } });
refused("no-key-no-model", "whisper-9", [FILE], 401, {
	headers: { Authorization: null },
});
refused("unknown-key", GROQ, [FILE], 401, {
	headers: { Authorization: "Bearer nobody" },
});
refused("source", GROQ, [FILE], 400, {
	headers: { "x-source": "not a source!" },
});

// Every provider, with a file, a URL and all it can do ------------------------------------------

const ANSWERS = {
	[GROQ]: PLAIN,
	"deepinfra/whisper-large-v3-turbo": PLAIN,
	"prime-intellect/whisper-large-v3-turbo": PLAIN,
	"xai/grok-stt-2-0": heard({
		text: "Hello",
		duration: 7200,
		model: "their-name",
		words: [{ text: "Hello", start: 0, end: 1, speaker: 0 }],
	}),
	"elevenlabs/scribe-v3": heard({
		text: "Hello you",
		language_code: "eng",
		audio_duration_secs: 3.5,
		words: [
			{
				text: "Hello",
				type: "word",
				start: 0,
				end: 1,
				speaker_id: "speaker_1",
			},
			{ text: " ", type: "spacing" },
			{ text: "(sings)", type: "audio_event", start: 1, end: 2 },
		],
	}),
	"google-ai-studio/gemini-transcribe-1": heard({
		steps: [
			{
				type: "model_output",
				content: [
					{
						type: "text",
						text: "Hello",
						annotations: [
							{
								type: "word_info",
								text: "Hello",
								start_offset: "0.5s",
								end_offset: "1s",
								speaker: "spk_2",
								language_code: "en",
							},
						],
					},
				],
			},
		],
		usage: {
			total_input_tokens: 130,
			total_output_tokens: 11,
			total_thought_tokens: 3,
			input_tokens_by_modality: [{ modality: "AUDIO", tokens: 120 }],
		},
	}),
	"alibaba/qwen-audio-3.1-asr-flash": heard({
		output: {
			text: " Hello",
			sentence: {
				speaker_id: 1,
				words: [{ text: "Hello ", begin_time: 40, end_time: 900 }],
			},
		},
		usage: { input_tokens: 90, output_tokens: 6, duration: 4 },
	}),
	"mistral/voxtral-mini-transcribe-3-0": heard({
		text: " Hello",
		language: "en",
		segments: [{ text: " Hello", start: 0, end: 1, speaker_id: "speaker_3" }],
		usage: { prompt_audio_seconds: 61 },
	}),
};
const WHISPER = ["groq", "deepinfra", "prime-intellect"];
for (const [model, upstream] of Object.entries(ANSWERS)) {
	const [provider] = model.split("/");
	const more = [];
	if (!WHISPER.includes(provider)) {
		more.push(field("diarize", "true"));
	}
	if (["xai", "elevenlabs", "google-ai-studio"].includes(provider)) {
		more.push(field("filler_words", "true"));
	}
	if (["xai", "google-ai-studio", "alibaba", "mistral"].includes(provider)) {
		more.push(field("keyterm", 'Zoë "x"\n1'));
	}
	transcribe(`good/${model}`, model, [FILE], { upstream, expect: 200 });
	transcribe(
		`good/${model}-all`,
		model,
		[
			...more,
			field("language", "en"),
			{ ...FILE, filename: "é %221%22.mp3", type: "" },
			field("user", "u-1"),
		],
		{ upstream, expect: 200, coldOnly: true },
	);
	if (!["deepinfra", "prime-intellect"].includes(provider)) {
		transcribe(`good/${model}-url`, model, [URL_FIELD], {
			upstream,
			expect: 200,
			coldOnly: true,
		});
	}
}
transcribe(
	"good/unnamed-provider",
	"whisper-large-v3-turbo",
	[{ ...FILE, filename: "", type: "Audio/X-WAV" }],
	{ upstream: PLAIN, expect: 200 },
);
transcribe("good/short", GROQ, [FILE], {
	upstream: heard({ text: "a", duration: 0.4 }),
	expect: 200,
});
transcribe("good/no-duration", GROQ, [FILE], {
	upstream: heard({ text: "a" }),
	expect: 200,
});
transcribe(
	"good/file-and-url",
	GROQ,
	[FILE, URL_FIELD, field("safety_identifier", ""), field("user", "u")],
	{ upstream: PLAIN, expect: 200 },
);
transcribe("good/own-request-id", GROQ, [FILE], {
	upstream: PLAIN,
	expect: 200,
	headers: {
		"x-request-id": " mine-1 ",
		"x-source": "example.com",
		"X-LLMGateway-Team": "a",
		"x-debug": "true",
	},
});
transcribe(
	"good/big",
	GROQ,
	[{ ...FILE, value: Buffer.alloc(300_000, "\r\n--a") }],
	{ upstream: PLAIN, expect: 200 },
);

// Failures of the provider ----------------------------------------------------------------------

for (const [name, status, body] of [
	["bad-request", 400, { error: { message: "Audio is too short" } }],
	["bad-key", 401, { error: { message: "Incorrect API key" } }],
	["no-funds", 402, { error: { message: "Payment required" } }],
	["too-big", 413, "Too big"],
	["limit", 429, { error: { message: "Slow down" } }],
	["broken", 500, "oops"],
	["broken-list", 500, [1]],
	["empty", 503, ""],
	["text", 422, '"just text"'],
	["number", 422, "7"],
]) {
	transcribe(`failed/${name}`, GROQ, [FILE], {
		upstream: reply(body, { status, headers: { "retry-after": "3" } }),
		poisons: status === 401,
	});
}
transcribe("failed/second-key-works", GROQ, [FILE], {
	env: "keys",
	upstream: [reply("oops", { status: 500 }), PLAIN],
	poisons: true,
});
transcribe("failed/no-connection", GROQ, [FILE], {
	upstream: dropBeforeHeaders(),
	expect: 502,
});
transcribe("failed/timeout", GROQ, [FILE], {
	upstream: silence(),
	expect: 504,
});
transcribe("failed/no-transcript", GROQ, [FILE], {
	upstream: heard({ hello: 1 }),
	expect: 502,
});
transcribe("failed/error-in-answer", GROQ, [FILE], {
	upstream: heard({ error: { message: "no", code: "x" } }),
});
transcribe("failed/page", GROQ, [FILE], {
	upstream: heard("<html></html>"),
	expect: 502,
});
transcribe("failed/cut", GROQ, [FILE], {
	upstream: heard({ text: "Hello" }, { cutAt: 5 }),
	expect: 502,
});
transcribe("failed/client-leaves", GROQ, [FILE], {
	upstream: silence(),
	hangUpAfter: { ms: 300 },
	settleMs: 700,
});

// Who pays --------------------------------------------------------------------------------------

transcribe("pays/nobody", GROQ, [FILE], {
	tenant: "nocredits",
	upstream: PLAIN,
	expect: 402,
});
transcribe("pays/own-key-missing", GROQ, [FILE], {
	tenant: "byok_none",
	upstream: PLAIN,
	expect: 400,
});
transcribe("pays/platform-for-hybrid", GROQ, [FILE], {
	tenant: "hybrid_none",
	upstream: PLAIN,
	expect: 200,
});
transcribe("pays/own-groq", GROQ, [FILE], {
	tenant: "byok_foreign",
	upstream: PLAIN,
	expect: 200,
});
transcribe("pays/hybrid-groq", GROQ, [FILE], {
	tenant: "hybrid_foreign",
	upstream: PLAIN,
	expect: 200,
});
for (const [tenant, expect] of DOORS) {
	transcribe(`pays/${tenant}`, GROQ, [FILE, field("user", "u-1")], {
		tenant,
		upstream: PLAIN,
		expect,
		coldOnly: true,
	});
}
transcribe("pays/own-key-refused", GROQ, [FILE], {
	tenant: "byok_foreign",
	upstream: reply({ error: { message: "Bad key" } }, { status: 401 }),
	poisons: true,
});
