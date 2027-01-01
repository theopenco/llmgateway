// Sessions of Gemini Live, ElevenLabs and OpenAI Live played against the compiled TypeScript: written scripts, and
// random ones that mix good and hostile messages, answers in any order, timers, slow sockets and every way to end.
//   node sessions.mjs            writes testdata/voices-{gemini,scribe,live}.json
//   GOLDEN_SCALE=20 GOLDEN_SEED=7 node sessions.mjs   more and other random ones
import { writeFileSync } from "node:fs";

import { open } from "./stage.mjs";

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

const allowed = { ok: true, organization: { credits: "5" } };
const refusals = [
	{ ok: false, code: "api_key_revoked", message: "No key.", severity: "close" },
	{
		ok: false,
		code: "gate_unavailable",
		message: "Later.",
		severity: "transient",
	},
	{
		ok: false,
		code: "api_key_limit",
		message: 'Limit "x".',
		severity: "deny",
		keyExpired: false,
	},
	{
		ok: false,
		code: "api_key_limit",
		message: "Expired.",
		severity: "deny",
		keyExpired: true,
	},
];
const good = {
	authorize: () => allowed,
	credits: () => "4.5",
	rate: () => ({ allowed: true }),
	discount: () => pick(["0", "0.1", "0.25"]),
	record: () => true,
	connect: () => true,
};
const bad = {
	authorize: () => pick([...refusals, "throw"]),
	credits: () => pick(["0", "-1", null]),
	rate: () =>
		pick([
			{ allowed: false },
			{ allowed: false, retryAfter: 7 },
			{ allowed: false, retryAfter: 0 },
			"throw",
		]),
	discount: () => pick(["throw", "1", "0.3333333333333333"]),
	record: () => pick(["throw", false]),
	connect: () =>
		pick([
			"throw",
			{
				code: "upstream_connect_timeout",
				message: "Realtime provider connection timed out.",
			},
		]),
};
async function yes(session) {
	while (session.waiting().length > 0) {
		const [number, kind] = session.waiting()[0];
		await session.step("answer", number, good[kind]());
	}
}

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
	'\ufeff{"type":"session.close"}',
	'{"type":1}',
	`${'{"a":'.repeat(40)}1${"}".repeat(40)}`,
];

