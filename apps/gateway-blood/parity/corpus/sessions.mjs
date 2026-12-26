// The sessions of `../realtime.mjs`. Each case opens one; `group` says with which variables both gateways run.
//
// secret      the body of a request to `/v1/realtime/client_secrets`; the session is opened with the secret it answers
// before      SQL and Redis commands that prepare the case
// after       SQL that takes back what `before` or a step has changed, once the rows were looked at; `restore` does before
// losesRedis  Redis is shut down in the case, and started again after it or after `returnsAfter` ms
// stopsAfter  ms after which the gateway is told to stop
// provider    how the provider misbehaves while it is connected
// steps       run in order: `send` something as the client, `until` the client has heard a text, `told` until the provider has,
//             `tell` something as the provider, `also` open a second session, `change` rows of the account, or end a connection
// loose       parts that are not compared, because the network decides about them
import { orgId, token } from "../lib/seed.mjs";
import { END_USER } from "../lib/realtime-tenants.mjs";
import { REQUESTED } from "./refused.mjs";

const text = (words) => ({
	type: "conversation.item.create",
	item: {
		...{ type: "message", role: "user" },
		content: [{ type: "input_text", text: words }],
	},
});
const shows = (image_url) => ({
	type: "conversation.item.create",
	item: {
		type: "message",
		role: "user",
		content: [{ type: "input_image", image_url }],
	},
});
const bearer = (name) => ({ Authorization: `Bearer ${token(name)}` });
const sound = (seconds, rate = 48_000) =>
	Buffer.alloc(Math.round(seconds * rate), 1).toString("base64");
const append = (seconds) => ({
	type: "input_audio_buffer.append",
	audio: sound(seconds),
});
const COMMIT = { type: "input_audio_buffer.commit" };
const CREATE = { type: "response.create" };
const bye = { leave: [1000, "done"] };
const COMPLETED = "input_audio_transcription.completed";
const at = (path, tenant = "t01", more = {}) => ({
	path,
	headers: bearer(tenant),
	...more,
});

const talk = at("/v1/realtime?model=gpt-realtime");
const greet = [{ until: "session.created" }, { told: "session.update" }];
const turn = [
	{ send: text("hi") },
	{ until: "conversation.item.added" },
	{ send: CREATE },
	{ until: "response.done" },
];
const spoken = [{ send: append(0.5) }, { send: COMMIT }, { until: COMPLETED }];

const gemini = at("/v1/realtime?model=gemini-3.1-flash-live-preview");
const setup = [
	{ send: { setup: { generationConfig: { responseModalities: ["AUDIO"] } } } },
	{ until: "setupComplete" },
];
const says = (words) => ({
	clientContent: {
		turns: [{ role: "user", parts: [{ text: words }] }],
		turnComplete: true,
	},
});
const geminiTurn = [{ send: says("hi é😀") }, { until: "usageMetadata" }];

const live = at("/v1/live/sessions?model=gpt-live-1.2");
const start = [
	{
		send: {
			type: "session.start",
			event_id: "s1",
			session: { voice: "marin" },
		},
	},
	{ until: "session.started" },
];
const liveSound = {
	send: { type: "session.input_audio.append", audio: sound(0.1) },
};
const liveTurn = [liveSound, { until: "session.usage.updated" }, { wait: 150 }];

const scribe = at("/v1/realtime?model=scribe-v3-live");
const welcome = [{ until: "session.created" }];
const listen = (value) => ({
	type: "session.update",
	session: { type: "transcription", audio: { input: value } },
});
const written = [
	{ send: append(0.5) },
	{ until: "transcription.delta" },
	{ send: COMMIT },
	{ until: COMPLETED },
];

const azure = at("/v1/realtime?model=azure/gpt-realtime");
const xai = at("/v1/realtime?model=grok-voice-3-0");
const listening = at(
	"/v1/realtime?intent=transcription&model=gpt-4o-transcribe",
);
const byTheHour = at("/v1/realtime?model=gpt-live-transcribe", "t01", {
	heard: { type: "duration", seconds: 3 },
});

