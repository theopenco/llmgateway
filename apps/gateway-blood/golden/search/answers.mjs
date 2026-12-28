/**
 * Records what the compiled TypeScript makes of answers that show a search: whole ones through
 * `parseProviderResponse` and `transformResponseToOpenai`, streams through `transformStreamingToOpenai`. The few lines
 * of `chat.ts` around them, which no function holds, are written out below.
 *   TESTDATA=<folder> CATALOGUE=<catalogue.json> node golden/search/answers.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { transportOf } from "../../scripts/export/search.mjs";

const tool = async (name) =>
	await import(
		new URL(`../../../gateway/dist/chat/tools/${name}.js`, import.meta.url).href
	);
const { parseProviderResponse } = await tool("parse-provider-response");
const { transformResponseToOpenai } = await tool(
	"transform-response-to-openai",
);
const { transformStreamingToOpenai } = await tool(
	"transform-streaming-to-openai",
);
const { createToolCallNumbering, numberToolCalls } =
	await tool("number-tool-calls");
const packages = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);
const { billedServerToolUseCount, isToolSearchBlock } = await packages(
	"actions/dist/index.js",
);
const { logger } = await packages("logger/dist/index.js");
logger.warn = () => {};
logger.error = () => {};

const NOW = 1_700_000_000_123;
Date.now = () => NOW;

const catalogue = JSON.parse(readFileSync(process.env.CATALOGUE, "utf8"));
const web = (url, more = {}) => ({
	type: "web_search_result",
	url,
	title: `T ${url}`,
	encrypted_content: "e",
	...more,
});
const use = (id, name = "web_search", input = { query: "q" }) => ({
	type: "server_tool_use",
	id,
	name,
	input,
});
const result = (id, content, type = "web_search_tool_result") => ({
	type,
	tool_use_id: id,
	content,
});
const usage = { input_tokens: 10, output_tokens: 5 };
const cited = {
	type: "text",
	text: "said",
	citations: [
		{
			type: "web_search_result_location",
			url: "https://a",
			title: "A",
			cited_text: "c",
			encrypted_index: "i",
		},
		{ type: "char_location", start_char_index: 1, end_char_index: 4 },
	],
};

const anthropic = (content, more = {}) => ({
	id: "m",
	type: "message",
	role: "assistant",
	content,
	stop_reason: "end_turn",
	usage,
	...more,
});
const finder = "tool_search_tool_regex";
/** Perplexity's pages: whole, without most fields, and one that is none. */
const PAGES = {
	type: "search_results",
	results: [
		{
			id: 1,
			url: "https://a",
			title: "A",
			snippet: "s",
			date: "2026-06-01",
			last_updated: "2026-06-02",
			source: "web",
		},
		{ url: "https://b", title: "", date: null },
		{ url: 5 },
		null,
	],
};
const searched = (invocation) => ({
	...usage,
	tool_calls_details: { search_web: { invocation } },
});
const WHOLE = {
	agent: [
		{
			id: "r",
			created_at: 5,
			status: "completed",
			usage: searched(2),
			output: [
				PAGES,
				{ type: "message", content: [{ text: "hi" }, { text: " you" }, {}] },
				PAGES,
			],
		},
		{
			status: "incomplete",
			incomplete_details: { reason: "max_output_tokens" },
			usage,
			output: [
				{ type: "message", content: null },
				{ type: "function_call", id: "c", arguments: "{}" },
				{ type: "function_call", call_id: "d", name: "f" },
			],
		},
		{
			id: "r",
			status: "incomplete",
			output: [{ type: "message", content: [{ text: "" }] }, { type: "other" }],
		},
	],
	anthropic: [
		anthropic([
			use("1"),
			result("1", [web("https://a"), web("https://b", { title: null })]),
			cited,
		]),
		anthropic([
			use("1"),
			result("1", {
				type: "web_search_tool_result_error",
				error_code: "max_uses_exceeded",
			}),
			{ type: "text", text: "no" },
		]),
		anthropic([
			use("1"),
			use("2"),
			result("1", [web("https://a")]),
			result("2", []),
			{ type: "text", text: "a" },
			cited,
		]),
		anthropic(
			[
				use("1", finder, {}),
				result(
					"1",
					{
						type: "tool_search_tool_search_result",
						tool_references: [{ type: "tool_reference", tool_name: "f" }],
					},
					"tool_search_tool_result",
				),
				{ type: "tool_use", id: "c", name: "f", input: { a: 1 } },
			],
			{ stop_reason: "tool_use" },
		),
		anthropic([
			use("1", "code_execution"),
			result("1", {}, "code_execution_tool_result"),
			{ type: "text", text: "a" },
		]),
		anthropic([
			use("1", "web_fetch", { url: "u" }),
			result(
				"1",
				{ type: "web_fetch_result", url: "u" },
				"web_fetch_tool_result",
			),
			{ type: "text", text: "a", citations: [] },
		]),
		anthropic([
			result("9", [web("https://z")]),
			{ type: "text", text: "orphan" },
		]),
		anthropic([
			{ type: "thinking", thinking: "t", signature: "s" },
			use("1"),
			result("1", [web("https://a")]),
			{ type: "text", text: "x" },
		]),
	],
	responses: [
		{
			id: "r",
			created_at: 5,
			status: "completed",
			usage,
			output: [
				{
					type: "web_search_call",
					id: "w",
					status: "completed",
					action: {
						type: "search",
						query: "q",
						sources: [
							{ type: "url", url: "https://a" },
							{ type: "url", url: "https://b" },
							{ type: "api", name: "x" },
							{ type: "url", url: "https://b" },
						],
					},
				},
				{
					type: "message",
					content: [
						{
							type: "output_text",
							text: "hi",
							annotations: [
								{
									type: "url_citation",
									url: "https://a",
									title: "A",
									start_index: 0,
									end_index: 2,
								},
								{ type: "file_citation" },
							],
						},
					],
				},
			],
		},
		{
			id: "r",
			created_at: 5,
			status: "completed",
			usage,
			output: [
				{ type: "web_search_call" },
				{ type: "web_search_call", action: { type: "open_page", url: "u" } },
				{ type: "message", content: [{ type: "output_text", text: "hi" }] },
			],
		},
		{
			id: "r",
			created_at: 5,
			status: "completed",
			usage: { ...usage, server_tool_use: { tool_search: 3, tool_fetch: 2 } },
			output: [
				{ type: "web_search_call" },
				{
					type: "message",
					content: [
						{
							type: "output_text",
							text: "hi",
							annotations: [{ type: "url_citation" }],
						},
					],
				},
			],
		},
	],
	google: [
		{
			candidates: [
				{
					content: { parts: [{ text: "hi" }] },
					finishReason: "STOP",
					groundingMetadata: {
						webSearchQueries: ["a", "b"],
						groundingChunks: [
							{ web: { uri: "https://a", title: "A" } },
							{ web: { uri: "https://b" } },
							{ retrievedContext: {} },
							{ web: {} },
						],
					},
				},
			],
			usageMetadata: {
				promptTokenCount: 5,
				candidatesTokenCount: 2,
				toolUsePromptTokenCount: 7,
				totalTokenCount: 14,
			},
		},
		{
			candidates: [
				{
					content: { parts: [{ text: "hi" }] },
					finishReason: "STOP",
					groundingMetadata: {},
				},
			],
			usageMetadata: {
				promptTokenCount: 5,
				candidatesTokenCount: 2,
				totalTokenCount: 7,
			},
		},
		{
			candidates: [
				{
					content: { parts: [{ text: "hi" }] },
					finishReason: "STOP",
					groundingMetadata: {
						groundingChunks: [{ web: { uri: "u", title: "t" } }],
						webSearchQueries: [],
					},
				},
			],
			usageMetadata: {
				promptTokenCount: 5,
				candidatesTokenCount: 2,
				totalTokenCount: 7,
			},
		},
	],
	openai: [
		{
			id: "c",
			object: "chat.completion",
			created: 5,
			model: "m",
			choices: [
				{
					index: 0,
					message: {
						role: "assistant",
						content: "hi",
						annotations: [
							{
								type: "url_citation",
								url_citation: {
									url: "https://a",
									title: "A",
									start_index: 1,
									end_index: 2,
								},
							},
						],
					},
					finish_reason: "stop",
				},
			],
			usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
		},
		{
			id: "c",
			object: "chat.completion",
			created: 5,
			model: "m",
			choices: [
				{
					index: 0,
					message: { role: "assistant", content: "hi" },
					finish_reason: "stop",
				},
			],
			web_search: [
				{ link: "https://a", title: "A", content: "c", media: "m" },
				{ url: "https://b" },
				{},
			],
			usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
		},
		{
			id: "c",
			object: "chat.completion",
			created: 5,
			model: "m",
			choices: [
				{
					index: 0,
					message: {
						role: "assistant",
						content: "hi",
						web_search: [{ link: "https://a" }],
					},
					finish_reason: "stop",
				},
			],
			usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
		},
		{
			id: "c",
			object: "chat.completion",
			created: 5,
			model: "m",
			choices: [
				{
					index: 0,
					message: { role: "assistant", content: "hi" },
					finish_reason: "stop",
				},
			],
			web_search: [],
			usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
		},
		{
			id: "c",
			object: "chat.completion",
			created: 5,
			model: "m",
			choices: [
				{
					index: 0,
					message: { role: "assistant", content: "hi" },
					finish_reason: "stop",
				},
			],
			usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
		},
	],
};

