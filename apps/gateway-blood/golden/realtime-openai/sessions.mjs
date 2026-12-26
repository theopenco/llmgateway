// Sessions in OpenAI's realtime protocol played against the compiled TypeScript: every message by itself, written
// scripts, and random ones that mix good and hostile messages, answers in any order, timers, slow sockets and every way to end.
//   node sessions.mjs            writes testdata/voices-openai.json
//   GOLDEN_SCALE=20 GOLDEN_SEED=7 node sessions.mjs   more and other random ones
import { writeFileSync } from "node:fs";

import { open } from "../realtime-voices/stage.mjs";

const scale = Number(process.env.GOLDEN_SCALE ?? 1);
let seed = Number(process.env.GOLDEN_SEED ?? 1);
function random() {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = (list) => list[Math.floor(random() * list.length)];
const text = (value) =>
	typeof value === "string" ? value : JSON.stringify(value);

// --- What a session is about ---
const tokens = {
	inputPrice: "0.000004",
	cachedInputPrice: "0.0000004",
	inputAudioPrice: "0.000032",
	cachedInputAudioPrice: "0.0000004",
	outputPrice: "0.000016",
	outputAudioPrice: "0.000064",
};
const pictures = {
	imageInputPrice: "0.000005",
	cachedImageInputPrice: "0.0000005",
};
const scribes = [
	{
		model: "scribe-a",
		up: "scribe-a-up",
		prices: {
			inputPrice: "0.00000125",
			inputAudioPrice: "0.000003",
			outputPrice: "0.000005",
		},
	},
	{
		model: "scribe-b",
		up: "scribe-b-up",
		region: "eu",
		prices: { inputPrice: "0", outputPrice: "0", inputAudioHourPrice: "0.36" },
	},
	// Costs money per request, which nothing here can bill.
	{
		model: "scribe-c",
		up: "scribe-c-up",
		prices: {
			inputPrice: "0.00000125",
			outputPrice: "0.000005",
			requestPrice: "0.01",
		},
	},
	{
		model: "speaker",
		up: "speaker-text",
		prices: { inputPrice: "0.00000125", outputPrice: "0.000005" },
	},
];
const shared = {
	transcribers: scribes,
	allowed: ["scribe-a", "scribe-b", "speaker"],
	pinnedInstructions: null,
	pinnedVoice: null,
};
const kinds = {
	openai: {
		...shared,
		provider: "openai",
		speaker: {
			model: "speaker",
			up: "speaker-up",
			vision: true,
			prices: { ...tokens, ...pictures },
		},
	},
	azure: {
		...shared,
		provider: "azure",
		speaker: {
			model: "speaker",
			up: "speaker-up",
			region: "sweden",
			prices: { ...tokens, ...pictures },
		},
	},
	xai: {
		...shared,
		provider: "xai",
		speaker: {
			model: "grok",
			up: "grok-up",
			prices: {
				inputPrice: "0",
				outputPrice: "0",
				inputAudioHourPrice: "3",
				inputTextItemPrice: "0.0004",
			},
		},
	},
	pinned: {
		...shared,
		provider: "openai",
		speaker: {
			model: "speaker",
			up: "speaker-up",
			vision: true,
			prices: { ...tokens, ...pictures, cachedImageInputPrice: undefined },
		},
		pinned: 0,
		pinnedInstructions: 'Be "kind" \ud83d\ude00\n',
		pinnedVoice: "marin",
	},
	scribe: { ...shared, provider: "openai", own: 0, pinned: 0 },
	scribe_hour: { ...shared, provider: "openai", own: 1, pinned: 1 },
};

// --- What the errands find ---
const allowed = { ok: true, organization: { credits: "5" } };
const refusals = [
	{ ok: false, code: "api_key_revoked", message: "No key.", severity: "close" },
	{
		ok: false,
		code: "gate_unavailable",
		message: "Later.",
		severity: "transient",
	},
	{ ok: false, code: "api_key_limit", message: 'Limit "x".', severity: "deny" },
];
const good = {
	authorize: () => allowed,
	credits: () => "4.5",
	rate: () => ({ allowed: true }),
	discount: () => pick(["0", "0", "0.1", "0.25"]),
	record: () => true,
	images: () => [],
	tools: () => [],
};
const bad = {
	authorize: () => pick([...refusals, "throw"]),
	credits: () => pick(["0", "-1", null, "throw"]),
	rate: () =>
		pick([
			{ allowed: false },
			{ allowed: false, retryAfter: 7 },
			{ allowed: false, retryAfter: 0 },
			"throw",
		]),
	discount: () => pick(["throw", "1", "0.3333333333333333"]),
	record: () => pick(["throw", false]),
	images: () =>
		pick([
			["fail"],
			[["image/svg+xml", "AAAA"]],
			[
				["Image/WEBP ; x=y", "QUJDRA=="],
				["image/gif", "QQ=="],
			],
			[["image/png", "QQ=="], "fail"],
			[["image/png, image/png", "QQ=="]],
		]),
	tools: () => pick([[false], [true, false]]),
};
async function yes(session) {
	while (session.waiting().length > 0) {
		const [number, kind] = session.waiting()[0];
		await session.step("answer", number, good[kind]());
	}
}

// --- The client ---
const garbage = [
	"",
	"x",
	"[]",
	"null",
	"1",
	'"a"',
	"{",
	'{"a":1}{',
	"{}",
	'\ufeff{"type":"response.cancel"}',
	'{"type":1}',
	'{"type":"response.cancel",}',
	`${'{"a":'.repeat(40)}1${"}".repeat(40)}`,
];
const update = (session) => ({ type: "session.update", session });
const input = (value) => update({ type: "realtime", audio: { input: value } });
const listens = (model) => input({ transcription: { model, language: "de" } });
const item = (value) => ({
	type: "conversation.item.create",
	item: value,
	previous_item_id: null,
});
const says = (...content) => ({ type: "message", role: "user", content });
const words = { type: "input_text", text: "hi \ud83d\ude00 \ud800 é" };
const picture = (image_url, more) => ({
	type: "input_image",
	image_url,
	...more,
});
const png = "data:image/png;base64,iVBORw0KGgo=";
const mcp = (more) => ({
	type: "mcp",
	server_label: "s",
	server_url: "https://mcp.example.com/x",
	...more,
});
const answer = (response) => ({ type: "response.create", response });
const sound = (bytes) => Buffer.alloc(bytes, 1).toString("base64");
const append = (audio) => ({ type: "input_audio_buffer.append", audio });
const commit = { type: "input_audio_buffer.commit" };
const clear = { type: "input_audio_buffer.clear", event_id: "c1" };
const create = { type: "response.create" };

const client = [
	...Array(6).fill(append(sound(300))),
	append(sound(1000)),
	append("A"),
	append(""),
	append("AA=="),
	append(5),
	append("Ł\ud800=="),
	...Array(4).fill(commit),
	clear,
	clear,
	...Array(5).fill(create),
	{ type: "response.create", event_id: "x\ud800", 2: 1e21, 1: -0 },
	{ type: "response.create", response: null },
	{ type: "response.create", response: [] },
	answer({
		instructions: "x",
		input: [
			says(words),
			says(picture(png)),
			"x",
			null,
			{ role: "user", content: [words] },
		],
	}),
	answer({ tools: [{ type: "function", name: "f" }], input: null }),
	answer({ tools: null, prompt: null }),
	answer({ input: "text" }),
	answer({ tools: [mcp()], input: [says(words)] }),
	item(says(words)),
	item(says(words, words)),
	item({ role: "user", content: [words] }),
	item({ type: "message", role: "assistant", content: [words] }),
	item({ type: null, role: "user", content: [words] }),
	item(says({ type: "input_audio", audio: "AAAA" })),
	item(says()),
	item(
		says(
			picture(png, { detail: "low" }),
			words,
			picture("https://example.com/a.png"),
		),
	),
	item({ type: "function_call_output", output: "1" }),
	item(undefined),
	item(null),
	item([1]),
	item("x"),
	{ type: "conversation.item.retrieve", item_id: "i1" },
	{ type: "conversation.item.delete", item_id: "i1" },
	'{ "type" : "conversation.item.truncate", "x" : 1.50 }',
	{ type: "response.cancel" },
	{ type: "output_audio_buffer.clear" },
	'{"type":"response.c\\u0061ncel"}',
	'{"type":"x","type":"response.cancel"}',
	listens("scribe-a"),
	listens("scribe-a-up"),
	listens("openai/scribe-a"),
	listens("xai/scribe-b"),
	listens("scribe-b"),
	update({
		input_audio_transcription: { model: "scribe-a" },
		turn_detection: { type: "server_vad" },
	}),
	update({ input_audio_transcription: { model: "scribe-c" } }),
	input({ transcription: null }),
	update({ input_audio_transcription: null }),
	input({ transcription: { model: "speaker" } }),
	input({ turn_detection: null }),
	input({
		turn_detection: { type: "semantic_vad", create_response: false, x: 1 },
	}),
	input({ turn_detection: { create_response: null, type: "server_vad" } }),
	input({ turn_detection: [1, { a: 2 }] }),
	input({ turn_detection: "x" }),
	update({ turn_detection: null }),
	update({ turn_detection: { type: "server_vad", create_response: true } }),
	update({ turn_detection: { create_response: 0 }, audio: { input: null } }),
	update({
		turn_detection: { a: 1 },
		audio: { input: { turn_detection: { b: 1 } } },
	}),
	update({ turn_detection: { a: 1 }, audio: null }),
	update({ turn_detection: { a: 1 }, audio: { input: ["x"] } }),
	update({ turn_detection: {}, audio: { input: "" } }),
	update({ turn_detection: {}, audio: "abc" }),
	input({ format: { type: "audio/pcm", rate: 16000 } }),
	input({ format: { type: "audio/pcmu" } }),
	input({ format: { type: "audio/opus" } }),
	input({ format: { type: null } }),
	input({ format: { rate: 5 } }),
	input({ format: null }),
	update({ input_audio_format: "g711_ulaw" }),
	update({ input_audio_format: "pcm16" }),
	update({ input_audio_format: "opus" }),
	update({ model: "speaker", x: 1 }),
	update({ model: "speaker-up" }),
	update({ model: "openai/speaker" }),
	update({ model: "azure/speaker:sweden" }),
	update({ model: "grok" }),
	update({ model: 5 }),
	update({}),
	{ type: "session.update" },
	{ type: "session.update", session: null },
	{ type: "session.update", session: [] },
	{ type: "session.update", session: "x" },
	update({ prompt: null, tools: [], instructions: undefined }),
	update({ tools: [{ type: "function", name: "f", 5: 1, a: [1.0, 1e400] }] }),
	update({
		tools: [
			mcp({
				headers: { "x-a": "b" },
				authorization: "t",
				allowed_tools: ["a"],
			}),
			{ type: "function" },
		],
	}),
	update({ tools: [mcp(), mcp({ server_url: "https://other.example.com" })] }),
	'{"type":"session.update","session":{"__proto__":{"a":1},"audio":{"input":{"turn_detection":{"__proto__":1}}}}}',
];
const wrong = [
	...garbage,
	{ type: "transcription_session.update" },
	{ type: "foo\ud800" },
	{ type: "😀" },
	{ type: null },
	update({ model: "other" }),
	update({ model: "" }),
	update({ instructions: "x" }),
	update({ instructions: null }),
	answer({ instructions: null }),
	answer({ prompt: { id: "p" } }),
	answer({ prompt: false }),
	update({ prompt: { id: "p" } }),
	update({ prompt: 0 }),
	listens("whisper-x\ud800"),
	listens(""),
	listens(undefined),
	listens(5),
	input({ transcription: "x" }),
	input({ transcription: [] }),
	input({ transcription: false }),
	input({ transcription: {} }),
	update({ input_audio_transcription: 1 }),
	input({ turn_detection: { idle_timeout_ms: 5 } }),
	update({ turn_detection: { idle_timeout_ms: 0 } }),
	update({ turn_detection: { idle_timeout_ms: null } }),
	update({ turn_detection: { type: "server_vad" }, audio: { input: "x" } }),
	update({ turn_detection: { type: "server_vad" }, audio: { input: 5 } }),
	item({ type: "force_message", text: "x" }),
	item(says(picture("http://example.com/a.png"))),
	item(says(picture(undefined))),
	item(says(picture("https://a.example.com"), picture("nope"))),
	item(says(picture("data:image/bmp;base64,AAAA"))),
	update({ tools: {} }),
	update({ tools: [1] }),
	update({ tools: [{ type: "web_search" }] }),
	update({ tools: [{ type: "function" }, mcp({ x: 1 })] }),
	update({ tools: [mcp({ server_label: " " })] }),
	update({ tools: [mcp({ server_url: "http://a.example.com" })] }),
	update({ tools: [mcp(), mcp({ server_url: "https://u:p@a.example.com" })] }),
	answer({ tools: [mcp({ headers: { host: "x" } })] }),
	update({ tools: [mcp({ server_url: "https://10.0.0.1" })] }),
];

// --- The provider ---
const used = (heard, spoken, written = 0) => ({
	total_tokens: heard + spoken + written + 4,
	input_tokens: heard + 4,
	output_tokens: spoken + written,
	input_token_details: {
		text_tokens: 4,
		audio_tokens: heard,
		cached_tokens: 3,
		cached_tokens_details: { text_tokens: 3, audio_tokens: 0 },
	},
	output_token_details: { text_tokens: written, audio_tokens: spoken },
});
let clock = 0;
let provider = "openai";
let answers = 0;
const call = (id, status) => ({ type: "mcp_call", id, status });
const done = (id, more, usage) => ({
	type: "response.done",
	event_id: "d\ud83d\ude00",
	response: {
		object: "realtime.response",
		id,
		status: "completed",
		...more,
		...(provider !== "xai" && { usage }),
	},
	...(provider === "xai" && {
		usage: {
			...usage,
			billable_audio_seconds: (clock += Math.floor(random() * 90) / 10),
		},
	}),
});
const began = () => ({
	type: "response.created",
	response: { id: `r${++answers}`, model: "x", status: "in_progress" },
});
const ended = (more) => () =>
	done(
		random() < 0.05 ? "r1" : `r${answers}`,
		more,
		used(Math.floor(random() * 200), Math.floor(random() * 300), 7),
	);
const scribed = (id, usage, more) => ({
	type: "conversation.item.input_audio_transcription.completed",
	item_id: id,
	content_index: 0,
	transcript: "hé 😀",
	usage,
	...more,
});
const counted = {
	type: "tokens",
	total_tokens: 30,
	input_tokens: 20,
	output_tokens: 10,
	input_token_details: { text_tokens: 5, audio_tokens: 15 },
};
const delta = (id) => ({
	type: "conversation.item.input_audio_transcription.delta",
	item_id: id,
	delta: "h",
});
const committed = (id) => ({
	type: "input_audio_buffer.committed",
	item_id: id,
});
const failed = (id) => ({
	type: "conversation.item.input_audio_transcription.failed",
	item_id: id,
	error: { code: "x" },
});
const tool = (state, id) => ({
	type: `response.mcp_call.${state}`,
	item_id: id,
	output_index: 0,
});
const some = () => pick(["i1", "i2", "i3", "i4"]);
const created = {
	type: "session.created",
	event_id: "e",
	session: {
		id: "sess_1",
		model: "speaker-2",
		instructions: "secret",
		audio: {
			input: { transcription: { model: "z", prompt: "" }, turn_detection: {} },
		},
	},
};
const updated = {
	type: "session.updated",
	session: {
		type: "realtime",
		instructions: "secret",
		input_audio_transcription: { model: "z" },
		7: 1,
	},
};

const up = [
	...Array(6).fill(began),
	...Array(7).fill(ended()),
	ended({ status: "cancelled" }),
	ended({ status: "incomplete" }),
	ended({ status: "failed", output: [] }),
	ended({ status: "é\ud800".repeat(300) }),
	ended({ status: 4 }),
	ended({ output: [call("m1", "in_progress"), { type: "message" }, null] }),
	ended({
		status: "cancelled",
		output: [call("m2", "in_progress"), call("m1", "completed"), 5],
	}),
	ended({ output: "x" }),
	() => ({
		...done(`r${answers}`, {}, used(5, 5)),
		item: call("m3", "calling"),
	}),
	...Array(3).fill(() => tool("in_progress", pick(["m1", "m2", "m3"]))),
	...Array(5).fill(() => tool("completed", pick(["m1", "m2", "m3"]))),
	() => tool("failed", pick(["m1", "m2", "m3"])),
	tool("completed"),
	...Array(4).fill({
		type: "response.output_audio.delta",
		delta: "AAAA",
		response_id: "r1",
	}),
	'{ "type":"response.output_audio.done" , "n":1.50 }',
	{},
	[],
	5,
	'"x"',
	"true",
	{ type: 7 },
	{ type: "rate_limits.updated", x: "\ud800" },
	...Array(6).fill(() => committed(some())),
	committed(null),
	committed(""),
	...Array(3).fill(() => delta(some())),
	delta(undefined),
	...Array(6).fill(() => scribed(some(), counted)),
	() => scribed(some(), { type: "duration", seconds: 3.7 }),
	() => scribed(some(), counted, { content_index: 2 }),
	() => scribed(some(), counted, { content_index: -1 }),
	() => scribed(some(), counted, { content_index: 1e21 }),
	...Array(2).fill(() => failed(some())),
	failed(null),
	failed(undefined),
	failed(""),
	{ type: "input_audio_buffer.speech_stopped" },
	{ type: "input_audio_buffer.speech_started" },
	...Array(3).fill({ type: "input_audio_buffer.cleared" }),
	created,
	{ type: "session.created" },
	{ type: "session.created", session: [] },
	{ type: "session.created", session: { id: "" } },
	updated,
	updated,
	{
		...updated,
		session: {
			audio: { input: { transcription: null } },
			input_audio_transcription: "x",
		},
	},
	{ type: "session.updated", session: 5 },
	{ type: "response.created", response: { id: "" } },
	{ type: "response.created", response: { id: 5 } },
	{ type: "response.created" },
	{ type: "response.created", response: [] },
	{ type: "response.created", response: { id: "pending" } },
	{ type: "error", error: { event_id: "x", message: "no" } },
	{ type: "error" },
	{ type: "error", error: { event_id: "event_lmg_disable_auto_response" } },
	{ type: "error", error: "x" },
	'{"type":"error","type":"response.x","item":{"type":"mcp_call"}}',
];
const upWrong = [
	"nope",
	"null",
	"",
	'\ufeff{"type":"x"}',
	{ type: "error", error: { event_id: "event_lmg_pin_transcription_model" } },
	{ type: "response.done" },
	{ type: "response.done", response: [] },
	{ type: "response.done", response: { id: "" } },
	{ type: "response.done", response: { id: 5 } },
	() => done("r9", {}, undefined),
	() => done("r9", {}, null),
	() => done("r9", {}, []),
	() => done("r9", {}, { ...used(1, 1), total_tokens: 5 }),
	() =>
		done("r9", {}, { ...used(1, 1), input_token_details: { image_tokens: 5 } }),
	() => ({ ...done("r9", {}, {}), usage: { billable_audio_seconds: -1 } }),
	() => ({ ...done("r9", {}, {}), usage: { output_audio_seconds: 5 } }),
	() => ({ ...done("r9", {}, {}), usage: { billable_audio_seconds: 1.5 } }),
	() => ({
		...done("r9", {}, {}),
		usage: {
			total_tokens: 6,
			input_tokens: 6,
			input_token_details: { text_tokens: 2, grok_tokens: 4 },
		},
	}),
	scribed(undefined, counted),
	scribed("", counted),
	scribed("i1", undefined),
	scribed("i1", { type: `odd \ud800${"long ".repeat(30)}` }),
	scribed("i2", { ...counted, total_tokens: 1 }),
	scribed("i2", { type: "duration", seconds: -1 }),
	scribed("i2", { type: "duration" }),
];

const reasons = ["", "gone"];
const closeCodes = [1000, 1000, 1005, 1006, 1011];

async function begin(kind, session) {
	await session.step("up", 1, text(created));
	await session.step("up", 1, text(updated));
	if (random() < 0.5 && !kind.startsWith("scribe")) {
		await session.step(
			"client",
			text(listens(pick(["scribe-a", "scribe-a", "scribe-b"]))),
		);
		await yes(session);
	}
}

const made = (found) => text(typeof found === "function" ? found() : found);

async function start(kind, options) {
	clock = 0;
	answers = 0;
	provider = options.provider;
	return await open("openai", options);
}

async function play(kind, { steps, trouble, options }) {
	const session = await start(kind, options);
	if (random() < 0.9) {
		await begin(kind, session);
	}
	let clientGone = false;
	let upGone = false;
	const left = [];
	for (let i = 0; i < steps; i++) {
		const dice = random();
		const waiting = session.waiting();
		if (waiting.length > 0 && dice < 0.55) {
			const [number, about] = pick(waiting);
			await session.step(
				"answer",
				number,
				(random() < trouble ? bad : good)[about](),
			);
		} else if (dice < 0.76) {
			if (!clientGone && session.client.readyState !== 3) {
				const message = made(pick(random() < 0.08 + trouble ? wrong : client));
				await session.step(
					random() < 0.01 ? "client_binary" : "client",
					message,
				);
			}
		} else if (dice < 0.94) {
			if (!upGone) {
				// What belongs together often comes together.
				const list =
					left.length > 0
						? left.splice(0)
						: [pick(random() < trouble / 4 ? upWrong : up)];
				for (const found of list) {
					await session.step("up", 1, made(found));
				}
				if (random() < 0.2) {
					left.push(began, ended());
				}
			}
		} else if (dice < 0.965) {
			if (random() < 0.8) {
				if (!clientGone) {
					await session.step("client_pong");
				}
				await session.step("up_pong", 1);
			}
			await session.step(
				"wait",
				pick([1, 7, 111, 950, 2503, 5011, 9007, 14_003, 31_001]),
			);
		} else if (random() < 0.5) {
			await session.step(
				"buffered",
				pick([0, 0, 500, 1500, 5000]),
				pick([0, 0, 500, 1500, 5000]),
			);
		} else if (random() < trouble) {
			if (!upGone) {
				if (random() < 0.5) {
					await session.step("up_closing", 1);
				}
				await session.step("up_close", 1, pick(closeCodes), pick(reasons));
				upGone = true;
			}
		} else if (random() < trouble * 2 && !clientGone) {
			if (random() < 0.5) {
				await session.step("client_closing");
			}
			await session.step("client_close");
			clientGone = true;
		} else if (random() < 0.05) {
			await session.step("hang_up", 1001, "server_shutdown");
		}
	}
	if (random() < 0.5 && !clientGone) {
		await session.step("client_close");
		clientGone = true;
	}
	if (random() < 0.5 && !upGone) {
		// The last things to bill may still arrive.
		for (const found of [
			ended({ status: "cancelled" }),
			committed("i1"),
			scribed("i1", counted),
			scribed("i2", counted),
			failed("i3"),
			failed("i4"),
			tool("completed", "m1"),
		]) {
			await session.step("up", 1, made(found));
			await yes(session);
		}
	}
	await yes(session);
	await session.step("wait", 16_000);
	await yes(session);
	if (!upGone) {
		await session.step("up_close", 1, 1000, "");
	}
	await yes(session);
	if (!clientGone) {
		await session.step("client_close");
		await yes(session);
	}
	return session.steps;
}

const environment = () => ({
	REALTIME_MAX_BUFFERED_BYTES: "1000000",
	...(random() < 0.4 && { REALTIME_MAX_BUFFERED_BYTES: "1000" }),
	...(random() < 0.2 && {
		REALTIME_MAX_SESSION_SPEND_USD: pick([
			"0.0001",
			"0.01",
			"0.5",
			"Infinity",
			"lots",
		]),
	}),
	...(random() < 0.2 && { REALTIME_MAX_SESSION_SECONDS: "20" }),
	...(random() < 0.2 && { REALTIME_BACKPRESSURE_TIMEOUT_MS: "900" }),
	...(random() < 0.2 && { REALTIME_DRAIN_TIMEOUT_MS: "3000" }),
	...(random() < 0.2 && { REALTIME_PING_INTERVAL_MS: "4000" }),
});

const cases = [];
const add = async (name, options, run) => {
	cases.push({ name, kind: "openai", options, steps: await run() });
};

// Every message once on a quiet session, for each kind that treats it differently.
for (const [group, list] of [
	["client", [...client, ...wrong]],
	["up", [...up, ...upWrong]],
]) {
	const seen = new Set();
	for (const found of list) {
		answers = 0;
		const message = made(found);
		if (seen.has(message)) {
			continue;
		}
		seen.add(message);
		const wanted = Object.keys(kinds).filter(
			(_kind, at) => scale > 1 || at === 0 || random() < 0.03,
		);
		for (const kind of wanted) {
			const options = kinds[kind];
			await add(`${kind} ${group} ${seen.size}`, options, async () => {
				const session = await start(kind, options);
				if (group === "client" && random() < 0.1) {
					// Before the provider has said anything.
					await session.step("client", message);
				}
				await session.step("up", 1, text(created));
				await session.step(
					group,
					...(group === "up" ? [1, made(found)] : [message]),
				);
				await yes(session);
				await session.step("hang_up", 1001, "server_shutdown");
				await yes(session);
				return session.steps;
			});
		}
	}
}

const rounds = 27 * scale;
for (let i = 0; i < rounds; i++) {
	const kind = pick(Object.keys(kinds));
	const options = {
		...kinds[kind],
		usedMode: pick(["credits", "credits", "api-keys"]),
		env: environment(),
	};
	const trouble = pick([0, 0.05, 0.15]);
	await add(
		`${kind} random ${i}`,
		options,
		async () => await play(kind, { steps: pick([20, 60]), trouble, options }),
	);
}

// A message that comes again is written once.
const texts = new Map();
const kept = (value) => {
	if (!texts.has(value)) {
		texts.set(value, texts.size);
	}
	return { t: texts.get(value) };
};
const packed = JSON.stringify(
	cases.map(({ options, ...one }) => ({
		...one,
		options: kept(JSON.stringify(options)),
	})),
	(_key, value) =>
		typeof value === "string" && value.length >= 40 ? kept(value) : value,
);
const written = `{"texts":${JSON.stringify([...texts.keys()])},"cases":${packed}}`;
writeFileSync(`${process.env.TESTDATA}/voices-openai.json`, written);
console.log("openai", cases.length, "sessions", written.length, "bytes");