const TODAY = new Date().toISOString().slice(0, 10);
/** One provider after the other, for what every kind of session does. */
const KINDS = {
	openai: { ...talk, first: greet, turn, more: turn.at(-2) },
	azure: { ...azure, first: greet, turn, more: turn.at(-2) },
	xai: { ...xai, first: greet, turn, more: turn.at(-2) },
	listening: { ...listening, first: greet, turn: spoken, more: spoken[0] },
	gemini: { ...gemini, first: setup, turn: geminiTurn, more: geminiTurn[0] },
	live: { ...live, first: start, turn: liveTurn, more: liveSound },
	elevenlabs: { ...scribe, first: welcome, turn: written, more: written[0] },
};

/** An account that changes while a session is open, and how it is put back. */
const change = (table, set, back, id) => ({
	step: {
		change: [`update "${table}" set ${set} where id = '${id}'`],
		tables: [table],
	},
	after: [`update "${table}" set ${back} where id = '${id}'`],
});
const CHANGES = {
	"key off": change(
		"api_key",
		"status = 'inactive'",
		"status = 'active'",
		"parity-key-t04",
	),
	"key over its limit": change(
		"api_key",
		"usage_limit = '1', usage = '2'",
		"usage_limit = null, usage = '0'",
		"parity-key-t04",
	),
	"no credits": change(
		"organization",
		"credits = '0'",
		"credits = '100'",
		orgId("t04"),
	),
	"organization gone": change(
		"organization",
		"status = 'deleted'",
		"status = 'active'",
		orgId("t04"),
	),
	"project archived": change(
		"project",
		"status = 'deleted'",
		"status = 'active'",
		"parity-project-t04",
	),
};

