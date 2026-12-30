// One scripted turn, written in the format of the API the request was made to: Chat Completions,
// Anthropic Messages, Google generateContent, OpenAI Responses and Bedrock Converse, as one body or as
// the stream each API sends. Field order, ids, and the events nobody needs are those of the real ones.
import { crc32 } from "node:zlib";

import { reply, stream } from "./answers.mjs";

export const TEXT = [
	"The ",
	"weather in ",
	"Zür",
	"ich ☀️ ",
	'is "fine"',
	",\n21 °C.",
];
export const REASONING = ["Let me ", "think: 7 < 9 ", "→ yes."];
export const TOOL_CALLS = [
	{ id: "0a1", name: "get_weather", input: { city: "Zürich", days: 2 } },
	{ id: "0b2", name: "get_time", input: {} },
];

/** What a turn costs: 2,600 tokens in, of which 2,048 come from the cache and 128 are written to it. */
const USAGE = {
	input: 2600,
	cacheRead: 2048,
	cacheWrite: 128,
	output: 90,
	reasoning: 32,
};

/**
 * `finish` is one of stop, tools, length, filter; without it the tool calls decide. `images` are
 * { data, type, isDraft }, which only Google sends, between the first text and the others; `usage.image`
 * says how many tokens they are. `searches` are web searches before the text, each with a `query` and its `pages`
 * ({ url, title }) or `refused`; the text cites the first page of each. `finds` are tools Anthropic's tool search found.
 * `usage.tier` is the processing tier a provider says it served, and `usage.traffic` what Vertex calls it.
 */
export function turn({
	text = TEXT,
	reasoning = [],
	tools = [],
	images = [],
	searches = [],
	finds = [],
	usage = {},
	finish,
} = {}) {
	return {
		text,
		reasoning,
		tools,
		images,
		searches,
		finds,
		usage: usage && {
			...USAGE,
			...(reasoning.length ? {} : { reasoning: 0 }),
			...usage,
		},
		finish: finish ?? (tools.length ? "tools" : "stop"),
	};
}

const CREATED = 1_766_500_000;
const SIGNATURE = "EqQBCgIYAhIM1gbcDa9GJwZA2b3hGgxBdjrzLoky3d1pkiMiMOYds==";

/** Arguments in the pieces a model types them in, cut inside a string on purpose. */
function pieces(input) {
	const text = JSON.stringify(input);
	return text.length > 8
		? [text.slice(0, 7), text.slice(7, 12), text.slice(12)]
		: [text];
}

