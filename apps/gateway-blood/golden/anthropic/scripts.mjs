// What a scripted Anthropic provider says. Each entry is one case of the golden tests: whole answers
// as the JSON body, streams as the list of payloads (or the raw text of the stream).

const usage = {
	input_tokens: 27,
	cache_creation_input_tokens: 0,
	cache_read_input_tokens: 0,
	output_tokens: 9,
};

const answer = (content, over = {}) => ({
	id: "msg_01",
	type: "message",
	role: "assistant",
	model: "claude",
	content,
	stop_reason: "end_turn",
	stop_sequence: null,
	usage,
	...over,
});
const text = (value, over = {}) => ({ type: "text", text: value, ...over });
const thought = (value, signature = "c2lnbmF0dXJl") => ({
	type: "thinking",
	thinking: value,
	signature,
});
const call = (id, name, input) => ({ type: "tool_use", id, name, input });
const quoted = 'Ünïcödé 😀 "quoted"\n\\ back\tslash \u2028 </x>';

/** Whole answers. */
export const answers = {
	plain: answer([text("Hi there")]),
	unicode: answer([text(quoted)]),
	parts: answer([text("One. "), text("Two."), text("")]),
	thinking: answer([thought("Let me see."), text("Hi there")]),
	thoughts: answer([
		thought("First."),
		{ type: "redacted_thinking", data: "cmVkYWN0ZWQ=" },
		thought(quoted, "c2ln"),
		text("Hi there"),
	]),
	unsigned: answer([
		{ type: "thinking", thinking: "No signature." },
		text("Hi there"),
	]),
	silentThought: answer([thought("", "c2ln"), text("Hi there")]),
	lateThought: answer([text("Hi "), thought("Hm."), text("there")]),
	thoughtOnly: answer([thought("Just thinking.")], {
		stop_reason: "max_tokens",
	}),
	countedThought: answer([thought("Let me see."), text("Hi there")], {
		usage: { ...usage, output_tokens_details: { thinking_tokens: 5 } },
	}),
	countedOutside: answer([thought("Let me see."), text("Hi there")], {
		usage: { ...usage, reasoning_output_tokens: 4 },
	}),
	zeroThought: answer([thought("Let me see."), text("Hi there")], {
		usage: { ...usage, output_tokens_details: { thinking_tokens: 0 } },
	}),
	nullThought: answer([text("Hi there")], {
		usage: { ...usage, output_tokens_details: null },
	}),
	call: answer(
		[
			text("Looking."),
			call("toolu_1", "get_weather", { city: "Paris", days: 3 }),
		],
		{ stop_reason: "tool_use" },
	),
	calls: answer(
		[
			thought("Two cities."),
			call("toolu_1", "get_weather", {
				city: "Zürich 😀",
				nested: { b: [1, 2.5, 1e21, null, true], 2: "two", 1: "one" },
			}),
			call("toolu_2", "get_time", {}),
		],
		{ stop_reason: "tool_use" },
	),
	callNoInput: answer([{ type: "tool_use", id: "toolu_1", name: "ping" }], {
		stop_reason: "tool_use",
	}),
	callEndTurn: answer([call("toolu_1", "get_weather", { city: "Paris" })]),
	length: answer([text("Hi th")], { stop_reason: "max_tokens" }),
	stopSequence: answer([text("Hi")], {
		stop_reason: "stop_sequence",
		stop_sequence: "\n\n",
	}),
	pause: answer([text("Wait")], { stop_reason: "pause_turn" }),
	contextFull: answer([text("Hi th")], {
		stop_reason: "model_context_window_exceeded",
	}),
	refusal: answer([text("I can't help with that.")], {
		stop_reason: "refusal",
		stop_details: { type: "refusal", category: null },
	}),
	refusalSilent: answer([], {
		stop_reason: "refusal",
		usage: { ...usage, output_tokens: 0 },
	}),
	refusalCounted: answer([], { stop_reason: "refusal" }),
	noReason: answer([text("Hi there")], { stop_reason: null }),
	noReasonCall: answer([call("toolu_1", "get_weather", { city: "Paris" })], {
		stop_reason: null,
	}),
	cacheRead: answer([text("Hi there")], {
		usage: { ...usage, cache_read_input_tokens: 2000 },
	}),
	cacheWrite: answer([text("Hi there")], {
		usage: {
			...usage,
			cache_creation_input_tokens: 3000,
			cache_read_input_tokens: 100,
			cache_creation: {
				ephemeral_5m_input_tokens: 3000,
				ephemeral_1h_input_tokens: 0,
			},
		},
	}),
	cacheWriteBoth: answer([text("Hi there")], {
		usage: {
			...usage,
			cache_creation_input_tokens: 3000,
			cache_creation: {
				ephemeral_5m_input_tokens: 1000,
				ephemeral_1h_input_tokens: 2000,
			},
		},
	}),
	cacheWriteHour: answer([text("Hi there")], {
		usage: {
			...usage,
			cache_creation_input_tokens: 2000,
			cache_creation: { ephemeral_1h_input_tokens: 2000 },
		},
	}),
	cacheWriteBare: answer([text("Hi there")], {
		usage: {
			input_tokens: 3,
			output_tokens: 2,
			cache_creation_input_tokens: 9,
		},
	}),
	cacheNull: answer([text("Hi there")], {
		usage: {
			input_tokens: 3,
			output_tokens: 2,
			cache_creation_input_tokens: null,
			cache_read_input_tokens: null,
		},
	}),
	bareUsage: answer([text("Hi there")], {
		usage: { input_tokens: 3, output_tokens: 2 },
	}),
	noUsage: answer([text("Hi there")], { usage: undefined }),
	nullUsage: answer([text("Hi there")], { usage: null }),
	zeroUsage: answer([text("Hi there")], {
		usage: { input_tokens: 0, output_tokens: 0 },
	}),
	noOutputCount: answer([text("Hi there")], { usage: { input_tokens: 5 } }),
	noCountCall: answer([call("toolu_1", "get_weather", { city: "Paris" })], {
		stop_reason: "tool_use",
		usage: undefined,
	}),
	empty: answer([], { usage: { input_tokens: 5, output_tokens: 0 } }),
	emptyCounted: answer([]),
	blank: answer([text(" \n")], {
		usage: { input_tokens: 5, output_tokens: 0 },
	}),
	emptyLength: answer([], {
		stop_reason: "max_tokens",
		usage: { input_tokens: 5, output_tokens: 0 },
	}),
	noContent: answer(undefined),
	nullContent: answer(null),
	nullCitations: answer([text("Hi there", { citations: null })]),
	emptyCitations: answer([text("Hi there", { citations: [] })]),
	extra: answer([text("Hi there")], {
		context_management: null,
		container: null,
		usage: { ...usage, service_tier: "standard", inference_geo: "global" },
	}),
	error: { type: "error", error: { type: "api_error", message: "Broken" } },
};

