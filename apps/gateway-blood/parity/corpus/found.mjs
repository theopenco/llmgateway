// What fuzz.mjs found, each made as small as it goes.
import { reply, stream } from "../lib/answers.mjs";
import {
	casesWith,
	CHAT,
	headersFor,
	HELLO,
	nextTenant,
} from "../lib/cases.mjs";
import { speak } from "../lib/formats.mjs";

const openai = casesWith({
	env: "openai",
	model: "openai/gpt-4o-mini",
	coldOnly: true,
});
const all = casesWith({ env: "all", model: "auto", coldOnly: true });
const free = casesWith({ env: "free", model: "auto", coldOnly: true });

/** An unstable model of `auto` is not ranked, and its row shows no traffic. */
free.chat(
	"found/auto-unstable",
	{ free_models_only: true, reasoning_effort: "medium" },
	{ tenant: "free_byok" },
);

// Headers that come twice ---------------------------------------------------------------------------

const claude = JSON.stringify({
	model: "openai/gpt-4o-mini",
	max_tokens: 100,
	messages: [HELLO],
});
for (const [name, more] of [
	["key", ["Authorization", "other"]],
	["agent", ["User-Agent", "claude-cli/2.0.1 (external, cli)"]],
	["source", ["x-source", "other.example"]],
	["debug", ["x-debug", "true"]],
]) {
	const tenant = nextTenant();
	openai.call(`found/messages-doubled-${name}`, {
		path: "/v1/messages",
		tenant,
		body: claude,
		headers: [
			...headersFor(tenant, claude, {
				"x-source": "app.example",
				"x-debug": "true",
			}),
			more,
		],
	});
}

// Rows of requests that are refused -----------------------------------------------------------------

all.chat("found/refused-after-auto", {
	messages: [
		{
			role: "assistant",
			content: null,
			tool_calls: [
				{
					id: "a",
					type: "function",
					function: { name: "get_weather", arguments: "{not json" },
				},
			],
		},
		HELLO,
	],
});
all.call("found/refused-tier-of-picture", {
	path: "/v1/images/edits",
	body: {
		prompt: "Make it red",
		model: "meta/muse-image-1.0",
		images: [
			{
				image_url:
					"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
			},
		],
		service_tier: "flex",
		complexity: "low",
	},
});
openai.call("found/refused-doubled-keys", {
	path: CHAT,
	body: '{"model":"openai/gpt-4o-mini","messages":[{"role":"user","content":[{"type":"text","text":"one"}],"2":1,"1":2,"content":"two","role":"user"}],"stream":0}',
});

// The filter has judged it before the provider's body turns out to be impossible.
all.chat(
	"found/refused-after-filter",
	{
		model: "openai/gpt-5.1",
		messages: [
			HELLO,
			{
				role: "tool",
				tool_call_id: "call_1",
				content: [
					{ type: "text", text: "21" },
					{
						type: "image_url",
						image_url: {
							url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
						},
					},
				],
			},
		],
	},
	{ tenant: "caching", expect: 400 },
);
openai.call("found/refused-behind-a-mark", {
	path: CHAT,
	body: '\u{feff}{"model":"openai/gpt-4o-mini","messages":[{"role":"user","content":"a"}],"stream":0}',
	expect: 400,
});
openai.call("found/refused-deep-behind-a-mark", {
	path: "/v1/audio/speech",
	body: `\u{feff}{"model":"tts-1","input":"a","deep":${"[".repeat(300)}${"]".repeat(300)}}`,
	expect: 400,
});

// Answers -------------------------------------------------------------------------------------------

const uncounted = {
	choices: [
		{
			index: 0,
			message: { role: "assistant", content: "Hello." },
			finish_reason: "stop",
		},
	],
	id: "a",
	object: "chat.completion",
	created: 1,
	model: "m",
};
openai.chat(
	"found/no-messages-no-counts",
	{ messages: [] },
	{ upstream: reply(uncounted) },
);
openai.chat(
	"found/no-messages-no-counts-stream",
	{ messages: [], stream: true },
	{
		upstream: stream(
			'data: {"id":"a","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"Hello."},"finish_reason":null}]}\n\n',
		),
	},
);
all.chat(
	"found/half-a-finish-reason",
	{ model: "anthropic/claude-haiku-4-5" },
	{
		upstream: (call) => {
			const { res } = call;
			speak({})({
				...call,
				res: Object.assign(Object.create(res), {
					writeHead: () => {},
					end: (bytes) => {
						const body = Buffer.from(
							bytes.toString("utf8").replace('"end_turn"', '"\\ud83d"'),
						);
						res.writeHead(200, {
							"content-type": "application/json",
							"content-length": body.length,
						});
						res.end(body);
					},
				}),
			});
		},
	},
);
