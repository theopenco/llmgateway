// holds/*: gateways that refuse a request when others that run may cost what is left, on every endpoint that asks for a chat:
// alone, beside held money, and requests that ask for several chats. `credits-for-one` of process.mjs has two at once.
import { dropBeforeHeaders, reply } from "../lib/answers.mjs";
import { casesWith, CHAT, headersFor } from "../lib/cases.mjs";
import { encodeRequest } from "../lib/client.mjs";
import { searching } from "../lib/engines.mjs";
import { fail, failInside, sayNothing, speak } from "../lib/formats.mjs";
import { FOUR } from "../lib/providers.mjs";
import { orgId } from "../lib/seed.mjs";

const { add } = casesWith({
	env: "enforced",
	coldOnly: true,
	leavesHeld: true,
});

const HELLO = [{ role: "user", content: "Say hello." }];
const MODEL = "openai/gpt-4o-mini";
const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const drawn = reply({
	candidates: [
		{
			index: 0,
			content: {
				role: "model",
				parts: [{ inlineData: { mimeType: "image/png", data: PNG } }],
			},
			finishReason: "STOP",
		},
	],
	usageMetadata: {
		promptTokenCount: 9,
		candidatesTokenCount: 1300,
		totalTokenCount: 1309,
		candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1290 }],
	},
});
const LOOK = speak({
	text: ["Let me look. "],
	tools: [{ id: "s1", name: "web_search", input: { query: "weather" } }],
});
const tool = (id) => ({
	jsonrpc: "2.0",
	id,
	method: "tools/call",
	params: { name: "chat", arguments: { model: MODEL, messages: HELLO } },
});
const mcp = { Accept: "application/json, text/event-stream" };

const REQUESTS = {
	chat: { path: CHAT, body: { model: MODEL, messages: HELLO } },
	stream: { path: CHAT, body: { model: MODEL, messages: HELLO, stream: true } },
	choices: {
		path: CHAT,
		body: { model: MODEL, messages: HELLO, n: 2, max_tokens: 900 },
	},
	fallback: {
		path: CHAT,
		body: { model: FOUR.id, messages: HELLO },
		upstream: [fail(500), speak()],
		poisons: true,
	},
	"search-loop": {
		path: CHAT,
		body: {
			model: "groq/gpt-oss-120b",
			messages: HELLO,
			tools: [{ type: "web_search" }],
		},
		upstream: searching([LOOK, speak()]),
	},
	messages: {
		path: "/v1/messages",
		body: {
			model: "anthropic/claude-haiku-4-5",
			max_tokens: 900,
			messages: HELLO,
		},
	},
	"messages-stream": {
		path: "/v1/messages",
		body: {
			model: "anthropic/claude-haiku-4-5",
			max_tokens: 900,
			messages: HELLO,
			stream: true,
		},
	},
	responses: {
		path: "/v1/responses",
		body: { model: MODEL, input: "Say hello.", store: false },
	},
	"responses-stream": {
		path: "/v1/responses",
		body: { model: MODEL, input: "Say hello.", store: false, stream: true },
	},
	background: {
		path: "/v1/responses",
		body: { model: MODEL, input: "Say hello.", background: true },
		settleMs: 2_000,
	},
	aisdk: {
		path: "/v4/ai/language-model",
		body: {
			prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
		},
		headers: {
			"ai-language-model-specification-version": "4",
			"ai-language-model-id": MODEL,
			"ai-language-model-streaming": "false",
		},
	},
	images: {
		path: "/v1/images/generations",
		body: { model: "google-ai-studio/gemini-3-pro-image", prompt: "A cat" },
		upstream: drawn,
	},
	"images-two": {
		path: "/v1/images/generations",
		body: {
			model: "google-ai-studio/gemini-3-pro-image",
			prompt: "A cat",
			n: 2,
		},
		upstream: drawn,
	},
	mcp: { path: "/mcp", body: tool(1), headers: mcp },
	"mcp-two": {
		path: "/mcp",
		body: [tool(1), tool(2)],
		headers: { Accept: "application/json", "mcp-session-id": "s-holds" },
	},
};

const encode = (tenant, { path, body, headers }) => {
	const text = JSON.stringify(body);
	return encodeRequest({
		method: "POST",
		path,
		body: text,
		headers: headersFor(tenant, text, headers),
	});
};

function alone(name, request, tenant, options = {}) {
	const { upstream = speak(), poisons, settleMs } = request;
	add(`holds/${name}`, {
		tenant,
		methods: ["POST"],
		steps: [{ write: encode(tenant, request) }, { expect: 1 }],
		upstream,
		poisons,
		settleMs,
		...options,
	});
}

const day = () => new Date().toISOString().slice(0, 10);
const spent = (owner, usd) => async (redis) => {
	await redis.set(
		`spend_cap:daily:${orgId(owner)}:${day()}`,
		usd,
		"EX",
		172_800,
	);
	await redis.set(
		`spend_cap:monthly:${orgId(owner)}:${day().slice(0, 7)}`,
		usd,
		"EX",
		3_024_000,
	);
};
const IN_2096 = 4_000_000_000_000;
const held =
	(owner, micros, usd = "0") =>
	async (redis) => {
		await spent(owner, usd)(redis);
		await redis.hset(
			`spend_hold:${orgId(owner)}`,
			"parity-hold",
			`${micros}|${IN_2096}`,
		);
	};

for (const [kind, request] of Object.entries(REQUESTS)) {
	alone(`alone/${kind}`, request, "lowcredits");
	alone(`no-room/${kind}`, request, "lowcredits", {
		before: held("lowcredits", 900_000),
	});
	alone(`no-room-today/${kind}`, request, "t01", {
		before: held("t01", 1_000_000, "24.5"),
	});
	alone(`own-key/${kind}`, request, "hybridbyok", {
		before: held("hybridbyok", 900_000_000),
	});
	alone(`guest-at-a-cap/${kind}`, request, "guest_poor", {
		before: spent("guest_poor", "100000"),
	});
	alone(`guest-with-room/${kind}`, request, "guest_paying", {
		before: spent("guest_paying", "100000"),
	});
}

/** However a request ends, nothing stays held. */
const ENDS = {
	dead: fail(500),
	refused: fail(400),
	"error-inside": failInside(500),
	garbled: reply("<html>Down</html>", {
		headers: { "content-type": "text/html" },
	}),
	"says-nothing": sayNothing(),
	dropped: dropBeforeHeaders(),
	"cut-off": speak({}, { cutAfter: 300, cutAt: 60 }),
	// Late enough that the client is gone, and early enough that nobody has given up on the provider.
	left: speak({}, { delayMs: 1_800 }),
};
for (const [end, answer] of Object.entries(ENDS)) {
	for (const [kind, request] of Object.entries(REQUESTS)) {
		// Nobody waits for the answer of a run in the background.
		if (end === "left" && kind === "background") {
			continue;
		}
		alone(
			`ends/${end}/${kind}`,
			request,
			kind === "background" ? "t03" : "t02",
			{
				upstream: kind === "search-loop" ? searching([LOOK, answer]) : answer,
				...{ poisons: true, leavesHeld: false },
				// A run in the background begins once more when it fails, and two chats of one message follow each other.
				settleMs: { background: 12_000, "mcp-two": 6_000 }[kind] ?? 3_000,
				...(end === "left" && {
					steps: [
						{ write: encode("t02", request) },
						{ hangUpAfter: { ms: 900 } },
					],
				}),
			},
		);
	}
}