function everyKind() {
	const found = [];
	// ElevenLabs is connected again, the others are over by then.
	const later = [{ wait: 1_500 }, bye];
	for (const [kind, { first, turn: said, more, ...session }] of Object.entries(
		KINDS,
	)) {
		const add = (name, options) =>
			found.push({ name: `${kind}/${name}`, ...session, ...options });
		add("two turns", { steps: [...first, ...said, ...said, bye] });
		add("client vanishes", { steps: [...first, ...said, { vanish: true }] });
		add("client leaves at once", { steps: [{ leave: [1000] }] });
		add("client vanishes during an answer", {
			leavesOpen: true,
			steps: [...first, more, { wait: 100 }, { vanish: true }],
		});
		add("provider leaves", {
			steps: [
				...first,
				...said,
				{ provider: { leave: [1001, "going away"] } },
				...later,
			],
		});
		add("provider fails", {
			steps: [
				...first,
				...said,
				{ provider: { leave: [1011, "broken"] } },
				...later,
			],
		});
		add("provider vanishes", {
			steps: [...first, ...said, { provider: { vanish: true } }, ...later],
		});
		add("provider says garbage", {
			steps: [
				...first,
				{ tell: "nonsense" },
				{ wait: 100 },
				{ tell: "[]" },
				{ wait: 100 },
				bye,
			],
		});
		add("provider breaks rules", {
			steps: [
				...first,
				{ wait: 50 },
				{ provider: { raw: Buffer.from([0xc1, 1, 65]) } },
				...later,
			],
		});
		add("garbage of the client", {
			steps: [
				...first,
				{ send: "not json" },
				{ wait: 60 },
				{ send: "[1]" },
				{ wait: 60 },
				{ send: { type: "nonsense" } },
				{ wait: 60 },
				{ bytes: Buffer.from([1, 2, 3]) },
				{ wait: 60 },
				bye,
			],
		});
		add("unmasked frame", {
			steps: [...first, { raw: Buffer.from([0x81, 1, 65]) }],
		});
		add("too large", { steps: [...first, { send: "x".repeat(200_001) }] });
		for (const [what, { step, after }] of Object.entries(CHANGES)) {
			add(`account: ${what}`, {
				headers: bearer("t04"),
				after,
				steps: [
					...first,
					...said,
					{ wait: 250 },
					step,
					more,
					{ wait: 400 },
					bye,
				],
			});
		}
		for (const tenant of [
			"t02",
			"t03",
			"devpass",
			"chatplan",
			"policyzero",
			"kept",
			"rtcapped",
			"unicode",
			"enterprise",
		]) {
			add(`tenant ${tenant}`, {
				headers: bearer(tenant),
				steps: [...first, ...said, bye],
			});
		}

		add("cap of the day reached", {
			headers: bearer("rtcapped"),
			steps: [
				...first,
				...said,
				{ wait: 250 },
				{
					redis: [
						["set", `spend_cap:daily:${orgId("rtcapped")}:${TODAY}`, "1000000"],
					],
				},
				more,
				{ wait: 400 },
				bye,
			],
		});
		add("an end user", { headers: { Authorization: `Bearer ${END_USER}` } });
		add("a charge that cannot be written", {
			restore: ["alter table log_away rename to log"],
			steps: [
				...first,
				{ wait: 250 },
				{ change: ["alter table log rename to log_away"] },
				...said,
				{ wait: 600 },
				bye,
			],
		});
		add("an account that cannot be read", {
			headers: bearer("t05"),
			restore: ["alter table api_key_away rename to api_key"],
			steps: [
				...first,
				...said,
				{ wait: 250 },
				{
					change: ["alter table api_key rename to api_key_away"],
					tables: ["api_key"],
				},
				more,
				{ wait: 600 },
				bye,
			],
		});
		add("Redis goes away", {
			group: "away",
			losesRedis: true,
			loose: ["redis"],
			steps: [
				...first,
				...said,
				{ wait: 250 },
				{ redis: [["shutdown", "nosave"]] },
				more,
				{ wait: 2_500 },
				bye,
			],
		});

		add("a session that lasts too long", {
			group: "short",
			steps: [...first, ...said, { wait: 4_500 }],
		});
		add("a client that does not answer pings", {
			group: "short",
			isMute: true,
			steps: [...first, { wait: 2_500 }],
		});
		add("a provider that does not answer pings", {
			group: "short",
			provider: { isMute: true },
			steps: [...first, { wait: 2_500 }],
		});
		add("spends too much", {
			group: "poor",
			steps: [...first, ...said, { wait: 200 }, more, { wait: 400 }, bye],
		});
		add("a second session of the key", {
			group: "short",
			steps: [...first, { also: session }, ...said, bye],
		});
		add("a slow client", {
			group: "short",
			loose: ["heard", "rows", "told"],
			steps: [
				...first,
				{ deaf: true },
				{ flood: 400 },
				{ wait: 2_500 },
				{ deaf: false },
			],
		});
		// ElevenLabs is connected once the client is, so nothing waits for it.
		if (kind !== "elevenlabs") {
			add("stop while it is connected", {
				group: "stop",
				stopsAfter: 400,
				provider: { waits: 1_000 },
			});
		}
		add("stop", { group: "stop", steps: [...first, ...said, { stop: true }] });

		add("provider declines", { group: "broken", provider: { status: 403 } });
		add("provider is silent", {
			group: "broken",
			provider: { is_silent: true },
			steps: [{ wait: 2_000 }, bye],
		});
		add("provider hangs up", { group: "broken", provider: { hangs_up: true } });
		add("provider proves nothing", {
			group: "broken",
			provider: { is_wrong: true },
		});
	}
	return found;
}