const sse = (data, event) =>
	`${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;

// Chat Completions -----------------------------------------------------------------------------

/** Providers that call the reasoning text `reasoning`. The others say `reasoning_content`. */
const SAYS_REASONING = /(?:groq|cerebras|together)/;

function chatUsage(host, usage) {
	if (!usage) {
		return undefined;
	}
	const total = usage.input + usage.output;
	return {
		prompt_tokens: usage.input,
		completion_tokens: usage.output,
		total_tokens: total,
		prompt_tokens_details: { cached_tokens: usage.cacheRead },
		completion_tokens_details: { reasoning_tokens: usage.reasoning },
		...(host.includes("deepseek") && {
			prompt_cache_hit_tokens: usage.cacheRead,
			prompt_cache_miss_tokens: usage.input - usage.cacheRead,
		}),
		...(host.includes("groq") && {
			queue_time: 0.021347,
			prompt_time: 0.0013,
			completion_time: 0.0914,
			total_time: 0.0927,
		}),
		...(host.includes("x.ai") && {
			num_sources_used: 0,
			cost_in_usd_ticks: 1234500,
		}),
	};
}

const CHAT_FINISH = {
	stop: "stop",
	tools: "tool_calls",
	length: "length",
	filter: "content_filter",
};

const chatCall = ({ id, name, input }, index) => ({
	id: `call_parity${id}`,
	type: "function",
	function: { name, arguments: JSON.stringify(input) },
	index,
});

/** Mistral puts its reasoning into the content, as a list of parts. */
const mistralThinking = (text) => ({
	type: "thinking",
	thinking: [{ type: "text", text }],
});

/** Every page once, and the first one of each search, which the text cites. */
const pagesOf = (searches) => searches.flatMap(({ pages = [] }) => pages);
const citedOf = (searches) =>
	searches.flatMap(({ pages = [] }) => pages.slice(0, 1));

/** Z.ai lists the pages beside the choices, the others cite them in the message. */
const listsPages = (host, searches) =>
	host.includes("z.ai") && searches.length > 0;
const zaiPages = (searches) => ({
	web_search: pagesOf(searches).map(({ url, title }, index) => ({
		content: `Page ${index + 1}`,
		icon: "",
		link: url,
		media: "",
		refer: `ref_${index + 1}`,
		title,
	})),
});
const chatCitations = (searches) => ({
	annotations: citedOf(searches).map(({ url, title }, index) => ({
		type: "url_citation",
		url_citation: { start_index: index, end_index: index + 5, title, url },
	})),
});

function chatBody(
	{ model, host },
	{ text, reasoning, tools, searches, usage, finish },
) {
	const thoughts = reasoning.join("");
	const words = text.join("");
	const isMistral = host.includes("mistral") && thoughts;
	return {
		id: "chatcmpl-parity0002",
		object: "chat.completion",
		created: CREATED,
		model,
		...(usage?.tier && { service_tier: usage.tier }),
		choices: [
			{
				index: 0,
				message: {
					role: "assistant",
					content: isMistral
						? [mistralThinking(thoughts), { type: "text", text: words }]
						: words || null,
					...(thoughts &&
						!isMistral && {
							[SAYS_REASONING.test(host) ? "reasoning" : "reasoning_content"]:
								thoughts,
						}),
					...(tools.length && { tool_calls: tools.map(chatCall) }),
					...(searches.length > 0 &&
						!listsPages(host, searches) &&
						chatCitations(searches)),
				},
				logprobs: null,
				finish_reason: CHAT_FINISH[finish],
			},
		],
		...(listsPages(host, searches) && zaiPages(searches)),
		usage: chatUsage(host, usage),
	};
}

function chatEvents({ model, host, json }, turnOf) {
	const { text, reasoning, tools, searches, usage, finish } = turnOf;
	const chunk = (delta, reason = null, more = {}) => ({
		id: "chatcmpl-parity0002",
		object: "chat.completion.chunk",
		created: CREATED,
		model,
		choices: [{ index: 0, delta, logprobs: null, finish_reason: reason }],
		...(usage?.tier && { service_tier: usage.tier }),
		...more,
	});
	const isMistral = host.includes("mistral");
	const field = SAYS_REASONING.test(host) ? "reasoning" : "reasoning_content";
	const counted = { usage: chatUsage(host, usage) };
	// Mistral counts in its last chunk whether it was asked to or not.
	const inLastChunk = isMistral || host.includes("deepseek");
	const wanted = usage && json.stream_options?.include_usage;
	return [
		chunk({ role: "assistant", content: "" }),
		...reasoning.map((part) =>
			chunk(
				isMistral ? { content: [mistralThinking(part)] } : { [field]: part },
			),
		),
		...(listsPages(host, searches)
			? [chunk({ content: "" }, null, zaiPages(searches))]
			: []),
		...text.map((content) => chunk({ content })),
		...(searches.length > 0 && !listsPages(host, searches)
			? [chunk(chatCitations(searches))]
			: []),
		...tools.flatMap(({ id, name, input }, index) => [
			chunk({
				tool_calls: [
					{
						index,
						id: `call_parity${id}`,
						type: "function",
						function: { name, arguments: "" },
					},
				],
			}),
			...pieces(input).map((part) =>
				chunk({ tool_calls: [{ index, function: { arguments: part } }] }),
			),
		]),
		chunk({}, CHAT_FINISH[finish], usage && inLastChunk ? counted : {}),
		...(wanted && !inLastChunk
			? [{ ...chunk({}), choices: [], ...counted }]
			: []),
	]
		.map((item) => sse(item))
		.concat("data: [DONE]\n\n");
}

// Anthropic Messages ---------------------------------------------------------------------------

function anthropicUsage(usage, output = usage.output) {
	return {
		input_tokens: usage.input - usage.cacheRead - usage.cacheWrite,
		cache_creation_input_tokens: usage.cacheWrite,
		cache_read_input_tokens: usage.cacheRead,
		cache_creation: {
			ephemeral_5m_input_tokens: usage.cacheWrite,
			ephemeral_1h_input_tokens: 0,
		},
		output_tokens: output,
		service_tier: "standard",
	};
}

const ANTHROPIC_FINISH = {
	stop: "end_turn",
	tools: "tool_use",
	length: "max_tokens",
	filter: "refusal",
};

const anthropicMessage = (model, more) => ({
	id: "msg_01ParityMessage",
	type: "message",
	role: "assistant",
	model,
	...more,
});

/** What the provider's own tools did: a call and its result each. */
function serverBlocks({ searches, finds }) {
	const use = (id, name, input) => ({
		type: "server_tool_use",
		id: `srvtoolu_01Parity${id}`,
		name,
		input,
	});
	const result = (id, type, content) => ({
		type,
		tool_use_id: `srvtoolu_01Parity${id}`,
		content,
	});
	return [
		...searches.flatMap(({ query, pages = [], refused }, index) => [
			use(`S${index}`, "web_search", { query }),
			result(
				`S${index}`,
				"web_search_tool_result",
				refused
					? { type: "web_search_tool_result_error", error_code: refused }
					: pages.map(({ url, title }) => ({
							type: "web_search_result",
							url,
							title,
							encrypted_content: SIGNATURE,
							page_age: "June 1, 2026",
						})),
			),
		]),
		...finds.flatMap((name, index) => [
			use(`F${index}`, "tool_search_tool_regex", { pattern: name }),
			result(`F${index}`, "tool_search_tool_result", {
				type: "tool_search_tool_search_result",
				tool_references: [{ type: "tool_reference", tool_name: name }],
			}),
		]),
	];
}

const anthropicCitations = (searches) =>
	citedOf(searches).map(({ url, title }) => ({
		type: "web_search_result_location",
		cited_text: "21 °C, sunny.",
		url,
		title,
		encrypted_index: SIGNATURE,
	}));

const searchCount = (searches) =>
	searches.length > 0 && {
		server_tool_use: {
			web_search_requests: searches.filter(({ refused }) => !refused).length,
			web_fetch_requests: 0,
		},
	};

function anthropicBody({ model }, turnOf) {
	const { text, reasoning, tools, searches, usage, finish } = turnOf;
	return anthropicMessage(model, {
		content: [
			...(reasoning.length
				? [
						{
							type: "thinking",
							thinking: reasoning.join(""),
							signature: SIGNATURE,
						},
					]
				: []),
			...serverBlocks(turnOf),
			...(text.length
				? [
						{
							type: "text",
							text: text.join(""),
							...(searches.length > 0 && {
								citations: anthropicCitations(searches),
							}),
						},
					]
				: []),
			...tools.map(({ id, name, input }) => ({
				type: "tool_use",
				id: `toolu_01Parity${id}`,
				name,
				input,
			})),
		],
		stop_reason: ANTHROPIC_FINISH[finish],
		stop_sequence: null,
		usage: usage
			? { ...anthropicUsage(usage), ...searchCount(searches) }
			: undefined,
	});
}

function anthropicEvents({ model }, turnOf) {
	const { text, reasoning, tools, searches, usage, finish } = turnOf;
	const blocks = [
		...(reasoning.length
			? [
					{
						start: { type: "thinking", thinking: "", signature: "" },
						deltas: [
							...reasoning.map((thinking) => ({
								type: "thinking_delta",
								thinking,
							})),
							{ type: "signature_delta", signature: SIGNATURE },
						],
					},
				]
			: []),
		...serverBlocks(turnOf).map((block) =>
			block.input
				? {
						start: { ...block, input: {} },
						deltas: ["", ...pieces(block.input)].map((part) => ({
							type: "input_json_delta",
							partial_json: part,
						})),
					}
				: { start: block, deltas: [] },
		),
		...(text.length
			? [
					{
						start: {
							...(searches.length > 0 && { citations: [] }),
							type: "text",
							text: "",
						},
						deltas: [
							...anthropicCitations(searches).map((citation) => ({
								type: "citations_delta",
								citation,
							})),
							...text.map((part) => ({ type: "text_delta", text: part })),
						],
					},
				]
			: []),
		...tools.map(({ id, name, input }) => ({
			start: { type: "tool_use", id: `toolu_01Parity${id}`, name, input: {} },
			deltas: ["", ...pieces(input)].map((part) => ({
				type: "input_json_delta",
				partial_json: part,
			})),
		})),
	];
	const event = (type, data) => sse({ type, ...data }, type);
	return [
		event("message_start", {
			message: anthropicMessage(model, {
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: usage ? anthropicUsage(usage, 3) : undefined,
			}),
		}),
		...blocks.flatMap(({ start, deltas }, index) => [
			event("content_block_start", { index, content_block: start }),
			...(index === 0 ? [event("ping")] : []),
			...deltas.map((delta) => event("content_block_delta", { index, delta })),
			event("content_block_stop", { index }),
		]),
		event("message_delta", {
			delta: { stop_reason: ANTHROPIC_FINISH[finish], stop_sequence: null },
			usage: usage
				? { output_tokens: usage.output, ...searchCount(searches) }
				: undefined,
		}),
		event("message_stop"),
	];
}

// Google generateContent -----------------------------------------------------------------------

const GOOGLE_FINISH = {
	stop: "STOP",
	tools: "STOP",
	length: "MAX_TOKENS",
	filter: "SAFETY",
};

const googleUsage = (usage) =>
	usage && {
		promptTokenCount: usage.input,
		candidatesTokenCount: usage.output - usage.reasoning,
		totalTokenCount: usage.input + usage.output,
		cachedContentTokenCount: usage.cacheRead || undefined,
		promptTokensDetails: [
			{ modality: "TEXT", tokenCount: usage.input },
			...(usage.pictures
				? [{ modality: "IMAGE", tokenCount: usage.pictures }]
				: []),
			...(usage.audio ? [{ modality: "AUDIO", tokenCount: usage.audio }] : []),
		],
		cacheTokensDetails: usage.cachedAudio && [
			{ modality: "AUDIO", tokenCount: usage.cachedAudio },
		],
		candidatesTokensDetails: usage.image && [
			{ modality: "IMAGE", tokenCount: usage.image },
		],
		thoughtsTokenCount: usage.reasoning || undefined,
		trafficType: usage.traffic,
		serviceTier: usage.tier,
	};

function googleParts({ text, reasoning, tools, images }) {
	return [
		...reasoning.map((part) => ({ text: part, thought: true })),
		...text.slice(0, 1).map((part) => ({ text: part })),
		...images.map(({ data, type = "image/png", isDraft }) => ({
			inlineData: { mimeType: type, data },
			...(isDraft && { thought: true }),
		})),
		...text.slice(1).map((part) => ({ text: part })),
		// Only the first of several parallel calls carries the signature.
		...tools.map(({ name, input }, index) => ({
			functionCall: { name, args: input },
			...(index === 0 && { thoughtSignature: SIGNATURE }),
		})),
	];
}

const grounding = (searches) =>
	searches.length > 0 && {
		groundingMetadata: {
			webSearchQueries: searches.map(({ query }) => query),
			searchEntryPoint: { renderedContent: "<div></div>" },
			groundingChunks: pagesOf(searches).map(({ url, title }) => ({
				web: { uri: url, title },
			})),
			groundingSupports: [
				{
					segment: { startIndex: 0, endIndex: 5, text: "Hello" },
					groundingChunkIndices: [0],
				},
			],
		},
	};

const googleAnswer = (model, parts, usage, finish, searches = []) => ({
	candidates: [
		{
			content: { parts, role: "model" },
			...(finish && { finishReason: GOOGLE_FINISH[finish] }),
			...grounding(searches),
			index: 0,
		},
	],
	usageMetadata: googleUsage(usage),
	modelVersion: model,
	responseId: "parity-response-0001",
});

function googleBody({ model }, turnOf) {
	const { text, reasoning, tools, images, searches, usage, finish } = turnOf;
	const joined = {
		text: text.length ? [text.join("")] : [],
		reasoning: reasoning.length ? [reasoning.join("")] : [],
		tools,
		images,
	};
	return googleAnswer(model, googleParts(joined), usage, finish, searches);
}

function googleEvents({ model }, turnOf) {
	const parts = googleParts(turnOf);
	const { searches, usage, finish } = turnOf;
	const early = usage && { ...usage, output: usage.reasoning };
	return [
		...parts.map((part) => googleAnswer(model, [part], early)),
		googleAnswer(model, [{ text: "" }], usage, finish, searches),
	].map((item) => sse(item).replaceAll("\n", "\r\n"));
}

// OpenAI Responses -----------------------------------------------------------------------------

function responsesUsage(host, usage) {
	return {
		input_tokens: usage.input,
		input_tokens_details: {
			cached_tokens: usage.cacheRead,
			...(host.includes("sakana") && {
				orchestration_input_tokens: 40,
				orchestration_input_cached_tokens: 8,
			}),
		},
		output_tokens: usage.output,
		output_tokens_details: {
			reasoning_tokens: usage.reasoning,
			...(host.includes("sakana") && { orchestration_output_tokens: 12 }),
		},
		total_tokens: usage.input + usage.output,
	};
}

function responsesObject({ model, host }, turnOf, status, output = []) {
	const { usage, finish } = turnOf;
	const isCut = finish === "length" || finish === "filter";
	const done = status === "completed";
	return {
		id: "resp_parity0001",
		object: "response",
		created_at: CREATED,
		status: done && isCut ? "incomplete" : status,
		...(usage?.tier && { service_tier: usage.tier }),
		error: null,
		incomplete_details:
			done && isCut
				? {
						reason:
							finish === "length" ? "max_output_tokens" : "content_filter",
					}
				: null,
		instructions: null,
		max_output_tokens: null,
		model,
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
		usage: done && usage ? responsesUsage(host, usage) : null,
		user: null,
		metadata: {},
	};
}

/** Perplexity searches before it answers and says what it found. */
const SEARCH_RESULTS = {
	type: "search_results",
	queries: ["weather Zürich"],
	results: [
		{
			id: 1,
			url: "https://example.com/weather?q=z%C3%BCrich",
			title: "Weather in Zürich",
			snippet: "21 °C, sunny.",
			date: "2026-06-01",
			last_updated: "2026-06-02",
			source: "web",
		},
		{ id: 2, url: "https://example.org/", title: "", snippet: "" },
	],
};

function responsesItems({ json, host }, { text, reasoning, tools, searches }) {
	const listsSources = json.include?.includes("web_search_call.action.sources");
	return [
		...(host.includes("perplexity") ? [SEARCH_RESULTS] : []),
		...searches.map(({ query, pages = [] }, index) => ({
			id: `ws_parity${index}`,
			type: "web_search_call",
			status: "completed",
			action: {
				type: "search",
				query,
				...(listsSources && {
					sources: pages.map(({ url }) => ({ type: "url", url })),
				}),
			},
		})),
		...(reasoning.length
			? [
					{
						id: "rs_parity0001",
						type: "reasoning",
						...(json.include?.includes("reasoning.encrypted_content") && {
							encrypted_content: SIGNATURE,
						}),
						summary: [{ type: "summary_text", text: reasoning.join("") }],
					},
				]
			: []),
		...(text.length
			? [
					{
						id: "msg_parity0001",
						type: "message",
						status: "completed",
						content: [
							{
								type: "output_text",
								annotations: citedOf(searches).map(({ url, title }, index) => ({
									type: "url_citation",
									end_index: index + 5,
									start_index: index,
									title,
									url,
								})),
								logprobs: [],
								text: text.join(""),
							},
						],
						role: "assistant",
					},
				]
			: []),
		...tools.map(({ id, name, input }) => ({
			id: `fc_parity${id}`,
			type: "function_call",
			status: "completed",
			arguments: JSON.stringify(input),
			call_id: `call_parity${id}`,
			name,
		})),
	];
}

const responsesBody = (request, turnOf) =>
	responsesObject(
		request,
		turnOf,
		"completed",
		responsesItems(request, turnOf),
	);

function responsesEvents(request, turnOf) {
	const items = responsesItems(request, turnOf);
	const list = [];
	const send = (type, data) =>
		list.push(sse({ type, sequence_number: list.length, ...data }, type));
	const opening = responsesObject(request, turnOf, "in_progress");
	send("response.created", { response: opening });
	send("response.in_progress", { response: opening });
	for (const [index, item] of items.entries()) {
		const at = { item_id: item.id, output_index: index };
		const added = (more) =>
			send("response.output_item.added", {
				output_index: index,
				item: { ...item, ...more },
			});
		if (item.type === "reasoning") {
			const part = { type: "summary_text", text: item.summary[0].text };
			const inPart = { ...at, summary_index: 0 };
			added({ summary: [] });
			send("response.reasoning_summary_part.added", {
				...inPart,
				part: { ...part, text: "" },
			});
			for (const delta of turnOf.reasoning) {
				send("response.reasoning_summary_text.delta", { ...inPart, delta });
			}
			send("response.reasoning_summary_text.done", {
				...inPart,
				text: part.text,
			});
			send("response.reasoning_summary_part.done", { ...inPart, part });
		} else if (item.type === "message") {
			const [part] = item.content;
			const inPart = { ...at, content_index: 0 };
			added({ status: "in_progress", content: [] });
			send("response.content_part.added", {
				...inPart,
				part: { ...part, text: "", annotations: [] },
			});
			for (const delta of turnOf.text) {
				send("response.output_text.delta", { ...inPart, delta, logprobs: [] });
			}
			for (const [place, annotation] of part.annotations.entries()) {
				send("response.output_text.annotation.added", {
					...inPart,
					annotation_index: place,
					annotation,
				});
			}
			send("response.output_text.done", {
				...inPart,
				text: part.text,
				logprobs: [],
			});
			send("response.content_part.done", { ...inPart, part });
		} else if (item === SEARCH_RESULTS) {
			added({});
		} else if (item.type === "web_search_call") {
			added({ status: "in_progress", action: undefined });
			for (const phase of ["in_progress", "searching", "completed"]) {
				send(`response.web_search_call.${phase}`, at);
			}
		} else {
			added({ status: "in_progress", arguments: "" });
			for (const delta of pieces(JSON.parse(item.arguments))) {
				send("response.function_call_arguments.delta", { ...at, delta });
			}
			send("response.function_call_arguments.done", {
				...at,
				arguments: item.arguments,
			});
		}
		send("response.output_item.done", { output_index: index, item });
	}
	const closing = responsesObject(request, turnOf, "completed", items);
	send(`response.${closing.status}`, { response: closing });
	return list;
}

// Bedrock Converse -----------------------------------------------------------------------------

const CONVERSE_FINISH = {
	stop: "end_turn",
	tools: "tool_use",
	length: "max_tokens",
	filter: "guardrail_intervened",
};

const converseUsage = (usage) =>
	usage && {
		inputTokens: usage.input - usage.cacheRead - usage.cacheWrite,
		outputTokens: usage.output,
		totalTokens: usage.input + usage.output,
		cacheReadInputTokens: usage.cacheRead,
		cacheWriteInputTokens: usage.cacheWrite,
		cacheDetails: [{ inputTokens: usage.cacheWrite, ttl: "5m" }],
	};

function converseBody(_, { text, reasoning, tools, usage, finish }) {
	return {
		metrics: { latencyMs: 421 },
		output: {
			message: {
				content: [
					...(reasoning.length
						? [
								{
									reasoningContent: {
										reasoningText: {
											signature: SIGNATURE,
											text: reasoning.join(""),
										},
									},
								},
							]
						: []),
					...(text.length ? [{ text: text.join("") }] : []),
					...tools.map(({ id, name, input }) => ({
						toolUse: { input, name, toolUseId: `tooluse_parity${id}` },
					})),
				],
				role: "assistant",
			},
		},
		stopReason: CONVERSE_FINISH[finish],
		usage: converseUsage(usage),
	};
}

/** One message of the binary event stream: lengths, checksums and string headers around JSON. */
export function awsMessage(headers, payload) {
	const names = Object.entries(headers).map(([name, value]) => {
		const [key, text] = [Buffer.from(name), Buffer.from(value)];
		const head = Buffer.from([key.length, ...key, 7, 0, 0]);
		head.writeUInt16BE(text.length, head.length - 2);
		return Buffer.concat([head, text]);
	});
	const block = Buffer.concat(names);
	const body = Buffer.isBuffer(payload)
		? payload
		: Buffer.from(JSON.stringify(payload));
	const prelude = Buffer.alloc(12);
	prelude.writeUInt32BE(block.length + body.length + 16, 0);
	prelude.writeUInt32BE(block.length, 4);
	prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
	const message = Buffer.concat([prelude, block, body]);
	const checksum = Buffer.alloc(4);
	checksum.writeUInt32BE(crc32(message));
	return Buffer.concat([message, checksum]);
}

const converseEvent = (type, payload) =>
	awsMessage(
		{
			":event-type": type,
			":content-type": "application/json",
			":message-type": "event",
		},
		{ ...payload, p: "abcdefghijklm" },
	);

function converseEvents(_, { text, reasoning, tools, usage, finish }) {
	const blocks = [
		...(reasoning.length
			? [
					[
						...reasoning.map((part) => ({ reasoningContent: { text: part } })),
						{ reasoningContent: { signature: SIGNATURE } },
					],
				]
			: []),
		...(text.length ? [text.map((part) => ({ text: part }))] : []),
	];
	const deltas = (list, contentBlockIndex) => [
		...list.map((delta) =>
			converseEvent("contentBlockDelta", { contentBlockIndex, delta }),
		),
		converseEvent("contentBlockStop", { contentBlockIndex }),
	];
	return [
		converseEvent("messageStart", { role: "assistant" }),
		...blocks.flatMap(deltas),
		...tools.flatMap(({ id, name, input }, index) => [
			converseEvent("contentBlockStart", {
				contentBlockIndex: blocks.length + index,
				start: { toolUse: { name, toolUseId: `tooluse_parity${id}` } },
			}),
			...deltas(
				pieces(input).map((part) => ({ toolUse: { input: part } })),
				blocks.length + index,
			),
		]),
		converseEvent("messageStop", { stopReason: CONVERSE_FINISH[finish] }),
		converseEvent("metadata", {
			metrics: { latencyMs: 512 },
			usage: converseUsage(usage),
		}),
	];
}

// Errors ---------------------------------------------------------------------------------------

/** [Anthropic, Google, Bedrock] name of a status; each API falls back to its own server error. */
const ERROR_NAMES = {
	400: ["invalid_request_error", "INVALID_ARGUMENT", "ValidationException"],
	401: [
		"authentication_error",
		"UNAUTHENTICATED",
		"UnrecognizedClientException",
	],
	402: ["billing_error", "FAILED_PRECONDITION", "AccessDeniedException"],
	403: ["permission_error", "PERMISSION_DENIED", "AccessDeniedException"],
	404: ["not_found_error", "NOT_FOUND", "ResourceNotFoundException"],
	408: ["timeout_error", "DEADLINE_EXCEEDED", "ModelTimeoutException"],
	413: ["request_too_large", "INVALID_ARGUMENT", "ValidationException"],
	429: ["rate_limit_error", "RESOURCE_EXHAUSTED", "ThrottlingException"],
	503: ["api_error", "UNAVAILABLE", "ServiceUnavailableException"],
	529: ["overloaded_error", "UNAVAILABLE", "ServiceUnavailableException"],
};
const SERVER_ERROR = ["api_error", "INTERNAL", "InternalServerException"];

/** An error as each API words it: { body, headers }. */
function errorOf(format, status, message, code) {
	const [anthropicName, googleName, converseName] =
		ERROR_NAMES[status] ?? SERVER_ERROR;
	switch (format) {
		case "anthropic":
			return {
				body: {
					type: "error",
					error: { type: anthropicName, message },
					request_id: "req_01Parity",
				},
			};
		case "google":
			return { body: { error: { code: status, message, status: googleName } } };
		case "interactions":
			return { body: { error: { message, code: googleName.toLowerCase() } } };
		case "converse":
			return {
				body: { message },
				headers: { "x-amzn-errortype": converseName },
			};
		default:
			return {
				body: {
					error: {
						message,
						type: status >= 500 ? "server_error" : "invalid_request_error",
						param: null,
						code,
					},
				},
			};
	}
}

/** An error in the middle of a stream that started well. */
function errorEvent(format, status, message, code) {
	const { body, headers } = errorOf(format, status, message, code);
	switch (format) {
		case "anthropic":
			return sse(body, "error");
		case "google":
			return sse(body).replaceAll("\n", "\r\n");
		case "interactions":
			return sse({ event_type: "error", ...body }, "error");
		case "responses":
			return sse(
				{ type: "error", sequence_number: 3, code, message, param: null },
				"error",
			);
		case "converse": {
			const name = headers["x-amzn-errortype"];
			return awsMessage(
				{
					":exception-type": name[0].toLowerCase() + name.slice(1),
					":content-type": "application/json",
					":message-type": "exception",
				},
				body,
			);
		}
		default:
			return sse(body);
	}
}

// Answers --------------------------------------------------------------------------------------

const FORMATS = {
	chat: { body: chatBody, events: chatEvents },
	anthropic: { body: anthropicBody, events: anthropicEvents },
	google: { body: googleBody, events: googleEvents },
	interactions: { body: interactionBody, events: interactionEvents },
	responses: { body: responsesBody, events: responsesEvents },
	converse: { body: converseBody, events: converseEvents },
};

/** Which API a request speaks, whether it wants a stream, and the model it names. */
export function requestOf({ req, json, target }) {
	const [path] = req.url.split("?");
	const named = decodeURIComponent(
		/\/(?:models|model|deployments)\/([^/:]+(?::\d+)?)/.exec(path)?.[1] ?? "",
	);
	const known = { host: target.host, json, model: json.model ?? named };
	if (/:(?:streamGenerateContent|generateContent)$/.test(path)) {
		return {
			...known,
			format: "google",
			isStream: path.includes(":stream"),
		};
	}
	if (path.endsWith("/interactions")) {
		return {
			...known,
			format: "interactions",
			isStream: json.stream === true,
		};
	}
	if (/\/converse(?:-stream)?$/.test(path)) {
		return {
			...known,
			format: "converse",
			isStream: path.endsWith("-stream"),
		};
	}
	const isStream = Boolean(json.stream);
	if (/(?:\/messages|:rawPredict|:streamRawPredict)$/.test(path)) {
		return { ...known, format: "anthropic", isStream };
	}
	if (/\/(?:responses|agent)$/.test(path)) {
		return { ...known, format: "responses", isStream };
	}
	return { ...known, format: "chat", isStream };
}

const STREAM_TYPE = { converse: "application/vnd.amazon.eventstream" };

const streamHeaders = (format) =>
	STREAM_TYPE[format] ? { "content-type": STREAM_TYPE[format] } : {};

const join = (events) =>
	Buffer.concat(events.map((event) => Buffer.from(event)));

/**
 * Answers with a turn in the format of the request. The other options are those of `stream` and
 * `reply`: `size` cuts a stream into pieces of so many bytes, `delayMs` keeps the caller waiting.
 * `breakWith` { after, status, message } puts an error event after that many events and ends there.
 */
export function speak(options = {}, { breakWith, ...delivery } = {}) {
	const spoken = turn(options);
	return (call) => {
		const request = requestOf(call);
		const { body, events } = FORMATS[request.format];
		if (!request.isStream) {
			return reply(body(request, spoken), delivery)(call);
		}
		let list = events(request, spoken);
		if (breakWith) {
			const { after, status, message, code = null } = breakWith;
			list = [
				...list.slice(0, after),
				errorEvent(request.format, status, message, code),
			];
		}
		return stream(join(list), {
			...delivery,
			headers: { ...streamHeaders(request.format), ...delivery.headers },
		})(call);
	};
}

/** Begins like `speak` and says no more after so many events, or in the middle of an answer in one piece. */
export function halt(options, after) {
	const spoken = turn(options);
	return (call) => {
		const request = requestOf(call);
		const { body, events } = FORMATS[request.format];
		if (request.isStream) {
			call.res.writeHead(200, {
				"content-type": "text/event-stream",
				...streamHeaders(request.format),
			});
			call.res.write(join(events(request, spoken).slice(0, after)));
			return;
		}
		const bytes = Buffer.from(JSON.stringify(body(request, spoken)));
		call.res.writeHead(200, {
			"content-type": "application/json",
			"content-length": bytes.length,
		});
		call.res.write(bytes.subarray(0, bytes.length / 2));
	};
}

/** Fails with a status, worded as the API of the request words it. */
export function fail(
	status,
	message = `Scripted failure ${status}`,
	{ code = null, ...delivery } = {},
) {
	return (call) => {
		const { format } = requestOf(call);
		const { body, headers } = errorOf(format, status, message, code);
		return reply(body, {
			status,
			...delivery,
			headers: { ...headers, ...delivery.headers },
		})(call);
	};
}

/** Accepts the request with status 200 and then says it failed: in the body, or as the first event. */
export function failInside(status, message = `Scripted failure ${status}`) {
	return (call) => {
		const { format, isStream } = requestOf(call);
		return isStream
			? stream(errorEvent(format, status, message, null), {
					headers: streamHeaders(format),
				})(call)
			: reply(errorOf(format, status, message, null).body)(call);
	};
}

/** Status 200 without a word: no content, and an output of zero tokens. */
export const sayNothing = () =>
	speak({ text: [], usage: { output: 0 }, finish: "stop" });

/** Google's answer to the signed request of a service account. */
export const accessToken = reply({
	access_token: "ya29.parity-access-token",
	expires_in: 3599,
	token_type: "Bearer",
});

/** Picks an answer by the host that was called: the first matching key, or `other`. */
export const byHost = (answers, other) => (call) => {
	const key = Object.keys(answers).find((part) =>
		call.target.host.includes(part),
	);
	return (key ? answers[key] : other)(call);
};

// Google Interactions --------------------------------------------------------------------------

/** `failed` stands for a model that a filter stopped: the API has no word of its own for it. */
const INTERACTION_STATUS = {
	stop: "completed",
	tools: "requires_action",
	length: "incomplete",
	filter: "failed",
};

/**
 * Google's Interactions API. Every thing said is a step: thoughts with their signature, calls, and texts, which a stream
 * opens, fills and closes one after the other. A model that was stopped says so by the status of the whole.
 */
function interactionSteps({ text, reasoning, tools, searches }) {
	const thinks = reasoning.length > 0 || tools.length > 0;
	return [
		...(thinks
			? [
					{
						type: "thought",
						signature: SIGNATURE,
						summary: reasoning.map((part) => ({ type: "text", text: part })),
					},
				]
			: []),
		...searches.map(({ query }) => ({
			type: "google_search_call",
			arguments: { queries: [query] },
		})),
		...(text.length
			? [
					{
						type: "model_output",
						content: text.map((part) => ({ type: "text", text: part })),
					},
				]
			: []),
		...tools.map(({ id, name, input }) => ({
			type: "function_call",
			id,
			name,
			arguments: input,
		})),
	];
}
function interactionUsage(usage) {
	return (
		usage && {
			total_input_tokens: usage.input,
			input_tokens_by_modality: [
				{ modality: "text", tokens: usage.input },
				...(usage.audio ? [{ modality: "audio", tokens: usage.audio }] : []),
			],
			total_cached_tokens: usage.cacheRead || undefined,
			cached_tokens_by_modality: usage.cachedAudio && [
				{ modality: "audio", tokens: usage.cachedAudio },
			],
			total_output_tokens: usage.output - usage.reasoning,
			total_thought_tokens: usage.reasoning || undefined,
			total_tokens: usage.input + usage.output,
		}
	);
}
function interactionOf({ model }, { usage, finish }, status, more) {
	return {
		id: "v1_parity0001",
		object: "interaction",
		model,
		status: status ?? INTERACTION_STATUS[finish],
		...more,
		usage: interactionUsage(usage),
		service_tier: usage?.tier,
	};
}
function interactionBody(request, turnOf) {
	return interactionOf(request, turnOf, undefined, {
		steps: interactionSteps({
			...turnOf,
			text: turnOf.text.length ? [turnOf.text.join("")] : [],
		}),
	});
}
function interactionEvents(request, turnOf) {
	const event = (event_type, more) => sse({ event_type, ...more }, event_type);
	const steps = interactionSteps(turnOf);
	return [
		event("interaction.created", {
			interaction: interactionOf(request, { finish: "stop" }, "in_progress"),
		}),
		...steps.flatMap(({ type, ...step }, index) => {
			const deltas = {
				thought: () => [
					...step.summary.map((content) => ({
						type: "thought_summary",
						content,
					})),
					{ type: "thought_signature", signature: step.signature },
				],
				model_output: () => step.content,
				function_call: () =>
					pieces(step.arguments).map((part) => ({
						type: "arguments_delta",
						arguments: part,
					})),
			};
			const { id, name } = step;
			return [
				event("step.start", { index, step: { type, id, name } }),
				...(deltas[type]?.() ?? []).map((delta) =>
					event("step.delta", { index, delta }),
				),
				event("step.stop", { index }),
			];
		}),
		event("interaction.completed", {
			interaction: interactionOf(request, turnOf),
		}),
		sse("[DONE]", "done"),
	];
}