const start = (index, content_block) => ({
	type: "content_block_start",
	index,
	content_block,
});
const piece = (index, delta) => ({ type: "content_block_delta", index, delta });
const stop = (index) => ({ type: "content_block_stop", index });
const opens = {
	type: "message_start",
	message: { id: "m", usage: { input_tokens: 9, output_tokens: 1 } },
};
const ends = [
	{
		type: "message_delta",
		delta: { stop_reason: "end_turn" },
		usage: { output_tokens: 7 },
	},
	{ type: "message_stop" },
];
const json = (index, partial_json) =>
	piece(index, { type: "input_json_delta", partial_json });
const chunk = (delta, more = {}) => ({
	id: "c",
	object: "chat.completion.chunk",
	created: 5,
	model: "m",
	choices: [{ index: 0, delta, logprobs: null, finish_reason: null }],
	...more,
});
const item = (type, more) => ({ type, item_id: "w", output_index: 0, ...more });
const STREAMS = {
	agent: [
		[
			item("response.created", { response: { id: "r", created_at: 5 } }),
			item("response.output_item.added", { item: { type: "search_results" } }),
			item("response.reasoning.search_queries", { queries: ["q"] }),
			item("response.reasoning.search_results", { results: PAGES.results }),
			item("response.output_item.done", { item: PAGES }),
			item("response.web_search_call.completed"),
			item("response.output_text.delta", { delta: "hi" }),
			item("response.output_item.done", { item: { type: "message" } }),
			item("response.completed", {
				response: {
					id: "r",
					created_at: 5,
					status: "completed",
					output: [],
					usage: searched(3),
				},
			}),
		],
	],
	anthropic: [
		[
			opens,
			start(0, use("1", "web_search", {})),
			json(0, ""),
			json(0, '{"query":'),
			json(0, '"q"}'),
			stop(0),
			start(
				1,
				result("1", [web("https://a"), web("https://b", { title: null })]),
			),
			stop(1),
			start(2, { type: "text", text: "" }),
			piece(2, { type: "text_delta", text: "hi" }),
			piece(2, { type: "citations_delta", citation: { url: "https://a" } }),
			stop(2),
			...ends,
		],
		[
			opens,
			start(0, use("1", `${finder}_x`, {})),
			json(0, '{"a":1'),
			start(
				1,
				result(
					"1",
					{ type: "tool_search_tool_search_result", tool_references: [] },
					"tool_search_tool_result",
				),
			),
			stop(0),
			stop(1),
			start(2, { type: "tool_use", id: "c", name: "f", input: {} }),
			json(2, ""),
			stop(2),
			{
				type: "message_delta",
				delta: { stop_reason: "tool_use" },
				usage: { output_tokens: 7 },
			},
			{ type: "message_stop" },
		],
		[
			opens,
			start(0, use("1", finder, { b: 2 })),
			stop(0),
			start(1, use("2", "web_search", {})),
			stop(1),
			start(
				2,
				result("2", {
					type: "web_search_tool_result_error",
					error_code: "unavailable",
				}),
			),
			stop(2),
			start(3, { type: "text", text: "" }),
			piece(3, { type: "text_delta", text: "x" }),
			stop(3),
			...ends,
		],
		[
			opens,
			start(0, use("1", "code_execution", {})),
			json(0, '{"c":1}'),
			stop(0),
			start(1, result("1", {}, "code_execution_tool_result")),
			stop(1),
			start(2, { type: "text", text: "" }),
			piece(2, { type: "text_delta", text: "x" }),
			stop(2),
			...ends,
		],
	],
	responses: [
		[
			item("response.created", { response: { id: "r", created_at: 5 } }),
			item("response.output_item.added", { item: { type: "web_search_call" } }),
			item("response.web_search_call.in_progress"),
			item("response.web_search_call.searching"),
			item("response.web_search_call.completed"),
			item("response.output_item.done", {
				item: {
					type: "web_search_call",
					action: {
						sources: [{ type: "url", url: "https://a" }, { type: "api" }],
					},
				},
			}),
			item("response.web_search_call.completed"),
			item("response.output_item.done", {
				item: { type: "web_search_call", action: { type: "open_page" } },
			}),
			item("response.output_text.delta", { delta: "hi" }),
			item("response.output_text.annotation.added", {
				annotation: {
					type: "url_citation",
					url: "https://a",
					title: "A",
					start_index: 0,
					end_index: 1,
				},
			}),
			item("response.completed", {
				response: {
					id: "r",
					created_at: 5,
					status: "completed",
					output: [],
					usage: { ...usage, total_tokens: 15 },
				},
			}),
		],
	],
	google: [
		[
			{
				responseId: "g",
				candidates: [{ content: { parts: [{ text: "hi" }] }, index: 0 }],
			},
			{
				responseId: "g",
				candidates: [
					{
						content: { parts: [{ text: " you" }] },
						finishReason: "STOP",
						index: 0,
						groundingMetadata: {
							webSearchQueries: ["a", "b"],
							groundingChunks: [
								{ web: { uri: "https://a", title: "A" } },
								{ web: { uri: "https://b" } },
							],
						},
					},
				],
				usageMetadata: {
					promptTokenCount: 5,
					candidatesTokenCount: 2,
					totalTokenCount: 7,
				},
			},
		],
		[
			{
				responseId: "g",
				candidates: [
					{
						content: { parts: [{ text: "hi" }] },
						index: 0,
						groundingMetadata: {
							groundingChunks: [{ web: { uri: "https://a" } }],
						},
					},
				],
			},
			{
				responseId: "g",
				candidates: [
					{
						content: { parts: [] },
						finishReason: "STOP",
						index: 0,
						groundingMetadata: {
							webSearchQueries: ["a", "b", "c"],
							groundingChunks: [{ web: { uri: "https://a" } }],
						},
					},
				],
				usageMetadata: {
					promptTokenCount: 5,
					candidatesTokenCount: 2,
					totalTokenCount: 7,
				},
			},
		],
	],
	openai: [
		[
			chunk({ role: "assistant", content: "hi" }),
			chunk({
				annotations: [
					{ type: "url_citation", url_citation: { url: "https://a" } },
				],
			}),
			{
				...chunk({}),
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
			},
		],
		[
			chunk(
				{ role: "assistant", content: "hi" },
				{
					web_search: [
						{ link: "https://a", title: "A" },
						{ url: "no link" },
						{ link: "https://b" },
					],
				},
			),
			{
				...chunk({}),
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				web_search: [{ link: "https://c" }],
				usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
			},
		],
		[
			{
				id: "c",
				created: 5,
				model: "m",
				choices: [],
				web_search: [{ link: "https://a", title: "A" }],
			},
			chunk({ content: "hi" }),
			{
				...chunk({}),
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				web_search: [],
				usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
			},
		],
	],
};