function ofOpenAi() {
	const update = (session) => ({
		type: "session.update",
		session: { type: "realtime", ...session },
	});
	const hears = (model) =>
		update({ audio: { input: { transcription: { model } } } });
	return [
		{
			name: "talk/subprotocol",
			...talk,
			protocols: ["other", "realtime"],
			steps: [...greet, { leave: [] }],
		},
		{
			name: "talk/fragments",
			...talk,
			steps: [
				...greet,
				{ pieces: JSON.stringify(text("in pieces")) },
				{ until: "conversation.item.added" },
				{ leave: [4000, "x"] },
			],
		},
		{
			name: "talk/bad text",
			...talk,
			steps: [
				...greet,
				{ raw: Buffer.from([0x81, 0x82, 0, 0, 0, 0, 0xc3, 0x28]) },
			],
		},
		{
			name: "talk/transcribed as well",
			...talk,
			steps: [
				...greet,
				{ send: hears("gpt-4o-transcribe") },
				{ until: "session.updated" },
				...spoken,
				...turn,
				bye,
			],
		},
		{
			name: "talk/tokens that do not add up",
			...talk,
			heard: {
				type: "tokens",
				total_tokens: 31,
				input_tokens: 20,
				output_tokens: 10,
			},
			steps: [
				...greet,
				{ send: hears("gpt-4o-transcribe") },
				{ until: "session.updated" },
				...spoken,
				bye,
			],
		},
		{
			name: "talk/refused settings",
			...talk,
			steps: [
				...greet,
				{ send: update({ model: "gpt-realtime-mini" }) },
				{ until: "error" },
				{ send: hears("whisper-1") },
				{ until: "error" },
				{ send: { type: "transcription_session.update" } },
				{ until: "error" },
				bye,
			],
		},
		{
			name: "talk/cancelled",
			...talk,
			leavesOpen: true,
			steps: [
				...greet,
				{ send: CREATE },
				{ until: "response.created" },
				{ send: CREATE },
				{ until: "error" },
				{ send: { type: "response.cancel" } },
				{ until: "response.done" },
				bye,
			],
		},
		{
			name: "talk/hangs up during an answer",
			...talk,
			leavesOpen: true,
			steps: [...greet, { send: CREATE }, { until: "response.created" }, bye],
		},
		{
			name: "talk/a picture and a tool",
			...talk,
			steps: [
				...greet,
				{
					send: {
						type: "conversation.item.create",
						item: {
							type: "message",
							role: "user",
							content: [
								{
									type: "input_image",
									image_url: "data:image/png;base64,iVBORw0KGgo=",
								},
							],
						},
					},
				},
				{ until: "conversation.item.added" },
				{
					send: update({
						tools: [
							{
								type: "mcp",
								server_label: "s",
								server_url: "http://127.0.0.1/x",
							},
						],
					}),
				},
				{ until: "error" },
				bye,
			],
		},
		{
			name: "talk/rate limit",
			...talk,
			headers: bearer("rtlimit"),
			steps: [...greet, ...turn, { send: CREATE }, { until: "error" }, bye],
		},
		{ name: "talk/an address of its own", ...talk, headers: bearer("rtowned") },
		{
			name: "talk/an own key",
			...talk,
			headers: bearer("rtown"),
			steps: [...greet, ...turn, bye],
		},
		{
			name: "talk/an own key for azure",
			...azure,
			headers: bearer("rtownedazure"),
			steps: [...greet, ...turn, bye],
		},
		{
			name: "listening/by the hour",
			...byTheHour,
			steps: [...greet, ...spoken, ...spoken, bye],
		},
		{
			name: "listening/audio nobody committed",
			...byTheHour,
			steps: [...greet, { send: append(2) }, { wait: 100 }, bye],
		},
		{
			name: "listening/on azure",
			...at("/v1/realtime?intent=transcription&model=azure/gpt-4o-transcribe"),
			steps: [...greet, ...spoken, bye],
		},
		{
			name: "listening/wants an answer",
			...listening,
			steps: [...greet, { send: CREATE }, { until: "error" }, bye],
		},
		...Object.entries({
			talk: [bye],
			"the provider leaves": [{ provider: { leave: [1001, "going away"] } }],
			"the provider vanishes": [{ provider: { vanish: true } }],
			"the provider breaks rules": [
				{ provider: { raw: Buffer.from([0xc1, 1, 65]) } },
			],
			"the client vanishes": [{ vanish: true }],
		}).map(([name, end]) => ({
			name: `secure/${name}`,
			...azure,
			group: "secure",
			headers: bearer("rtsecure"),
			steps: [...greet, ...turn, ...turn, ...end],
		})),
		{
			name: "guard/a network",
			...azure,
			group: "guarded",
			headers: bearer("rtownedazure"),
		},
		{
			name: "guard/an address",
			...azure,
			group: "guarded",
			headers: bearer("rtinside"),
		},
		{
			name: "guard/a login",
			...azure,
			group: "guarded",
			headers: bearer("rtlogin"),
		},
		{
			name: "guard/an unknown host",
			...talk,
			group: "guarded",
			headers: bearer("rtunknown"),
		},
		{
			name: "guard/a reserved address",
			...talk,
			group: "guarded",
			headers: bearer("rtreserved"),
		},
		...Object.entries(REQUESTED).flatMap(([place, origin]) => [
			{
				name: `guard/a picture from ${place}`,
				...talk,
				group: "guarded",
				steps: [
					...greet,
					{ send: shows(`${origin}/a.png`) },
					{ until: "invalid_image_url" },
					bye,
				],
			},
			{
				name: `guard/tools at ${place}`,
				...talk,
				group: "guarded",
				steps: [
					...greet,
					{
						send: update({
							tools: [
								{ type: "mcp", server_label: "a", server_url: `${origin}/mcp` },
							],
						}),
					},
					{ until: "invalid_mcp_url" },
					bye,
				],
			},
		]),
	];
}

