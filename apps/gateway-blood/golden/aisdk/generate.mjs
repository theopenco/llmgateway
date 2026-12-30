// What the compiled TypeScript makes of AI SDK calls: the chat request, the warnings, the answer and the parts of a stream, for every
// version of the specification. Also writes src/aisdk_schema.blood.
import { registerHooks } from "node:module";
import { writeFileSync } from "node:fs";

import { exportSchemas } from "../zod/export.mjs";

const { WT, TESTDATA } = process.env;
// Ids are drawn at random; here they count.
let drawn = 0;
globalThis.goldenId = (length) =>
	`${++drawn}`.padStart(4, "0").padEnd(length ?? 20, "x");
registerHooks({
	resolve(specifier, context, next) {
		return specifier === "@llmgateway/db" &&
			context.parentURL?.includes("/dist/aisdk/tools/")
			? {
					url: "data:text/javascript,export const shortid = globalThis.goldenId;",
					shortCircuit: true,
				}
			: next(specifier, context);
	},
});
const load = async (path) =>
	await import(`${WT}/apps/gateway/dist/aisdk/${path}.js`);
const { languageModelCallOptionsSchema } = await load("schemas");
const { parseSpecVersion } = await load("spec");
const { buildGatewayErrorBody, extractInnerErrorMessage, asStatusCode } =
	await load("errors");
const { buildChatRequest } = await load("tools/build-chat-request");
const { convertChatToGenerateResult } = await load(
	"tools/convert-chat-to-generate",
);
const { createStreamingPartsState, finalizeStream, processChatChunk } =
	await load("tools/convert-streaming-to-parts");

writeFileSync(
	new URL("../../src/aisdk_schema.blood", import.meta.url),
	exportSchemas({
		namespace: "gateway.aisdk_schema",
		by: "golden/aisdk/generate.mjs",
		schemas: { CALL: languageModelCallOptionsSchema },
	}),
);

