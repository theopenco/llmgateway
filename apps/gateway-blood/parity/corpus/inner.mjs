// inner/*: what a chat does for the gateway's other endpoints and for Claude Code: Anthropic's own blocks from earlier
// turns, markers on results, safeguards, and headers only the gateway may set.
import { reply, stream } from "../lib/answers.mjs";
import { casesWith, HELLO } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { textRoutes } from "../lib/providers.mjs";

const { call, chat, both } = casesWith({ env: "all", coldOnly: true });

/** The first route of a provider with tools, over the API that `matches`. */
function routeOf(provider, matches = () => true) {
	const found = textRoutes.find(
		(route) =>
			route.provider === provider &&
			route.mapping.tools &&
			matches(route.mapping),
	);
	if (!found) {
		throw new Error(`no route of ${provider} fits`);
	}
	return `${provider}/${found.model.id}`;
}

const isClaude = (mapping) => mapping.externalId.startsWith("anthropic.");
const CLAUDES = {
	anthropic: routeOf("anthropic"),
	vertex: routeOf("vertex-anthropic"),
	azure: routeOf("azure-anthropic"),
	converse: routeOf(
		"aws-bedrock",
		(mapping) => isClaude(mapping) && !mapping.apiFormat,
	),
	"bedrock-messages": routeOf(
		"aws-bedrock",
		(mapping) =>
			isClaude(mapping) && mapping.apiFormat === "anthropic-messages",
	),
};
const OTHERS = {
	openai: routeOf("openai"),
	google: routeOf("google-ai-studio"),
	groq: routeOf("groq"),
};
const claudeOf = (route) => route.slice(route.indexOf("/") + 1);

// Safeguards ------------------------------------------------------------------------------------

const BETA = "dangerous-tool-use-2026-09-01";
const review = (betas = [BETA]) => ({
	anthropic_safeguards: {
		safeguards: [{ type: "auto_mode", policy: { b: 1, a: "x" } }],
		betas,
	},
});
for (const [name, model] of Object.entries(CLAUDES)) {
	both(
		`inner/safeguards-${name}`,
		{ model, ...review() },
		{ upstream: speak() },
	);
}
both(
	"inner/safeguards-any-provider",
	{ model: claudeOf(CLAUDES.anthropic), ...review() },
	{ upstream: speak() },
);
both(
	"inner/safeguards-next-provider",
	{ model: claudeOf(CLAUDES.anthropic), ...review() },
	{ upstream: [fail(500, "Broken."), speak()] },
);
both(
	"inner/safeguards-unknown-beta",
	{ model: OTHERS.openai, ...review(["context-1m-2025-08-07"]) },
	{ upstream: speak() },
);
for (const [name, model] of Object.entries(OTHERS)) {
	chat(
		`inner/safeguards-refused-${name}`,
		{ model, ...review() },
		{ expect: 400 },
	);
}
chat(
	"inner/safeguards-refused-model",
	{ model: claudeOf(OTHERS.openai), ...review(), stream: true },
	{ expect: 400 },
);
both(
	"inner/safeguards-auto",
	{ model: "auto", ...review() },
	{ upstream: speak() },
);
chat(
	"inner/safeguards-auto-refused",
	{ model: "auto", ...review(), max_tokens: 9_000_000 },
	{ expect: 400 },
);

