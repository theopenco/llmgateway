// What the compiled TypeScript sends to a provider that writes down speech, and what it makes of the answers.
// Writes audio-transcripts.json.
import { writeFileSync } from "node:fs";

import { base64, gateway, pick, random } from "./load.mjs";

const {
	buildTranscriptionBody,
	extractTranscriptionTokenUsage,
	getGeminiAudioMimeType,
	getTranscriptionHeaders,
	getTranscriptionUpstreamPath,
	getUnsupportedTranscriptionParam,
	hasTranscriptOutput,
	normalizeTranscriptionResponse,
} = await gateway("transcriptions/providers");

const PROVIDERS = [
	...["xai", "elevenlabs", "google-ai-studio", "groq", "deepinfra"],
	...["prime-intellect", "alibaba", "mistral"],
];
const times = (count, make) => Array.from({ length: count }, make);

const file = (name, type) => new File(["RIFFdata"], name, { type });
const OPTIONS = [
	{},
	{ file: file("a.wav", "audio/wav") },
	{ file: file("", "") },
	{ file: file("talk.mp3", "application/octet-stream") },
	{ file: file("talk.mpga", ""), language: "en", diarize: true },
	{ file: file("talk.txt", "video/webm"), fillerWords: true },
	{ url: "https://x.example/a.ogg?b=1" },
	{ url: "https://x.example/a", language: "de", keyterms: ["Zoë", "a", "a"] },
	{ url: "https://x.example/a.m4a", keyterms: ["2", "b", "1"], diarize: true },
	{ file: file("both.flac", ""), url: "https://x.example/b.wav" },
	{
		file: file("all.opus", ""),
		language: "x",
		keyterms: ['q"'],
		fillerWords: true,
		diarize: true,
	},
].map((options) => ({
	diarize: false,
	fillerWords: false,
	keyterms: [],
	...options,
}));
const requests = [];
for (const provider of PROVIDERS) {
	for (const [at, options] of OPTIONS.entries()) {
		const body = await buildTranscriptionBody(provider, "m/1", options);
		requests.push([
			provider,
			at,
			getUnsupportedTranscriptionParam(provider, options),
			typeof body === "string"
				? body
				: [...body].map(([name, value]) =>
						typeof value === "string"
							? [name, value]
							: [name, value.name, value.type],
					),
		]);
	}
}
const options = OPTIONS.map(({ file: sent, ...rest }) => ({
	...rest,
	...(sent ? { name: sent.name, type: sent.type } : {}),
}));

const TEXTS = ["", " hello ", "Zoë 😀", "\u00a0x\ufeff", "a\n"];
const NUMBERS = [0, 1, 1.25, 1500, 12.345, 1e-7, -3, 7999, 2 ** 40];
const ODD = [null, true, "5", [], {}, "1.5s", "speaker_1"];
const some = (list) => (random(6) === 0 ? pick(ODD) : pick(list));
const maybe = (make) => (random(5) === 0 ? undefined : make());
const list = (make) =>
	random(9) === 0
		? pick(ODD)
		: times(random(4), () => (random(9) === 0 ? pick(ODD) : make()));
const speaker = () =>
	pick(["speaker_0", "speaker_12", "speaker_x", "S7", "7", "", 3, null, "1 "]);
const offset = () =>
	some(["1s", "1.250s", " 2.5s ", "1.s", ".5s", "s", "-1s", "12", "03.10s"]);
