/**
 * Records what a chat answers the endpoint of the gateway that asked for it, in place of a client: Anthropic's content as
 * sent, its tool blocks and text boundaries, verdicts of safeguards, the order of refusals. The lines of `chat.ts` around
 * the transforms, which no function holds, are written out below (its lines 14168 to 14186 and 18330 to 18418).
 *   TESTDATA=<folder> CATALOGUE=<catalogue.json> node golden/inner/answers.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { transportOf } from "../../scripts/export/search.mjs";

const load = async (path) =>
	await import(new URL(`../../../../${path}`, import.meta.url).href);
const tool = async (name) =>
	await load(`apps/gateway/dist/chat/tools/${name}.js`);
const { parseProviderResponse } = await tool("parse-provider-response");
const { transformResponseToOpenai } = await tool(
	"transform-response-to-openai",
);
const { transformStreamingToOpenai } = await tool(
	"transform-streaming-to-openai",
);
const { createToolCallNumbering, numberToolCalls } =
	await tool("number-tool-calls");
const { stripRefusalOrderFlag } = await tool("strip-refusal-order-flag");
const { isToolSearchBlock } = await load("packages/actions/dist/index.js");
const { models } = await load("packages/models/dist/index.js");
const { logger } = await load("packages/logger/dist/index.js");
logger.warn = () => {};
logger.error = () => {};

const NOW = 1_700_000_000_123;
Date.now = () => NOW;

const catalogue = JSON.parse(
	readFileSync(join(process.env.TESTDATA, "inner-catalogue.json"), "utf8"),
);
const FINDER = "tool_search_tool_regex";
const use = (id, name = "web_search", input = { query: "q" }) => ({
	type: "server_tool_use",
	id,
	name,
	input,
});
const page = {
	type: "web_search_result",
	url: "https://a",
	title: "A",
	encrypted_content: "e",
};
const found = (id, content = [page], type = "web_search_tool_result") => ({
	type,
	tool_use_id: id,
	content,
});
const references = {
	type: "tool_search_tool_search_result",
	tool_references: [{ type: "tool_reference", tool_name: "f" }],
};
const cited = {
	type: "text",
	text: "said",
	citations: [
		{ type: "web_search_result_location", url: "https://a", 2: 1, 1: 2 },
	],
};
const VERDICTS = [{ type: "auto_mode", verdict: "allow", score: 1e21 }];
const anthropic = (content, more = {}) => ({
	id: "m",
	type: "message",
	role: "assistant",
	content,
	stop_reason: "end_turn",
	usage: { input_tokens: 10, output_tokens: 5 },
	...more,
});
const output = (...items) => ({
	id: "r",
	created_at: 5,
	status: "completed",
	usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
	output: items,
});
const said = (content, more = {}) => ({
	type: "message",
	role: "assistant",
	content,
	...more,
});
const plain = (text) => ({ type: "output_text", text, annotations: [] });
const refused = { type: "refusal", refusal: "no" };
const call = {
	type: "function_call",
	call_id: "c",
	name: "f",
	arguments: "{}",
};
const converse = (content, more = {}) => ({
	output: { message: { role: "assistant", content } },
	stopReason: "end_turn",
	usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
	...more,
});
const WHOLE = {
	anthropic: [
		anthropic([{ type: "text", text: "hi" }]),
		anthropic([{ type: "text", text: "hi", citations: [] }]),
		anthropic([{ type: "text", text: "hi", citations: null }]),
		anthropic([cited, { type: "text", text: "more" }]),
		anthropic([use("1"), found("1"), cited]),
		anthropic([
			{ type: "thinking", thinking: "t", signature: "s", extra: 1 },
			{ type: "redacted_thinking", data: "d" },
			{ type: "thinking", thinking: "unsigned" },
			use("1", FINDER, {}),
			found("1", references, "tool_search_tool_result"),
			use("2", "web_fetch", { url: "u" }),
			found("2", { type: "web_fetch_result" }, "web_fetch_tool_result"),
			{ type: "tool_use", id: "c", name: "f", input: { a: 1 } },
		]),
		anthropic([
			use("1", "code_execution"),
			found("1", {}, "code_execution_tool_result"),
			found("9"),
			{ type: "text", text: "a" },
		]),
		anthropic([use("1"), { type: "text", text: "paused" }], {
			stop_reason: "pause_turn",
		}),
		anthropic([{ type: "text", text: "hi" }], { safeguard_results: VERDICTS }),
		anthropic([use("1"), found("1"), cited], { safeguard_results: VERDICTS }),
		anthropic([{ type: "text", text: "hi" }], { safeguard_results: [] }),
	],
	converse: [
		converse([{ text: "hi" }]),
		converse([{ text: "hi" }], {
			additionalModelResponseFields: { safeguard_results: VERDICTS },
		}),
		converse([{ toolUse: { toolUseId: "c", name: "f", input: { a: 1 } } }], {
			stopReason: "tool_use",
			additionalModelResponseFields: {
				delta: { safeguard_results: VERDICTS },
			},
		}),
		converse([{ text: "hi" }], {
			additionalModelResponseFields: {
				safeguard_results: [],
				delta: { safeguard_results: VERDICTS },
			},
		}),
	],
	responses: [
		output(said([refused, plain("text")])),
		output(said([plain("text"), refused])),
		output(said([refused])),
		output(said([plain("a")], { phase: "commentary" }), call),
		output(
			said([refused, plain("a")], { phase: "commentary" }),
			call,
			said([plain("b")], { phase: "final_answer" }),
		),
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
const ends = (delta = {}) => [
	{
		type: "message_delta",
		delta: { stop_reason: "end_turn", ...delta },
		usage: { output_tokens: 7 },
	},
	{ type: "message_stop" },
];
const words = (index, text = "hi") => [
	start(index, { type: "text", text: "" }),
	piece(index, { type: "text_delta", text }),
];
const STREAMS = {
	anthropic: [
		[opens, ...words(0), stop(0), ...ends()],
		[
			opens,
			...words(0, "let me look"),
			stop(0),
			start(1, use("1", "web_search", {})),
			piece(1, { type: "input_json_delta", partial_json: '{"query":"q"}' }),
			stop(1),
			start(2, found("1")),
			stop(2),
			...words(3),
			piece(3, { type: "citations_delta", citation: cited.citations[0] }),
			stop(3),
			...words(4, " there"),
			{ ...piece(4, { type: "citations_delta" }), usage: { output_tokens: 3 } },
			stop(4),
			...ends(),
		],
		[
			opens,
			start(0, use("1", FINDER, {})),
			stop(0),
			start(1, found("1", references, "tool_search_tool_result")),
			stop(1),
			start(2, use("2", "code_execution", {})),
			stop(2),
			start(3, found("2", {}, "code_execution_tool_result")),
			stop(3),
			start(4, use("3", "web_fetch", {})),
			start(5, found("3", {}, "web_fetch_tool_result")),
			start(6, { type: "tool_use", id: "c", name: "f", input: {} }),
			stop(6),
			...ends({ stop_reason: "tool_use" }),
		],
		[opens, ...words(0), stop(0), ...ends({ safeguard_results: VERDICTS })],
		[
			opens,
			...words(0),
			stop(0),
			{
				type: "message_delta",
				delta: { safeguard_results: VERDICTS },
				usage: { output_tokens: 7 },
			},
			...ends({ safeguard_results: [] }),
		],
	],
	converse: [
		[
			{ __aws_event_type: "messageStart", role: "assistant" },
			{
				__aws_event_type: "contentBlockDelta",
				contentBlockIndex: 0,
				delta: { text: "hi" },
			},
			{
				__aws_event_type: "messageStop",
				stopReason: "end_turn",
				additionalModelResponseFields: {
					delta: { safeguard_results: VERDICTS },
				},
			},
		],
	],
};

const CALLERS = ["client", "messages", "responses"];
const cases = [];
for (const model of catalogue.models) {
	const [mapping] = model.providers;
	const { wire } = mapping;
	const own = models
		.find(({ id }) => id === model.id)
		.providers.find(
			({ providerId, externalId }) =>
				providerId === mapping.providerId && externalId === mapping.externalId,
		);
	const transport = transportOf(own, false);
	const label = `${mapping.providerId}/${model.id}`;
	const signer =
		mapping.providerId === "aws-bedrock" ? "aws-bedrock" : undefined;
	for (const [index, answer] of (WHOLE[wire] ?? []).entries()) {
		for (const caller of CALLERS) {
			const given = structuredClone(answer);
			const parsed = parseProviderResponse(
				transport,
				model.id,
				given,
				[],
				mapping.reasoning,
				false,
				true,
				false,
				{ cacheThoughtSignatures: false, thinkingProvider: signer },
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
				parsed.annotations,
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
			if (parsed.messagePhase) {
				message.phase = parsed.messagePhase;
			}
			if (parsed.messageBeforeToolCalls === true) {
				message.content_before_tool_calls = true;
			}
			if (parsed.refusalBeforeContent) {
				message.refusal_before_content = true;
			}
			if (parsed.messageItems?.length > 0) {
				message.message_items = parsed.messageItems;
			}
			const blocks =
				caller === "messages"
					? parsed.anthropicNativeBlocks
					: parsed.anthropicNativeBlocks?.filter(isToolSearchBlock);
			if (blocks?.length > 0) {
				message.anthropic_native_blocks = blocks;
			}
			if (caller === "messages" && parsed.anthropicContent) {
				message.anthropic_content = parsed.anthropicContent;
			}
			if (parsed.anthropicSafeguardResults !== null) {
				message.anthropic_safeguard_results = parsed.anthropicSafeguardResults;
			}
			const reply = caller === "client" ? stripRefusalOrderFlag(sent) : sent;
			cases.push({
				label,
				wire,
				caller,
				kind: "whole",
				index,
				message: JSON.stringify(reply.choices[0].message),
			});
		}
	}
	for (const [index, events] of (STREAMS[wire] ?? []).entries()) {
		for (const caller of CALLERS) {
			const seen = [new Set(), new Map(), new Set()];
			const numbering = createToolCallNumbering();
			const options = {
				cacheThoughtSignatures: false,
				anthropicThinkingText: new Map(),
				thinkingProvider: signer,
			};
			const choices = [];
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
				const choice = sent?.choices?.[0];
				if (!choice) {
					continue;
				}
				const { delta } = choice;
				numberToolCalls(transport, delta?.tool_calls, numbering);
				if (caller !== "messages" && delta) {
					delete delta.anthropic_text_block_start;
					delete delta.anthropic_citation;
					if (Array.isArray(delta.anthropic_native_blocks)) {
						const kept =
							delta.anthropic_native_blocks.filter(isToolSearchBlock);
						if (kept.length > 0) {
							delta.anthropic_native_blocks = kept;
						} else {
							delete delta.anthropic_native_blocks;
						}
					}
				}
				choices.push(JSON.stringify(choice));
			}
			cases.push({ label, wire, caller, kind: "streams", index, choices });
		}
	}
}
writeFileSync(
	join(process.env.TESTDATA, "inner-answers.json"),
	JSON.stringify({ whole: WHOLE, streams: STREAMS, cases }),
);
process.stdout.write(`${cases.length} answers\n`);
process.exit(0);