/** The first native mapping of every provider that searches, and one that never does. */
const chosen = new Map();
for (const model of catalogue.models) {
	for (const mapping of model.providers) {
		const id = `${mapping.providerId} ${mapping.wire}`;
		if (
			mapping.native &&
			mapping.search &&
			!mapping.searching &&
			!chosen.has(id)
		) {
			chosen.set(id, { model, mapping });
		}
	}
}

/** How `chat.ts` counts the searches of one event (its lines 14536 to 14608), without declared formats. */
function countEvent(count, transport, data) {
	if (
		["anthropic", "vertex-anthropic", "azure-anthropic"].includes(transport)
	) {
		const billed = billedServerToolUseCount(data.usage, false);
		if (billed !== undefined) {
			return billed;
		}
		return data.type === "content_block_start" &&
			data.content_block?.type === "web_search_tool_result" &&
			Array.isArray(data.content_block.content)
			? count + 1
			: count;
	}
	if (["google-ai-studio", "google-vertex", "quartz"].includes(transport)) {
		const grounding = data.candidates?.[0]?.groundingMetadata;
		if (grounding && count === 0) {
			if (grounding.webSearchQueries?.length > 0) {
				return grounding.webSearchQueries.length;
			}
			return grounding.groundingChunks ? 1 : 0;
		}
		return count;
	}
	if (["openai", "azure", "aws-mantle"].includes(transport)) {
		const billed = billedServerToolUseCount(data.response?.usage, false);
		if (billed !== undefined) {
			return billed;
		}
		return data.type === "response.web_search_call.completed"
			? count + 1
			: count;
	}
	if (transport === "perplexity") {
		const { invocation } =
			data.response?.usage?.tool_calls_details?.search_web ?? {};
		return typeof invocation === "number" ? invocation : count;
	}
	return count;
}

