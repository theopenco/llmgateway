// unsafe/*: URLs nobody may go to, at every endpoint that takes one from a caller (`content/`) or from a key of an organization
// (`base/`). Each endpoint has one answer for all of them. Nothing here is called, so what only the answer of a host shows, a
// redirect, is not among them.
import { casesWith, HELLO } from "../lib/cases.mjs";
import { owned, withRows } from "../lib/listings.mjs";
import { ciphertextOf, orgId } from "../lib/seed.mjs";

const TENANT = "apikeysmode";
const { call } = casesWith({ env: "guarded", tenant: TENANT, coldOnly: true });

/** What the text of a URL gives away, and what only its addresses do. macOS and Linux know `broadcasthost` or have no such name. */
export const PLACES = {
	http: "http://files.example.com",
	ftp: "ftp://files.example.com",
	dotted: "https://localhost.",
	address: "https://10.20.30.40",
	mapped: "https://[::ffff:10.20.30.40]",
	unknown: "https://no-such-host.invalid",
	reserved: "https://broadcasthost",
};
/** `fetch` takes no login, so a URL that is requested must not have one. */
export const REQUESTED = {
	...PLACES,
	login: `https://${["someone", "secret"].join(":")}@8.8.8.8`,
};
const PNG =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const BOUNDARY = "----parity-form-0123456789abcdef";
const FORM = { "Content-Type": `multipart/form-data; boundary=${BOUNDARY}` };
/** A text for each field, and for a file its bytes. */
const formOf = (fields) =>
	Buffer.concat([
		...Object.entries(fields).flatMap(([name, value]) => [
			Buffer.from(
				`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"${
					Buffer.isBuffer(value)
						? '; filename="a.wav"\r\nContent-Type: audio/wav'
						: ""
				}\r\n\r\n`,
			),
			Buffer.from(value),
			Buffer.from("\r\n"),
		]),
		Buffer.from(`--${BOUNDARY}--\r\n`),
	]);

const chat = (model, url) => ({
	model,
	messages: [
		{
			role: "user",
			content: [
				{ type: "text", text: "What is it?" },
				{ type: "image_url", image_url: { url } },
			],
		},
	],
});
const video = (fields) => ({
	prompt: "A quiet lake",
	size: "1280x720",
	seconds: 5,
	...fields,
});
const QUESTIONS = [
	{ type: "predicate", name: "lake", instructions: "Is it a lake?" },
];

/** Where callers name URLs: the provider that gets them, the body for one, and what may be wrong with it. */
const CONTENT = {
	transcription: [
		"google-ai-studio",
		"/v1/audio/transcriptions",
		(url) => formOf({ model: "gemini-transcribe-1", url }),
		PLACES,
	],
	"video-image-linked": [
		"atlascloud",
		"/v1/videos",
		(url) =>
			video({ model: "atlascloud/kling-v3-0", image: { image_url: url } }),
		PLACES,
	],
	"video-reference-linked": [
		"atlascloud",
		"/v1/videos",
		(url) =>
			video({
				model: "atlascloud/kling-v3-0-omni",
				reference_videos: [url],
				audio: false,
			}),
		PLACES,
	],
	"video-reference": [
		"google-ai-studio",
		"/v1/videos",
		(url) =>
			video({
				model: "google-ai-studio/gemini-omni-1.1-flash",
				reference_videos: [{ video_url: url }],
			}),
		PLACES,
	],
	"video-source": [
		"google-ai-studio",
		"/v1/videos",
		(url) =>
			video({
				model: "google-ai-studio/gemini-omni-1.1-flash",
				video: url,
				video_task: "edit",
			}),
		PLACES,
	],
	"video-audio": [
		"atlascloud",
		"/v1/videos",
		(url) =>
			video({
				model: "atlascloud/veed-fabric-1-0",
				size: "854x480",
				input_reference: { image_url: PNG },
				reference_audios: [url],
			}),
		PLACES,
	],
	"video-image": [
		"bytedance",
		"/v1/videos",
		(url) =>
			video({
				model: "bytedance/seedance-2-0",
				reference_images: [{ image_url: url }],
			}),
		REQUESTED,
	],
	"chat-google": [
		"google-ai-studio",
		"/v1/chat/completions",
		(url) => chat("google-ai-studio/gemini-3.8-flash", url),
		REQUESTED,
	],
	"chat-anthropic": [
		"anthropic",
		"/v1/chat/completions",
		(url) => chat("anthropic/claude-sonnet-4-6", url),
		REQUESTED,
	],
	"image-edit": [
		"google-ai-studio",
		"/v1/images/edits",
		(url) => ({
			model: "google-ai-studio/gemini-3.1-flash-image",
			prompt: "Add a boat",
			images: [{ image_url: PNG }, { image_url: url }],
		}),
		REQUESTED,
	],
	decision: [
		"google-ai-studio",
		"/v1/decisions",
		(url) => ({
			model: "google-ai-studio/gemini-decision-2",
			input: [
				{ role: "user", content: [{ type: "input_image", image_url: url }] },
			],
			questions: QUESTIONS,
		}),
		REQUESTED,
	],
};
for (const [name, [provider, path, body, places]] of Object.entries(CONTENT)) {
	// Should a URL pass by mistake, nobody is called with it.
	const key = await owned(TENANT, provider, {
		base_url: "https://provider.invalid",
	});
	for (const [place, origin] of Object.entries(places)) {
		const sent = body(`${origin}/file.bin`);
		call(`unsafe/content/${name}/${place}`, {
			path,
			body: sent,
			expect: 400,
			...(Buffer.isBuffer(sent) && { headers: FORM }),
			...withRows([key]),
		});
	}
}

