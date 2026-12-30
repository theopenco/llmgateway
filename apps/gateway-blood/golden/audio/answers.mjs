// What becomes of the answers of the providers of speech: whole requests to the compiled TypeScript with a provider that
// answers as told. The answer to the client and what its log row says of it. Writes audio-answers.json.
import { writeFileSync } from "node:fs";

import { base64, gateway, load, stage } from "./load.mjs";

// Audio is not fetched from the own network, as in production.
delete process.env.ALLOW_INSECURE_PROVIDER_URLS;

const { speech } = await gateway("speech/speech");
const { encryptProviderKey } = await load(
	"packages/shared/dist/provider-key-crypto.js",
);

// The organization's own key, so that texts of the provider are not replaced. That is proven elsewhere.
Object.assign(stage, {
	key: { id: "key", status: "active", projectId: "project", createdBy: "u" },
	project: {
		...{ id: "project", organizationId: "org", status: "active" },
		mode: "api-keys",
	},
	organization: {
		...{ id: "org", kind: "default", status: "active", plan: "free" },
		...{ devPlan: "none", chatPlan: "none", credits: "10" },
	},
	providerKey: {
		...{ id: "own", organizationId: "org", options: { azure_resource: "r" } },
		tokenCiphertext: encryptProviderKey("secret", "own", "org"),
	},
});

let answers = [];
globalThis.fetch = async () => {
	const [status, headers, body] = answers.shift();
	if (status === 0) {
		throw new TypeError(body);
	}
	return new Response(body, { status, headers });
};

const cases = [];
async function add(body, ...replies) {
	stage.rows.length = 0;
	answers = [...replies];
	const response = await speech.request("/", {
		method: "POST",
		headers: { "content-type": "application/json", authorization: "Bearer t" },
		body: JSON.stringify(body),
	});
	let bytes;
	try {
		bytes = Buffer.from(await response.arrayBuffer());
	} catch {
		bytes = Buffer.from("cut off");
	}
	await new Promise((resolve) => setTimeout(resolve, 2));
	if (stage.rows.length > 1) {
		throw new Error(`${stage.rows.length} rows for ${JSON.stringify(body)}`);
	}
	const [row] = stage.rows;
	const attempt = row?.routingMetadata.routing.at(-1);
	cases.push([
		JSON.stringify(body),
		replies.map(([status, headers, reply]) => [
			status,
			headers["content-type"] ?? null,
			base64(Buffer.from(reply)),
		]),
		[
			response.status,
			response.headers.get("content-type"),
			response.headers.get("content-length"),
			base64(bytes),
		],
		row && {
			attempt: [attempt.status_code, attempt.error_type, attempt.succeeded],
			finish: [row.finishReason, row.hasError, row.canceled, row.streamed],
			size: row.responseSize,
			content: row.content,
			tokens: [row.promptTokens, row.completionTokens, row.totalTokens],
			costs: [row.inputCost, row.outputCost, row.requestCost, row.cost],
			estimated: row.estimatedCost,
			details: row.errorDetails,
		},
	]);
}

const JSON_TYPE = { "content-type": "application/json" };
const json = (value, status = 200) => [
	status,
	JSON_TYPE,
	typeof value === "string" ? value : JSON.stringify(value),
];
const audio = (bytes, type = "audio/mpeg") => [
	200,
	type ? { "content-type": type } : {},
	Buffer.from(bytes),
];
const MP3 = [255, 243, 1, 2, 3, 4, 5, 6];
const floats = (...samples) =>
	Buffer.concat(
		samples.map((sample) => {
			const bytes = Buffer.alloc(4);
			bytes.writeFloatLE(sample);
			return bytes;
		}),
	);
/** A WAV file with these samples. */
function wav(samples) {
	const file = Buffer.alloc(44 + samples.length);
	file.write("RIFF", 0);
	file.writeUInt32LE(36 + samples.length, 4);
	file.write("WAVEfmt ", 8);
	file.writeUInt32LE(16, 16);
	file.write("data", 36);
	file.writeUInt32LE(samples.length, 40);
	Buffer.from(samples).copy(file, 44);
	return file;
}
const long = Array.from({ length: 40_000 }, (_, at) => (at * 31) % 251);
const text = "Zoë says \u{1f600} hi";

