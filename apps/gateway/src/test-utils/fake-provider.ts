import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

import type { IncomingMessage, Server, ServerResponse } from "node:http";

/** The prompt usage the provider reports; `prompt` includes the other two. */
export interface FakeUsage {
	prompt: number;
	cached?: number;
	written?: number;
	output?: number;
}

/**
 * How far the provider gets before it stops sending and keeps the connection
 * open: no response, headers only, everything before the text, or some text.
 */
export type FakeHold = "request" | "headers" | "opening" | "text";

export interface FakeReply {
	usage: FakeUsage;
	/** Without one the reply completes. */
	hold?: FakeHold;
	/** Milliseconds between the start and the end of a reply that completes. */
	pause?: number;
	text?: string;
	/** OpenAI only: a finished web search in front of the text. */
	webSearch?: boolean;
}

const SUMMARY = "Reading the request.";

function openAiEvents(reply: FakeReply, text: string) {
	const { prompt, cached = 0, written = 0, output = 10 } = reply.usage;
	const response = (status: string, usage: unknown) => ({
		id: "resp_upstream",
		object: "response",
		status,
		model: "fake",
		output: [],
		usage,
	});
	const usage = {
		input_tokens: prompt,
		input_tokens_details: {
			cached_tokens: cached,
			cache_write_tokens: written,
		},
		output_tokens: output,
		output_tokens_details: { reasoning_tokens: 0 },
		total_tokens: prompt + output,
	};
	const message = {
		id: "msg_1",
		type: "message",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
	const search = { id: "ws_1", type: "web_search_call", status: "completed" };
	return {
		opening: [
			{
				type: "response.created",
				response: response("in_progress", null),
			},
			{
				type: "response.in_progress",
				response: response("in_progress", null),
			},
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { id: "rs_1", type: "reasoning", summary: [] },
			},
			{
				type: "response.reasoning_summary_text.delta",
				item_id: "rs_1",
				output_index: 0,
				summary_index: 0,
				delta: SUMMARY,
			},
		],
		text: [
			{
				type: "response.output_text.delta",
				item_id: "msg_1",
				output_index: 1,
				content_index: 0,
				delta: text,
			},
		],
		end: [
			...(reply.webSearch
				? [{ type: "response.web_search_call.completed", item_id: "ws_1" }]
				: []),
			{
				type: "response.completed",
				response: {
					...response("completed", usage),
					output: reply.webSearch ? [search, message] : [message],
				},
			},
		],
		json: {
			...response("completed", usage),
			output: reply.webSearch ? [search, message] : [message],
		},
	};
}

function anthropicEvents(reply: FakeReply, text: string) {
	const { prompt, cached = 0, written = 0, output = 10 } = reply.usage;
	const usage = {
		input_tokens: prompt - cached - written,
		cache_read_input_tokens: cached,
		cache_creation_input_tokens: written,
		cache_creation: {
			ephemeral_5m_input_tokens: written,
			ephemeral_1h_input_tokens: 0,
		},
	};
	const message = {
		id: "msg_1",
		type: "message",
		role: "assistant",
		model: "fake",
		stop_reason: null,
	};
	return {
		opening: [
			{
				type: "message_start",
				message: {
					...message,
					content: [],
					usage: { ...usage, output_tokens: 1 },
				},
			},
		],
		text: [
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "text", text: "" },
			},
			{
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text },
			},
		],
		end: [
			{ type: "content_block_stop", index: 0 },
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn" },
				usage: { output_tokens: output },
			},
			{ type: "message_stop" },
		],
		json: {
			...message,
			stop_reason: "end_turn",
			content: [{ type: "text", text }],
			usage: { ...usage, output_tokens: output },
		},
	};
}

/**
 * An upstream speaking the OpenAI Responses and the Anthropic Messages format,
 * streamed or not, that can stop at any point of its reply.
 */
export class FakeProvider {
	public url = "";
	public requests = 0;
	private server: Server;
	private reply: FakeReply = { usage: { prompt: 1 } };
	private held = () => {};
	private closed = () => {};

	public constructor() {
		this.server = createServer((req, res) => void this.answer(req, res));
	}

	public async start() {
		await new Promise<void>((resolve) => {
			this.server.listen(0, "127.0.0.1", resolve);
		});
		const address = this.server.address();
		if (!address || typeof address === "string") {
			throw new Error("expected a TCP address");
		}
		this.url = `http://127.0.0.1:${address.port}`;
	}

	public stop() {
		this.server.closeAllConnections();
		this.server.close();
	}

	/** `held` resolves at the hold point, `closed` when the caller hangs up. */
	public next(reply: FakeReply) {
		this.reply = reply;
		const held = new Promise<void>((resolve) => {
			this.held = resolve;
		});
		const closed = new Promise<void>((resolve) => {
			this.closed = resolve;
		});
		return { held, closed };
	}

	private async answer(req: IncomingMessage, res: ServerResponse) {
		const { reply, held, closed } = this;
		this.requests++;
		res.on("close", closed);
		const parts: Buffer[] = [];
		for await (const part of req) {
			parts.push(part as Buffer);
		}
		const body = JSON.parse(Buffer.concat(parts).toString()) as {
			stream?: boolean;
		};
		if (reply.hold === "request") {
			held();
			return;
		}
		const text = reply.text ?? "Done.";
		const events = req.url?.includes("/messages")
			? anthropicEvents(reply, text)
			: openAiEvents(reply, text);
		res.writeHead(200, {
			"content-type": body.stream ? "text/event-stream" : "application/json",
		});
		if (!body.stream) {
			const json = JSON.stringify(events.json);
			if (reply.hold) {
				res.write(json.slice(0, 20));
				held();
				return;
			}
			await sleep(reply.pause ?? 0);
			res.end(json);
			return;
		}
		const send = (list: { type: string }[]) => {
			for (const event of list) {
				res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
			}
		};
		res.flushHeaders();
		if (reply.hold !== "headers") {
			send(events.opening);
			if (reply.hold !== "opening") {
				send(events.text);
			}
		}
		if (reply.hold) {
			held();
			return;
		}
		if (reply.pause) {
			await sleep(reply.pause);
		}
		send(events.end);
		res.end();
	}
}