// --- Gemini ---
const audioOnly = { responseModalities: ["AUDIO"] };
const setups = [
	{ generationConfig: audioOnly },
	{
		model: "x",
		generationConfig: {
			...audioOnly,
			speechConfig: { a: 1, voiceConfig: { b: 2 } },
		},
		7: 1,
	},
	{
		generationConfig: {
			...audioOnly,
			speechConfig: {
				voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } },
			},
		},
	},
	{
		generationConfig: {
			...audioOnly,
			speechConfig: {
				voiceConfig: { prebuiltVoiceConfig: { voiceName: null, x: "\ud83d" } },
			},
		},
	},
	{ generationConfig: { ...audioOnly, speechConfig: null } },
	{
		generationConfig: audioOnly,
		tools: [{ functionDeclarations: [{ name: "f" }] }],
	},
	{ generationConfig: audioOnly, tools: [] },
	{
		generationConfig: audioOnly,
		systemInstruction: { parts: [{ text: "hi" }] },
	},
];
const badSetups = [
	null,
	1,
	[],
	"x",
	{},
	{ responseModalities: null },
	{ speechConfig: 1 },
	{ cachedContent: "c" },
	{ generationConfig: null },
	{ generationConfig: [] },
	{ generationConfig: { ...audioOnly, inputAudioTranscription: null } },
	{ generationConfig: { ...audioOnly, outputAudioTranscription: {} } },
	{ generationConfig: { responseModalities: [] } },
	{ generationConfig: { responseModalities: "AUDIO" } },
	{ generationConfig: { responseModalities: ["AUDIO", "TEXT"] } },
	{ generationConfig: audioOnly, tools: null },
	{ generationConfig: audioOnly, tools: [1] },
	{ generationConfig: audioOnly, tools: [{ googleSearch: {} }] },
	{ generationConfig: audioOnly, tools: [{ functionDeclarations: [], x: 1 }] },
	{ generationConfig: audioOnly, tools: [{ functionDeclarations: {} }] },
];
const pcm = { data: "AAAA", mimeType: "audio/pcm;rate=16000" };
let deep = { a: 1 };
for (let i = 0; i < 8; i++) {
	deep = i % 2 ? [deep] : { deep };
}
const geminiClient = [
	...Array(8).fill({ realtimeInput: { audio: pcm } }),
	{ realtimeInput: { audioStreamEnd: true } },
	{ realtimeInput: { audioStreamEnd: false } },
	{ realtimeInput: { activityStart: {} } },
	{ realtimeInput: { activityEnd: {} } },
	{ realtimeInput: { activityStart: {}, audio: pcm, activityEnd: null } },
	{ realtimeInput: { text: "hi \ud800 é" } },
	{ realtimeInput: {} },
	{
		clientContent: {
			turns: [{ role: "user", parts: [{ text: "a" }] }],
			turnComplete: true,
		},
	},
	{ clientContent: { turnComplete: true, 3: 1e21, 1: -0 } },
	{
		toolResponse: {
			functionResponses: [{ id: "1", response: { a: [1, { b: 2 }] } }],
		},
	},
	{ toolResponse: { functionResponses: [] }, setup: null },
	{ setup: setups[0] },
];
const geminiWrong = [
	...garbage,
	{ clientContent: {}, realtimeInput: {} },
	{ clientContent: 1 },
	{ clientContent: { turns: null } },
	{ clientContent: { turns: {} } },
	{ clientContent: { turns: [1] } },
	{ clientContent: { turns: [{ parts: 1 }] } },
	{ clientContent: { turns: [{ parts: [1] }] } },
	{ clientContent: { turns: [{ parts: [{ text: "a", b: 1 }] }] } },
	{ clientContent: { turns: [{ parts: [{ inlineData: {} }] }] } },
	{ realtimeInput: [] },
	{ realtimeInput: { video: null } },
	{ realtimeInput: { mediaChunks: [] } },
	{ realtimeInput: { "x\ud800": 1 } },
	{ realtimeInput: { audio: null } },
	{ realtimeInput: { audio: { data: "A" } } },
	{ realtimeInput: { audio: { data: "A", mimeType: "audio/mp3" } } },
	{ toolResponse: 1 },
	{ toolResponse: {} },
	{ toolResponse: { functionResponses: [1] } },
	{ toolResponse: { functionResponses: [{ parts: null }] } },
	{
		toolResponse: {
			functionResponses: [{ response: { a: [{ fileData: 1 }] } }],
		},
	},
	{ toolResponse: { functionResponses: [{ response: deep }] } },
	{ toolResponse: { functionResponses: [{ response: [deep] }] } },
	...badSetups.map((setup) => ({ setup })),
];
const counted = (n) => ({
	promptTokenCount: n,
	promptTokensDetails: [{ modality: "TEXT", tokenCount: n }],
	responseTokenCount: 2 * n,
	responseTokensDetails: [{ modality: "AUDIO", tokenCount: 2 * n }],
});
const geminiUp = [
	{ setupComplete: {} },
	{
		serverContent: { modelTurn: { parts: [{ inlineData: { data: "AAAA" } }] } },
	},
	{ serverContent: { modelTurn: {} }, usageMetadata: counted(5) },
	{ usageMetadata: counted(900) },
	{ usageMetadata: null },
	{ usageMetadata: {} },
	{ serverContent: { interrupted: true } },
	{ serverContent: { generationComplete: true } },
	...Array(4).fill({
		serverContent: { turnComplete: true },
		usageMetadata: counted(7),
	}),
	{ serverContent: { turnComplete: true } },
	{
		serverContent: { interrupted: true, turnComplete: true },
		usageMetadata: counted(3),
	},
	{ toolCall: { functionCalls: [] }, usageMetadata: counted(11) },
	{ goAway: { timeLeft: "5s" } },
	{ sessionResumptionUpdate: { newHandle: "h" } },
	{ error: { code: 1 } },
	{ serverContent: null },
	{ serverContent: { turnComplete: "yes" } },
	'{ "é": "\\ud83d\\ude00 😀" }',
];
const geminiUpWrong = [
	"nope",
	"[]",
	{ toolCall: {} },
	{ serverContent: { turnComplete: true }, usageMetadata: [] },
	{
		serverContent: { turnComplete: true },
		usageMetadata: { promptTokenCount: 3 },
	},
	{
		serverContent: { turnComplete: true },
		usageMetadata: {
			responseTokenCount: 1,
			responseTokensDetails: [{ modality: "IMAGE \ud800", tokenCount: 1 }],
		},
	},
];