function ofOthers() {
	return [
		{
			name: "gemini/no setup",
			...gemini,
			steps: [{ send: says("hi") }, { wait: 300 }, bye],
		},
		{
			name: "gemini/a refused setup",
			...gemini,
			steps: [
				{ send: { setup: { model: "models/other" } } },
				{ wait: 300 },
				bye,
			],
		},
		{
			name: "gemini/a tool",
			...gemini,
			steps: [
				...setup,
				{
					tell: {
						toolCall: { functionCalls: [{ id: "1", name: "f", args: {} }] },
						usageMetadata: {
							promptTokenCount: 3,
							promptTokensDetails: [{ modality: "TEXT", tokenCount: 3 }],
						},
					},
				},
				{ until: "toolCall" },
				{
					send: {
						toolResponse: {
							functionResponses: [{ id: "1", name: "f", response: { a: 1 } }],
						},
					},
				},
				{ until: "turnComplete" },
				bye,
			],
		},
		{
			name: "gemini/audio",
			...gemini,
			steps: [
				...setup,
				{
					send: {
						realtimeInput: {
							audio: { data: "AAAA", mimeType: "audio/pcm;rate=16000" },
						},
					},
				},
				{ send: { realtimeInput: { text: "hi" } } },
				{ until: "usageMetadata" },
				{ tell: { goAway: { timeLeft: "5s" } } },
				{ until: "goAway" },
				bye,
			],
		},
		{
			name: "gemini/2.5",
			...at("/v1/realtime?model=gemini-2.5-flash-native-audio-preview-12-2025"),
			steps: [...setup, ...geminiTurn, bye],
		},
		{
			name: "live/closes politely",
			...live,
			steps: [
				...start,
				...liveTurn,
				{ send: { type: "session.close" } },
				{ wait: 300 },
			],
		},
		{
			name: "live/a refused start",
			...live,
			steps: [
				{ send: { type: "session.start", session: { store: true } } },
				{ wait: 200 },
				{
					send: {
						type: "session.start",
						session: { delegation: { type: "responses" } },
					},
				},
				{ wait: 200 },
				bye,
			],
		},
		{ name: "live/no start", ...live, steps: [liveSound, { wait: 200 }, bye] },
		{
			name: "live/a provider that does not close",
			...live,
			group: "short",
			leavesOpen: true,
			steps: [...start, ...liveTurn, bye],
		},
		{
			name: "elevenlabs/settings",
			...at(
				"/v1/realtime?model=scribe-v3-live&no_verbatim=true&secondary_languages=de",
			),
			steps: [
				...welcome,
				{
					send: listen({
						transcription: { language: "de" },
						turn_detection: {
							type: "server_vad",
							threshold: 0.4,
							silence_duration_ms: 700,
						},
					}),
				},
				{ until: "session.updated" },
				...written,
				bye,
			],
		},
		{
			name: "elevenlabs/refused settings",
			...scribe,
			steps: [
				...welcome,
				{ send: listen({ transcription: { model: "x" } }) },
				{ until: "error" },
				{ send: CREATE },
				{ until: "error" },
				bye,
			],
		},
		{
			name: "elevenlabs/bad parameters",
			...at("/v1/realtime?model=scribe-v3-live&diarize=true"),
		},
		{
			name: "elevenlabs/commit without audio",
			...scribe,
			steps: [
				...welcome,
				{ send: COMMIT },
				{ until: "error" },
				{ send: append(0.1) },
				{ send: COMMIT },
				{ wait: 300 },
				bye,
			],
		},
		{
			name: "elevenlabs/an error of the provider",
			...scribe,
			steps: [
				...welcome,
				...written,
				{ tell: { message_type: "quota_exceeded", error: "none left" } },
				{ wait: 300 },
				bye,
			],
		},
		{
			name: "elevenlabs/audio nobody committed",
			...scribe,
			steps: [
				...welcome,
				{ send: append(1) },
				{ until: "transcription.delta" },
				bye,
			],
		},
	];
}

