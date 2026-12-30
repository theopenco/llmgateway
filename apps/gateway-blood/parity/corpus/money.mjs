// money/*: every endpoint that costs something, paid by wallets, plans and organizations at a cap, and what is charged when
// a provider counts strangely.
import { reply, stream } from "../lib/answers.mjs";
import { casesWith } from "../lib/cases.mjs";
import { speak } from "../lib/formats.mjs";
import { orgId, token } from "../lib/seed.mjs";
import { forget, jobsOf } from "./videos-create.mjs";

const { call } = casesWith({ env: "all", coldOnly: true, leavesHeld: true });

const BOUNDARY = "----parity-money-0123456789abcdef";
const form = (fields) =>
	Buffer.from(
		`${Object.entries(fields)
			.map(([name, value]) =>
				name === "file"
					? `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\n${value}\r\n`
					: `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
			)
			.join("")}--${BOUNDARY}--\r\n`,
	);
const HELLO = [{ role: "user", content: "Say hello." }];
const EVENTS = "application/json, text/event-stream";
const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** What each endpoint is asked, and what its provider answers when it counts `usage`, which is written into JSON as it is. */
const ENDPOINTS = {
	embeddings: {
		path: "/v1/embeddings",
		body: { model: "text-embedding-3-small", input: "Hello there" },
		answer: (n = "8") =>
			`{"object":"list","data":[{"object":"embedding","index":0,"embedding":[0.25,3]}],"model":"m","usage":{"prompt_tokens":${n},"total_tokens":${n}}}`,
	},
	moderations: {
		path: "/v1/moderations",
		body: { input: "Hello there" },
		answer: () =>
			'{"id":"modr-1","model":"m","results":[{"flagged":false,"categories":{"a":false},"category_scores":{"a":0.1}}]}',
	},
	speech: {
		path: "/v1/audio/speech",
		body: {
			model: "google-ai-studio/gemini-3.8-flash-tts",
			input: "Hello there",
		},
		answer: (n = "21") =>
			`{"candidates":[{"content":{"parts":[{"inlineData":{"data":"AQACAA==","mimeType":"audio/L16;rate=24000"}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":${n},"candidatesTokenCount":${n}}}`,
	},
	"speech-characters": {
		path: "/v1/audio/speech",
		body: { model: "voxtral-mini-tts-3-0", input: "Hello \u{1f600} there" },
		answer: () => '{"audio_data":"AQACAA=="}',
	},
	transcriptions: {
		path: "/v1/audio/transcriptions",
		body: form({ model: "groq/whisper-large-v3-turbo", file: "RIFF0" }),
		headers: { "Content-Type": `multipart/form-data; boundary=${BOUNDARY}` },
		answer: (n = "77.5") => `{"text":"Hello","duration":${n}}`,
	},
	"transcriptions-tokens": {
		path: "/v1/audio/transcriptions",
		body: form({
			model: "google-ai-studio/gemini-transcribe-1",
			file: "RIFF0",
		}),
		headers: { "Content-Type": `multipart/form-data; boundary=${BOUNDARY}` },
		answer: (n = "130") =>
			`{"steps":[{"type":"model_output","content":[{"type":"text","text":"Hello"}]}],"usage":{"total_input_tokens":${n},"total_output_tokens":${n},"total_thought_tokens":${n},"input_tokens_by_modality":[{"modality":"AUDIO","tokens":${n}}]}}`,
	},
	rerank: {
		path: "/v1/rerank",
		body: {
			model: "qwen3-reranker-0.6b",
			query: "capital",
			documents: ["Paris", "Rome"],
		},
		answer: (n = "23") => `{"scores":[0.1,0.9],"input_tokens":${n}}`,
	},
	ocr: {
		path: "/v1/ocr",
		body: {
			model: "mistral-ocr-latest",
			document: {
				type: "document_url",
				document_url: "https://example.com/a.pdf",
			},
		},
		answer: (n = "3") =>
			`{"pages":[{"index":0,"markdown":"a","images":[],"dimensions":null}],"model":"m","usage_info":{"pages_processed":${n},"doc_size_bytes":null}}`,
	},
	search: {
		path: "/v1/search",
		body: { query: "news" },
		answer: () =>
			'{"id":"s-1","results":[{"title":"a","url":"https://example.com","snippet":"b","date":null}],"server_time":null}',
	},
	decisions: {
		path: "/v1/decisions",
		body: {
			model: "jev-1.14.0",
			input: "I was charged twice",
			questions: [
				{ type: "predicate", name: "urgent", instructions: "Is it urgent?" },
			],
		},
		answer: (n = "1200") =>
			`{"model":"jev","answers":{"urgent":{"type":"noul","noul":0.97,"confidence":0.94}},"usage":{"input_tokens":${n},"output_tokens":${n}}}`,
	},
	"decisions-cached": {
		path: "/v1/decisions",
		body: {
			model: "gpt-6-luna-decisions",
			input: "I was charged twice",
			questions: [
				{ type: "predicate", name: "urgent", instructions: "Is it urgent?" },
			],
		},
		answer: (n = "1200") =>
			`{"id":"dec_1","model":"m","answers":[{"type":"predicate","name":"urgent","probability":0.97}],"usage":{"input_tokens":${n},"output_tokens":30,"total_tokens":${n},"input_tokens_details":{"cached_tokens":${n},"cache_write_tokens":${n}}}}`,
	},
	systemone: {
		path: "/v1/systemone",
		body: {
			model: "jev-1.14.0",
			state: "Twice!",
			questions: { urgent: { type: "noul", instructions: "Is it urgent?" } },
		},
		answer: (n = "1200") =>
			`{"model":"jev","answers":{"urgent":{"type":"noul","noul":0.97,"confidence":0.94}},"usage":{"input_tokens":${n},"output_tokens":${n}}}`,
	},
	videos: {
		path: "/v1/videos",
		body: { model: "muse-video-2.0", prompt: "A cat", seconds: 4 },
		answer: () => '{"id":"meta-1","status":"queued","created_at":1760000000}',
		logsNothing: true,
	},
	images: {
		path: "/v1/images/generations",
		body: { model: "google-ai-studio/gemini-3-pro-image", prompt: "A cat" },
		answer: (n = "1300") =>
			`{"candidates":[{"index":0,"content":{"role":"model","parts":[{"inlineData":{"mimeType":"image/png","data":"${PNG}"}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":${n},"candidatesTokenCount":${n},"totalTokenCount":${n},"candidatesTokensDetails":[{"modality":"IMAGE","tokenCount":${n}}]}}`,
	},
	messages: {
		path: "/v1/messages",
		body: {
			model: "anthropic/claude-haiku-4-5",
			max_tokens: 900,
			messages: HELLO,
		},
		upstream: speak(),
	},
	responses: {
		path: "/v1/responses",
		body: { model: "openai/gpt-4o-mini", input: "Say hello.", store: false },
		upstream: speak(),
	},
	aisdk: {
		path: "/v4/ai/language-model",
		body: {
			prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
		},
		headers: {
			"ai-language-model-specification-version": "4",
			"ai-language-model-id": "openai/gpt-4o-mini",
			"ai-language-model-streaming": "false",
		},
		upstream: speak(),
	},
	mcp: {
		path: "/mcp",
		body: {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "chat",
				arguments: { model: "openai/gpt-4o-mini", messages: HELLO },
			},
		},
		headers: { Accept: EVENTS },
		upstream: speak(),
	},
};

function ask(name, endpoint, tenant, options = {}) {
	const { path, body, headers, answer, upstream, logsNothing } =
		ENDPOINTS[endpoint];
	call(`money/${endpoint}/${name}`, {
		path,
		body,
		headers: { ...headers, Authorization: `Bearer ${token(tenant)}` },
		tenant,
		upstream: upstream ?? reply(answer()),
		// A video is a job, which the worker bills.
		...(logsNothing && {
			logsNothing,
			inspect: jobsOf(orgId(tenant)),
			after: async (_redis, database) => await forget(database, orgId(tenant)),
		}),
		...options,
	});
}

// Who pays --------------------------------------------------------------------------------------

const TENANTS = [
	"guest_paying",
	"guest_of_nobody_rich",
	"guest_old",
	"guest_retained",
	"guest_hybrid",
	"guest_enterprise",
	"guest_devpass",
	"guest_chat",
	"guest_poor",
	"guest_empty",
	"guest_indebted",
	"guest_test",
	"guest_spent",
	"guest_spent_period",
	"guest_scoped",
	"guest_project_spent",
	"wallet_key",
	"dev_spent_waiting",
	"dev_spent_overflows",
	"dev_spent_empty",
	"dev_legacy",
	"dev_hybrid_spent",
	"dev_ended",
	"chat_spent",
	"chat_spent_paying",
	"chat_hybrid_spent",
	"memberspent",
	"lowcredits",
	"nocredits",
];
for (const endpoint of Object.keys(ENDPOINTS)) {
	for (const tenant of TENANTS) {
		ask(tenant, endpoint, tenant);
	}
}

// The caps on what an organization spends -------------------------------------------------------

const day = () => new Date().toISOString().slice(0, 10);
const spent = (owner, daily, monthly) => async (redis) => {
	await redis.set(
		`spend_cap:daily:${orgId(owner)}:${day()}`,
		daily,
		"EX",
		172_800,
	);
	await redis.set(
		`spend_cap:monthly:${orgId(owner)}:${day().slice(0, 7)}`,
		monthly,
		"EX",
		3_024_000,
	);
};
for (const endpoint of Object.keys(ENDPOINTS)) {
	for (const [name, tenant, daily, monthly] of [
		["cap-of-the-day", "t01", "100000", "100000"],
		["cap-of-the-month", "t05", "0", "100000"],
		["cap-almost", "t09", "24.999999", "24.999999"],
		["cap-of-an-enterprise", "enterprise", "100000", "100000"],
		["cap-of-a-guest", "guest_paying", "100000", "100000"],
		["cap-of-a-poor-guest", "guest_poor", "100000", "100000"],
		["cap-of-an-empty-guest", "guest_empty", "100000", "100000"],
		["cap-of-a-plan", "chat_plus", "100000", "100000"],
		["cap-with-an-own-key", "hybridbyok", "100000", "100000"],
	]) {
		ask(name, endpoint, tenant, { before: spent(tenant, daily, monthly) });
	}
}

// What a provider counts ------------------------------------------------------------------------

const COUNTS = {
	zero: "0",
	more: "5000",
	negative: "-7",
	fraction: "1.5",
	text: '"12"',
	nothing: "null",
	list: "[3]",
	huge: "1e21",
	tiny: "1e-9",
	large: "9007199254740993",
};
for (const endpoint of [
	"embeddings",
	"speech",
	"transcriptions",
	"transcriptions-tokens",
	"rerank",
	"ocr",
	"decisions",
	"decisions-cached",
	"systemone",
]) {
	for (const [name, count] of Object.entries(COUNTS)) {
		ask(`counts-${name}`, endpoint, "enterprise", {
			upstream: reply(ENDPOINTS[endpoint].answer(count)),
		});
	}
}

/** What chats are counted by, in the words of each API: `all` counts everything, `parts` only what is in something else. */
const CHATS = {
	openai: {
		model: "openai/gpt-4o-mini",
		all: (n) =>
			`{"prompt_tokens":${n},"completion_tokens":${n},"total_tokens":${n}}`,
		parts: (n) =>
			`{"prompt_tokens":900,"completion_tokens":40,"total_tokens":940,"prompt_tokens_details":{"cached_tokens":${n}},"completion_tokens_details":{"reasoning_tokens":${n}}}`,
		whole: (usage) =>
			`{"id":"c1","object":"chat.completion","created":1,"model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"Hello."},"finish_reason":"stop"}],"usage":${usage}}`,
		events: (usage) => [
			'{"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"Hello."},"finish_reason":null}]}',
			'{"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
			`{"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[],"usage":${usage}}`,
			"[DONE]",
		],
	},
	anthropic: {
		model: "anthropic/claude-haiku-4-5",
		all: (n) => `{"input_tokens":${n},"output_tokens":${n}}`,
		parts: (n) =>
			`{"input_tokens":900,"output_tokens":40,"cache_read_input_tokens":${n},"cache_creation_input_tokens":${n},"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":${n}}}`,
		whole: (usage) =>
			`{"id":"msg_1","type":"message","role":"assistant","model":"m","content":[{"type":"text","text":"Hello."}],"stop_reason":"end_turn","stop_sequence":null,"usage":${usage}}`,
		events: (usage) => [
			`{"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"m","content":[],"stop_reason":null,"stop_sequence":null,"usage":${usage}}}`,
			'{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
			'{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello."}}',
			'{"type":"content_block_stop","index":0}',
			`{"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":${usage}}`,
			'{"type":"message_stop"}',
		],
	},
	google: {
		model: "google-ai-studio/gemini-3.8-flash",
		all: (n) =>
			`{"promptTokenCount":${n},"candidatesTokenCount":${n},"totalTokenCount":${n}}`,
		parts: (n) =>
			`{"promptTokenCount":900,"candidatesTokenCount":40,"totalTokenCount":940,"cachedContentTokenCount":${n},"thoughtsTokenCount":${n}}`,
		whole: (usage) =>
			`{"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"Hello."}]},"finishReason":"STOP"}],"usageMetadata":${usage}}`,
		events: (usage) => [
			`{"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"Hello."}]},"finishReason":"STOP"}],"usageMetadata":${usage}}`,
		],
	},
};
for (const [api, { model, all, parts, whole, events }] of Object.entries(
	CHATS,
)) {
	// Chats are billed with whole numbers whatever else a provider says: see "What differs" in the README.
	for (const [name, count] of ["zero", "more", "nothing"].map((name) => [
		name,
		COUNTS[name],
	])) {
		for (const [what, usage] of Object.entries({
			all: all(count),
			parts: parts(count),
		})) {
			for (const isStream of [false, true]) {
				const typed = (event) => /^\{"type":"(\w+)"/.exec(event)?.[1];
				const text = events(usage)
					.map(
						(event) =>
							`${typed(event) ? `event: ${typed(event)}\n` : ""}data: ${event}\n\n`,
					)
					.join("");
				call(`money/chats/${api}-${what}-${name}${isStream ? "-stream" : ""}`, {
					...{ path: "/v1/chat/completions", tenant: "enterprise" },
					body: { model, messages: HELLO, max_tokens: 900, stream: isStream },
					upstream: isStream ? stream(text) : reply(whole(usage)),
				});
			}
		}
	}
}