const user = (content) => ({ role: "user", content });
const call = (more) => ({
	prompt: [user([{ type: "text", text: "hi" }])],
	...more,
});
const file = (more) => call({ prompt: [user([{ type: "file", ...more }])] });
const PNG = "iVBORw0KGgoAAAA";
const search = (id, args, more) => ({
	type: "provider",
	id,
	name: "find",
	args,
	...more,
});
const BODIES = [
	call(),
	call({
		maxOutputTokens: 5,
		temperature: 0,
		topP: 0.5,
		topK: 3,
		frequencyPenalty: 1,
		presencePenalty: -1,
		seed: 0,
		stopSequences: ["x"],
		more: 1,
	}),
	...["none", "xhigh", "max", "provider-default", "odd", ""].map((reasoning) =>
		call({ reasoning }),
	),
	...[
		{ type: "text" },
		{ type: "json" },
		{ type: "json", schema: { type: "object", 2: 1, 1: 2 } },
		{ type: "json", schema: {}, name: "n", description: "d" },
		{ type: "json", schema: {}, name: "", description: "" },
	].map((responseFormat) => call({ responseFormat })),
	call({
		prompt: [
			{ role: "system", content: "be kind" },
			{
				role: "system",
				content: [
					{ type: "text", text: "a" },
					{ type: "text" },
					{ type: "x", text: "b" },
				],
			},
			user("plain"),
			user([]),
			user([
				{ type: "text" },
				{ type: "text", text: "a" },
				{ type: "text", text: "b" },
			]),
			user([
				{ type: "video", text: "a" },
				{ type: "video" },
				{ type: "text", text: "b" },
			]),
			user([
				{ type: "text", text: "see" },
				{
					type: "file",
					mediaType: "image/png",
					data: "https://a.example/x.png",
				},
			]),
			{ role: "assistant", content: "ignored" },
			{ role: "assistant", content: [] },
			{
				role: "assistant",
				content: [
					{ type: "reasoning", text: "hm" },
					{ type: "reasoning" },
					{ type: "text", text: "a" },
					{ type: "text", text: "b" },
					{
						type: "tool-call",
						toolCallId: "c1",
						toolName: "f",
						input: { z: 1, a: [1.0, null] },
					},
					{
						type: "tool-call",
						toolCallId: "c2",
						toolName: "f",
						input: '{"raw": 1}',
					},
					{
						type: "tool-call",
						toolCallId: "c4",
						toolName: "f",
						input: { "\ud83d": ["\u{10d800}", "\ude00\u{10dfff}"] },
					},
					{ type: "tool-call" },
					{ type: "tool-call", input: null },
					{ type: "tool-call", input: 5, providerExecuted: false },
					{
						type: "tool-call",
						toolCallId: "c3",
						toolName: "s",
						input: {},
						providerExecuted: true,
					},
					{ type: "tool-result", toolCallId: "c3" },
					{ type: "file" },
					{ type: "reasoning-file" },
					{ type: "custom" },
					{ type: "odd" },
					{ type: "odd" },
				],
			},
			{
				role: "tool",
				content: [
					undefined,
					null,
					"text",
					5,
					true,
					[1, 2],
					{},
					{ type: "text", value: "v" },
					{ type: "text", value: { a: 1 } },
					{ type: "error-text" },
					{ type: "error-text", value: null },
					{ type: "json", value: { b: 1, a: 2 } },
					{ type: "json" },
					{ type: "error-json", value: null },
					// Half characters, and those that stand in for halves in Blood.
					{ type: "text", value: "\ud83d\u{10d800}" },
					{ type: "error-text", value: ["\ud83d\u{10d800}"] },
					{ type: "json", value: { "\ud83d": "\u{10d800}" } },
					{ type: "execution-denied", reason: "\ude00\u{10dfff}" },
					{ type: "other", value: "\ud83d\u{10d800}" },
					{ type: "execution-denied" },
					{ type: "execution-denied", reason: "no" },
					{ type: "execution-denied", reason: "" },
					{
						type: "content",
						value: [
							{ type: "text", text: "a" },
							{ type: "text" },
							{ type: "media", data: "x" },
							{},
							5,
						],
					},
					{ type: "content", value: "x" },
					{ type: "content" },
					{ type: "other", value: 1 },
				].map((output, at) => ({
					type: "tool-result",
					toolCallId: at % 2 ? `c${at}` : undefined,
					output,
				})),
			},
			{
				role: "tool",
				content: [
					{ type: "tool-approval-response", approvalId: "x", approved: true },
				],
			},
			{ role: "tool", content: "text" },
		],
	}),
	...[
		{ data: PNG },
		{ data: PNG, mediaType: "image" },
		{ data: PNG, mediaType: "image/*" },
		{ data: "AAAA", mediaType: "image" },
		{ data: "AAAA", mediaType: "IMAGE" },
		{ data: "AAAA", mediaType: "image/x-odd" },
		{ data: "/9j/AAA", mediaType: "image/*" },
		{ data: "R0lGODdhAA", mediaType: "image" },
		{ data: "R0lGODlhAA", mediaType: "image" },
		{ data: "UklGRAA", mediaType: "image" },
		{ data: "PHN2ZwAA", mediaType: "image" },
		{ data: "HTTPS://a.example/x", mediaType: "image/png" },
		{ data: "http:x", mediaType: "application/pdf", filename: "a.pdf" },
		{ data: "data:image/png;base64,AAAA", mediaType: "image/png" },
		{ data: "AAAA", mediaType: "application/pdf", filename: "" },
		{ data: "AAAA" },
		{
			data: { type: "url", url: "https://a.example/x" },
			mediaType: "image/png",
		},
		{ data: { type: "url" }, mediaType: "image/png" },
		{ data: { type: "text", text: "inline" }, mediaType: "text/plain" },
		{ data: { type: "text", text: "" } },
		{ data: { type: "data", data: "AAAA" }, mediaType: "audio/wav" },
		{
			data: { type: "data", data: "data:audio/mp3;base64,BBBB" },
			mediaType: "audio/MP3",
		},
		{
			data: { type: "data", data: "https://a.example/x.mp3" },
			mediaType: "audio/mp3",
		},
		{ data: { type: "data", data: 5 }, mediaType: "audio/mp3" },
		{ data: { type: "reference", reference: { a: 1 } } },
		{ data: "AAAA", mediaType: "audio/odd" },
		{ data: "AAAA", mediaType: "audio" },
		{ data: "", mediaType: "audio/wav" },
		{ data: "", mediaType: "image/png" },
		{ mediaType: "image/png" },
	].map(file),
	call({
		tools: [
			{
				type: "function",
				name: "f",
				description: "d",
				inputSchema: { type: "object", properties: {} },
			},
			{ type: "function", description: "" },
			{ type: "function", name: "g", inputSchema: {}, strict: true },
			search("openai.web_search", {
				filters: { allowedDomains: ["a"], blockedDomains: ["b", 5] },
				userLocation: {
					type: "approximate",
					city: "c",
					region: "",
					country: "DE",
					timezone: "T",
				},
				searchContextSize: "low",
				maxUses: 2,
			}),
			search("openai.computer", { x: 1 }, { more: { b: 1, a: 2 }, 3: 1 }),
			{ type: "provider-defined", id: "google.google_search" },
			{ type: "provider" },
			{ type: "provider", name: "only-name" },
			{ type: "odd", id: "", name: "x" },
		],
		toolChoice: { type: "auto" },
	}),
	...["auto", "none", "required", "tool"].flatMap((type) => [
		call({ toolChoice: { type } }),
		call({
			toolChoice: { type, toolName: "f" },
			tools: [
				{ type: "function", name: "f" },
				search("anthropic.web_search_20250305"),
			],
		}),
		call({
			toolChoice: { type },
			tools: [
				search(
					"llmgateway.web_search",
					{
						filters: { allowedDomains: "a" },
						searchContextSize: "huge",
						maxUses: "2",
					},
					{ name: "" },
				),
			],
		}),
	]),
	call({ tools: [] }),
	...[
		{
			llmgateway: {
				reasoning_effort: "high",
				temperature: 1,
				model: "other",
				messages: [],
				stream: true,
				tools: [],
				web_search: true,
				tool_choice: "auto",
				web_search_options: {},
				5: 1,
				plugins: null,
			},
		},
		{ llmgateway: {}, gateway: { user: "someone" } },
		{ llmgateway: { safety_identifier: "own" }, gateway: { user: "someone" } },
		{ llmgateway: { safety_identifier: null }, gateway: { user: "someone" } },
		{ gateway: { user: "" } },
		{ gateway: { user: "u".repeat(129) } },
		{ gateway: { user: "😀".repeat(128) } },
		{ gateway: { user: 5 } },
		{ gateway: { user: "a b\u0007" } },
		{ gateway: { user: " padded " } },
		{ openai: { store: false } },
	].flatMap((providerOptions) => [
		call({ providerOptions, temperature: 0.5 }),
		call({ providerOptions, temperature: 0.5, toolChoice: { type: "none" } }),
	]),
	// Broken ones.
	5,
	[],
	{},
	{ prompt: "x" },
	{
		prompt: [
			{ role: "odd", content: 5 },
			{ content: [{}] },
			user([{ type: "file", data: 5, mediaType: 1 }]),
		],
	},
	call({
		maxOutputTokens: "5",
		stopSequences: [1],
		responseFormat: { type: "xml" },
		tools: [{}, { type: "function", inputSchema: [] }],
		toolChoice: { type: "x" },
	}),
	call({
		providerOptions: { a: 1, b: { c: 1 } },
		headers: { a: "b", c: 5 },
		includeRawChunks: "yes",
		reasoning: null,
	}),
];
const requests = BODIES.flatMap((body, at) =>
	[2, 4].map((specVersion) => {
		const text = JSON.stringify(body);
		const parsed = languageModelCallOptionsSchema.safeParse(JSON.parse(text));
		if (!parsed.success) {
			return {
				body: text,
				refused: `Invalid call options: ${parsed.error.issues
					.map((issue) => `${issue.path.join(".")}: ${issue.message}`)
					.join("; ")}`,
			};
		}
		const built = buildChatRequest({
			options: parsed.data,
			modelId: 'openai/m"x',
			stream: at % 2 === 0,
			specVersion,
		});
		return {
			body: text,
			version: specVersion,
			stream: at % 2 === 0,
			request: JSON.stringify(built.body),
			warnings: JSON.stringify(built.warnings),
			search: built.webSearchToolName ?? null,
		};
	}),
);