/** What a search of the gateway found, which `chat.ts` puts before the answer's own citations. */
const FOUND = [
	['https://found.example/"1"', "Zürich 😀"],
	["https://found.example/2", "https://found.example/2"],
].map(([url, title]) => ({
	type: "url_citation",
	url_citation: { url, title, start_index: 0, end_index: 0 },
}));

const cases = [];
for (const { model, mapping } of chosen.values()) {
	const transport = transportOf(mapping);
	const label = `${mapping.providerId}/${model.id}`;
	const signer =
		mapping.providerId === "aws-bedrock" ? "aws-bedrock" : undefined;
	for (const [index, answer] of WHOLE[mapping.wire].entries()) {
		for (const [forced, found] of [
			[false, false],
			[true, false],
			[false, true],
		]) {
			const given = structuredClone(answer);
			const parsed = parseProviderResponse(
				transport,
				model.id,
				given,
				[],
				mapping.reasoning,
				false,
				true,
				forced,
				{
					cacheThoughtSignatures: false,
					thinkingProvider: signer,
				},
			);
			const sent = transformResponseToOpenai(
				mapping.providerId,
				model.id,
				given,
				parsed.content,
				parsed.reasoningContent,
				parsed.firstChoiceFinishReason,
				null,
				null,
				null,
				null,
				null,
				parsed.toolResults,
				[],
				label,
				null,
				model.id,
				null,
				false,
				found ? [...FOUND, ...(parsed.annotations ?? [])] : parsed.annotations,
				null,
				"",
				undefined,
				null,
				null,
				null,
				null,
				null,
				null,
				undefined,
				{ cacheThoughtSignatures: false, refusal: parsed.refusal },
				transport,
				null,
			);
			const { message } = sent.choices[0];
			if (parsed.reasoningDetails?.length > 0) {
				message.reasoning_details = parsed.reasoningDetails;
			}
			const blocks = parsed.anthropicNativeBlocks?.filter(isToolSearchBlock);
			if (blocks?.length > 0) {
				message.anthropic_native_blocks = blocks;
			}
			cases.push({
				label,
				forced,
				...(found && { found }),
				answer: index,
				message: JSON.stringify(message),
				count: parsed.webSearchCount ?? 0,
			});
		}
	}
	for (const [index, events] of STREAMS[mapping.wire].entries()) {
		const seen = [new Set(), new Map(), new Set()];
		const numbering = createToolCallNumbering();
		const options = {
			cacheThoughtSignatures: false,
			googleThoughtSignatureState: new Map(),
			googleToolCallIndices: new Map(),
			anthropicThinkingText: new Map(),
			thinkingProvider: signer,
		};
		let count = mapping.search.streamAssumes === "offered" ? 1 : 0;
		const deltas = [];
		for (const event of events) {
			const sent = transformStreamingToOpenai(
				transport,
				label,
				structuredClone(event),
				[],
				seen[0],
				mapping.reasoning,
				seen[1],
				seen[2],
				options,
			);
			count = countEvent(count, transport, event);
			const delta = sent?.choices?.[0]?.delta;
			if (!delta) {
				continue;
			}
			numberToolCalls(transport, delta.tool_calls, numbering);
			delete delta.anthropic_text_block_start;
			delete delta.anthropic_citation;
			const blocks = delta.anthropic_native_blocks?.filter(isToolSearchBlock);
			if (blocks?.length > 0) {
				delta.anthropic_native_blocks = blocks;
			} else {
				delete delta.anthropic_native_blocks;
			}
			deltas.push(JSON.stringify(delta));
		}
		cases.push({ label, stream: index, deltas, count });
	}
}
writeFileSync(
	join(process.env.TESTDATA, "search-answers.json"),
	JSON.stringify({
		nowMs: NOW,
		found: FOUND,
		whole: WHOLE,
		streams: STREAMS,
		cases,
	}),
);
process.stdout.write(`${cases.length} answers\n`);
process.exit(0);