// --- ElevenLabs ---
const sound = (seconds, rate = 48_000) =>
	Buffer.alloc(Math.round(seconds * rate), 1).toString("base64");
const append = (audio) => ({
	type: "input_audio_buffer.append",
	audio,
	event_id: "e1",
});
const update = (session) => ({
	type: "session.update",
	session,
	event_id: "u\ud800",
});
const input = (value) =>
	update({ type: "transcription", audio: { input: value } });
const scribeClient = [
	...Array(4).fill(append(sound(0.1))),
	append(sound(0.05)),
	append("AA-_"),
	append("QUJDQR=="),
	append(""),
	append("="),
	append("AA=BBBB"),
	append("A A\nA\u0141A"),
	append("QUI"),
	...Array(3).fill({ type: "input_audio_buffer.commit", event_id: "c" }),
	{ type: "input_audio_buffer.clear" },
	input({ transcription: { language: "de" } }),
	input({ transcription: { languages: ["en", "fr", "it"] } }),
	input({ transcription: { languages: [] } }),
	input({ transcription: { language: "", prompt: "Names: \ud83d é" } }),
	input({ transcription: { prompt: null, model: "scribe-x", keywords: [] } }),
	input({ transcription: { language: null, languages: ["a b&c"] } }),
	input({ turn_detection: null }),
	input({ turn_detection: { type: "semantic_vad", x: 1 } }),
	input({
		turn_detection: {
			type: "server_vad",
			threshold: 0.95,
			silence_duration_ms: 100,
		},
	}),
	input({
		turn_detection: {
			type: "server_vad",
			threshold: 0.333,
			silence_duration_ms: 1234,
		},
	}),
	input({
		turn_detection: {
			type: "server_vad",
			threshold: null,
			silence_duration_ms: 1e21,
		},
	}),
	input({ format: { type: "audio/pcm", rate: 16000 } }),
	input({ format: { type: "audio/pcmu" } }),
	input({ format: { type: "audio/pcm" } }),
	input({ noise_reduction: { type: "near_field", 2: "\udc00" } }),
	input({ noise_reduction: null }),
	update({
		input_audio_format: "g711_ulaw",
		turn_detection: null,
		input_audio_noise_reduction: {},
		input_audio_transcription: { language: "x" },
		model: "scribe_x_up",
	}),
	update({ input_audio_format: "pcm16" }),
	update({}),
	{ type: "session.update" },
	{ type: "session.update", session: [] },
];
const scribeWrong = [
	...garbage,
	{ type: "response.create", event_id: 5 },
	{ type: "transcription_session.update" },
	{ type: "foo\ud800", event_id: "z" },
	{ event_id: "q" },
	append(5),
	{ type: "input_audio_buffer.append" },
	update({ type: "realtime" }),
	update({ type: null }),
	update({ model: "other" }),
	update({ model: null }),
	input({ format: null }),
	input({ format: "x" }),
	input({ format: { type: "audio/pcm", rate: 1 } }),
	input({ format: { type: "audio/pcm", rate: null } }),
	input({ format: [] }),
	input({ transcription: null }),
	input({ transcription: 1 }),
	input({ transcription: { model: "x" } }),
	input({ transcription: { keywords: ["a"] } }),
	input({ transcription: { language: 4 } }),
	input({ transcription: { languages: "x" } }),
	input({ transcription: { languages: ["a", ""] } }),
	input({ transcription: { languages: null } }),
	input({ transcription: { prompt: 4 } }),
	input({ turn_detection: 1 }),
	input({ turn_detection: { type: "x" } }),
	input({ turn_detection: { type: "server_vad", threshold: 1.1 } }),
	input({ turn_detection: { type: "server_vad", threshold: "0.5" } }),
	input({ turn_detection: { type: "server_vad", silence_duration_ms: 1.5 } }),
	input({ turn_detection: { type: "server_vad", silence_duration_ms: -1 } }),
	input({ noise_reduction: 1 }),
	input({ noise_reduction: [] }),
];
const said = (message_type, value) => ({ message_type, text: value });
const scribeUp = [
	{ message_type: "session_started", session_id: "up-1" },
	{ message_type: "session_started" },
	said("partial_transcript", "he"),
	said("partial_transcript", "hello"),
	said("partial_transcript", "hello wörld 😀"),
	said("partial_transcript", "help"),
	said("partial_transcript", ""),
	said("partial_transcript"),
	...Array(3).fill(said("committed_transcript", "hello world")),
	said("committed_transcript", ""),
	said("committed_transcript", " \n"),
	said("committed_transcript"),
	{ message_type: "insufficient_audio_activity", error: "quiet" },
	{ message_type: "commit_throttled", error: "slow \ud800" },
	{ message_type: "input_error", error: "bad" },
	{ message_type: "chunk_size_exceeded", error: "big" },
	{ message_type: "rate_limited", error: "r" },
	{ error: "bare" },
	{ message_type: "other" },
];
/** What becomes of a turn whose text so far is revised. */
const revised = [
	[
		"Hello,",
		"Hello world.",
		"Hello world. How are",
		"Hello world. How are you doing today?",
	],
	["Hello,", "Hello", "Hello. World", "Hello, World", "Hello world! Hi"],
	["Wait. Über", "Wait, über uns", "Wait", "Wait, über uns. Ja"],
	["no no", "no, no", "no, no no", "No no no. No"],
	[
		"Oh, wor",
		"Oh world how",
		"Oh world however, I can",
		"Oh world however I can't",
	],
	[
		"Hi, you ",
		"Hi you. There",
		"Hi you there ... “Yes”",
		"Hi you there “yes” ¿no?",
	],
	[
		"Café, 👩‍👩‍👧",
		"Café 👩‍👩‍👧 ça va",
		"Café 👩‍👩‍👧 ça va ΟΔΟΣ",
		"Café, 👩‍👩‍👧 ça va οδος, ναι",
	],
	["I can go", "I can't go today", "I can go today"],
	["cannot", "can not go", "cannot go"],
	["can not", "cannot go now"],
	["So, 10,", "So 10,000 people", "So 10.000 people now"],
	["wor,", "world how", "...", "wor, now"],
	["...", "Hello"],
	["你好，", "你好世界", "你好，世界"],
];
const scribeUpWrong = [
	"nope",
	"[]",
	"{}",
	{ message_type: "quota_exceeded", error: "none left" },
	{ message_type: "auth_error", error: "key" },
];