const cite = (url, title) => ({
	type: "url_citation",
	url_citation: { url, title, start_index: 1 },
});
const USAGES = [
	undefined,
	{ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.00012 },
	{
		prompt_tokens: 10,
		completion_tokens: 5,
		total_tokens: 15,
		prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 3 },
		completion_tokens_details: { reasoning_tokens: 2 },
		cost: 0,
	},
	{
		prompt_tokens: 1,
		completion_tokens: 1,
		prompt_tokens_details: { cached_tokens: 9, cache_creation_tokens: 3 },
		completion_tokens_details: { reasoning_tokens: 7 },
	},
	{ total_tokens: 3 },
];
const metadata = {
	used_model: "openai/m",
	used_provider: "openai",
	request_id: "r1",
	more: 1,
};
const COMPLETIONS = [
	...USAGES.flatMap((usage) =>
		[
			"stop",
			"length",
			"tool_calls",
			"function_call",
			"content_filter",
			"error",
			"odd",
			null,
			undefined,
		].map((finish_reason) => ({
			id: "chatcmpl-1",
			choices: [{ message: { content: "hi" }, finish_reason }],
			usage,
			...(finish_reason === "stop" ? { metadata, cached: false } : {}),
		})),
	),
	{},
	{ choices: [] },
	{ choices: [{}] },
	{ choices: [{ message: { content: "", reasoning: "" } }], cached: true },
	{
		choices: [
			{ message: { content: null, reasoning: null, reasoning_content: "why" } },
		],
		metadata: { used_model: "m" },
	},
	{
		choices: [
			{
				message: {
					content: 'a "b"\n',
					reasoning: "r",
					reasoning_content: "x",
					annotations: [
						cite("https://a", "A"),
						cite("https://a", "again"),
						cite("https://b", ""),
						cite("", "none"),
						{ type: "file" },
					],
					tool_calls: [
						{
							id: "c1",
							type: "function",
							function: { name: "f", arguments: '{"a":1}' },
						},
						{
							id: "c2",
							type: "function",
							function: { name: "g", arguments: "" },
						},
					],
				},
				finish_reason: "tool_calls",
			},
		],
		metadata,
	},
];
const answers = COMPLETIONS.flatMap((response) =>
	[2, 3].flatMap((specVersion) =>
		[undefined, "find"].map((webSearchToolName) => {
			drawn = 0;
			const warnings = webSearchToolName
				? [{ type: "other", message: "w" }]
				: [];
			const text = JSON.stringify(response);
			return [
				text,
				specVersion,
				webSearchToolName ?? null,
				JSON.stringify(
					convertChatToGenerateResult({
						response: JSON.parse(text),
						specVersion,
						warnings,
						webSearchToolName,
					}),
				),
			];
		}),
	),
);