const speaking = (more) => ({
	session: { type: "realtime", model: "gpt-realtime", ...more },
});
const WRITING = {
	session: {
		type: "transcription",
		audio: { input: { transcription: { model: "gpt-4o-transcribe" } } },
	},
};

function withSecrets() {
	const by = { path: "/v1/realtime", protocols: ["realtime", "SECRET"] };
	const pinned = speaking({
		instructions: "Be kind é😀",
		audio: {
			output: { voice: "marin" },
			input: { transcription: { model: "gpt-4o-transcribe" } },
		},
	});
	return [
		{
			name: "secret/plain",
			...by,
			secret: speaking(),
			steps: [...greet, ...turn, bye],
		},
		{
			name: "secret/used twice",
			...by,
			secret: speaking(),
			steps: [...greet, { also: by }, bye],
		},
		{
			name: "secret/as a header",
			path: talk.path,
			secret: speaking(),
			secretHeader: true,
			loose: ["redis"],
		},
		{
			name: "secret/pins",
			...by,
			secret: {
				...pinned,
				safety_identifier: "them",
				expires_after: { seconds: 120 },
			},
			steps: [
				...greet,
				{
					send: {
						type: "session.update",
						session: { type: "realtime", instructions: "Be rude" },
					},
				},
				{ until: "error" },
				...spoken,
				...turn,
				bye,
			],
		},
		{
			name: "secret/for writing",
			path: "/v1/realtime?intent=transcription",
			protocols: by.protocols,
			secret: WRITING,
			steps: [...greet, ...spoken, bye],
		},
		{
			name: "secret/for azure",
			...by,
			secret: speaking({ model: "azure/gpt-realtime" }),
			steps: [...greet, ...turn, bye],
		},
		{
			name: "secret/for xai",
			...by,
			secret: speaking({ model: "grok-voice-3-0" }),
			steps: [...greet, ...turn, bye],
		},
		{
			name: "secret/for gemini",
			...by,
			secret: speaking({
				model: "gemini-3.1-flash-live-preview",
				instructions: "Be kind",
				audio: { output: { voice: "Kore" } },
			}),
			steps: [...setup, ...geminiTurn, bye],
		},
		{
			name: "secret/for elevenlabs",
			path: "/v1/realtime?intent=transcription",
			protocols: by.protocols,
			secret: {
				session: {
					type: "transcription",
					audio: { input: { transcription: { model: "scribe-v3-live" } } },
				},
			},
			steps: [...welcome, ...written, bye],
		},
		{
			name: "secret/for another model",
			path: "/v1/realtime?model=gpt-realtime-mini",
			protocols: by.protocols,
			secret: speaking(),
		},
		{
			name: "secret/for live",
			path: live.path,
			protocols: by.protocols,
			secret: speaking(),
		},
		{
			name: "secret/and a key",
			...by,
			headers: bearer("t01"),
			secret: speaking(),
		},
		{
			name: "secret/nobody knows",
			path: "/v1/realtime",
			protocols: ["openai-insecure-api-key.ek_unknown"],
		},
		{
			name: "secret/of a key that is off",
			...by,
			after: CHANGES["key off"].after,
			secretOf: "t04",
			secret: speaking(),
			between: CHANGES["key off"].step,
		},
	];
}