// --- Live ---
const start = (session) => ({ type: "session.start", event_id: "s1", session });
const liveClient = [
	start({}),
	start({ model: "scribe-x", store: false }),
	{ type: "session.start", 5: 1, x: "\ud800" },
	start({
		model: "openai/scribe-alias",
		delegation: { type: "client" },
		triggers: [],
	}),
	start({ model: "asked-model", delegation: null, triggers: null, 1: 2 }),
	start({ model: "scribe_x_up" }),
	start(null),
	...Array(6).fill({ type: "session.input_audio.append", audio: "AAAA" }),
	{ type: "session.update", session: { voice: "a" } },
	{ type: "session.update", session: 1 },
	{ type: "session.thinking.append", text: "x", event_id: "t" },
	{ type: "session.input_audio.mute" },
	{ type: "session.close", event_id: "bye" },
	'{"type":"session.cl\\u006fse"}',
	'{ "type" : "session.close" }',
];
const liveWrong = [
	...garbage,
	start(1),
	start([]),
	start({ model: "other" }),
	start({ model: 1 }),
	start({ delegation: 1 }),
	start({ delegation: { type: "responses" } }),
	start({ triggers: [1] }),
	start({ triggers: {} }),
	start({ store: true }),
	start({ store: null }),
	{ type: "session.update", event_id: "é", session: { store: 1 } },
	{ type: "session.update", session: { delegation: { type: "x" } } },
	{ type: "response.create", event_id: "r" },
	{ type: "x\ud800" },
	{ type: null },
	{ event_id: "only session.close" },
];
const used = (type, seconds, more) => ({ type, usage: { seconds, ...more } });
let clockwork = 0;
const liveUp = [
	{ type: "session.started", session: { id: "sess" } },
	{ type: "session.started" },
	{ type: "session.started", session: { id: "sess" } },
	{ type: "session.output_audio.delta", audio: "AAAA" },
	{ type: "session.output_audio.delta", audio: "é😀" },
	{},
	...Array(5).fill(() =>
		used("session.usage.updated", (clockwork += Math.floor(random() * 30))),
	),
	() =>
		used("session.usage.updated", (clockwork += 10), {
			paused_seconds: Math.floor(clockwork / 3),
		}),
	() =>
		used("session.usage.updated", (clockwork += 10), {
			active_seconds: Math.floor(clockwork / 2),
		}),
	used("session.usage.updated", 5),
	() => used("session.closed", (clockwork += 3)),
];
const liveUpWrong = [
	"nope",
	"[]",
	used("session.usage.updated", -1),
	used("session.closed", 1.5),
	{ type: "session.closed" },
	used("session.usage.updated", 5, { active_seconds: 9 }),
];