const delta = (value, more) => ({
	id: "chatcmpl-1",
	model: "openai/m",
	created: 1700000000,
	choices: [{ index: 0, delta: value, finish_reason: null }],
	...more,
});
const tool = (value) => delta({ tool_calls: [value] });
const STREAMS = [
	[],
	[
		delta({ role: "assistant", content: "" }),
		delta({ content: "a" }),
		delta({ content: "b" }),
		{ choices: [{ delta: {}, finish_reason: "stop" }] },
		{ choices: [], usage: USAGES[1] },
	],
	[
		delta({ reasoning: "hm" }),
		delta({ reasoning_content: "m" }),
		delta({ reasoning: "", reasoning_content: "lost" }),
		delta({ content: "a", reasoning: "late" }),
		delta({ reasoning: "more" }),
		delta({ content: "b" }),
	],
	[
		{ id: "", model: "", created: 0, choices: [{ delta: { content: "x" } }] },
		{ model: "m", choices: null },
		delta({ content: null }, { cached: true, metadata, usage: USAGES[2] }),
		{
			metadata: { used_model: "other" },
			cached: false,
			usage: USAGES[3],
			choices: [{ delta: null, finish_reason: "length" }],
		},
		{ metadata: {}, usage: null },
	],
	[
		{ id: "a", choices: [{}] },
		{ choices: [{ delta: {}, finish_reason: "" }] },
		{ created: 5 },
	],
	[{ id: "a", created: 1.5 }, { usage: {} }, { usage: { cost: null } }],
	[
		delta({
			annotations: [cite("https://a", "A"), cite("https://a", "again")],
		}),
		delta({ annotations: [] }),
		delta({ annotations: [cite("https://a", "A")] }),
		delta({ annotations: [cite("https://b")], content: "text" }),
	],
	[
		delta({ reasoning: "r" }),
		tool({
			index: 0,
			id: "c1",
			type: "function",
			function: { name: "f", arguments: "" },
		}),
		tool({ index: 0, function: { arguments: '{"a"' } }),
		tool({ index: 0, function: { arguments: ":1}" } }),
		tool({ index: 1, id: "c2" }),
		tool({ index: 1, function: { arguments: "{" } }),
		tool({ index: 1, function: { name: "g", arguments: "}" } }),
		tool({ index: 1, id: "c2b", function: { arguments: "!" } }),
		{ choices: [{ delta: {}, finish_reason: "tool_calls" }] },
	],
	[
		tool({ index: 0, id: "c1", function: { name: "f", arguments: "{}" } }),
		tool({ index: 0, id: "c2", function: { name: "f", arguments: "{}" } }),
		tool({ index: 0, id: "c2", function: { name: "f2", arguments: "1" } }),
		tool({ index: 0, id: "", function: { name: "" } }),
	],
	[
		delta({
			tool_calls: [
				{ function: { name: "a" } },
				{ function: { name: "b", arguments: "x" } },
				{ index: 0, id: "late", function: { arguments: "y" } },
			],
		}),
		tool({ index: 7, function: { arguments: "lost" } }),
		tool({ index: 0, id: "later", function: { name: "c" } }),
		delta({ content: "after", tool_calls: [] }),
	],
	[
		delta({ content: "a" }),
		tool({ index: 0, id: "c", function: { name: "f" } }),
		delta({ content: "b" }),
	],
];
const streams = STREAMS.flatMap((chunks) =>
	[2, 4].flatMap((specVersion) =>
		[undefined, "find"].map((webSearchToolName) => {
			drawn = 0;
			const state = createStreamingPartsState({
				specVersion,
				webSearchToolName,
				includeRawChunks: specVersion === 2 && Boolean(webSearchToolName),
			});
			const parts = chunks.map((chunk) =>
				processChatChunk(state, JSON.parse(JSON.stringify(chunk))).map((part) =>
					JSON.stringify(part),
				),
			);
			const finish = [...finalizeStream(state), ...finalizeStream(state)].map(
				(part) => JSON.stringify(part),
			);
			return {
				chunks: chunks.map((chunk) => JSON.stringify(chunk)),
				version: specVersion,
				search: webSearchToolName ?? null,
				raw: specVersion === 2 && Boolean(webSearchToolName),
				parts,
				finish,
			};
		}),
	),
);

