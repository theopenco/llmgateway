// What a stream of audio becomes on its way to the client: the pieces the compiled TypeScript passes on, how it ends and
// what is counted, for answers cut into pieces at many places. Writes audio-streams.json.
import { writeFileSync } from "node:fs";

import { base64, gateway, pick, random } from "./load.mjs";

const { prepareSpeechStream } = await gateway("speech/speech-stream");

const event = (data, end = "\n\n") =>
	`data: ${typeof data === "string" ? data : JSON.stringify(data)}${end}`;
const delta = (bytes, more) =>
	event({ type: "speech.audio.delta", audio: base64(bytes), ...more });
const done = (usage, more) =>
	event({ type: "speech.audio.done", usage, ...more });
const some = [255, 243, 1, 2, 3];
const counted = { input_tokens: 7, output_tokens: 90, total_tokens: 97 };

const EVENTS = [
	delta(some) + done(counted),
	delta(some) + delta([1]) + done(),
	delta(some) + done({ input_tokens: -1, output_tokens: 1.5 }),
	delta(some) +
		done({ input_tokens: "7", output_tokens: 2 ** 53, more: { a: 1 } }),
	delta(some) +
		done({ input_tokens: 0, output_tokens: null, cost: "x" }, { z: 1, 5: 2 }),
	delta(some) + done("text\u{1f600}"),
	delta(some) + done([1, 2]),
	delta(some) + done(5),
	`: ping\n\n${delta(some)}event: x\ndata: [DONE]\n\n${done(counted)}`,
	`id: 1\n\n\n\n${delta(some)}${done(counted)}`,
	delta(some),
	delta(some) + event("[DONE]"),
	done(counted),
	delta([]) + done(counted),
	"",
	"\n\n\n",
	" \u00a0\ufeff\n",
	"\ufeff" + delta(some) + done(counted),
	delta(some) + done(counted) + delta(some),
	delta(some) + event("{") + done(counted),
	delta(some) + event("null"),
	event("0"),
	event("[]") + delta(some) + done(counted),
	delta(some) + event({ type: "error", error: { message: "Boom", code: "x" } }),
	event({ type: "error", error: { message: "Boom", code: "x" } }),
	event({ type: "error", message: "Top" }),
	event({ type: "error", error: null, message: 5 }),
	event({ type: "error", error: "words\u{1f600}!" }),
	event({ type: "error", error: { message: { a: 1 } } }),
	event({ type: "error", error: { message: [1, null, [2, "b"]] } }),
	event({ type: "error" }),
	event({ type: "error", error: { message: "" }, message: "Top" }),
	event({ type: "speech.audio.delta", audio: "AAA" }) + done(counted),
	event({ type: "speech.audio.delta", audio: "AB=" }) + done(counted),
	event({ type: "speech.audio.delta", audio: "AAAAA" }) + done(counted),
	event({ type: "speech.audio.delta", audio: "AAAA====" }) + done(counted),
	event({ type: "speech.audio.delta", audio: "A-_A" }) + done(counted),
	event({ type: "speech.audio.delta", audio: "AAAA\n" }) + done(counted),
	event({ type: "speech.audio.delta", audio: "AAAA==" }) + done(counted),
	event({ type: "speech.audio.delta", audio: 5 }) + done(counted),
	event({ type: "speech.audio.delta" }) + delta(some) + done(counted),
	event({ type: "other", text: "Zoë \u{1f600}" }) + delta(some) + done(counted),
	`data:{"type":"speech.audio.delta",\ndata: "audio":"/////w=="}\n\n${done(counted)}`,
	`data:  ${JSON.stringify({ type: "speech.audio.delta", audio: "AAAA" })}\n\ndata\n\n${done(counted)}`,
	delta(some) + done(counted).trimEnd(),
	`${delta(some) + done(counted).trimEnd()}\n`,
	delta(some) + done(counted).trimEnd().slice(0, -4),
	delta(some) + event("{").trimEnd(),
	delta(some) + event("5").trimEnd(),
	(delta(some) + done(counted)).replaceAll("\n", "\r\n"),
	(delta(some) + done(counted)).replaceAll("\n", "\r"),
	`${delta(some)}data: {"type":"x","t":"\\ud83d"}\n\n${done(counted, { t: "\ud83d" })}`,
].map((text) => Buffer.from(text));
EVENTS.push(
	Buffer.concat([
		Buffer.from('data: {"type":"x","t":"'),
		Buffer.from([0xc3, 0x28, 0xf0, 0x9f, 0x98]),
		Buffer.from(`"}\n\n${delta(some)}${done(counted)}`),
	]),
	Buffer.concat([
		Buffer.from(delta(some) + done(counted)),
		Buffer.from([0xe2]),
	]),
	Buffer.concat([Buffer.from(delta(some)), Buffer.from([0xe2, 0x82])]),
);
const long = (length) =>
	Buffer.from(Array.from({ length }, (_, at) => (at * 7) % 256));
