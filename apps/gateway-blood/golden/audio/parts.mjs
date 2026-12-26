// What the compiled TypeScript of the audio endpoints makes of single values: payloads that may be audio,
// containers, base64, errors in an answer. Writes audio-parts.json.
import { writeFileSync } from "node:fs";

import { base64, gateway, pick, random } from "./load.mjs";

const speech = await gateway("speech/speech");
const { speechPayloadPrefix, encodeSpeechEvents, isNonAudioSpeechResponse } =
	await gateway("speech/speech-stream");
const { extractMusicAudio } = await gateway("speech/music");
const { toHttpsDashScopeResultUrl } = await gateway(
	"speech/dashscope-result-url",
);
const { decodeBase64 } = await gateway("lib/decode-base64");
const { parseBufferedResponse } = await gateway("lib/parse-buffered-response");

const times = (count, make) => Array.from({ length: count }, make);
const bytes = (text) => Buffer.from(text, "latin1");

// Pieces that decide whether something is audio, a page or JSON, put together at random.
const PIECES = [
	...["<", ">", "</", "a", "b", "html", "Z", " ", "\n", "\t", "/", "-", ":"],
	...["{", "}", "[", "]", '"', '"a"', "1", "true", "null", ",", ".", "\0"],
	...["<!doctype ", "<!DOCTYPE\n", "<!--", "<?xml", "<?xml ", "<!doctype"],
	...["RIFF", "ID3", "OggS", "fLaC", "\x7f", "\x1b", "é", "\xa0", "\xff\xfb"],
	...["\xc3", "\xc3\xa9", "\xe2\x82", "\xe2\x80\x83", "\xef\xbb\xbf", "\xf0"],
	...["\xe0\x80", "\xed\xa0\x80", "\xf0\x9f\x98\x80", "\xf4\x90", "\xef\xbb"],
	...["\\u0041", "\\", "error", '{"error":', "[1,", "word ".repeat(9)],
];
const payloads = [
	"",
	...PIECES,
	...times(1400, () => times(1 + random(7), () => pick(PIECES)).join("")),
	...times(200, () => times(20 + random(20), () => pick(PIECES)).join("")),
	`<html ${"x".repeat(80)}`,
	`<html ${"x".repeat(56)}>`,
	`<div>${"\xff".repeat(80)}`,
	`<div>${"\xff".repeat(20)}<p`,
	" ".repeat(70),
	`${" ".repeat(63)}a`,
	`{"a":"${"x".repeat(100)}"}`,
	`${"a".repeat(63)}\xc3`,
	`${"a".repeat(63)}\xc3\xa9`,
].map(bytes);
const prefixes = payloads.map((sample) => [
	base64(sample),
	speechPayloadPrefix(sample),
	speechPayloadPrefix(sample, true),
]);

const wav = (chunks) =>
	Buffer.concat([
		bytes("RIFF\0\0\0\0WAVE"),
		...chunks.map(([id, declared, data]) => {
			const head = Buffer.alloc(8);
			head.write(id, 0, "latin1");
			head.writeUInt32LE(declared, 4);
			return Buffer.concat([head, bytes(data)]);
		}),
	]);
const containers = [
	bytes(""),
	bytes("RIFF"),
	bytes("RIFF\0\0\0\0WAVE"),
	bytes("RIFF\0\0\0\0WAVX"),
	bytes("raw samples without a header"),
	bytes("\xd2IFF\0\0\0\0WAVEdata\x01\0\0\0a"),
	wav([["data", 4, "abcd"]]),
	wav([["data", 400, "abcd"]]),
	wav([["data", 0, ""]]),
	wav([
		["fmt ", 3, "abc\0"],
		["data", 2, "xyz"],
	]),
	wav([
		["fmt ", 0xffffffff, "abcd"],
		["data", 2, "xy"],
	]),
	wav([
		["LIST", 2, "ab"],
		["LIST", 0, ""],
		["data", 5, "hello"],
	]),
	speech.pcmToWav(bytes("samples!"), 24000),
].map((file) => {
	const samples = speech.extractWavPcm(file);
	return [base64(file), samples ? base64(samples) : null];
});
const headers = [
	[8, 24000],
	[0, 16000],
	[3, 44100],
].map(([length, rate]) => [
	length,
	rate,
	base64(speech.pcmToWav(Buffer.alloc(length, 7), rate)),
]);
const rates = [
	...["audio/L16;rate=24000", "audio/L16;rate=16000;codec=pcm", "audio/wav"],
	...["rate=0", "rate=", "x-rate=8000", "rate=a rate=48000", "rate=007"],
].map((type) => [type, speech.parseSampleRate(type)]);

const floats = [
	...[0, -0, 1, -1, 0.5, -0.5, 1.5, -7, NaN, Infinity, -Infinity, 1e-9],
	...[0.99999, -0.99999, 1.525925e-5, 4.5777764e-5, -4.5777764e-5],
	...times(300, () => (random(2_000_001) - 1_000_000) / 990_000),
];
const samples = Buffer.alloc(floats.length * 4 + 3, 9);
floats.forEach((value, at) => samples.writeFloatLE(value, at * 4));

const ALPHABET = "ABab01+/=-_ \n.é";
const encoded = [
	...["", "=", "==", "A", "AA", "AA==", "AB==", "AAA", "AAA=", "AAB=", "AAAA"],
	...["AAAAA", "AAAA=", "AAAA====", "AA=A", "QUJD", "QUJDRA", "QUJDRA=="],
	...["QUJD\n", " QUJD", "QUI", "QUJDR", "_-8=", "//8=", "//8", "/w", "/x"],
	...times(400, () => times(1 + random(9), () => pick([...ALPHABET])).join("")),
	...times(60, () => base64(times(random(40), () => random(256)))),
].map((text) => {
	const found = decodeBase64(text);
	return [text, found ? base64(found) : null];
});

