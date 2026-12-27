// What the compiled TypeScript sends to models that draw over the Responses API, and what it reads out of their
// answers and events. Needs nothing running.
import { writeFileSync } from "node:fs";

import { describe, send } from "../../scripts/export/responses.mjs";

const load = async (path) =>
	await import(new URL(`../../../../${path}`, import.meta.url).href);
const { logger } = await load("packages/logger/dist/index.js");
for (const level of ["debug", "info", "warn", "error"]) {
	logger[level] = () => {};
}
const tool = async (name) => await load(`apps/gateway/dist/chat/tools/${name}`);
const { parseProviderResponse } = await tool("parse-provider-response.js");
const { transformResponseToOpenai } = await tool(
	"transform-response-to-openai.js",
);
const { transformStreamingToOpenai } = await tool(
	"transform-streaming-to-openai.js",
);
const { models } = await load("packages/models/dist/index.js");

const NOW = 1_700_000_000_000;
Date.now = () => NOW;

const routes = [];
for (const id of ["arrow-2.5", "muse-image-1.0"]) {
	const model = models.find((one) => one.id === id);
	const [mapping] = model.providers;
	routes.push({
		model,
		mapping,
		facts: {
			model: id,
			provider: mapping.providerId,
			externalId: mapping.externalId,
			traits: await describe(model, mapping),
		},
	});
}

const SVG = '<svg viewBox="0 0 8 8"><path d="M0 0\u00e9😀"/></svg>';
const encoded = (text) => Buffer.from(text).toString("base64");
const url = (value) => ({ type: "image_url", image_url: { url: value } });
const text = (value) => ({ type: "text", text: value });
const user = (content) => ({ role: "user", content });
const call = (id) => ({
	id,
	type: "function",
	function: { name: "f", arguments: "{}" },
});
const sealed = {
	type: "reasoning.encrypted",
	data: "e1",
	id: "rs_1",
	format: "openai-responses-v1",
	index: 0,
};
const PICTURE = "data:image/png;base64,iVBORw0KGgo=";
const LINK = "https://pictures.example/a.png";
const TOOLS = [{ type: "function", function: { name: "f" } }];

const conversations = [
	[user("a")],
	[user([text("a"), url(PICTURE), url(LINK)])],
	[
		user([
			url(`data:image/svg+xml;base64,${encoded(SVG)}`),
			url(`DATA:Image/SVG+xml;charset=utf-8;BASE64,${encoded(SVG)}`),
			url("data:image/svg+xml,%3Csvg%3E"),
			url("data:image/svg+xml;base64,"),
			url("data:image/svg+xml;base64,*-_=ab"),
		]),
	],
	[user("a"), { role: "assistant", content: "b" }],
	[
		{ role: "system", content: "s" },
		user("one"),
		{ role: "assistant", content: "two", reasoning_details: [sealed] },
		user("three"),
		{ role: "assistant", content: null, reasoning_details: [sealed] },
		{ role: "assistant", content: " \n", reasoning_details: [] },
		{
			role: "assistant",
			content: [text(""), text(" ")],
			reasoning_details: [sealed],
		},
		{
			role: "assistant",
			content: null,
			reasoning_details: [sealed],
			tool_calls: [call("1")],
		},
		{
			role: "tool",
			tool_call_id: "1",
			content: [
				text("r"),
				url(`data:image/svg+xml;base64,${encoded(SVG)}`),
				url(PICTURE),
			],
		},
	],
	[user("a"), { role: "tool", tool_call_id: "x", content: "r" }],
];
const configs = [
	undefined,
	{},
	...["1024x1024", "1536*1024", "1024X1536", "640x480", "auto", "2K", ""].map(
		(image_size) => ({ image_size }),
	),
	{ image_size: "1536x1024", aspect_ratio: "16:9" },
	{ image_size: "1536x1024", aspect_ratio: "3:2" },
	{ aspect_ratio: "2.39:1" },
	{ aspect_ratio: "0:1" },
	...["auto", "low", "xhigh", "max"].map((image_quality) => ({
		image_quality,
	})),
];
const requests = [
	...conversations.flatMap((messages) => [
		{ messages },
		{ messages, image_config: { image_size: "1024x1024" } },
	]),
	...configs.flatMap((image_config) => [
		{ image_config },
		{ image_config, reasoning_effort: "none" },
		{ image_config, reasoning_effort: "low", max_tokens: 3, stream: true },
	]),
	{ tools: TOOLS, tool_choice: "required", parallel_tool_calls: false },
	{
		tools: TOOLS,
		image_config: { image_size: "1024x1536" },
		max_tokens: 4000,
		safety_identifier: "someone",
		prompt_cache_key: "key",
	},
	{
		response_format: {
			type: "json_schema",
			json_schema: { name: "n", schema: { type: "object" } },
		},
	},
];

