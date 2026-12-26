// realtime/*: POST /v1/realtime/client_secrets. The sessions such a secret opens are played by `../realtime.mjs`.
import { silence } from "../lib/answers.mjs";
import { casesWith } from "../lib/cases.mjs";

const PATH = "/v1/realtime/client_secrets";
const { call } = casesWith({
	model: "gpt-realtime",
	env: "all",
	upstream: silence(),
});

const mint = (name, body, expect = 200, options = {}) =>
	call(`realtime/${name}`, { path: PATH, body, expect, ...options });
const speaking = (more) => ({
	session: { type: "realtime", model: "gpt-realtime", ...more },
});
const hearing = (model) => ({
	audio: { input: { transcription: model === null ? null : { model } } },
});
const writing = (model) => ({
	session: {
		type: "transcription",
		audio: { input: { transcription: { model } } },
	},
});
const voiced = (voice) => ({ audio: { output: { voice } } });

mint("plain", speaking());
mint("everything", {
	...speaking({
		instructions: "Be kind é😀",
		audio: {
			...hearing("gpt-4o-transcribe").audio,
			...voiced("marin").audio,
		},
	}),
	expires_after: { anchor: "created_at", seconds: 120 },
	safety_identifier: "them",
});
mint("for-a-day", { ...speaking(), expires_after: { seconds: 86_400 } });
mint("longest", { ...speaking(), expires_after: { seconds: 300 } });
mint("shortest", { ...speaking(), expires_after: { seconds: 10 } });
for (const model of [
	"azure/gpt-realtime",
	"gemini-3.1-flash-live-preview",
	"grok-voice-3-0",
]) {
	mint(`for-${model}`, speaking({ model }));
}
mint("writing", writing("gpt-4o-transcribe"));
mint("writing-elsewhere", writing("scribe-v3-live"));
mint("writing-with-one-that-speaks", writing("gpt-realtime"), 400);
mint("one-that-writes", speaking({ model: "gpt-4o-transcribe" }), 400);
mint("live", speaking({ model: "gpt-live-1.2" }), 400);
mint("no-such-model", speaking({ model: "nobody" }), 400);
mint("chat-model", speaking({ model: "gpt-4o-mini" }), 400);
mint("no-model-that-writes", speaking(hearing(null)));
mint("unknown-model-that-writes", speaking(hearing("whisper-1")), 400);
mint("another-voice", speaking(voiced("nobody")), 400);
mint("long-instructions", speaking({ instructions: "é".repeat(65_540) }), 400);
mint("instructions-that-fit", speaking({ instructions: "x".repeat(65_536) }));

mint("no-json", "{", 400);
mint("empty", "", 400);
mint("not-an-object", "[1]", 400);
mint("another-shape", { session: { type: "other" } }, 400);
mint(
	"wrong-types",
	{ session: { type: "realtime", model: 5 }, expires_after: 3 },
	400,
);
mint("no-key", speaking(), 401, { headers: { Authorization: null } });
mint("unknown-key", speaking(), 401, {
	headers: { Authorization: "Bearer nobody" },
});
mint("bad-source", speaking(), 400, { headers: { "x-source": "a b" } });
mint("source", speaking(), 200, {
	headers: { "x-source": "https://www.app.example/x" },
});
mint("referer", speaking(), 200, {
	headers: { "http-referer": "https://ref.example" },
});
mint("another-content-type", speaking(), 415, {
	headers: { "Content-Type": "text/plain" },
});

for (const [tenant, expect] of Object.entries({
	nocredits: 402,
	keyoff: 401,
	keydeleted: 401,
	keyexpired: 401,
	keylimit: 401,
	orgdeleted: 410,
	projectdeleted: 410,
	memberspent: 403,
	enterprise: 200,
	unicode: 200,
})) {
	mint(`tenant-${tenant}`, speaking(), expect, { tenant });
}

// Where no sessions are served.
casesWith({ model: "gpt-realtime", env: "openai", upstream: silence() }).call(
	"realtime/not-enabled",
	{ path: PATH, body: speaking(), expect: 503 },
);