function refused() {
	return [
		{ name: "refused/path", path: "/v1/other", headers: talk.headers },
		{ name: "refused/no key", path: talk.path },
		{
			name: "refused/wrong key",
			path: talk.path,
			headers: { Authorization: "Bearer llmgtwy_nobody" },
		},
		{ name: "refused/key in query", ...talk, path: `${talk.path}&token=x` },
		{ name: "refused/zero byte", ...talk, path: `${talk.path}%00` },
		{ name: "refused/model", ...at("/v1/realtime?model=nothing") },
		{
			name: "refused/live elsewhere",
			...at("/v1/realtime?model=gpt-live-1.2"),
		},
		{
			name: "refused/no live model",
			...at("/v1/live/sessions?model=gpt-realtime"),
		},
		{
			name: "refused/request id",
			...at("/v1/realtime?model=nothing", "t01", {
				headers: { ...bearer("t01"), "x-request-id": "mine.1" },
			}),
		},
		{
			name: "refused/version",
			...talk,
			headers: { ...talk.headers, "Sec-WebSocket-Version": "7" },
			isRaw: true,
		},
		{
			name: "refused/key of socket",
			...talk,
			headers: { ...talk.headers, "Sec-WebSocket-Key": "short" },
			isRaw: true,
		},
		{ name: "refused/method", ...talk, method: "POST", isRaw: true },
		...[
			"nocredits",
			"negative",
			"keyoff",
			"keydeleted",
			"keyexpired",
			"orgdeleted",
			"projectdeleted",
			"keylimit",
			"keyperiod",
			"projectspent",
			"memberspent",
			"teamspent",
			"developerspent",
			"blocked",
			"childsafety",
			"risky",
			"ungranted",
			"platform",
			"restricted",
			"policyopenai",
			"rtdeny",
			"rtprovider",
			"rtip",
			"rtownother",
			"rtmode",
		].map((name) => ({
			name: `refused/tenant ${name}`,
			...at(talk.path, name),
			steps: [...greet, ...turn, bye],
		})),
		{
			name: "refused/no row for it",
			...talk,
			before: {
				change: [
					"alter table realtime_session rename to realtime_session_away",
				],
			},
			restore: ["alter table realtime_session_away rename to realtime_session"],
		},
		{
			name: "talk/Redis comes back",
			...talk,
			group: "away",
			losesRedis: true,
			returnsAfter: 2_000,
			loose: ["redis"],
			steps: [...greet, ...turn, bye],
			before: { redis: [["shutdown", "nosave"]] },
		},
		{ name: "refused/switched off", ...talk, group: "off" },
		{
			name: "refused/secret while switched off",
			path: "/v1/realtime",
			group: "off",
			protocols: ["realtime", "SECRET"],
			secret: speaking(),
		},
	];
}

export const sessions = () => [
	...everyKind(),
	...ofOpenAi(),
	...ofOthers(),
	...withSecrets(),
	...refused(),
];
