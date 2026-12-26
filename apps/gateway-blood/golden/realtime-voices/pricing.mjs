// Usage blocks of the three realtime protocols, good and hostile, with what the compiled TypeScript makes of
// them. Writes testdata/voices-pricing.json.
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const dist = `${process.env.WT}/apps/gateway/dist/realtime`;
const load = (name) => import(pathToFileURL(`${dist}/${name}.js`).href);
const { Decimal } = createRequire(
	`${process.env.WT}/apps/gateway/package.json`,
)("decimal.js");
const speech = await load("transcription");
const live = await load("live-pricing");
const gemini = await load("gemini-pricing");
const generic = await load("pricing");

/** Every way one field can be wrong, for each field of `good`. */
function* mutations(good) {
	yield good;
	const values = [undefined, null, 0, 1, -1, 1.5, "7", "", true, [], {}, 1e21];
	for (const key of Object.keys(good)) {
		for (const value of values) {
			yield { ...good, [key]: value };
		}
	}
}
const oddities = [
	undefined,
	null,
	0,
	1,
	"x",
	true,
	[],
	[1],
	{},
	{ type: null },
];
const discounts = ["0", "0.2", "0.125", "1", "0.3333333333333333"];
const texts = (costs) =>
	Object.values(costs).map((cost) => [cost.toString(), cost.toNumber()]);

const tokens = {
	type: "tokens",
	total_tokens: 130,
	input_tokens: 100,
	output_tokens: 30,
	input_token_details: { text_tokens: 20, audio_tokens: 80 },
};
const transcription = [];
const snapshots = [
	["0.0000025", "0.000006", "0.00001", undefined, undefined],
	["0.0000025", undefined, "0.00001", undefined, "0"],
	["0", undefined, "0", "0.39", undefined],
	["0", "0.0", "0.000", "0.0170000001", "0.0"],
	[undefined, undefined, undefined, undefined, undefined],
	["0.0000025", "0.000006", "0.00001", "0.6", "0.01"],
].map(
	([
		inputPrice,
		inputAudioPrice,
		outputPrice,
		inputAudioHourPrice,
		requestPrice,
	]) => ({
		inputPrice,
		inputAudioPrice,
		outputPrice,
		inputAudioHourPrice,
		requestPrice,
	}),
);
const usages = [
	...oddities,
	...mutations(tokens),
	...[...mutations(tokens.input_token_details)].map((input_token_details) => ({
		...tokens,
		input_token_details,
	})),
	...[0, 0.1, 1 / 3, 7.25, 3600, 12345.678, 1e-9, 1e21, -1, null, "3"].map(
		(seconds) => ({ type: "duration", seconds }),
	),
	{ type: "duration" },
	{ type: "audio" },
	{ type: 4 },
	{ total_tokens: 0 },
	{ type: "tokens" },
	{
		...tokens,
		total_tokens: 987654351,
		input_tokens: 987654321,
		input_token_details: { text_tokens: 321, audio_tokens: 987654000 },
	},
];
usages.forEach((usage, index) => {
	const read = speech.normalizeTranscriptionUsage(usage);
	const item = { usage };
	transcription.push(item);
	if (!read.ok) {
		item.refused = read.reason;
		return;
	}
	item.counts = JSON.stringify(read.usage);
	item.priced = snapshots.map((mapping, at) => {
		const snapshot = speech.buildTranscriptionPriceSnapshot(mapping);
		const priced = speech.priceTranscriptionUsage(read.usage, snapshot);
		if (!priced.ok) {
			return priced.reason;
		}
		const discount = discounts[(index + at) % discounts.length];
		return {
			discount,
			costs: texts(
				speech.applyTranscriptionDiscount(priced.costs, new Decimal(discount)),
			),
		};
	});
});