const start = (over = {}, message = {}) => ({
	type: "message_start",
	message: {
		id: "msg_01",
		type: "message",
		role: "assistant",
		model: "claude",
		content: [],
		stop_reason: null,
		stop_sequence: null,
		usage: { ...usage, output_tokens: 1, ...over },
		...message,
	},
});
const open = (index, block) => ({
	type: "content_block_start",
	index,
	content_block: block,
});
const delta = (index, value) => ({
	type: "content_block_delta",
	index,
	delta: value,
});
const close = (index) => ({ type: "content_block_stop", index });
const says = (index, ...pieces) => [
	open(index, { type: "text", text: "" }),
	...pieces.map((value) => delta(index, { type: "text_delta", text: value })),
	close(index),
];
const thinks = (index, signature, ...pieces) => [
	open(index, { type: "thinking", thinking: "", signature: "" }),
	...pieces.map((value) =>
		delta(index, { type: "thinking_delta", thinking: value }),
	),
	...(signature === null
		? []
		: [delta(index, { type: "signature_delta", signature })]),
	close(index),
];
const calls = (index, id, name, ...pieces) => [
	open(index, { type: "tool_use", id, name, input: {} }),
	...pieces.map((value) =>
		delta(index, { type: "input_json_delta", partial_json: value }),
	),
	close(index),
];
const end = (reason = "end_turn", over = {}, more = {}) => ({
	type: "message_delta",
	delta: { stop_reason: reason, stop_sequence: null, ...more },
	usage: { output_tokens: 9, ...over },
});
const stop = { type: "message_stop" };
const ping = { type: "ping" };
const hi = says(0, "Hi", " there");

