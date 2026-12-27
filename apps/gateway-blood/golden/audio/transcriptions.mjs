// Whole requests to the compiled TypeScript that writes down speech: what it says of a form, and what an answer costs.
// Reads audio-transcripts.json. Writes audio-transcriptions.json and src/transcript_rules.blood.
import { readFileSync, writeFileSync } from "node:fs";

import { exportSchemas } from "../zod/export.mjs";
import { gateway, load, stage } from "./load.mjs";

const { transcriptions, transcriptionFormSchema } = await gateway(
	"transcriptions/transcriptions",
);
const { models } = await load("packages/models/dist/index.js");

writeFileSync(
	new URL("../../src/transcript_rules.blood", import.meta.url),
	exportSchemas({
		namespace: "gateway.transcript_rules",
		by: "golden/audio/transcriptions.mjs",
		schemas: { FORM: transcriptionFormSchema },
	}),
);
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
process.env.ALLOW_INSECURE_PROVIDER_URLS = "true";

let answer = "";
globalThis.fetch = async () =>
	new Response(answer, { headers: { "content-type": "application/json" } });

const TYPE = "multipart/form-data; boundary=B";
/** A part: name and text, or name, content, file name and type. */
const part = ([name, value, filename, type]) =>
	`--B\r\nContent-Disposition: form-data; name="${name}"${
		filename === undefined ? "" : `; filename="${filename}"`
	}${type === undefined ? "" : `\r\nContent-Type: ${type}`}\r\n\r\n${value}\r\n`;
async function ask(body, type = TYPE) {
	stage.rows = [];
	const response = await transcriptions.request("/", {
		method: "POST",
		headers: {
			...{ "content-type": type, authorization: "Bearer t" },
			// So that the row has the request.
			"x-debug": "true",
		},
		body: Buffer.from(body, "latin1"),
	});
	const text = await response.text();
	const [row] = stage.rows;
	return { status: response.status, text, row };
}

const XAI = "xai/grok-stt-2-0";
const model = models.some(({ id }) => id === XAI.slice(4))
	? XAI
	: `xai/${models.find((it) => it.providers.some((one) => one.transcriptions && one.providerId === "xai")).id}`;
const FILE = ["file", "RIFF\xff\0", "a.wav", "audio/wav"];
const URL_FIELD = ["url", "https://x.example/a.ogg"];
const M = ["model", model];
const FORMS = [
	[],
	[M],
	[["model", ""], FILE],
	[M, M, FILE],
	[["model", "x", "m.txt"], FILE],
	[M, ["file", "text"]],
	[M, ["file", "text"], URL_FIELD],
	[M, ["file", ""], ["url", ""]],
	[M, FILE],
	[M, FILE, ["file", "second", "b.wav"]],
	[M, ["file", "text"], FILE],
	[M, FILE, URL_FIELD],
	[M, URL_FIELD],
	[M, URL_FIELD, URL_FIELD],
	[M, ["url", "x", "u.txt"], ["language", "x", ""], ["keyterm", "x", "k"]],
	[M, ["file", "", "", "x/y"]],
	[M, ["file", "abc", "\xc3\xa9.mp3"], ["language", "en"], ["diarize", "true"]],
	[M, FILE, ["language", ""], ["diarize", "TRUE"], ["filler_words", "true"]],
	[M, FILE, ["keyterm", "Zo\xc3\xab"]],
	[M, FILE, ["keyterm", ""]],
	[M, FILE, ["keyterm", "a"], ["keyterm", "b"]],
	[M, FILE, ["keyterm[]", "a"], ["other", "b"]],
	[M, FILE, ["user", "u"]],
	[M, FILE, ["user", "u"], ["user", "v"]],
	[M, FILE, ["user", "u", "f"]],
	[M, FILE, ["user", "\xc3\xa9".repeat(128)]],
	[M, FILE, ["user", "\xc3\xa9".repeat(129)]],
	[M, FILE, ["safety_identifier", "s"], ["user", "u"]],
	[M, FILE, ["safety_identifier", ""], ["user", "u"]],
	[M, FILE, ["safety_identifier", "s".repeat(129)]],
	[M, FILE, ["safety_identifier", "\xf0\x9f\x98\x80".repeat(128)]],
	[M, FILE, ["safety_identifier", "s"], ["safety_identifier", "t"]],
	[
		M,
		FILE,
		["safety_identifier", "s", "f"],
		["language", "a"],
		["language", "b"],
	],
	[["model", "a\0"], FILE],
	[M, FILE, ["other", "a\0b"]],
	[["model", 'n"\u00c3\u00a9'], FILE],
].map((parts) => [TYPE, `${parts.map(part).join("")}--B--\r\n`]);
const whole = `${part(M)}${part(FILE)}--B--`;
for (const type of [
	...[
		"multipart/form-data",
		"multipart/form-data;boundary=B",
		"Multipart/FORM-data; BOUNDARY=B",
	],
	...[
		"multipart/form-data;  boundary=B",
		"multipart/form-data;\tboundary=B",
		'multipart/form-data; boundary="B"',
	],
	...[
		"multipart/form-data; boundary=B;",
		"multipart/form-data; boundary=B; charset=utf-8",
	],
	...[
		"multipart/form-data; charset=utf-8; boundary=B",
		"multipart/form-data; boundary=",
		"multipart/form-data;",
	],
	...[
		"multipart/form-data ; boundary=B",
		"multipart/form-data; boundary=B*",
		"multipart/form-data;\xa0boundary=B",
	],
	...["multipart/form-data; boundary=(B)", "multipart/form-data; boundary=B,x"],
]) {
	FORMS.push([type, whole]);
}
answer = '{"text":"hi","duration":2}';
const forms = [];
for (const [type, body] of FORMS) {
	const { status, text, row } = await ask(body, type);
	forms.push([
		type,
		body,
		status,
		row ? [row.rawRequest, row.messages[0].content] : text,
	]);
}

const mappings = models.flatMap(({ id, providers }) =>
	providers
		.filter((it) => it.transcriptions && !(it.deactivatedAt <= new Date()))
		.map(({ providerId }) => [providerId, `${providerId}/${id}`]),
);
const { answers } = JSON.parse(
	readFileSync(`${process.env.TESTDATA}/audio-transcripts.json`, "utf8"),
);
const bills = [];
for (const [index, [provider, name]] of mappings.entries()) {
	// The recorded answers have one of the three that share a form.
	const form = ["deepinfra", "prime-intellect"].includes(provider)
		? "groq"
		: provider;
	const valid = answers.filter((it) => it[0] === form && it[2]);
	const own = valid
		.filter((_, at) => at % 3 === index % 3)
		.slice(0, 14)
		.map((it) => it[1]);
	for (const text of own) {
		answer = text;
		const {
			status,
			text: said,
			row,
		} = await ask(`${part(["model", name])}${part(FILE)}--B--`);
		const { content, promptTokens, completionTokens, totalTokens } = row;
		const { inputCost, outputCost, requestCost, cost, estimatedCost } = row;
		bills.push([
			...[name, text, status, said, content],
			[promptTokens, completionTokens, totalTokens],
			[inputCost, outputCost, requestCost, cost, estimatedCost],
		]);
	}
}
writeFileSync(
	`${process.env.TESTDATA}/audio-transcriptions.json`,
	`${JSON.stringify({ forms, bills })}\n`,
);
// The Redis client of the gateway would go on looking for its server.
process.exit(0);
