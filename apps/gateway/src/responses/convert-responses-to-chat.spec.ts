import { HTTPException } from "hono/http-exception";
import { describe, expect, it } from "vitest";

import { convertChatResponseToCompaction } from "./tools/convert-chat-to-compaction.js";
import { convertResponsesInputToMessages } from "./tools/convert-responses-to-chat.js";

type Input = Parameters<typeof convertResponsesInputToMessages>[0];

function userMessage(content: Array<Record<string, unknown>>): Input {
	return [{ type: "message", role: "user", content }] as Input;
}

describe("convertResponsesInputToMessages content parts", () => {
	it("maps input_file with file_data to a chat file part", () => {
		const [message] = convertResponsesInputToMessages(
			userMessage([
				{
					type: "input_file",
					filename: "doc.pdf",
					file_data: "data:application/pdf;base64,AAAA",
				},
			]),
		);
		expect(message!.content).toEqual([
			{
				type: "file",
				file: {
					filename: "doc.pdf",
					file_data: "data:application/pdf;base64,AAAA",
				},
			},
		]);
	});

	it("maps input_file with file_id to a chat file part", () => {
		const [message] = convertResponsesInputToMessages(
			userMessage([{ type: "input_file", file_id: "file-abc" }]),
		);
		expect(message!.content).toEqual([
			{ type: "file", file: { file_id: "file-abc" } },
		]);
	});

	it("rejects input_file with only file_url", () => {
		expect(() =>
			convertResponsesInputToMessages(
				userMessage([
					{ type: "input_file", file_url: "https://example.com/doc.pdf" },
				]),
			),
		).toThrow(HTTPException);
	});

	it("rejects input_image without image_url", () => {
		expect(() =>
			convertResponsesInputToMessages(
				userMessage([{ type: "input_image", file_id: "file-img" }]),
			),
		).toThrow(HTTPException);
	});

	it("maps input_image detail original to high", () => {
		const [message] = convertResponsesInputToMessages(
			userMessage([
				{
					type: "input_image",
					image_url: "https://example.com/a.png",
					detail: "original",
				},
			]),
		);
		expect(message!.content).toEqual([
			{
				type: "image_url",
				image_url: { url: "https://example.com/a.png", detail: "high" },
			},
		]);
	});
});

describe("compaction round trip", () => {
	const history = [
		{ type: "message", role: "user", content: "Plan the launch." },
		{ type: "message", role: "assistant", content: "Launch is Tuesday." },
		{
			type: "function_call",
			call_id: "call_1",
			name: "notify",
			arguments: "{}",
		},
		{ type: "function_call_output", call_id: "call_1", output: "sent" },
		{ type: "message", role: "user", content: "Notify support first." },
	];

	it("replays the summary and fewer messages than the original history", () => {
		const compacted = convertChatResponseToCompaction(
			{
				choices: [
					{ message: { content: "Launch Tuesday; support notified first." } },
				],
			},
			history,
			"resp_compact",
			1_700_000_000,
		);

		const original = convertResponsesInputToMessages(history as Input);
		const replayed = convertResponsesInputToMessages(compacted.output as Input);

		expect(replayed.length).toBeLessThan(original.length);
		expect(replayed.some((m) => m.role === "assistant")).toBe(false);
		expect(replayed.at(-1)).toEqual({
			role: "user",
			content:
				"Summary of the earlier conversation:\nLaunch Tuesday; support notified first.",
		});
	});

	it("carries the prompt's cache writes and audio in the compaction usage", () => {
		const compacted = convertChatResponseToCompaction(
			{
				choices: [{ message: { content: "Summary." } }],
				usage: {
					prompt_tokens: 60000,
					completion_tokens: 500,
					total_tokens: 60500,
					prompt_tokens_details: {
						cached_tokens: 0,
						cache_write_tokens: 50000,
						cache_creation: {
							ephemeral_5m_input_tokens: 50000,
							ephemeral_1h_input_tokens: 0,
						},
					},
				},
			},
			history,
			"resp_compact_usage",
			1_700_000_000,
		);

		expect(compacted.usage.input_tokens_details).toEqual({
			cached_tokens: 0,
			cache_write_tokens: 50000,
			cache_creation: {
				ephemeral_5m_input_tokens: 50000,
				ephemeral_1h_input_tokens: 0,
			},
		});
	});

	it("skips compaction items the gateway did not create", () => {
		const messages = convertResponsesInputToMessages([
			{
				type: "compaction",
				id: "foreign_1",
				encrypted_content: "opaque-provider-blob",
			},
			{
				type: "compaction",
				id: "cmp_68c0ffee1234",
				encrypted_content: Buffer.from("upstream summary").toString("base64"),
			},
		] as Input);
		expect(messages).toEqual([]);
	});

	it("marks gateway compaction items with the gateway id prefix", () => {
		const compacted = convertChatResponseToCompaction(
			{ choices: [{ message: { content: "summary" } }] },
			history,
			"resp_compact",
			1_700_000_000,
		);
		const item = compacted.output.find(
			(entry) => (entry as { type?: string }).type === "compaction",
		) as { id: string };
		expect(item.id).toMatch(/^cmp_gw_/);
	});
});

describe("convertResponsesInputToMessages tool output images", () => {
	const url = "data:image/png;base64,iVBORw0KGgo=";
	const toolContent = (output: Array<Record<string, unknown>>) =>
		convertResponsesInputToMessages([
			{
				type: "function_call",
				call_id: "call_1",
				name: "screenshot",
				arguments: "{}",
			},
			{ type: "function_call_output", call_id: "call_1", output },
		] as Input)[1]!.content;

	it("keeps an input_image part as an image", () => {
		expect(
			toolContent([
				{ type: "input_text", text: "captured" },
				{ type: "input_image", image_url: url, detail: "low" },
			]),
		).toEqual([
			{ type: "text", text: "captured" },
			{ type: "image_url", image_url: { url, detail: "low" } },
		]);
	});

	it("keeps parts a tool message cannot carry as stringified text", () => {
		const fileImage = { type: "input_image", file_id: "file_1" };
		const file = {
			type: "input_file",
			filename: "a.pdf",
			file_data: "data:application/pdf;base64,JVBERi0=",
		};
		expect(
			toolContent([{ type: "input_image", image_url: url }, fileImage, file]),
		).toEqual([
			{ type: "image_url", image_url: { url } },
			{ type: "text", text: JSON.stringify(fileImage) },
			{ type: "text", text: JSON.stringify(file) },
		]);
	});

	it("keeps the stringified form for outputs without an image URL", () => {
		for (const output of [
			[{ type: "input_text", text: "done" }],
			[{ type: "input_image", file_id: "file_1" }],
		]) {
			expect(toolContent(output)).toBe(JSON.stringify(output));
		}
	});
});