const session = { seconds: 100, active_seconds: 70, paused_seconds: 30 };
const states = [
	{ seconds: 0, activeSeconds: 0, pausedSeconds: 0 },
	{ seconds: 60, activeSeconds: 50, pausedSeconds: 10 },
	{ seconds: 100, activeSeconds: 100, pausedSeconds: 0 },
	{ seconds: 90, activeSeconds: 50, pausedSeconds: 40 },
];
const livePrices = [
	{ inputAudioHourPrice: "4.2", standbyAudioHourPrice: "0.39" },
	{ inputAudioHourPrice: "3.3333333" },
	{ standbyAudioHourPrice: "1" },
	{},
];
const liveCases = [
	...oddities,
	...mutations(session),
	...[
		{ seconds: 100 },
		{ seconds: 100, active_seconds: 40 },
		{ seconds: 100, paused_seconds: 40 },
		{ seconds: 100, active_seconds: 140 },
		{ seconds: 100, paused_seconds: 140 },
		{ seconds: 61, active_seconds: 45, paused_seconds: 16 },
		{ seconds: 7_201, paused_seconds: 3_601 },
	],
].map((usage) => {
	const read = live.normalizeLiveUsage(usage);
	if (!read.ok) {
		return { usage, refused: read.reason };
	}
	const { seconds, activeSeconds, pausedSeconds } = read.usage;
	return {
		usage,
		counts: [seconds, activeSeconds, pausedSeconds],
		priced: states.map((billed) => {
			const more = live.liveUsageIncrement(read.usage, billed);
			return {
				more: [more.activeSeconds, more.pausedSeconds],
				costs: livePrices.map((mapping) => {
					const priced = live.priceLiveUsage(
						more,
						live.buildLivePriceSnapshot(mapping),
					);
					return priced.ok ? priced.totalCost.toString() : priced.reason;
				}),
			};
		}),
	};
});

const detail = (modality, tokenCount) => ({ modality, tokenCount });
const turn = {
	promptTokenCount: 118,
	cachedContentTokenCount: 30,
	responseTokenCount: 60,
	thoughtsTokenCount: 12,
	toolUsePromptTokenCount: 9,
	totalTokenCount: 187,
	promptTokensDetails: [detail("TEXT", 20), detail("AUDIO", 80)],
	cacheTokensDetails: [detail("TEXT", 10), detail("AUDIO", 20)],
	responseTokensDetails: [detail("AUDIO", 60)],
	toolUsePromptTokensDetails: [detail("TEXT", 9)],
};
const lists = [
	[],
	[null],
	[1],
	[[]],
	[{}],
	[detail("IMAGE", 0)],
	[detail("IMAGE", 3)],
	[detail("VIDEO", 0), detail("TEXT", 60)],
	[detail(undefined, 5)],
	[detail(7, 5)],
	[detail("", 5)],
	[detail("text", 5)],
	[detail("TEXT", -1)],
	[detail("TEXT", "4")],
	[detail("TEXT", 1.5)],
	[detail("TEXT", null)],
	[detail("TEXT")],
	[detail("TEXT", 30), detail("TEXT", 30)],
	[detail("TEXT", 54), detail("AUDIO", 1)],
	[detail("TEXT", 53)],
	[detail("AUDIO", 59)],
	[detail("AUDIO", 118)],
	[detail("AUDIO", 119)],
];
const geminiMapping = {
	inputPrice: "0.0000005",
	cachedInputPrice: "0.000000125",
	inputAudioPrice: "0.000003",
	outputPrice: "0.000002",
	outputAudioPrice: "0.000012",
};
const geminiCases = [
	...oddities.filter((usage) => usage?.type === undefined),
	...mutations(turn),
	...Object.keys(turn)
		.filter((key) => key.endsWith("Details"))
		.flatMap((key) => lists.map((list) => ({ ...turn, [key]: list }))),
	...[0, 1, 63, 64, 65, 66, 128, 130, 200].flatMap((gap) =>
		[0, 1, 64, 100].map((known) => ({
			promptTokenCount: known + gap,
			promptTokensDetails: known ? [detail("AUDIO", known)] : [],
		})),
	),
	{ promptTokenCount: 5, promptTokensDetails: [detail("TEXT", 5)] },
	{ promptTokenCount: 0, totalTokenCount: 1 },
	{ thoughtsTokenCount: 7 },
	{ totalTokenCount: 0 },
].map((usage) => {
	const read = gemini.normalizeGeminiRealtimeUsage(usage);
	if (!read.ok) {
		return { usage, refused: read.reason };
	}
	if (!read.billable) {
		return { usage, free: true };
	}
	const priced = generic.priceRealtimeUsage(
		read.usage,
		generic.buildRealtimePriceSnapshot(geminiMapping),
	);
	return {
		usage,
		counts: JSON.stringify(read.usage),
		costs: texts(
			generic.applyRealtimeDiscount(priced.costs, new Decimal("0.15")),
		),
	};
});