const kinds = {
	gemini: {
		client: geminiClient,
		wrong: geminiWrong,
		up: geminiUp,
		upWrong: geminiUpWrong,
	},
	scribe: {
		client: scribeClient,
		wrong: scribeWrong,
		up: scribeUp,
		upWrong: scribeUpWrong,
	},
	live: {
		client: liveClient,
		wrong: liveWrong,
		up: liveUp,
		upWrong: liveUpWrong,
	},
};
const reasons = [
	"",
	"gone",
	` ${"long reason ".repeat(8)} `,
	"é".repeat(61),
	"😀".repeat(30),
];
const closeCodes = [1000, 1000, 1005, 1006, 1007, 1011];

async function begin(kind, session) {
	if (kind === "gemini") {
		await session.step("client", text({ setup: pick(setups.slice(0, 7)) }));
		await yes(session);
		await session.step("up", 1, '{"setupComplete":{}}');
	} else if (kind === "live") {
		clockwork = 0;
		await session.step("client", text(start({})));
		await yes(session);
		await session.step("up", 1, text(liveUp[0]));
	} else {
		await session.step("client", text(append(sound(0.31))));
		await yes(session);
		if (session.ups.length > 0) {
			await session.step("up", session.ups.length, text(scribeUp[0]));
		}
	}
}