const BINARIES = [
	...[
		Buffer.from(some),
		long(300),
		Buffer.from("ID3 and more"),
		Buffer.alloc(0),
	],
	...[
		"<html><body>no</body></html>",
		'{"error":"x"}',
		"{",
		"<",
		"[1",
		"   ",
	].map((text) => Buffer.from(text)),
	...[`<${"a".repeat(80)}`, `{"a":"${"b".repeat(90)}`, " ".repeat(70)].map(
		(text) => Buffer.from(text),
	),
	Buffer.from([0x20, 0x20, 0, 1]),
	Buffer.from("{\u0000\u0001"),
	Buffer.concat([Buffer.from("  \n"), long(200)]),
];

/** `bytes` in pieces, as the network may cut them. */
function cut(bytes, way) {
	if (way === 0) {
		return [bytes];
	}
	const pieces = [];
	for (let at = 0; at < bytes.length;) {
		const size =
			way === 1 ? 1 : pick([1, 2, 3, 10, 40, 41, 60, 64, 100, 0, 200]);
		pieces.push(bytes.subarray(at, at + size));
		at += size;
	}
	return pieces;
}

async function run(pieces, { events, clientSse, pcm, type }) {
	let stats;
	let settled;
	const over = new Promise((resolve) => {
		settled = resolve;
	});
	const parts = [];
	let thrown = null;
	const never = new AbortController();
	const upstream = new ReadableStream({
		start(controller) {
			for (const piece of pieces) {
				controller.enqueue(new Uint8Array(piece));
			}
			controller.close();
		},
	});
	try {
		const body = await prepareSpeechStream({
			response: new Response(upstream, { headers: { "content-type": type } }),
			...{ upstreamSse: events, clientSse, pcm },
			...{ signal: never.signal, clientSignal: never.signal },
			abort: () => {},
			completedUsage: (input, output) => ({ in: input, out: output, cost: 1 }),
			onSettled: async (found) => {
				stats = found;
				settled();
			},
		});
		const reader = body.getReader();
		for (;;) {
			const { done: isDone, value } = await reader.read();
			if (isDone) {
				break;
			}
			parts.push(base64(value));
		}
	} catch (error) {
		thrown = [stats === undefined ? "later" : "first", error.message];
	}
	await over;
	return [
		parts,
		stats.error && [
			stats.error.message,
			JSON.stringify(stats.error.providerError ?? null),
		],
		[stats.audioBytes, stats.inputTokens, stats.outputTokens],
		[stats.firstAudioAt !== null, stats.completedAt !== null],
		thrown?.[1] ?? null,
	];
}

const streams = [];
const add = async (bytes, options) => {
	for (const way of [0, 1, 2]) {
		// One byte at a time tells the most, and thousands of pieces of a long text nothing more.
		if (way === 1 && bytes.length > 220) {
			continue;
		}
		const pieces = cut(bytes, way);
		streams.push([
			base64(bytes),
			way === 1 ? 1 : pieces.map((piece) => piece.length),
			...[options.events, options.clientSse, options.pcm],
			await run(pieces, options),
		]);
	}
};
for (const bytes of EVENTS) {
	for (const clientSse of [false, true]) {
		await add(bytes, {
			events: true,
			clientSse,
			pcm: false,
			type: "text/event-stream",
		});
	}
}
for (const bytes of BINARIES) {
	for (const [clientSse, pcm] of [
		[false, false],
		[true, false],
		[random(2) === 1, true],
	]) {
		await add(bytes, { events: false, clientSse, pcm, type: "audio/mpeg" });
	}
}
for (const size of [1048576, 1048577]) {
	const filler = Buffer.from(`: ${"x".repeat(size - 2)}\n\n`);
	const found = await run([filler, Buffer.from(delta(some) + done(counted))], {
		...{
			events: true,
			clientSse: false,
			pcm: false,
			type: "text/event-stream",
		},
	});
	const open = await run(
		[filler.subarray(0, size), Buffer.from(`x\n\n${delta(some)}`)],
		{
			...{
				events: true,
				clientSse: false,
				pcm: false,
				type: "text/event-stream",
			},
		},
	);
	streams.push([size, found, open]);
}

writeFileSync(
	`${process.env.TESTDATA}/audio-streams.json`,
	`${JSON.stringify(streams)}\n`,
);
console.log(streams.length);
process.exit(0);