// The caller's URL of an ElevenLabs session, and audio as clients write it.
const eleven = await load("elevenlabs");
const names = [
	"model",
	"intent",
	"user",
	"safety_identifier",
	"keyterms",
	"entity_redaction",
	"model_id",
	"audio_format",
	"language_code",
	"commit_strategy",
	"vad_threshold",
	"vad_silence_threshold_secs",
	"filter_background_audio",
	"diarize",
	"include_timestamps",
	"secondary_languages",
	"no_verbatim",
	"multilang_mode",
	"min_speech_duration_ms",
	"min_silence_duration_ms",
	"keepalive_interval_ms",
	"enable_logging",
	"other",
	...Object.getOwnPropertyNames(Object.prototype),
	"é&",
];
const values = [
	"",
	"true",
	"false",
	"50",
	"49",
	"2000",
	"2001",
	"0500",
	"10000",
	"99999999999999999999999",
	"1.5",
	"-5",
	"+60",
	"x y&=é",
	"a".repeat(257),
	"é".repeat(256),
];
const queries = names
	.flatMap((name) =>
		(name in {} ? values.slice(0, 2) : values).map(
			(value) => new URLSearchParams([[name, value]]),
		),
	)
	.concat(
		[
			"model=a&model=b&no_verbatim=true",
			"no_verbatim=true&no_verbatim=true",
			"secondary_languages=a&model=x&secondary_languages=b+c%26&enable_logging=false",
			"secondary_languages=a&secondary_languages=",
			"min_speech_duration_ms=60&min_speech_duration_ms=1",
			"no_verbatim=true&diarize=1&keyterms=2",
			"",
		].map((query) => new URLSearchParams(query)),
	)
	.map((params) => {
		const read = eleven.buildElevenLabsRealtimeQuery(params);
		return read.ok
			? { asked: params.toString(), query: read.query.toString() }
			: { asked: params.toString(), refused: [read.code, read.message] };
	});
let seed = 5;
const next = (n) => {
	seed = (seed * 1103515245 + 12345) % 2147483648;
	return Math.floor((seed / 2147483648) * n);
};
const letters = "ABYZabyz0189+/-_AAAA= \n.\u0141\u00e9\u013d\u4e41😀";
const audio = [
	"",
	"=",
	"====",
	"A",
	"AA",
	"AAA",
	"AAAA",
	"QUJDQR==",
	"QUJDQUI",
];
for (let i = 0; i < 400; i++) {
	audio.push(
		Array.from({ length: next(14) }, () => letters[next(letters.length)]).join(
			"",
		),
	);
}
const sounds = audio.map((text) => {
	const bytes = Buffer.from(text, "base64");
	return [text, bytes.toString("base64"), bytes.length];
});
const fixed = [
	0, 0.125, 10.125, 10.375, 0.005, 1.005, 299.995, 299.999, 100, 187.5,
	0.015625,
];
for (let bytes = 1; bytes < 14_000; bytes += 97) {
	fixed.push((bytes / 48_000) * 1000, (bytes / 44_100 / 2) * 1000);
}

writeFileSync(
	`${process.env.TESTDATA}/voices-pricing.json`,
	JSON.stringify({
		snapshots: snapshots.map((mapping) => ({
			mapping: [
				mapping.inputPrice,
				mapping.inputAudioPrice,
				mapping.outputPrice,
				mapping.inputAudioHourPrice,
				mapping.requestPrice,
			],
			stored: JSON.stringify(speech.buildTranscriptionPriceSnapshot(mapping)),
		})),
		transcription,
		states: states.map((state) => Object.values(state)),
		livePrices: livePrices.map((mapping) => ({
			mapping: [mapping.inputAudioHourPrice, mapping.standbyAudioHourPrice],
			stored: JSON.stringify(live.buildLivePriceSnapshot(mapping)),
		})),
		live: liveCases,
		geminiMapping,
		gemini: geminiCases,
		queries,
		sounds,
		fixed: fixed.map((x) => [x, x.toFixed(2)]),
	}),
);
console.log({
	transcription: transcription.length,
	live: liveCases.length,
	gemini: geminiCases.length,
});