const VALUES = [
	...[undefined, null, "", "a message", 0, 1, 400, 404, 429, 499, 500, 503],
	...[599, 600, 399, 400.5, "400", "0400", "503", "4e2", "error", true, false],
	...["invalid_request_error", "INVALID_ARGUMENT", "invalid_request", {}, []],
	...[{ message: "inner" }, { status: 404 }, { code: "429" }, [{ msg: "m" }]],
	...[{ code: "voice_access_denied" }, [1], [null], [{ msg: 1 }], "\ud83d"],
];
const FIELDS = [
	...["error", "status", "status_code", "statusCode", "code", "type"],
	...["message", "detail", "audio"],
];
const object = () =>
	Object.fromEntries(
		times(random(4), () => [pick(FIELDS), pick(VALUES)]).filter(
			([, value]) => value !== undefined,
		),
	);
const texts = [
	...["", "null", "[]", "{}", "5", '"text"', "<html>", "{", "\ufeff{}", "tru"],
	...VALUES.filter((value) => value !== undefined).map((value) =>
		JSON.stringify(value),
	),
	...times(500, () => {
		const body = object();
		if (random(2)) {
			body.error = object();
		}
		return JSON.stringify(body);
	}),
];
const answers = texts.flatMap((text, at) =>
	(at < 30 ? [200, 201, 400, 503] : [200, 400]).map((status) => {
		// `response.text()` drops the mark.
		const sent = text.replace(/^\ufeff/, "");
		const judged = parseBufferedResponse(
			new Response(null, { status, statusText: "Given" }),
			sent,
			(payload) => payload.audio !== undefined,
			"Expected something else",
		);
		return [
			text,
			status,
			judged.response.status,
			judged.response.statusText,
			JSON.stringify(judged.json),
			...(judged.response.ok
				? []
				: [
						speech.extractUpstreamErrorMessage(judged.json, "fallback"),
						speech.isElevenLabsVoiceAccessDenied(judged.json),
					]),
		];
	}),
);

const urls = [
	"http://dashscope-result.oss-ap-southeast-1.aliyuncs.com/a/b.wav?Expires=1&Signature=a%2Bb%3D",
	"HTTP://Bucket.OSS.ALIYUNCS.COM/a b.wav",
	"http://x.aliyuncs.com:80/a",
	"http://x.aliyuncs.com:8080/a",
	"http://x.aliyuncs.com",
	"https://x.aliyuncs.com/a",
	"http://aliyuncs.com/a",
	"http://x.aliyuncs.com.evil.example/a",
	"http://x.aliyuncs.com@evil.example/a",
	"http://evil.example/x.aliyuncs.com",
	"ftp://x.aliyuncs.com/a",
	"not a url",
	"",
].map((url) => [url, toHttpsDashScopeResultUrl(url)]);

const audio = { data: "QUJD", mime_type: "audio/mpeg", type: "audio" };
const songs = [
	{},
	{ predictions: [] },
	{ predictions: [null, { bytesBase64Encoded: "QUJD" }] },
	{ predictions: [{ audioContent: "QUJD", mimeType: "audio/x" }] },
	{ predictions: [{ bytesBase64Encoded: 5, audioContent: "QUI=" }] },
	{ predictions: [{ mimeType: "audio/wav" }], steps: [{ content: [audio] }] },
	{ predictions: [{ bytesBase64Encoded: "" }], usage: {} },
	{ steps: [] },
	{ steps: [null, {}, { content: [null, { type: "text" }, audio] }] },
	{ steps: [{ content: [{ ...audio, data: 5 }] }, { content: [audio] }] },
	{ steps: [{ content: [{ ...audio, mime_type: 5 }] }] },
	{
		steps: [{ content: [audio] }],
		usage: { total_input_tokens: 12, total_output_tokens: 34.5 },
	},
	{ steps: [{ content: audio }] },
	{ usage: { total_input_tokens: "12", total_output_tokens: null } },
].map((body) => [JSON.stringify(body), extractMusicAudio(body)]);
const types = [
	...[undefined, "audio/mpeg", "text/html", "TEXT/HTML; charset=utf-8"],
	...["application/json", "application/problem+json", "text/json ; a", "+json"],
	...["application/xhtml+xml", "application/octet-stream", "text/plain", ""],
].map((type) => [
	type ?? null,
	isNonAudioSpeechResponse(
		new Response(
			null,
			type === undefined ? {} : { headers: { "content-type": type } },
		),
	),
]);

const long = Buffer.from(times(70_000, (_, at) => at % 251));
const events = [0, 1, 5, 32768, 32769, 70_000].map((length) => [
	length,
	Buffer.from(encodeSpeechEvents(long.subarray(0, length), { a: 1 })).toString()
		.length,
	length < 100
		? Buffer.from(
				encodeSpeechEvents(long.subarray(0, length), { a: 1 }),
			).toString()
		: null,
]);

writeFileSync(
	`${process.env.TESTDATA}/audio-parts.json`,
	`${JSON.stringify({
		prefixes,
		containers,
		headers,
		rates,
		floats: [base64(samples), base64(speech.float32PcmToInt16(samples))],
		encoded,
		answers,
		urls,
		songs,
		types,
		events,
	})}\n`,
);
process.exit(0);
