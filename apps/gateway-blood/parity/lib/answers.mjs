// What the scripted upstream can answer. Each helper returns a function the upstream calls per request.
import { judge } from "./judges.mjs";
import { sleep } from "./stack.mjs";

const WORDS =
	"The quick brown fox jumps over the lazy dog while the gateway counts every single token"
		.split(" ")
		.map((word, index) => (index ? ` ${word}` : word));

const BASE = {
	id: "chatcmpl-parity0001",
	created: 1_766_500_000,
	model: "gpt-4o-mini-2024-07-18",
	service_tier: "default",
	system_fingerprint: "fp_parity",
};

export function usageOf(completionTokens = WORDS.length, extra = {}) {
	return {
		prompt_tokens: 27,
		completion_tokens: completionTokens,
		total_tokens: 27 + completionTokens,
		prompt_tokens_details: { cached_tokens: 0, audio_tokens: 0 },
		completion_tokens_details: {
			reasoning_tokens: 0,
			audio_tokens: 0,
			accepted_prediction_tokens: 0,
			rejected_prediction_tokens: 0,
		},
		...extra,
	};
}

/** A complete chat completion body. `usage: null` leaves the field out. */
export function completion({
	content = WORDS.join(""),
	usage = usageOf(),
	message = {},
	choice = {},
	extra = {},
} = {}) {
	return {
		...BASE,
		object: "chat.completion",
		choices: [
			{
				index: 0,
				message: {
					role: "assistant",
					content,
					refusal: null,
					annotations: [],
					...message,
				},
				logprobs: null,
				finish_reason: "stop",
				...choice,
			},
		],
		...(usage === null ? {} : { usage }),
		...extra,
	};
}

/** The chunks of a streamed completion, as objects. */
export function chunks({
	tokens = WORDS,
	finish = "stop",
	usage = usageOf(tokens.length),
	extra = {},
	delta = {},
} = {}) {
	const chunk = (choices, more = {}) => ({
		...BASE,
		object: "chat.completion.chunk",
		choices,
		...extra,
		...more,
	});
	const choice = (value, reason = null) => ({
		index: 0,
		delta: value,
		logprobs: null,
		finish_reason: reason,
	});
	return [
		chunk([choice({ role: "assistant", content: "", refusal: null })]),
		...tokens.map((content) => chunk([choice({ content, ...delta })])),
		...(finish === null ? [] : [chunk([choice({}, finish)])]),
		...(usage === null ? [] : [chunk([], { usage })]),
	];
}

export const events = (list, newline = "\n") =>
	list
		.map(
			(item) =>
				`data: ${typeof item === "string" ? item : JSON.stringify(item)}`,
		)
		.concat("data: [DONE]")
		.map((line) => `${line}${newline}${newline}`)
		.join("");

/** Drops the connection to the gateway. */
export const cut = (record, res) => {
	record.cutByScript = true;
	res.socket.destroy();
};

/** Answers with a body as given: an object is serialised, a string or Buffer is sent untouched. */
export function reply(
	body,
	{ status = 200, headers = {}, delayMs = 0, cutAt, marks = 0 } = {},
) {
	return async ({ res, record }) => {
		if (delayMs) {
			await sleep(delayMs);
		}
		const said =
			Buffer.isBuffer(body) || typeof body === "string"
				? Buffer.from(body)
				: Buffer.from(JSON.stringify(body));
		// Byte order marks in front of it.
		const bytes = Buffer.concat([Buffer.from("\ufeff".repeat(marks)), said]);
		res.writeHead(status, {
			"content-type": "application/json",
			"content-length": bytes.length,
			...headers,
		});
		if (cutAt !== undefined) {
			res.write(bytes.subarray(0, cutAt), () => {
				setTimeout(() => cut(record, res), 20);
			});
			return;
		}
		res.end(bytes);
	};
}

/**
 * Streams text. `pieces` splits the bytes at the given offsets (or into `size`-byte pieces) with
 * `gapMs` between writes; `cutAfter` drops the connection after that many bytes.
 */
export function stream(
	text,
	{
		status = 200,
		headers = {},
		size,
		at,
		gapMs = 0,
		cutAfter,
		holdMs = 0,
	} = {},
) {
	return async ({ res, record }) => {
		const bytes = Buffer.from(text);
		res.writeHead(status, {
			"content-type": "text/event-stream; charset=utf-8",
			...headers,
		});
		const limit = cutAfter ?? bytes.length;
		const edges = at ?? [];
		if (size) {
			for (let offset = size; offset < limit; offset += size) {
				edges.push(offset);
			}
		}
		let from = 0;
		for (const edge of [...edges.filter((e) => e < limit), limit]) {
			res.write(bytes.subarray(from, edge));
			from = edge;
			await (gapMs
				? sleep(gapMs)
				: new Promise((resolve) => setImmediate(resolve)));
			if (res.destroyed) {
				return;
			}
		}
		if (holdMs) {
			await sleep(holdMs);
		}
		if (cutAfter !== undefined) {
			await sleep(20);
			cut(record, res);
			return;
		}
		res.end();
	};
}