const errors = [
	400, 401, 402, 403, 404, 409, 410, 415, 424, 429, 499, 500, 502, 529, 599,
	600, 302,
].flatMap((status) =>
	[
		'{"error":{"message":"a \\"b\\""}}',
		'{"message":"m"}',
		'{"error":{"message":5},"message":"n"}',
		'{"error":null,"message":"p"}',
		"null",
		"<html>",
		"",
		"[]",
		'{"error":"text"}',
	].map((text) => [
		status,
		text,
		asStatusCode(status),
		JSON.stringify(
			buildGatewayErrorBody({
				status,
				message: extractInnerErrorMessage(text, "Bad Gateway"),
				modelId: 'm/"x',
			}),
		),
	]),
);
const versions = [
	"2",
	"3",
	"4",
	" 3 ",
	"2.9",
	"3x",
	"5",
	"1",
	"",
	"x",
	"+2",
	"-2",
	"0x3",
	"02",
	"\u00a03",
].map((text) => [text, parseSpecVersion(text)]);
writeFileSync(
	`${TESTDATA}/aisdk.json`,
	`${JSON.stringify({ requests, answers, streams, errors, versions })}\n`,
);
console.log(
	"requests",
	requests.length,
	"answers",
	answers.length,
	"streams",
	streams.length,
	"errors",
	errors.length,
);