const word = () => ({
	text: maybe(() => some(TEXTS)),
	word: maybe(() => some(TEXTS)),
	type: pick([
		undefined,
		"word",
		"spacing",
		"audio_event",
		"word_info",
		"text",
	]),
	start: maybe(() => some(NUMBERS)),
	end: maybe(() => some(NUMBERS)),
	begin_time: maybe(() => some(NUMBERS)),
	end_time: maybe(() => some(NUMBERS)),
	start_offset: maybe(offset),
	end_offset: maybe(offset),
	speaker_id: maybe(() => pick([speaker(), 2])),
	speaker: maybe(speaker),
	language_code: maybe(() => some(["en", "de-DE"])),
});
const usage = () => ({
	input_tokens: maybe(() => some(NUMBERS)),
	output_tokens: maybe(() => some(NUMBERS)),
	duration: maybe(() => some(NUMBERS)),
	prompt_audio_seconds: maybe(() => some(NUMBERS)),
	total_input_tokens: maybe(() => some(NUMBERS)),
	total_output_tokens: maybe(() => some(NUMBERS)),
	total_thought_tokens: maybe(() => some(NUMBERS)),
	input_tokens_by_modality: maybe(() =>
		list(() => ({
			modality: some(["audio", "AUDIO", "text"]),
			tokens: some(NUMBERS),
		})),
	),
});
const FORMS = {
	xai: () => ({
		text: maybe(() => some(TEXTS)),
		duration: maybe(() => some(NUMBERS)),
		words: maybe(() => list(word)),
		channels: maybe(() => list(() => ({ text: maybe(() => some(TEXTS)) }))),
		usage: maybe(usage),
		model: maybe(() => "their-name"),
		2: "second",
	}),
	elevenlabs: () => ({
		text: maybe(() => some(TEXTS)),
		language_code: maybe(() => some(["eng"])),
		audio_duration_secs: maybe(() => some(NUMBERS)),
		words: maybe(() => list(word)),
	}),
	"google-ai-studio": () => ({
		steps: maybe(() =>
			list(() => ({
				type: pick([undefined, "model_output", "thought", null]),
				content: maybe(() =>
					list(() => ({
						type: some(["text", "text", "audio"]),
						text: maybe(() => some(TEXTS)),
						annotations: maybe(() => list(word)),
					})),
				),
			})),
		),
		usage: maybe(() => some([usage()])),
	}),
	alibaba: () => ({
		output: maybe(() =>
			some([
				{
					text: maybe(() => some(TEXTS)),
					sentences: random(2)
						? list(() => ({ speaker_id: some([1, 2]), words: list(word) }))
						: undefined,
					sentence: maybe(() => ({
						words: list(word),
						speaker_id: maybe(speaker),
					})),
				},
			]),
		),
		usage: maybe(() => some([usage()])),
	}),
	mistral: () => ({
		text: maybe(() => some(TEXTS)),
		language: maybe(() => some(["fr"])),
		segments: maybe(() => list(word)),
		usage: maybe(() => some([usage()])),
	}),
	groq: () => ({
		text: maybe(() => some(TEXTS)),
		language: maybe(() => some(["English"])),
		duration: maybe(() => some(NUMBERS)),
		words: maybe(() => list(word)),
	}),
};
/** Qwen-Audio-4-ASR has no `output`. */
const TOP_LEVEL = [
	{ text: "Hi. ", words: [{ text: "Hi", begin_time: 0, end_time: 500 }] },
	{ text: " there", speaker_id: 1, words: [{ text: " there" }] },
].map((sentence, at, sentences) => ({
	sentence,
	...(at > 0 ? { sentences } : {}),
	text: "Hi. there ",
	usage: { duration: 3, input_tokens: 0, output_tokens: 0 },
}));
const answers = [
	...Object.entries(FORMS).flatMap(([provider, make]) =>
		times(95, () => [provider, make()]),
	),
	...TOP_LEVEL.map((body) => ["alibaba", body]),
].map(
	([provider, made]) => {
		const text = JSON.stringify(made);
		const body = JSON.parse(text);
		const tokens = extractTranscriptionTokenUsage(provider, body);
		return [
			provider,
			text,
			hasTranscriptOutput(provider, body),
			JSON.stringify(normalizeTranscriptionResponse(provider, body)),
			tokens && [
				tokens.audioInputTokens,
				tokens.textInputTokens,
				tokens.outputTokens,
			],
		];
	},
);

const mimes = [
	...[undefined, "", "audio/wav", "Audio/X-WAV; codecs=1", "audio/mp4"],
	...["video/webm", "text/plain", "application/octet-stream", " ;audio/wav"],
	...["audio/mpeg", "audio/aiff ;", "\ufeffaudio/flac"],
].flatMap((type) =>
	[
		...[undefined, "", "a", "a.wav", "a.MP3", "https://x.example/a.ogg?b=.wav"],
		...[
			"a.b.flac#c.mp3",
			"a.",
			".m4a",
			"a.txt",
			"a.mpga",
			"a.oga",
			"dir.wav/a",
		],
	].map((name) => [
		type ?? null,
		name ?? null,
		getGeminiAudioMimeType(type, name) ?? null,
	]),
);

writeFileSync(
	`${process.env.TESTDATA}/audio-transcripts.json`,
	`${JSON.stringify({
		file: base64("RIFFdata"),
		options,
		requests,
		answers,
		mimes,
		paths: PROVIDERS.map((provider) => [
			provider,
			getTranscriptionUpstreamPath(provider),
			getTranscriptionHeaders(provider, "KEY"),
		]),
	})}\n`,
);
process.exit(0);