/**
 * Sends so many bytes of a stream at once and the rest two seconds later. For a client that leaves in between: how much
 * of a steady stream has come by then would be chance.
 */
export const pausing = (text, bytes) =>
	stream(text, { at: [bytes], gapMs: 2000 });

/** Accepts the request and never answers. */
export const silence = () => async () => {};

/** Accepts the request and drops the connection before any header. */
export const dropBeforeHeaders =
	() =>
	({ res, record }) =>
		cut(record, res);

function responsesObject(json, status = "completed", output = []) {
	return {
		id: "resp_parity0001",
		object: "response",
		created_at: 1_766_500_000,
		status,
		error: null,
		incomplete_details: null,
		instructions: null,
		max_output_tokens: null,
		model: json.model,
		output,
		parallel_tool_calls: true,
		previous_response_id: null,
		reasoning: { effort: "medium", summary: null },
		store: false,
		temperature: 1,
		text: { format: { type: "text" } },
		tool_choice: "auto",
		tools: [],
		top_p: 1,
		truncation: "disabled",
		usage:
			status === "completed"
				? {
						input_tokens: 27,
						input_tokens_details: { cached_tokens: 0 },
						output_tokens: 48,
						output_tokens_details: { reasoning_tokens: 32 },
						total_tokens: 75,
					}
				: null,
		user: null,
		metadata: {},
	};
}

function answerResponsesApi({ res, json }) {
	const text = WORDS.join("");
	const part = { type: "output_text", annotations: [], logprobs: [], text };
	const item = {
		id: "msg_parity0001",
		type: "message",
		status: "completed",
		content: [part],
		role: "assistant",
	};
	const output = [
		{ id: "rs_parity0001", type: "reasoning", summary: [] },
		item,
	];
	if (!json.stream) {
		reply(responsesObject(json, "completed", output))({ res });
		return;
	}
	res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
	let sequence = 0;
	const send = (type, data) =>
		res.write(
			`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`,
		);
	const at = { item_id: item.id, output_index: 1, content_index: 0 };
	send("response.created", { response: responsesObject(json, "in_progress") });
	send("response.in_progress", {
		response: responsesObject(json, "in_progress"),
	});
	send("response.output_item.added", { output_index: 0, item: output[0] });
	send("response.output_item.done", { output_index: 0, item: output[0] });
	send("response.output_item.added", {
		output_index: 1,
		item: { ...item, status: "in_progress", content: [] },
	});
	send("response.content_part.added", { ...at, part: { ...part, text: "" } });
	for (const delta of WORDS) {
		send("response.output_text.delta", { ...at, delta, logprobs: [] });
	}
	send("response.output_text.done", { ...at, text, logprobs: [] });
	send("response.content_part.done", { ...at, part });
	send("response.output_item.done", { output_index: 1, item });
	send("response.completed", {
		response: responsesObject(json, "completed", output),
	});
	res.end();
}

/** A well-behaved provider: chat completions, the Responses API and embeddings. */
export function ordinary(call) {
	const { req, res, json } = call;
	const verdict = judge(call);
	if (verdict) {
		return verdict(call);
	}
	if (req.url.startsWith("/v1/responses")) {
		return answerResponsesApi(call);
	}
	if (req.url.startsWith("/v1/embeddings")) {
		const inputs = Array.isArray(json.input) ? json.input : [json.input];
		return reply({
			object: "list",
			data: inputs.map((_, index) => ({
				object: "embedding",
				index,
				embedding: [0.0123, -0.4567, 1e-7],
			})),
			model: json.model,
			usage: { prompt_tokens: 5, total_tokens: 5 },
		})(call);
	}
	if (!req.url.startsWith("/v1/chat/completions")) {
		return reply(
			{
				error: {
					message: `no such path ${req.url}`,
					type: "invalid_request_error",
				},
			},
			{ status: 404 },
		)(call);
	}
	if (!json.stream) {
		return reply(completion())(call);
	}
	const list = chunks({
		usage: json.stream_options?.include_usage ? usageOf() : null,
	});
	res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
	for (const item of list) {
		res.write(`data: ${JSON.stringify(item)}\n\n`);
	}
	res.end("data: [DONE]\n\n");
}