for (const more of [{}, { stream_format: "sse" }]) {
	// The audio itself, billed by characters.
	for (const model of ["tts-1", "tts-1-hd", "eleven-v3", "qwen3-tts-1.7b"]) {
		await add({ model, input: text, ...more }, audio(MP3));
	}
	await add({ model: "tts-1", input: "a\ud83d", ...more }, audio(MP3, null));
	await add(
		{ model: "tts-1", input: text, response_format: "wav", ...more },
		audio(wav([1, 2]), "audio/x-wav"),
	);
	await add(
		{ model: "tts-1", input: text, response_format: "opus", ...more },
		audio(MP3, null),
	);
	await add(
		{ model: "tts-1", input: text, response_format: "pcm", ...more },
		audio([1, 2], "audio/pcm"),
	);
	await add(
		{ model: "tts-1", input: text, response_format: "pcm", ...more },
		audio([65], "text/plain"),
	);
	await add({ model: "tts-1", input: text, ...more }, audio([], "audio/mpeg"));
	await add(
		{ model: "tts-1", input: text, ...more },
		audio(Buffer.from("<html><body>No</body></html>".padEnd(80)), "audio/mpeg"),
	);

	// Events, billed by tokens.
	const events = (...list) => [
		200,
		{ "content-type": "text/event-stream" },
		list.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
	];
	const delta = { type: "speech.audio.delta", audio: base64(MP3) };
	const done = (usage) => ({ type: "speech.audio.done", usage });
	for (const [format, list] of [
		["mp3", [delta, delta, done({ input_tokens: 14, output_tokens: 101 })]],
		["opus", [delta, done({ input_tokens: 0, output_tokens: 0 })]],
		["wav", [delta, done({ input_tokens: 14 })]],
		["aac", [delta, done()]],
		["flac", [delta]],
		["mp3", [done({ input_tokens: 14, output_tokens: 101 })]],
		["mp3", [{ type: "error", error: { message: "Out of voice" } }]],
	]) {
		await add(
			{
				model: "gpt-4o-mini-tts",
				input: text,
				response_format: format,
				...more,
			},
			events(...list),
		);
	}

	// Base64 in JSON.
	const mistral = "voxtral-mini-tts-3-0";
	for (const [format, reply] of [
		["mp3", { audio_data: base64(MP3) }],
		...(more.stream_format ? [["mp3", { audio_data: base64(long) }]] : []),
		["mp3", { audio_data: `data:audio/mpeg;base64,${base64(MP3)}` }],
		["mp3", { audio_data: "data:audio/mpeg" }],
		["mp3", { audio_data: "not base64!" }],
		["mp3", { audio_data: 5, message: "x".repeat(2100) }],
		["mp3", { audio_data: base64(Buffer.from('{"error":"x"}')) }],
		["mp3", { note: "\u{1f600}".repeat(1100) }],
		["wav", { audio_data: base64(wav([])) }],
		["wav", { audio_data: base64(wav([1, 2, 3])) }],
		[
			"pcm",
			{ audio_data: base64(floats(0, 0.5, -0.5, 1, -1, 2, -2, NaN, 0.1)) },
		],
		["pcm", { audio_data: base64([1, 2, 3]) }],
		["flac", { audio_data: base64(MP3) }],
	]) {
		await add(
			{ model: mistral, input: text, response_format: format, ...more },
			json(reply),
		);
	}
	await add(
		{ model: mistral, input: "a\ud83d", ...more },
		json({ audio_data: base64(MP3) }),
	);
	const native = { model: "chatterbox-multilingual", input: text, ...more };
	await add(native, json({ audio: `data:audio/mp3;base64,${base64(MP3)}` }));
	await add(native, json({ audio: null }));

	// A URL in JSON.
	const url = "http://files.oss-cn.aliyuncs.com/a.wav";
	const spoken = (usage, extra) =>
		json({ output: { audio: { url } }, usage, ...extra });
	for (const model of [
		"qwen-audio-3.0-tts-plus",
		"qwen-audio-3.1-tts-flash",
		"qwen-audio-3.1-tts-next",
	]) {
		for (const usage of [
			{ characters: 31, input_tokens: 9, output_tokens: 77 },
			{ characters: 1.5, input_tokens: -1, output_tokens: "5" },
			{ input_tokens: 9 },
			undefined,
			"none",
		]) {
			await add(
				{ model, input: text, ...more },
				spoken(usage),
				audio(wav([1, 2]), "audio/wav"),
			);
		}
	}
	const plus = { model: "qwen-audio-3.0-tts-plus", input: text, ...more };
	await add(plus, spoken(), audio([], "audio/wav"));
	await add(plus, spoken(), audio(Buffer.from('{"a":1}'), "audio/wav"));
	await add(plus, spoken(), audio(MP3, "application/json"));
	await add(plus, spoken(), [404, {}, "gone"]);
	await add(plus, spoken(), [500, {}, ""]);
	await add(plus, spoken(), [0, {}, "fetch failed"]);
	await add(plus, spoken(), [
		302,
		{ location: "https://elsewhere.example/" },
		"",
	]);
	await add(
		plus,
		json({ output: { audio: { url: "https://127.0.0.1/a.wav" } } }),
	);
	await add(
		plus,
		json({ output: { audio: { url: "ftp://x.aliyuncs.com/a" } } }),
	);
	await add(
		plus,
		json({
			output: { audio: { url: "" } },
			message: "Voice is asleep",
			code: "Sleep",
		}),
	);
	await add(plus, json({ output: { audio: { url: 5 } }, message: "" }));
	await add(plus, json({ output: null, message: { a: 1 } }));
	await add(plus, json({ output: { audio: null }, message: 0 }));
	await add(plus, json({ output: [], message: null }));
	await add(plus, json({ request_id: "x" }));

	// Gemini.
	const gemini = { model: "gemini-3.8-flash-tts", input: text, ...more };
	const inline = (data, mimeType) => ({ inlineData: { data, mimeType } });
	const said = (parts, extra) =>
		json({
			candidates: [{ content: { parts }, finishReason: "STOP" }],
			...extra,
		});
	const counts = {
		usageMetadata: { promptTokenCount: 21, candidatesTokenCount: 333 },
	};
	const samples = base64([1, 0, 2, 0]);
	for (const [format, reply] of [
		["wav", said([inline(samples, "audio/L16;rate=16000")], counts)],
		["pcm", said([inline(samples, "audio/L16;rate=16000")], counts)],
		[
			"wav",
			said([{ text: "x" }, null, inline(samples)], {
				usageMetadata: { promptTokenCount: 5 },
			}),
		],
		[
			"wav",
			said([inline(5), inline(samples, "AUDIO/pcm"), inline("AAAA", "text/x")]),
		],
		["wav", said([inline(base64(wav([9, 9])), "audio/wav")], counts)],
		["pcm", said([inline(base64(wav([9, 9])), "audio/wav")], counts)],
		["wav", said([inline(base64(wav([])), "audio/wav")], counts)],
		["wav", said([inline(samples, "application/octet-stream")], counts)],
		["wav", said([inline(samples, "application/octet-streams")], counts)],
		["wav", said([inline(samples, "application/octet-stream;x")], counts)],
		["wav", said([inline(samples, "video/mp4")], counts)],
		["wav", said([inline(samples, null)], counts)],
		["wav", said([inline(samples, 7)], counts)],
		["wav", said([inline(samples, "audio/L16;rate=2147483647")], counts)],
		["wav", said([inline(samples, "audio/L16;rate=2147483648")], counts)],
		["wav", said([inline(samples, "audio/L16;rate=99999999999999")], counts)],
		[
			"wav",
			said([inline(samples, "audio/L16;rate=0")], { usageMetadata: "x" }),
		],
		["wav", said([inline("", "audio/wav")], counts)],
		["wav", said([inline(base64(Buffer.from("[1,2]")), "audio/wav")], counts)],
		["wav", said({ 0: inline(samples) }, counts)],
		["wav", said("text", counts)],
		["wav", json({ candidates: [] })],
		[
			"wav",
			json({ candidates: { 0: { content: { parts: [inline(samples)] } } } }),
		],
		["wav", json({ candidates: [{ finishReason: "SAFETY" }] })],
		["wav", json({ candidates: [{ finishReason: "OTHER" }] })],
		["wav", json({ candidates: [{ finishReason: 5 }] })],
		["wav", json({ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } })],
		[
			"wav",
			json({
				promptFeedback: { blockReason: null },
				candidates: [{ finishReason: "BLOCKLIST" }],
			}),
		],
		["wav", json({})],
	]) {
		await add({ ...gemini, response_format: format }, reply);
	}

	// Lyria.
	const songs = [
		{
			predictions: [
				{ bytesBase64Encoded: base64(wav([1, 2])), mimeType: "audio/wav" },
			],
		},
		{ predictions: [{ audioContent: base64(MP3) }] },
		{ predictions: [{ audioContent: base64(wav([])) }] },
		{ predictions: "x" },
		{ predictions: 5 },
		{ steps: "x" },
		{ steps: {} },
		{ predictions: [{}], steps: 5 },
		{ predictions: null, steps: null },
		{
			steps: [
				{
					content: [
						{ type: "audio", data: base64(MP3), mime_type: "audio/mpeg" },
					],
				},
			],
			usage: { total_input_tokens: 11, total_output_tokens: 222 },
		},
		{
			steps: [
				{
					content: [{ type: "audio", data: base64(MP3), mime_type: "video/x" }],
				},
			],
		},
		{ candidates: [{ finishReason: "SAFETY" }] },
	];
	for (const song of songs) {
		for (const model of [
			"google-vertex/lyria-002",
			"google-ai-studio/lyria-3-pro-preview",
		]) {
			await add({ model, input: text, ...more }, json(song));
		}
	}
}

writeFileSync(
	`${process.env.TESTDATA}/audio-answers.json`,
	`${JSON.stringify(cases)}\n`,
);
console.log(cases.length, cases.filter((it) => it[2][0] === 200).length);
process.exit(0);