/** Streams, one event per entry. */
export const streams = {
	plain: [start(), ping, ...hi, end(), stop],
	unicode: [start(), ...says(0, quoted, "é", "\n"), end(), stop],
	parts: [start(), ...says(0, "One. "), ...says(1, "Two."), end(), stop],
	fullEnd: [
		start(),
		...hi,
		end("end_turn", { ...usage, output_tokens: 9 }),
		stop,
	],
	thinking: [
		start(),
		...thinks(0, "c2lnbmF0dXJl", "Let me", " see."),
		...says(1, "Hi", " there"),
		end("end_turn", { output_tokens_details: { thinking_tokens: 5 } }),
		stop,
	],
	thoughts: [
		start(),
		...thinks(0, "c2ln", quoted),
		open(1, { type: "redacted_thinking", data: "cmVkYWN0ZWQ=" }),
		close(1),
		...thinks(2, "c2lnMg==", "More."),
		...says(3, "Hi there"),
		end(),
		stop,
	],
	silentThought: [start(), ...thinks(0, "c2ln"), ...says(1, "Hi"), end(), stop],
	unsigned: [start(), ...thinks(0, null, "Hm."), ...says(1, "Hi"), end(), stop],
	emptyThought: [
		start(),
		...thinks(0, "c2ln", "", "Hm."),
		...says(1, "Hi"),
		end(),
		stop,
	],
	thoughtOnly: [
		start(),
		...thinks(0, "c2ln", "Just thinking."),
		end("max_tokens"),
		stop,
	],
	countedOutside: [
		start(),
		...thinks(0, "c2ln", "Hm."),
		...says(1, "Hi"),
		end("end_turn", { reasoning_output_tokens: 4 }),
		stop,
	],
	call: [
		start(),
		...calls(0, "toolu_1", "get_weather", "", '{"city"', ': "Paris"}'),
		end("tool_use"),
		stop,
	],
	textCall: [
		start(),
		...says(0, "Looking."),
		...calls(1, "toolu_1", "get_weather", "", '{"city": "Zür', 'ich 😀\\n"}'),
		end("tool_use"),
		stop,
	],
	textCalls: [
		start(),
		...thinks(0, "c2ln", "Two cities."),
		...says(1, "Looking."),
		...calls(2, "toolu_1", "get_weather", "", '{"city": "Paris"}'),
		...calls(3, "toolu_2", "get_time", '{"zone":', ' "CET"}'),
		end("tool_use"),
		stop,
	],
	calls: [
		start(),
		...calls(0, "toolu_1", "get_weather", "", '{"city": "Paris"}'),
		...calls(1, "toolu_2", "get_time", ""),
		end("tool_use"),
		stop,
	],
	callsApart: [
		start(),
		...calls(1, "toolu_1", "get_weather", '{"a": 1}'),
		...says(2, "And"),
		...calls(3, "toolu_2", "get_time", '{"b": 2}'),
		end("tool_use"),
		stop,
	],
	callMixed: [
		start(),
		open(0, { type: "tool_use", id: "toolu_1", name: "one", input: {} }),
		open(1, { type: "tool_use", id: "toolu_2", name: "two", input: {} }),
		delta(1, { type: "input_json_delta", partial_json: '{"b"' }),
		delta(0, { type: "input_json_delta", partial_json: '{"a"' }),
		delta(1, { type: "input_json_delta", partial_json: ": 2}" }),
		delta(0, { type: "input_json_delta", partial_json: ": 1}" }),
		close(0),
		close(1),
		end("tool_use"),
		stop,
	],
	callOrphan: [
		start(),
		...says(0, "Hi"),
		delta(1, { type: "input_json_delta", partial_json: '{"a": 1}' }),
		end(),
		stop,
	],
	callOrphanEmpty: [
		start(),
		...says(0, "Hi"),
		delta(1, { type: "input_json_delta", partial_json: "" }),
		delta(1, { type: "input_json_delta" }),
		end(),
		stop,
	],
	callFar: [
		start(),
		...calls(5000, "toolu_1", "get_weather", '{"city"', ': "Oslo"}'),
		...calls(123456789, "toolu_2", "get_time", '{"b": 2}'),
		end("tool_use"),
		stop,
	],
	callRepeated: [
		start(),
		...calls(0, "toolu_1", "get_weather", '{"city": "Oslo"}'),
		...calls(1, "toolu_2", "get_time", '{"b"'),
		...calls(0, "toolu_1", "get_time", "", '{"a"', ": 1}"),
		delta(1, { type: "input_json_delta", partial_json: ": 2}" }),
		end("tool_use"),
		stop,
	],
	callReplaced: [
		start(),
		...calls(0, "toolu_1", "get_weather", '{"city": "Oslo"}'),
		...calls(0, "toolu_2", "get_time", '{"b": 2}'),
		end("tool_use"),
		stop,
	],
	callLate: [
		start(),
		...says(0, "Hi"),
		delta(1, { type: "input_json_delta", partial_json: '{"a": 1}' }),
		...calls(1, "toolu_1", "get_weather", '{"city": "Oslo"}'),
		...calls(1, "toolu_2", "get_time", '{"b": 2}'),
		...calls(3, "toolu_3", "get_time", '{"c": 3}'),
		...calls(3, "toolu_4", "get_time", '{"d": 4}'),
		end("tool_use"),
		stop,
	],
	callSameId: [
		start(),
		...calls(0, "toolu_1", "get_weather", '{"city"'),
		...calls(1, "toolu_1", "get_weather", '{"b": 2}'),
		delta(0, { type: "input_json_delta", partial_json: ': "Oslo"}' }),
		end("tool_use"),
		stop,
	],
	callNoId: [
		start(),
		...calls(0, undefined, "get_weather", '{"city"', ': "Oslo"}'),
		...calls(1, null, "get_time", "", '{"b": 2}'),
		...calls(2, "", "get_é", '{"c": 3}'),
		...calls(2, "", "get_é", '{"d": 4}'),
		...calls(0, "toolu_1", "get_weather", '{"e": 5}'),
		end("tool_use"),
		stop,
	],
	callNoName: [
		start(),
		...calls(0, "toolu_1", undefined, '{"a": 1}'),
		...calls(1, "toolu_2", null, '{"b": 2}'),
		...calls(2, "toolu_3", "", '{"c": 3}'),
		end("tool_use"),
		stop,
	],
	callUnnamed: [
		start(),
		...calls(0, undefined, undefined, '{"a": 1}'),
		end("tool_use"),
		stop,
	],
	callsUnnamedToo: [
		start(),
		...calls(0, "toolu_1", "get_weather", '{"city"'),
		...calls(1, "", null, '{"b": 2}'),
		...calls(0, null, "", ': "Oslo"}'),
		end("tool_use"),
		stop,
	],
	callOverSearch: [
		start(),
		open(0, {
			type: "server_tool_use",
			id: "srvtoolu_1",
			name: "web_search",
			input: {},
		}),
		delta(0, { type: "input_json_delta", partial_json: '{"query":' }),
		...calls(0, "toolu_1", "get_weather", '{"city": "Oslo"}'),
		end("tool_use"),
		stop,
	],
	length: [start(), ...hi, end("max_tokens"), stop],
	stopSequence: [
		start(),
		...hi,
		end("stop_sequence", {}, { stop_sequence: "\n\n" }),
		stop,
	],
	pause: [start(), ...hi, end("pause_turn"), stop],
	contextFull: [start(), ...hi, end("model_context_window_exceeded"), stop],
	refusal: [start(), ...says(0, "I can't"), end("refusal"), stop],
	refusalSilent: [
		start({ output_tokens: 0 }),
		end("refusal", { output_tokens: 0 }),
		stop,
	],
	refusalCounted: [start(), end("refusal"), stop],
	cacheRead: [start({ cache_read_input_tokens: 2000 }), ...hi, end(), stop],
	cacheWrite: [
		start({
			cache_creation_input_tokens: 3000,
			cache_read_input_tokens: 100,
			cache_creation: {
				ephemeral_5m_input_tokens: 3000,
				ephemeral_1h_input_tokens: 0,
			},
		}),
		...hi,
		end(),
		stop,
	],
	cacheWriteBoth: [
		start({
			cache_creation_input_tokens: 3000,
			cache_creation: {
				ephemeral_5m_input_tokens: 1000,
				ephemeral_1h_input_tokens: 2000,
			},
		}),
		...hi,
		end("end_turn", {
			input_tokens: 27,
			cache_creation_input_tokens: 3000,
			cache_read_input_tokens: 0,
		}),
		stop,
	],
	cacheWriteHour: [
		start({
			cache_creation_input_tokens: 2000,
			cache_creation: { ephemeral_1h_input_tokens: 2000 },
		}),
		...hi,
		end(),
		stop,
	],
	cacheWriteBare: [
		start({ cache_creation_input_tokens: 9 }),
		...hi,
		end(),
		stop,
	],
	noUsage: [
		start({}, { usage: undefined }),
		...hi,
		end("end_turn", {}, {}),
		stop,
	],
	noUsageAtAll: [
		start({}, { usage: undefined }),
		...hi,
		{ ...end(), usage: undefined },
		stop,
	],
	zeroUsage: [
		start({ input_tokens: 0, output_tokens: 0 }),
		...hi,
		end("end_turn", { output_tokens: 0 }),
		stop,
	],
	nullUsage: [
		start({}, { usage: null }),
		...hi,
		{ ...end(), usage: null },
		stop,
	],
	noReason: [
		start(),
		...hi,
		{ type: "message_delta", delta: {}, usage: { output_tokens: 4 } },
		stop,
	],
	noDelta: [start(), ...hi, stop],
	stopOnly: [start(), stop],
	stopInStop: [
		start(),
		...hi,
		{ type: "message_stop", stop_reason: "end_turn" },
	],
	noStop: [start(), ...hi, end()],
	cut: [start(), ...hi],
	cutEarly: [start()],
	empty: [start(), end("end_turn", { output_tokens: 0 }), stop],
	emptyCounted: [start(), end(), stop],
	blank: [
		start(),
		...says(0, " \n"),
		end("end_turn", { output_tokens: 0 }),
		stop,
	],
	emptyLength: [start(), end("max_tokens", { output_tokens: 0 }), stop],
	unknown: [
		start(),
		{ type: "something_new", value: 1 },
		delta(0, { type: "something_new" }),
		...hi,
		end(),
		stop,
	],
	noId: [start({}, { id: undefined }), ...hi, end(), stop],
	afterStop: [start(), ...hi, end(), stop, ping, ...says(1, " again")],
	done: [start(), ...hi, end(), stop, "[DONE]"],
	doneEarly: [start(), ...hi, "[DONE]"],
	errorLate: [
		start(),
		...hi,
		{
			type: "error",
			error: { type: "overloaded_error", message: "Overloaded" },
		},
	],
	errorFirst: [
		{
			type: "error",
			error: { type: "overloaded_error", message: "Overloaded" },
		},
	],
	malformed: [start(), ...hi, "{broken", end(), stop],
	nothing: [],
};

/** A stream as Anthropic writes it. */
export const toSse = (events) =>
	events
		.map((event) =>
			typeof event === "string"
				? `data: ${event}\n\n`
				: `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
		)
		.join("");