const bodies = [];
for (const [route, { model, mapping }] of routes.entries()) {
	for (const request of requests) {
		const asked = { messages: [user("a")], ...request };
		const found = await send(model, mapping, asked).then(
			(body) => ({ sent: JSON.stringify(body) }),
			({ message }) => ({ refused: message }),
		);
		bodies.push({
			route,
			body: JSON.stringify({ model: `${mapping.providerId}/m`, ...asked }),
			...found,
		});
	}
}

const message = (value, more = {}) => ({
	type: "message",
	role: "assistant",
	content: []
		.concat(value)
		.map((part) => ({ type: "output_text", text: part })),
	...more,
});
const drawn = (result) => ({ type: "image_generation_call", id: "ig", result });
const FENCED = `\`\`\`svg\n${SVG}\n\`\`\``;
const USAGE = {
	input_tokens: 12,
	output_tokens: 700,
	total_tokens: 712,
	output_tokens_details: { reasoning_tokens: 300 },
};
const outputs = [
	[message(FENCED)],
	[message(SVG)],
	[message(`${FENCED}\nand\n${FENCED}`)],
	[message([`${FENCED.slice(0, 20)}`, FENCED.slice(20)])],
	[
		message("I will draw it.", { phase: "commentary" }),
		message(FENCED, { phase: "final_answer" }),
	],
	[message(FENCED.slice(0, 30))],
	[message("no drawing")],
	[message(["", ""])],
	[],
	[{ type: "message", content: [{ type: "refusal", refusal: SVG }] }],
	[{ type: "function_call", call_id: "c", name: "f", arguments: "{}" }],
	[message(FENCED), { type: "function_call", call_id: "c", name: "f" }],
	[drawn("UklGRg==")],
	[drawn("UklGRg=="), drawn("V0VCUA==")],
	[drawn(""), drawn(null), drawn(7), { type: "image_generation_call" }],
	[drawn("UklGRg=="), message("Here it is.", { phase: "final_answer" })],
	[drawn("UklGRg=="), message(FENCED)],
	[drawn("UklGRg=="), message(" ")],
	[
		{
			type: "reasoning",
			id: "rs",
			summary: [{ type: "summary_text", text: "thinking" }],
			encrypted_content: "e",
		},
		drawn('a"b'),
	],
];
const answers = [];
for (const [route, { model, mapping }] of routes.entries()) {
	const provider = mapping.providerId;
	for (const output of outputs) {
		for (const more of [
			{ status: "completed", usage: USAGE },
			{ status: "incomplete" },
		]) {
			for (const isEdit of [false, true]) {
				if (isEdit && !JSON.stringify(output).includes("image_generation")) {
					continue;
				}
				const json = { id: "resp_1", created_at: 5, ...more, output };
				const parsed = parseProviderResponse(provider, model.id, json, [
					user(isEdit ? [url(PICTURE)] : "a"),
				]);
				const written = transformResponseToOpenai(
					provider,
					model.id,
					structuredClone(json),
					parsed.content,
					parsed.reasoningContent,
					parsed.finishReason,
					...[parsed.promptTokens, parsed.completionTokens, parsed.totalTokens],
					...[parsed.reasoningTokens, parsed.cachedTokens, parsed.toolResults],
					...[parsed.images, model.id, provider, model.id],
				);
				const { content, images, tool_calls, reasoning } =
					written.choices[0].message;
				answers.push({
					route,
					isEdit,
					upstream: JSON.stringify(json),
					message: { content, images, tool_calls, reasoning },
					finish: parsed.finishReason,
					pictures: parsed.images.map((image) => image.image_url.url),
				});
			}
		}
	}
}

const events = [];
for (const output of outputs) {
	for (const item of output) {
		for (const type of [
			"response.output_item.added",
			"response.output_item.done",
		]) {
			const event = { type, output_index: 1, item };
			const { choices } = transformStreamingToOpenai(
				routes[0].mapping.providerId,
				"m",
				structuredClone(event),
				[],
			);
			events.push({
				event: JSON.stringify(event),
				choices: JSON.stringify(choices),
			});
		}
	}
}

writeFileSync(
	`${process.env.TESTDATA}/image-responses.json`,
	JSON.stringify({
		routes: routes.map(({ facts }) => facts),
		bodies,
		answers,
		events,
	}),
);
process.stdout.write(
	`image-responses: ${bodies.length} bodies, ${answers.length} answers, ${events.length} events\n`,
);
process.exit(0);
