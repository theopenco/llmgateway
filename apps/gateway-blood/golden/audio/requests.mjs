// Which mapping serves a request for speech, what is refused before anybody is asked, and what the provider is sent: whole
// requests to the compiled TypeScript, whose provider never answers. Writes audio-requests.json and
// src/speech_rules.blood.
import { writeFileSync } from "node:fs";

import { exportSchemas } from "../zod/export.mjs";
import { gateway, load, pick, random, stage } from "./load.mjs";

const { speech, speechRequestSchema, findSpeechMapping } =
	await gateway("speech/speech");
const { findTranscriptionMapping } = await gateway(
	"transcriptions/transcriptions",
);
const { models } = await load("packages/models/dist/index.js");

writeFileSync(
	new URL("../../src/speech_rules.blood", import.meta.url),
	exportSchemas({
		namespace: "gateway.speech_rules",
		by: "golden/audio/requests.mjs",
		schemas: { BODY: speechRequestSchema },
	}),
);

let asked;
globalThis.fetch = async (url, init) => {
	asked = [String(url), init.headers, JSON.parse(init.body)];
	throw new TypeError("fetch failed");
};
Object.assign(stage, {
	key: { id: "key", status: "active", projectId: "project", createdBy: "u" },
	project: {
		...{ id: "project", organizationId: "org", status: "active" },
		mode: "credits",
	},
	organization: {
		...{ id: "org", kind: "default", status: "active", plan: "free" },
		...{ devPlan: "none", chatPlan: "none", credits: "10" },
	},
});

const speaking = models.flatMap((model) =>
	model.providers
		.filter((mapping) => mapping.speechGenerations)
		.map((mapping) => ({ model, mapping, provider: mapping.providerId })),
);
const TEXTS = ["Hello", "Zoë 😀", "a\ud83d", 'line\n"two"', " ", "x".repeat(9)];
const FORMATS = ["wav", "pcm", "mp3", "opus", "aac", "flac"];
const maybe = (chance, make) => (random(100) < chance ? make() : undefined);

function voiceFor({ mapping }) {
	const known = mapping.supportedVoices ?? ["Kore"];
	return pick([
		...[pick(known), pick(known).toUpperCase(), pick(known).toLowerCase()],
		...[pick(known).replace(/k/gi, "\u212a"), "", "nobody", "ab\udc00"],
		...[
			"abcdefghij0123456789",
			"abcdefghij012345678é",
			"abcdefghij0123456789a",
		],
	]);
}

const bodies = [];
for (const it of speaking) {
	for (let n = 0; n < 9; n++) {
		bodies.push({
			model: n % 2 ? it.model.id : `${it.provider}/${it.model.id}`,
			input: pick(TEXTS),
			voice: n ? maybe(50, () => voiceFor(it)) : undefined,
			response_format:
				n > 1
					? maybe(50, () => pick(FORMATS))
					: { "together-ai": "pcm", elevenlabs: pick(FORMATS) }[it.provider],
			speed: maybe(40, () => pick([0.25, 1, 1.5, 4])),
			language:
				n > 2 ? maybe(40, () => pick(["en", "de", "xx", ""])) : undefined,
			instructions: maybe(50, () => pick(["Be calm", "", 'Say "hi"'])),
			stream_format: maybe(30, () => pick(["sse", "audio"])),
		});
	}
}
const good = { model: "tts-1", input: "Hi" };
bodies.push(
	...[null, 5, [], {}, "text", { model: "tts-1" }, { ...good, input: "" }],
	...[
		{ ...good, input: 5 },
		{ ...good, model: null },
		{ ...good, voice: 5 },
	],
	...[
		{ ...good, speed: 0.2 },
		{ ...good, speed: 5 },
		{ ...good, speed: "1" },
	],
	{ ...good, response_format: "ogg", stream_format: "x", language: null },
	{ ...good, safety_identifier: 5, user: 5, extra: true },
	{ ...good, safety_identifier: "s", user: "u", extra: true },
	...["", "/", "/tts-1", "openai/", "openai/tts-1/x", "nobody/tts-1"].map(
		(model) => ({ ...good, model }),
	),
	...["OpenAI/tts-1", "groq/tts-1", "whisper-1", "tts-1 ", "a\ud800b"].map(
		(model) => ({ ...good, model }),
	),
);

const requests = [];
for (const [at, body] of bodies.entries()) {
	asked = undefined;
	// Vertex has a project of its own in half of the requests, and an access token in some.
	const vertex = [
		at % 2 ? "my-project" : undefined,
		at % 3 ? undefined : "europe-west4",
		at % 4 === 1 ? "oauth" : undefined,
	];
	const names = ["LLM_GOOGLE_CLOUD_PROJECT", "LLM_GOOGLE_VERTEX_REGION"];
	names.push("LLM_GOOGLE_VERTEX_TOKEN_TYPE");
	for (const [i, name] of names.entries()) {
		delete process.env[name];
		if (vertex[i]) {
			process.env[name] = vertex[i];
		}
	}
	process.env.LLM_AZURE_RESOURCE = "our-resource";
	const response = await speech.request("/", {
		method: "POST",
		headers: { "content-type": "application/json", authorization: "Bearer t" },
		body: JSON.stringify(body),
	});
	const answer = await response.text();
	requests.push([
		JSON.stringify(body),
		asked ? null : [response.status, JSON.parse(answer)],
		asked ? [asked[0], asked[2]] : null,
		asked?.[0].includes("aiplatform") ? vertex : null,
	]);
}

const names = [
	...models.flatMap(({ id, providers }) => [
		id,
		...providers
			.filter((it) => it.speechGenerations || it.transcriptions)
			.map((it) => `${it.providerId}/${id}`),
	]),
	...["", "/", "/tts-1", "openai/", "nobody/tts-1", "openai/scribe-v2"],
];
const place = (found) =>
	found && [
		found.modelDefId,
		found.mapping.providerId,
		found.mapping.externalId,
		found.explicitProvider,
	];
const mappings = names
	.map((name) => [
		name,
		place(findSpeechMapping(name)),
		place(findTranscriptionMapping(name)),
	])
	.filter(([, one, other], at) => one || other || at % 40 === 0);

writeFileSync(
	`${process.env.TESTDATA}/audio-requests.json`,
	`${JSON.stringify({ requests, mappings })}\n`,
);
console.log(requests.length, requests.filter((it) => it[2]).length);
process.exit(0);