const verdicts = [{ type: "auto_mode", verdict: "allow" }];
chat(
	"inner/safeguards-verdict",
	{ model: CLAUDES.anthropic, ...review() },
	{
		upstream: reply({
			id: "msg_1",
			type: "message",
			role: "assistant",
			model: "claude",
			content: [{ type: "text", text: "Hello." }],
			stop_reason: "end_turn",
			usage: { input_tokens: 10, output_tokens: 5 },
			safeguard_results: verdicts,
		}),
	},
);
const event = (data) =>
	`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
chat(
	"inner/safeguards-verdict-stream",
	{ model: CLAUDES.anthropic, ...review(), stream: true },
	{
		upstream: stream(
			[
				{
					type: "message_start",
					message: {
						id: "msg_1",
						usage: { input_tokens: 10, output_tokens: 1 },
					},
				},
				{
					type: "content_block_start",
					index: 0,
					content_block: { type: "text", text: "" },
				},
				{
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: "Hello." },
				},
				{ type: "content_block_stop", index: 0 },
				{
					type: "message_delta",
					delta: { stop_reason: "end_turn", safeguard_results: verdicts },
					usage: { output_tokens: 5 },
				},
				{ type: "message_stop" },
			]
				.map(event)
				.join(""),
		),
	},
);

// Blocks from earlier turns ---------------------------------------------------------------------

const searched = [
	{
		type: "server_tool_use",
		id: "srvtoolu_1",
		name: "web_search",
		input: { query: "hello" },
	},
	{
		type: "web_search_tool_result",
		tool_use_id: "srvtoolu_1",
		content: [
			{
				type: "web_search_result",
				url: "https://a.example/",
				title: "A",
				encrypted_content: "e",
			},
		],
	},
];
const HISTORY = [
	HELLO,
	{
		role: "assistant",
		content: "I looked it up.",
		anthropic_native_blocks: searched,
		tool_calls: [
			{
				id: "call_1",
				type: "function",
				function: { name: "find_tools", arguments: "{}" },
			},
		],
	},
	{
		role: "tool",
		tool_call_id: "call_1",
		content: "found",
		anthropic_native_blocks: [
			{ type: "tool_reference", tool_name: "get_weather" },
		],
		tool_result_cache_control: { type: "ephemeral" },
	},
	{ role: "assistant", content: "", anthropic_native_blocks: searched },
	{ role: "user", content: "Go on." },
];
for (const [name, model] of Object.entries({ ...CLAUDES, ...OTHERS })) {
	chat(
		`inner/blocks-${name}`,
		{ model, messages: HISTORY },
		{ upstream: speak() },
	);
}

// Over /v1/messages -------------------------------------------------------------------------------

/** A request in Anthropic's format, once plain and once streamed. */
function messages(name, body, { headers, ...options } = {}) {
	for (const isStream of [false, true]) {
		call(`inner/messages-${name}${isStream ? "-stream" : ""}`, {
			path: "/v1/messages",
			body: {
				max_tokens: 3000,
				messages: [HELLO],
				...body,
				...(isStream && { stream: true }),
			},
			headers,
			...options,
		});
	}
}
const CACHED = {
	system: [
		{
			type: "text",
			text: "You are concise.",
			cache_control: { type: "ephemeral" },
		},
	],
};
for (const [name, model] of Object.entries({ ...CLAUDES, ...OTHERS })) {
	messages(name, { model, ...CACHED }, { upstream: speak() });
}
messages(
	"safeguards",
	{ model: CLAUDES.anthropic, safeguards: [{ type: "auto_mode" }] },
	{ upstream: speak(), headers: { "anthropic-beta": `${BETA},other` } },
);
messages(
	"safeguards-refused",
	{ model: OTHERS.openai, safeguards: [{ type: "auto_mode" }] },
	{ expect: 400, headers: { "anthropic-beta": BETA } },
);
const thinking = { type: "enabled", budget_tokens: 2000 };
messages("budget-refused", { model: OTHERS.openai, thinking }, { expect: 400 });
const adaptive = textRoutes.find(
	({ provider, mapping }) =>
		provider === "anthropic" && mapping.reasoningMode === "adaptive",
);
messages(
	"budget-adaptive",
	{ model: `anthropic/${adaptive.model.id}`, thinking },
	{ upstream: speak() },
);
for (const status of [400, 403, 429, 500]) {
	messages(
		`error-${status}`,
		{ model: CLAUDES.anthropic },
		{ upstream: fail(status, `The model says ${status}.`) },
	);
}
messages("unknown-model", { model: "no-such-model" }, { expect: 400 });
// The chat made of it is refused for its shape, which only the chat finds out.
messages(
	"wrong-inside",
	{ model: CLAUDES.anthropic, max_tokens: 0.5 },
	{ expect: 400 },
);

// Headers -----------------------------------------------------------------------------------------

chat(
	"inner/claimed-by-a-client",
	{ model: CLAUDES.anthropic },
	{
		upstream: speak(),
		headers: {
			"x-internal-api-origin": "guess:messages",
			"x-internal-client-cache-markers": "true",
			"x-internal-detached": "true",
			"x-internal-json-slot": "1",
			"x-responses-context-key": "resp_1",
			"x-gateway-web-search-loop": "1",
			"x-llmgateway-thinking-type": "enabled",
			"x-debug": "false",
		},
	},
);