const MINI = "openai/gpt-4o-mini";
/** Every endpoint, with the provider whose key has a base URL of its own. */
const BASE = {
	chat: ["openai", "/v1/chat/completions", { model: MINI, messages: [HELLO] }],
	"chat-stream": [
		"openai",
		"/v1/chat/completions",
		{ model: MINI, messages: [HELLO], stream: true },
	],
	"chat-vertex": [
		"google-vertex",
		"/v1/chat/completions",
		{ model: "google-vertex/gemini-3.5-flash", messages: [HELLO] },
	],
	messages: [
		"openai",
		"/v1/messages",
		{ model: MINI, messages: [HELLO], max_tokens: 10 },
	],
	responses: ["openai", "/v1/responses", { model: MINI, input: "hi" }],
	embeddings: [
		"openai",
		"/v1/embeddings",
		{ model: "openai/text-embedding-3-small", input: "hi" },
	],
	moderations: [
		"openai",
		"/v1/moderations",
		{ model: "openai/openai-moderation", input: "hi" },
	],
	rerank: [
		"cohere",
		"/v1/rerank",
		{
			model: "cohere/rerank-v5.0-fast",
			query: "lake",
			documents: ["a lake", "a boat"],
		},
	],
	ocr: [
		"mistral",
		"/v1/ocr",
		{
			model: "mistral-ocr-latest",
			document: {
				type: "document_url",
				document_url: "data:application/pdf;base64,JVBERi0=",
			},
		},
	],
	search: [
		"perplexity",
		"/v1/search",
		{ model: "perplexity/perplexity-search", query: "lake" },
	],
	decisions: [
		"openai",
		"/v1/decisions",
		{
			model: "openai/gpt-6-luna-decisions",
			input: "A lake",
			questions: QUESTIONS,
		},
	],
	speech: [
		"openai",
		"/v1/audio/speech",
		{ model: "openai/gpt-4o-mini-tts", voice: "alloy", input: "Hi" },
	],
	transcriptions: [
		"xai",
		"/v1/audio/transcriptions",
		formOf({ model: "grok-stt-2-0", file: Buffer.from("RIFFaudio") }),
	],
	"image-generations": [
		"google-ai-studio",
		"/v1/images/generations",
		{
			model: "google-ai-studio/gemini-3.1-flash-image",
			prompt: "a quiet lake",
		},
	],
	videos: [
		"bytedance",
		"/v1/videos",
		video({ model: "bytedance/seedance-2-0" }),
	],
};
for (const [name, [provider, path, body]] of Object.entries(BASE)) {
	for (const [place, base_url] of Object.entries(REQUESTED)) {
		call(`unsafe/base/${name}/${place}`, {
			path,
			body,
			...(Buffer.isBuffer(body) && { headers: FORM }),
			...withRows([await owned(TENANT, provider, { base_url })]),
		});
	}
}
/** One more key of the organization for OpenAI. */
async function another(base_url) {
	const id = "parity-refused-second";
	const [table, row] = await owned(TENANT, "openai", { base_url });
	return [
		table,
		{
			...row,
			id,
			token_hash: `hash-${id}`,
			token_ciphertext: await ciphertextOf(id, `sk-${id}`, orgId(TENANT)),
		},
	];
}
for (const place of ["address", "unknown", "login"]) {
	const base_url = REQUESTED[place];
	// The next key is tried, and the platform's own where the organization takes both.
	call(`unsafe/base/two-keys/${place}`, {
		path: "/v1/chat/completions",
		body: BASE.chat[2],
		...withRows([
			await owned(TENANT, "openai", { base_url }),
			await another(base_url),
		]),
	});
	call(`unsafe/base/platform-next/${place}`, {
		path: "/v1/chat/completions",
		tenant: "hybrid",
		body: BASE.chat[2],
		...withRows([await owned("hybrid", "openai", { base_url })]),
	});
}