async function play(kind, { steps, trouble, options }) {
	const session = await open(kind, options);
	const { client, up, wrong, upWrong } = kinds[kind];
	if (random() < 0.8) {
		await begin(kind, session);
	}
	let clientGone = false;
	const gone = new Set();
	for (let i = 0; i < steps; i++) {
		const dice = random();
		const waiting = session.waiting();
		if (waiting.length > 0 && dice < 0.5) {
			const [number, about] = pick(waiting);
			await session.step(
				"answer",
				number,
				(random() < trouble ? bad : good)[about](),
			);
		} else if (dice < 0.72) {
			if (!clientGone && session.client.readyState !== 3) {
				const message = pick(random() < 0.12 + trouble ? wrong : client);
				await session.step(
					random() < 0.01 ? "client_binary" : "client",
					text(message),
				);
			}
		} else if (dice < 0.93) {
			const generation =
				random() < 0.95
					? session.ups.length
					: Math.ceil(random() * session.ups.length);
			if (generation > 0 && !gone.has(generation)) {
				const found = pick(random() < trouble / 3 ? upWrong : up);
				await session.step(
					"up",
					generation,
					text(typeof found === "function" ? found() : found),
				);
			}
		} else if (dice < 0.97) {
			const wait = pick([1, 7, 111, 950, 2503, 5011, 9007, 14_003, 31_001]);
			if (random() < 0.8) {
				if (!clientGone) {
					await session.step("client_pong");
				}
				if (session.ups.length > 0) {
					await session.step("up_pong", session.ups.length);
				}
			}
			await session.step("wait", wait);
		} else if (random() < 0.5) {
			await session.step(
				"buffered",
				pick([0, 0, 500, 1500, 5000]),
				pick([0, 0, 500, 1500, 5000]),
			);
		} else if (random() < trouble * 2 && session.ups.length > 0) {
			const generation = session.ups.length;
			if (!gone.has(generation)) {
				if (random() < 0.5) {
					await session.step("up_closing", generation);
				}
				await session.step(
					"up_close",
					generation,
					pick(closeCodes),
					pick(reasons),
				);
				gone.add(generation);
			}
		} else if (random() < trouble && !clientGone) {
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
	await yes(session);
	await session.step("wait", 16_000);
	await yes(session);
	if (session.ups.length > 0 && !gone.has(session.ups.length)) {
		await session.step("up_close", session.ups.length, 1000, "");
	}
	await yes(session);
	if (!clientGone) {
		await session.step("client_close");
		await yes(session);
	}
	return session.steps;
}

const settings = {
	gemini: () => ({
		pinnedVoice: pick([null, null, 'Ko"re']),
		pinnedInstructions: pick([null, null, "Be \ud83d\ude00 kind\n"]),
	}),
	scribe: () => ({
		query: pick([
			"",
			"",
			"no_verbatim=true&keepalive_interval_ms=600&secondary_languages=a+b&secondary_languages=%C3%A9",
			"enable_logging=false",
		]),
	}),
	live: () => ({ authorizedAgo: pick([0, 0, 6000]) }),
};
const environment = () => ({
	REALTIME_MAX_BUFFERED_BYTES: "1000000",
	...(random() < 0.5 && { REALTIME_MAX_BUFFERED_BYTES: "1000" }),
	...(random() < 0.2 && {
		REALTIME_MAX_SESSION_SPEND_USD: pick(["0.0001", "0.01", "0.5"]),
	}),
	...(random() < 0.2 && { REALTIME_MAX_SESSION_SECONDS: "20" }),
	...(random() < 0.2 && { REALTIME_BACKPRESSURE_TIMEOUT_MS: "900" }),
	...(random() < 0.2 && { REALTIME_MAX_MESSAGE_BYTES: "1500" }),
});

for (const kind of Object.keys(kinds)) {
	const cases = [];
	const add = async (name, options, run) => {
		cases.push({ name, kind, options, steps: await run() });
	};
	// Every message once on a quiet session.
	const { client, up, wrong, upWrong } = kinds[kind];
	for (const [group, list, step] of [
		["client", [...client, ...wrong], "client"],
		["up", [...up, ...upWrong], "up"],
	]) {
		const seen = new Set();
		for (const found of list) {
			const message = text(typeof found === "function" ? found() : found);
			if (seen.has(message)) {
				continue;
			}
			seen.add(message);
			for (const fresh of group === "client" ? [true, false] : [false]) {
				await add(
					`${group} ${seen.size}${fresh ? " first" : ""}`,
					{},
					async () => {
						const session = await open(kind);
						if (!fresh) {
							await begin(kind, session);
							await yes(session);
						}
						if (step === "up") {
							await session.step("up", session.ups.length, message);
						} else {
							await session.step("client", message);
						}
						await yes(session);
						await session.step("hang_up", 1001, "server_shutdown");
						await yes(session);
						return session.steps;
					},
				);
			}
		}
	}
	if (kind === "scribe") {
		// The random sessions stay what they were.
		const before = seed;
		for (const [i, partials] of revised.entries()) {
			await add(`revised ${i + 1}`, {}, async () => {
				const session = await open(kind);
				await begin(kind, session);
				for (const message of [
					...partials.map((value) => said("partial_transcript", value)),
					said("committed_transcript", partials.at(-1)),
				]) {
					await session.step("up", session.ups.length, text(message));
				}
				await yes(session);
				await session.step("hang_up", 1001, "server_shutdown");
				await yes(session);
				return session.steps;
			});
		}
		seed = before;
	}
	const rounds = (kind === "scribe" ? 30 : 60) * scale;
	for (let i = 0; i < rounds; i++) {
		const options = {
			...settings[kind](),
			usedMode: pick(["credits", "credits", "api-keys"]),
			env: environment(),
		};
		const trouble = pick([0, 0.05, 0.15]);
		await add(
			`random ${i}`,
			options,
			async () => await play(kind, { steps: pick([15, 40]), trouble, options }),
		);
	}
	const file = `${process.env.TESTDATA}/voices-${kind}.json`;
	// Long audio would fill the file; a message that comes again is written once.
	const texts = new Map();
	const packed = JSON.stringify(cases, (key, value) => {
		if (typeof value !== "string" || value.length < 60) {
			return value;
		}
		if (!texts.has(value)) {
			texts.set(value, texts.size);
		}
		return { t: texts.get(value) };
	});
	const written = `{"texts":${JSON.stringify([...texts.keys()])},"cases":${packed}}`;
	writeFileSync(file, written);
	console.log(kind, cases.length, "sessions", written.length, "bytes");
}
