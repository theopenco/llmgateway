// Upstream and request shapes replayed through the TypeScript gateway by generate.mjs.
const J = JSON.stringify;
const base = {
	id: "chatcmpl-bench0001",
	created: 1766500000,
	model: "gpt-4o-mini-2024-07-18",
	service_tier: "default",
	system_fingerprint: "fp_bench",
};
const usage = {
	prompt_tokens: 27,
	completion_tokens: 16,
	total_tokens: 43,
	prompt_tokens_details: { cached_tokens: 0, audio_tokens: 0 },
	completion_tokens_details: {
		reasoning_tokens: 0,
		audio_tokens: 0,
		accepted_prediction_tokens: 0,
		rejected_prediction_tokens: 0,
	},
};
const message = (content, extra = {}) => ({
	role: "assistant",
	content,
	refusal: null,
	annotations: [],
	...extra,
});
const completion = (over = {}, msg = message("Hello there"), choice = {}) => ({
	...base,
	object: "chat.completion",
	choices: [
		{
			index: 0,
			message: msg,
			logprobs: null,
			finish_reason: "stop",
			...choice,
		},
	],
	usage,
	...over,
});
const omit = (value, key) =>
	Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));

const ask = {
	model: "openai/gpt-4o-mini",
	messages: [
		{ role: "system", content: "You are concise." },
		{ role: "user", content: "Say hello in one sentence." },
	],
};
const user = (content, extra = {}) => ({
	...ask,
	messages: [{ role: "user", content }],
	...extra,
});
const turns = (...messages) => ({
	...ask,
	messages: messages.map(([role, content, extra]) => ({
		role,
		content,
		...extra,
	})),
});
const append = (raw) => `${J(ask).slice(0, -1)},${raw}}`;
const text = (value) => [{ type: "text", text: value }];
const hello = J(completion());

/** Request bodies: what TypeScript sends upstream for them, streaming and not. */
export const requests = [
	["plain", J(ask)],
	["stream", J({ ...ask, stream: true })],
	["stream false", J({ ...ask, stream: false })],
	[
		"stream options off",
		J({ ...ask, stream: true, stream_options: { include_usage: false } }),
	],
	[
		"stream options unused",
		J({ ...ask, stream_options: { include_usage: true } }),
	],
	["stream options odd", J({ ...ask, stream: true, stream_options: null })],
	["temperature zero", J({ ...ask, temperature: 0 })],
	["temperature one", J({ ...ask, temperature: 1, stream: true })],
	["temperature two", J({ ...ask, temperature: 2 })],
	["temperature negative zero", append('"temperature":-0.0')],
	["temperature exponent", append('"temperature":7E-1,"top_p":1e-7')],
	["temperature tiny", append('"temperature":1e-400')],
	[
		"all sampling",
		J({
			presence_penalty: -0.5,
			frequency_penalty: 1.25,
			top_p: 0.95,
			max_tokens: 256,
			temperature: 0.7,
			...ask,
			stream: true,
		}),
	],
	[
		"sampling nulls",
		J({
			...ask,
			temperature: null,
			max_tokens: null,
			top_p: null,
			frequency_penalty: null,
			presence_penalty: null,
		}),
	],
	[
		"other nulls",
		J({
			...ask,
			stop: null,
			seed: null,
			n: null,
			prompt_cache_key: null,
			prompt_cache_retention: null,
			prompt_cache_options: null,
			user: null,
			parallel_tool_calls: null,
			reasoning_effort: null,
			effort: null,
			verbosity: null,
		}),
	],
	["max tokens sixteen", J({ ...ask, max_tokens: 16 })],
	["max tokens small", J({ ...ask, max_tokens: 5 })],
	["max tokens zero", J({ ...ask, max_tokens: 0 })],
	["max tokens negative", J({ ...ask, max_tokens: -3 })],
	["max tokens fraction", append('"max_tokens":100.50')],
	["max tokens float", append('"max_tokens":1.0e2')],
	["max tokens limit", J({ ...ask, max_tokens: 16384 })],
	[
		"escapes",
		J(
			user(
				'tab\t nl\n cr\r q" b\\ bs\b ff\f \u0001\u001f\u007f / </script> \u2028\u2029',
			),
		),
	],
	["unicode", J(user("Grüße 你好 😀👩‍👩‍👧 é \ufeff\u00a0"))],
	[
		"escaped unicode",
		'{"model":"openai\\/gpt-4o-mini","messages":[{"role":"user","content":"\\u00e9 \\ud83d\\ude00 \\u4f60 \\/ \\u000a\\u0009"}]}',
	],
	[
		"key order",
		'{"messages":[{"content":"Hi","role":"user"},{"name":"bob","content":"Yes?","role":"assistant"},{"content":"ok","name":"amy","role":"user"}],"stream":true,"model":"openai/gpt-4o-mini"}',
	],
	["pretty", J(ask, null, "\t")],
	[
		"text parts",
		J(
			turns(
				["system", text("Be kind 😀")],
				[
					"user",
					[{ text: "one\n", type: "text" }, ...text(""), ...text('two "q"')],
				],
			),
		),
	],
	[
		"multi turn",
		J({
			...turns(
				["user", "a"],
				["assistant", "b"],
				["user", text("c")],
				["assistant", text("d")],
				["user", "e"],
			),
			stream: true,
		}),
	],
	["empty user", J(user(""))],
	["system last", J(turns(["user", "x"], ["system", " "]))],
	["long", J(user("lorem ipsum é😀 ".repeat(400)))],
	...[1, 2, 3, 5, 6, 7, 9, 10].map((n) => [
		`length ${n}`,
		J(user("x".repeat(n))),
	]),
];

const plainUsage = {
	prompt_tokens: 10,
	completion_tokens: 5,
	total_tokens: 15,
};
const usageOf = (value) => J(completion({ usage: value }));
const finished = (reason, content = "Hel") =>
	J(completion({}, message(content), { finish_reason: reason }));
const small =
	'"choices":[{"index":0,"message":{"role":"assistant","content":"hey"},"finish_reason":"stop"}]';

/** Non-streaming upstream bodies whose client response must match byte for byte. */
export const completions = [
	["fixture", hello],
	[
		"key order",
		J({
			usage,
			choices: completion().choices,
			object: "chat.completion",
			model: "m",
			created: 1,
			id: "x",
		}),
	],
	[
		"extra fields",
		J(
			completion(
				{
					obfuscation: "abc",
					nested: { a: [1, { b: null }], c: true },
					"x y": [],
				},
				message("Hi", { audio: null, foo: { bar: 1 } }),
				{ native_finish_reason: "stop", seed: 12 },
			),
		),
	],
	[
		"odd numbers",
		`{"id":"a","created":1766500000.0,"model":"m","object":"chat.completion","n1":1.0,"n2":1e3,"n3":1E-7,"n4":-0,"n5":12345678901234567890,"n6":0.1e1,"n7":1e400,"n8":-1e-400,"n9":123456789012345678901234567890,"n10":1.7976931348623157e308,"n11":5e-324,"n12":9007199254740993,"n13":-9223372036854775809,"n14":0.000001,"n15":1e21,"n16":100000000000000000000,${small},"usage":{"prompt_tokens":27.0,"completion_tokens":1.6e1,"total_tokens":43}}`,
	],
	[
		"integer keys",
		`{"id":"a","created":1,"model":"m","object":"chat.completion","map":{"b":1,"10":2,"2":3,"a":4,"01":5,"-1":6,"4294967294":7,"4294967295":8,"0":9},"dup":{"a":1,"b":2,"a":3},${small},"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}`,
	],
	[
		"escapes",
		'{"id":"a\\/b","created":1,"model":"m","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"tab\\t \\u000a \\u0001 \\u007f \\/ \\"q\\" \\\\ \\u00e9 \\ud83d\\ude00 \\u2028 é😀"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}',
	],
	["unicode", J(completion({}, message("Grüße 你好 😀👩‍👩‍👧 مرحبا")))],
	[
		"long",
		J(completion({}, message("The quick brown fox 😀 jumps.\n".repeat(500)))),
	],
	[
		"logprobs",
		J(
			completion({}, message("Hi"), {
				logprobs: {
					content: [
						{
							token: "Hi",
							logprob: -0.000012,
							bytes: [72, 105],
							top_logprobs: [{ token: "Hi", logprob: -1.2e-7, bytes: null }],
						},
					],
					refusal: null,
				},
			}),
		),
	],
	["no details", usageOf(plainUsage)],
	[
		"null details",
		usageOf({
			...plainUsage,
			prompt_tokens_details: null,
			completion_tokens_details: null,
		}),
	],
	["no total", usageOf({ completion_tokens: 5, prompt_tokens: 10 })],
	["wrong total", usageOf({ ...plainUsage, total_tokens: 99 })],
	[
		"cached",
		usageOf({
			...usage,
			prompt_tokens: 2006,
			total_tokens: 2022,
			prompt_tokens_details: { cached_tokens: 1920, audio_tokens: 0 },
		}),
	],
	[
		"detail order",
		usageOf({
			prompt_tokens_details: {
				audio_tokens: 0,
				zzz: 1,
				image_tokens: 4,
				cache_write_tokens: 0,
				cached_tokens: 3,
			},
			total_tokens: 15,
			extra: { a: 1 },
			completion_tokens: 5,
			prompt_tokens: 10,
			completion_tokens_details: { image_tokens: 2, other: null },
		}),
	],
	["usage cost", usageOf({ cost: 12, ...plainUsage, cost_details: { a: 1 } })],
	[
		"reasoning included",
		usageOf({
			prompt_tokens: 10,
			completion_tokens: 50,
			total_tokens: 60,
			completion_tokens_details: { reasoning_tokens: 20 },
		}),
	],
	[
		"reasoning separate",
		usageOf({
			prompt_tokens: 10,
			completion_tokens: 50,
			total_tokens: 80,
			completion_tokens_details: { reasoning_tokens: 20 },
		}),
	],
	[
		"reasoning top level",
		usageOf({
			prompt_tokens: 10,
			completion_tokens: 50,
			total_tokens: 60,
			reasoning_tokens: 7,
		}),
	],
	["no tier", J(omit(completion(), "service_tier"))],
	["null tier", J(completion({ service_tier: null }))],
	["scale tier", J(completion({ service_tier: "scale" }))],
	["length", finished("length")],
	["no finish", finished(null)],
	[
		"finish missing",
		'{"id":"a","created":1,"model":"m","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"hey"}}],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}',
	],
	["end turn", finished("end_turn")],
	["unknown finish", finished("weird")],
	["metadata object", J({ metadata: { a: 1 }, ...completion() })],
	["metadata null", J({ metadata: null, ...completion() })],
	["no model", J(omit(completion(), "model"))],
	["empty with tokens", J(completion({}, message("")))],
	["null content with tokens", J(completion({}, message(null)))],
	["missing content with tokens", J(completion({}, { role: "assistant" }))],
	[
		"blank reasoning",
		J(
			completion(
				{},
				message("x", {
					reasoning: null,
					reasoning_content: "",
					tool_calls: null,
				}),
			),
		),
	],
	["pretty", `${J(completion(), null, 2)}\n`],
];

/** Non-streaming upstream bodies the Blood path hands back, and why. */
export const deferred = [
	[
		"error object",
		J({ error: { message: "bad", type: "server_error" } }),
		"Error",
	],
	[
		"error beside choices",
		J(completion({ error: { message: "bad" } })),
		"Error",
	],
	[
		"empty without finish",
		J(completion({}, message(" \n"), { finish_reason: null })),
		"Empty",
	],
	["no choices", J(completion({ choices: [] })), "Empty"],
	["choices missing", J(completion({ choices: undefined })), "Empty"],
	[
		"refusal",
		J(completion({}, message(null, { refusal: "I cannot" }))),
		"Refusal",
	],
	["refusal finish", finished("refusal"), "ContentFilter"],
	["content filter", finished("content_filter"), "ContentFilter"],
	["sensitive", finished("sensitive"), "ContentFilter"],
	["abort", finished("abort"), "UpstreamFailure"],
	["no usage", J(completion({ usage: undefined })), "MissingUsage"],
	["null usage", J(completion({ usage: null })), "MissingUsage"],
	["zero prompt", usageOf({ ...plainUsage, prompt_tokens: 0 }), "MissingUsage"],
	[
		"zero completion",
		usageOf({ ...plainUsage, completion_tokens: 0 }),
		"MissingUsage",
	],
	[
		"cache write",
		usageOf({
			...usage,
			prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 5 },
		}),
		"Unsupported",
	],
	["priority", J(completion({ service_tier: "priority" })), "ServiceTier"],
	["fast", J(completion({ service_tier: "Fast" })), "ServiceTier"],
	[
		"annotations",
		J(
			completion(
				{},
				message("x", {
					annotations: [{ type: "url_citation", url_citation: { url: "u" } }],
				}),
			),
		),
		"Unsupported",
	],
	[
		"images",
		J(
			completion(
				{},
				message("x", {
					images: [
						{
							type: "image_url",
							image_url: { url: "data:image/png;base64,AA" },
						},
					],
				}),
			),
		),
		"Unsupported",
	],
	[
		"two choices",
		J(
			completion({
				choices: [...completion().choices, ...completion().choices],
			}),
		),
		"Unsupported",
	],
	["output array", J(completion({ output: [] })), "Unsupported"],
	["lone surrogate", hello.replace("Hello", "\\ud83d"), "Malformed"],
	["truncated", hello.slice(0, -5), "Malformed"],
	["array", "[]", "Malformed"],
	["string", '"x"', "Malformed"],
	["empty body", "", "Malformed"],
	[
		"duplicate id",
		hello.replace('"usage":', '"id":"again","usage":'),
		"Unsupported",
	],
	[
		"text tokens",
		usageOf({ ...plainUsage, prompt_tokens: "10" }),
		"Unsupported",
	],
];

const chunk = (choices, extra = {}) => ({
	...base,
	object: "chat.completion.chunk",
	choices,
	...extra,
});
const delta = (value, extra = {}) =>
	chunk(
		[{ index: 0, delta: value, logprobs: null, finish_reason: null }],
		extra,
	);
const role = delta({ role: "assistant", content: "", refusal: null });
const finish = (reason, extra = {}) =>
	chunk(
		[{ index: 0, delta: {}, logprobs: null, finish_reason: reason }],
		extra,
	);
const stop = finish("stop");
const usageChunk = (value) => chunk([], { usage: value });
const last = usageChunk(usage);
const sse = (events, sep = "\n\n") =>
	events.map((e) => `data: ${typeof e === "string" ? e : J(e)}${sep}`).join("");
const words = (value) =>
	value.split(/(?= )/u).map((content) => delta({ content }));
const tail = [stop, last, "[DONE]"];
const obf = (value, noise) => delta(value, { usage: null, obfuscation: noise });
const usageWith = (over) =>
	sse([
		role,
		...words("one two"),
		stop,
		usageChunk({ ...usage, ...over }),
		"[DONE]",
	]);
const mangled = (contents, change) =>
	sse([
		role,
		...contents.map((content) => change(J(delta({ content })))),
		...tail,
	]);

/** Upstream event streams whose client stream must match byte for byte. */
export const streams = [
	[
		"fixture",
		sse([
			role,
			...words("The quick brown fox jumps over the lazy dog"),
			...tail,
		]),
	],
	["crlf", sse([role, ...words("one two three"), ...tail], "\r\n\r\n")],
	["lone cr", sse([role, ...words("one two"), ...tail], "\r\r")],
	[
		"single newline",
		`${sse([role, ...words("one two"), stop, last], "\n")}data: [DONE]\n\n`,
	],
	[
		"comments",
		`: hi\n\n${sse([role])}: keepalive\n\n:\n${sse(words("one two"))}\n\n\nevent: x\nid: 4\nretry: 5\n${sse(tail)}`,
	],
	[
		"no space",
		sse([role, ...words("one two"), ...tail]).replaceAll("data: ", "data:"),
	],
	[
		"event fields",
		[role, ...words("one two"), ...tail]
			.map(
				(e) =>
					`event: message\ndata: ${typeof e === "string" ? e : J(e)}\nid: 7\n\n`,
			)
			.join(""),
	],
	["bom", `\ufeff${sse([role, ...words("one"), ...tail])}`],
	["unicode", sse([role, ...words("Grüße 你好 😀 👩‍👩‍👧 مرحبا é"), ...tail])],
	[
		"escapes",
		sse([
			role,
			...[
				'a"b\\c\nd\te\r\b\f',
				"\u0001\u001f\u007f\u2028",
				"\\",
				'"',
				'{"content":"x"}',
			].map((content) => delta({ content })),
			...tail,
		]),
	],
	[
		"raw escapes",
		sse([
			role,
			...[
				"\\u00e9",
				"\\/",
				"\\ud83d\\ude00",
				"\\u000a",
				"\\u4f60\\u597d",
				"\\\\n",
				'\\\\\\"',
				"\\u0022",
			].map((raw) => J(delta({ content: "@" })).replace("@", () => raw)),
			...tail,
		]),
	],
	[
		"empty deltas",
		sse([
			role,
			delta({}),
			...["", "x", "", null, "y"].map((content) => delta({ content })),
			...tail,
		]),
	],
	[
		"roles",
		sse([
			delta({ content: "a", role: "assistant" }),
			delta({ role: null, content: "b" }),
			delta({ content: "c", role: "tool" }),
			delta({ content: "d" }),
			delta({ content: "e" }),
			...tail,
		]),
	],
	[
		"obfuscation",
		sse([
			obf({ role: "assistant", content: "", refusal: null }, "xYz"),
			...["The", " cat", " sat", " on", " 😀", ' "mat"'].map((content, i) =>
				obf({ content }, "aB3".repeat(i + 1)),
			),
			obf({ content: "." }, ""),
			obf({ content: "!" }, 'a\\"\u00e9'),
			obf({ content: "?" }, null),
			{ ...stop, usage: null, obfuscation: "q" },
			{ ...last, obfuscation: "zz" },
			"[DONE]",
		]),
	],
	[
		"changing ids",
		sse([
			role,
			...words("one two three four").map((e, i) => ({
				...e,
				id: `id${i >> 1}`,
				created: e.created + (i >> 1),
			})),
			...tail,
		]),
	],
	[
		"key order",
		sse([
			role,
			...["a", "b", "c"].map((content) => ({
				choices: [{ finish_reason: null, delta: { content, x: 1 }, index: 0 }],
				model: "m",
				object: "z",
				id: "q",
				created: 5,
			})),
			...tail,
		]),
	],
	[
		"missing keys",
		sse([
			{ choices: [{ delta: { content: "a" } }], id: "a", created: 2 },
			{ choices: [{ delta: { content: "b" } }], id: "a", created: 2 },
			{ id: "a", created: 2, choices: [{ finish_reason: "stop" }] },
			{ id: "a", created: 2, usage },
			"[DONE]",
		]),
	],
	[
		"missing id",
		sse([
			{ choices: [{ index: 0, delta: { content: "a" } }] },
			{
				id: null,
				created: null,
				model: null,
				choices: [{ index: 0, delta: { content: "b" } }],
			},
			...tail,
		]),
	],
	[
		"null delta",
		sse([
			role,
			delta({ content: "a" }),
			chunk([{ index: 0, delta: null, finish_reason: null }]),
			chunk([]),
			...tail,
		]),
	],
	[
		"odd numbers",
		mangled(["a", "b", "c"], (raw) =>
			raw
				.replace("1766500000", "1.7665e9")
				.replace('"index":0', '"index":-0,"x":1e400,"y":{"2":1,"1":2}'),
		),
	],
	[
		"spaced json",
		mangled(["a", "b", "c"], (raw) =>
			raw.replaceAll('":', '" : ').replaceAll(",", " ,\t"),
		),
	],
	[
		"content lookalikes",
		mangled(["a", "b", "c"], (raw) =>
			raw.replace(
				'"index":0',
				'"index":0,"note":{"content":"z"},"k":"\\"content\\":\\""',
			),
		),
	],
	[
		"logprobs",
		sse([
			role,
			...["Hi", " you"].map((token) =>
				chunk([
					{
						index: 0,
						delta: { content: token },
						logprobs: {
							content: [
								{ token, logprob: -1.5e-7, bytes: [1, 2], top_logprobs: [] },
							],
							refusal: null,
						},
						finish_reason: null,
					},
				]),
			),
			...tail,
		]),
	],
	[
		"no usage",
		sse([role, ...words("one two three four five six seven"), stop, "[DONE]"]),
	],
	[
		"no usage no finish",
		sse([role, ...words("one two three four five six"), "[DONE]"]),
	],
	[
		"usage in finish",
		sse([role, ...words("one two"), { ...stop, usage }, "[DONE]"]),
	],
	[
		"usage everywhere",
		sse([
			role,
			...words("one two three").map((e, i) => ({
				...e,
				usage: { prompt_tokens: 5, completion_tokens: i, total_tokens: 5 + i },
			})),
			{ ...stop, usage },
			"[DONE]",
		]),
	],
	[
		"zero usage",
		sse([
			role,
			...words("one two"),
			stop,
			usageChunk({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }),
			"[DONE]",
		]),
	],
	[
		"partial usage",
		sse([
			role,
			...words("one two"),
			stop,
			usageChunk({
				prompt_tokens: 12,
				prompt_tokens_details: { cached_tokens: 4 },
			}),
			"[DONE]",
		]),
	],
	[
		"cached usage",
		usageWith({
			prompt_tokens: 2006,
			total_tokens: 2022,
			prompt_tokens_details: { audio_tokens: 0, cached_tokens: 1920, foo: "x" },
		}),
	],
	[
		"null usage details",
		usageWith({ prompt_tokens_details: null, completion_tokens_details: null }),
	],
	[
		"null cached",
		usageWith({ prompt_tokens_details: { cached_tokens: null } }),
	],
	[
		"reasoning usage",
		usageWith({
			completion_tokens: 50,
			total_tokens: 97,
			completion_tokens_details: { reasoning_tokens: 20 },
		}),
	],
	["top reasoning usage", usageWith({ reasoning_tokens: 3 })],
	[
		"null reasoning usage",
		usageWith({ completion_tokens_details: { reasoning_tokens: null } }),
	],
	["no total usage", usageWith({ total_tokens: undefined })],
	[
		"length",
		sse([role, ...words("one two"), finish("length"), last, "[DONE]"]),
	],
	[
		"length empty",
		sse([
			role,
			finish("length"),
			usageChunk({ prompt_tokens: 12, completion_tokens: 0, total_tokens: 12 }),
			"[DONE]",
		]),
	],
	["empty with tokens", sse([role, ...tail])],
	[
		"content filter",
		sse([role, ...words("one two"), finish("content_filter"), last, "[DONE]"]),
	],
	[
		"refusal",
		sse([
			role,
			delta({ refusal: "I can" }),
			delta({ refusal: "not" }),
			...tail,
		]),
	],
	[
		"content and refusal",
		sse([
			role,
			delta({ content: "Well" }),
			delta({ refusal: "no", content: "." }),
			...tail,
		]),
	],
	[
		"scale tier",
		sse([role, ...words("one two"), ...tail]).replaceAll(
			'"service_tier":"default"',
			'"service_tier":"scale"',
		),
	],
	[
		"no tier",
		sse([role, ...words("one two"), ...tail]).replaceAll(
			'"service_tier":"default",',
			"",
		),
	],
	[
		"multi line",
		`data: {"id":"a","created":1,\ndata: "choices":[{"index":0,\ndata:   "delta":{"content":"x"}}]}\n\n${sse(tail)}`,
	],
	[
		"pretty printed",
		`data: ${J(delta({ content: "x" }), null, 2)}\n\n${sse(tail)}`,
	],
	["no done", sse([role, ...words("one two"), stop, last])],
	["no done or newline", sse([role, ...words("one two"), stop]).trimEnd()],
	[
		"done not terminated",
		`${sse([role, ...words("one two"), stop, last])}data: [DONE]`,
	],
	["no done or usage", sse([role, ...words("one two three four five"), stop])],
	[
		"no done cached",
		usageWith({ prompt_tokens_details: { cached_tokens: 7 } }).replace(
			"data: [DONE]\n\n",
			"",
		),
	],
	[
		"empty tool calls",
		sse([
			role,
			...["a", "b"].map((content) => delta({ content, tool_calls: [] })),
			...tail,
		]),
	],
	[
		"blank reasoning",
		sse([
			role,
			...["a", "b"].map((content) =>
				delta({ content, reasoning_content: null, reasoning: "" }),
			),
			...tail,
		]),
	],
	[
		"empty annotations",
		sse([
			role,
			delta({ content: "a", annotations: [] }),
			delta({ content: "b" }),
			...tail,
		]),
	],
	[
		"two hundred",
		sse([
			role,
			...Array.from({ length: 200 }, (_, i) => delta({ content: ` tok${i}` })),
			stop,
			usageChunk({ ...usage, completion_tokens: 200, total_tokens: 227 }),
			"[DONE]",
		]),
	],
];

const badEvent = { error: { message: "bad", type: "server_error" } };

/** Streams the Blood path gives up on, and why. */
export const failures = [
	[
		"empty stop",
		sse([
			role,
			stop,
			usageChunk({ prompt_tokens: 12, completion_tokens: 0, total_tokens: 12 }),
			"[DONE]",
		]),
		"Empty",
	],
	["empty no finish", sse([role, last, "[DONE]"]), "Empty"],
	[
		"finish error",
		sse([role, ...words("one two"), finish("error"), "[DONE]"]),
		"UpstreamFailure",
	],
	["error first", sse([badEvent]), "Error"],
	["error later", sse([role, ...words("one"), badEvent]), "Error"],
	[
		"malformed",
		`${sse([role, ...words("one")])}data: {"id":\n\n${sse(tail)}`,
		"Malformed",
	],
	[
		"malformed at end",
		`${sse([role, ...words("one")])}data: {"id":}\n\n`,
		"Malformed",
	],
	["bare word", sse([role, "hello", ...tail]), "Malformed"],
	["cut off", sse([role, ...words("one two")]), "Truncated"],
	[
		"cut mid event",
		sse([role, ...words("one two")]).slice(0, -40),
		"Truncated",
	],
	["nothing", "", "Truncated"],
	[
		"typed",
		sse([{ type: "response.created", response: {} }, role, ...tail]),
		"Unsupported",
	],
	[
		"priority",
		sse([role, ...words("one"), ...tail]).replaceAll(
			'"service_tier":"default"',
			'"service_tier":"priority"',
		),
		"ServiceTier",
	],
	[
		"cache write",
		usageWith({
			prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 9 },
		}),
		"Unsupported",
	],
	[
		"flat choice",
		sse([{ id: "a", created: 1, delta: { content: "x" } }, ...tail]),
		"Unsupported",
	],
	["array event", sse([role, "[1]", ...tail]), "Unsupported"],
];

const oneUser = (content) => ({
	...ask,
	messages: [{ role: "user", ...content }],
});

/** Request bodies the Blood path must not serve itself. */
export const refusedRequests = [
	["unknown field", J({ ...ask, foo: 1 })],
	["tools", J({ ...ask, tools: [] })],
	["developer", J(turns(["developer", "x"]))],
	["image", J(user([{ type: "image_url", image_url: { url: "x" } }]))],
	[
		"part cache control",
		J(
			user([{ type: "text", text: "x", cache_control: { type: "ephemeral" } }]),
		),
	],
	["null content", J(user(null))],
	["missing content", J(oneUser({}))],
	["empty parts", J(user([]))],
	["no messages", J({ ...ask, messages: [] })],
	["messages missing", J({ model: ask.model })],
	["model missing", J({ messages: ask.messages })],
	["model number", J({ ...ask, model: 5 })],
	["prompt model", J({ ...ask, model: "@prompt/x" })],
	["blank assistant", J(turns(["assistant", " \u00a0\ufeff"], ["user", "x"]))],
	["blank assistant parts", J(turns(["assistant", text("")], ["user", "x"]))],
	["prefill", J(turns(["user", "x"], ["assistant", "y"]))],
	["name null", J(turns(["user", "x", { name: null }]))],
	["stream null", J({ ...ask, stream: null })],
	["stream text", J({ ...ask, stream: "true" })],
	["temperature text", J({ ...ask, temperature: "1" })],
	["temperature infinite", append('"temperature":1e400')],
	["n", J({ ...ask, n: 1 })],
	["user", J({ ...ask, user: "u" })],
	["stop", J({ ...ask, stop: "x" })],
	["seed", J({ ...ask, seed: 1 })],
	["response format", J({ ...ask, response_format: { type: "text" } })],
	["reasoning effort", J({ ...ask, reasoning_effort: "low" })],
	["safety identifier", J({ ...ask, safety_identifier: null })],
	["cache key", J({ ...ask, prompt_cache_key: "k" })],
	["service tier", J({ ...ask, service_tier: "auto" })],
	["max completion tokens", J({ ...ask, max_completion_tokens: 5 })],
	["models", J({ ...ask, models: ["a"] })],
	["duplicate model", append('"model":"openai/gpt-4o"')],
	[
		"duplicate role",
		'{"model":"openai/gpt-4o-mini","messages":[{"role":"user","role":"system","content":"x"}]}',
	],
	[
		"nul",
		'{"model":"openai/gpt-4o-mini","messages":[{"role":"user","content":"a\\u0000b"}]}',
	],
	[
		"lone surrogate",
		'{"model":"openai/gpt-4o-mini","messages":[{"role":"user","content":"a\\ud83d"}]}',
	],
	["bom", `\ufeff${J(ask)}`],
	["array body", "[]"],
	["null body", "null"],
	["deep", append(`"stream_options":${"[".repeat(200)}${"]".repeat(200)}`)],
	["too deep", append(`"stream_options":${"[".repeat(300)}${"]".repeat(300)}`)],
	["broken and deep", "[".repeat(300)],
	["broken with nul", '{"a":"\\u0000"'],
];

/** Texts `JSON.parse` may reject; generate.mjs records its verdict on each. */
export const jsonTexts = [
	"",
	" ",
	"{",
	"{}x",
	"{'a':1}",
	'{"a":1,}',
	'{"a":01}',
	'{"a":"\n"}',
	'{"a":\\u0031}',
	"nul",
	'{"a":+1}',
	'{"a":.5}',
	'{"a":1.}',
	'{"a":"\\x"}',
	'{"a" 1}',
	"[1,]",
	"NaN",
	'{"a":"\\u12"}',
	"//x\n{}",
	"\u00a0{}",
	"\f{}",
	"{}",
	"[]",
	"1",
	'"x"',
	" {\t\r\n} ",
	'{"a":1e5}',
	'{"a":"\\u0031"}',
	"null",
	'{"":0}',
	'{"a":-0}',
];

// Seeded random shapes, on top of the hand-written ones.
let state = 20261223;
const random = (n) => {
	state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
	return (state >> 8) % n;
};
const pick = (list) => list[random(list.length)];
const ALPHABET = [
	..." abcXYZ019{}[]:,/",
	...['"', "\\", "\n", "\t", "\r", "\b", "\f", "\u0001", "\u001f", "\u007f"],
	...[
		"é",
		"ß",
		"你",
		"\u2028",
		"\u00a0",
		"\ufeff",
		"😀",
		"\u{1f469}\u200d\u{1f467}",
		"content",
		'"content":"',
	],
];
const randomText = (max) =>
	Array.from({ length: random(max + 1) }, () => pick(ALPHABET)).join("");
/** JSON for a string, with some characters escaped that need not be. */
const rawText = (value) =>
	`"${[...value]
		.map((c) => {
			if (random(6) === 0) {
				return c
					.split("")
					.map((unit) => {
						const hex = unit.charCodeAt(0).toString(16).padStart(4, "0");
						return `\\u${random(2) ? hex : hex.toUpperCase()}`;
					})
					.join("");
			}
			return c === "/" && random(2) ? "\\/" : J(c).slice(1, -1);
		})
		.join("")}"`;
const rawNumber = () =>
	pick([
		"0",
		"-0",
		"1.0",
		"1e3",
		"2.5E-9",
		"-17",
		"0.1",
		"123456789012345680000",
		"1e21",
		"3.0e-5",
	]);
const rawValue = (depth) => {
	const kind = random(depth > 2 ? 4 : 6);
	if (kind === 0) {
		return pick(["null", "true", "false"]);
	}
	if (kind === 1) {
		return rawNumber();
	}
	if (kind < 4) {
		return rawText(randomText(6));
	}
	const list = Array.from({ length: random(4) }, () => rawValue(depth + 1));
	return kind === 4
		? `[${list.join(",")}]`
		: `{${list.map((value) => `${rawText(pick(["a", "b", "3", "1", "x y", "é"]))}:${value}`).join(",")}}`;
};
const shuffled = (pairs) => {
	const left = [...pairs];
	const out = [];
	while (left.length > 0) {
		out.push(left.splice(random(left.length), 1)[0]);
	}
	return `{${out.map(([key, value]) => `"${key}":${value}`).join(random(2) ? "," : " , ")}}`;
};
const extras = (names) =>
	names.filter(() => random(4) === 0).map((name) => [name, rawValue(0)]);
const randomEvent = (layout) => {
	const shape = layout ?? {
		delta: extras(["d1", "d2"]),
		choice: extras(["c1", "logprobs"]),
		root: extras(["r1", "r2", "system_fingerprint"]),
	};
	const deltaText = shuffled([
		["content", rawText(randomText(5))],
		...shape.delta,
	]);
	const choice = shuffled([
		["index", "0"],
		["delta", deltaText],
		...shape.choice,
	]);
	return shuffled([
		["id", rawText("x1")],
		["created", "5"],
		["object", '"o"'],
		["model", '"m"'],
		["choices", `[${choice}]`],
		...shape.root,
	]);
};
for (let n = 0; n < 5; n++) {
	const events = Array.from({ length: 60 }, () => randomEvent());
	streams.push([`random ${n}`, sse([role, ...events, ...tail])]);
}
for (let n = 0; n < 5; n++) {
	// Same bytes around the text, so that most events can be copied rather than parsed.
	const before = `{"id":"x","r":${rawNumber()},"created":5,"choices":[{"delta":{"content":`;
	const after = `,"d":${rawNumber()}},"index":0}],"model":"m"`;
	const events = Array.from({ length: 60 }, () => {
		const padding = n % 2 ? `,"obfuscation":${rawText(randomText(4))}` : "";
		return `${before}${rawText(randomText(5))}${after}${padding}}`;
	});
	streams.push([`random text ${n}`, sse([role, ...events, ...tail])]);
}
for (let n = 0; n < 40; n++) {
	const choice = shuffled([
		["index", "0"],
		[
			"message",
			shuffled([
				["role", '"assistant"'],
				["content", rawText(`x${randomText(12)}`)],
				...extras(["m1", "m2", "audio"]),
			]),
		],
		["finish_reason", pick(['"stop"', '"length"', "null", '"incomplete"'])],
		...extras(["logprobs", "c1"]),
	]);
	const counts = shuffled([
		["prompt_tokens", String(1 + random(5000))],
		["completion_tokens", String(1 + random(5000))],
		["total_tokens", String(1 + random(5000))],
		...extras(["u1", "cost"]),
		...(random(2)
			? [["prompt_tokens_details", shuffled(extras(["p1", "p2"]))]]
			: []),
		...(random(2)
			? [
					[
						"completion_tokens_details",
						shuffled(extras(["o1", "image_tokens"])),
					],
				]
			: []),
	]);
	completions.push([
		`random ${n}`,
		shuffled([
			["id", rawText(randomText(4))],
			["created", rawNumber()],
			["object", '"chat.completion"'],
			["model", '"m"'],
			["choices", `[${choice}]`],
			["usage", counts],
			...extras(["r1", "metadata", "system_fingerprint"]),
		]),
	]);
}
for (let n = 0; n < 25; n++) {
	const turnsText = Array.from({ length: 1 + random(4) }, () => {
		const content = random(2)
			? rawText(`y${randomText(20)}`)
			: `[${Array.from({ length: 1 + random(3) }, () =>
					shuffled([
						["type", '"text"'],
						["text", rawText(`z${randomText(9)}`)],
					]),
				).join(", ")}]`;
		return shuffled([
			["role", `"${pick(["system", "user", "assistant"])}"`],
			["content", content],
			...(random(4) ? [] : [["name", rawText("né/1")]]),
		]);
	});
	const lastTurn = '{"role":"user","content":"ok"}';
	requests.push([
		`random ${n}`,
		shuffled([
			["model", '"openai/gpt-4o-mini"'],
			["messages", `[${[...turnsText, lastTurn].join(",")}]`],
			...(random(2) ? [["stream", pick(["true", "false"])]] : []),
			...(random(2)
				? [["temperature", pick(["0", "1", "0.30", "2.0", "1e-3"])]]
				: []),
			...(random(2) ? [["top_p", pick(["0.1", "1.0", "9e-1"])]] : []),
			...(random(2)
				? [["max_tokens", pick(["1", "15", "17", "4096", "1.6e3"])]]
				: []),
			...(random(3) ? [] : [["frequency_penalty", pick(["-2", "0.0", "1.5"])]]),
		]),
	]);
}

/** User agents, checked against detectCodingAgentFromUserAgent. */
export const userAgents = [
	"",
	" ",
	"curl/8.7.1",
	"node",
	"OpenAI/Python 2.8.0",
	"AsyncOpenAI/Python 2.8.0",
	"OpenAI/JS 6.1.0",
	"python-requests/2.31",
	"axios/1.7",
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
	"okhttp/4.12 Android",
	"incline/1",
	"cline_x/1",
	"decline",
	"authorized/1",
	"zeditor",
	"rootcode",
	"roo code",
	"scrollo-code",
	"kilocodex",
	"grokbuild/2",
	"grok build/2",
	"cursor/1",
	"my cursor/1",
	"xcursor-llm",
	"n8n",
	"n8n ",
	" n8n",
	"n8n x",
	"n8nx",
	"n8n/1.2",
	"an8n-workflow",
	"claude/1",
	"claude-cli",
	"x claude-cli/1",
	"codex",
	"codex/1",
	"xcodex/1",
	"codex-cli",
	"codex_clix",
	"codex_exec",
	"codextui/1",
	"codex-tui/1",
	"codex_vscode/2",
	"copilot",
	"xcopilotx",
	"xcopilotcli",
	"copilot_cli9",
	"GitHubCopilotChat/0.26.7",
	"xgithubcopilotx",
	"aider/1",
	"raider/1",
	"continue/1",
	"to continue/1",
	"continue-dev",
	"continue-development",
	"windsurf",
	"codeium",
	"codeium/1",
	"zed/1",
	"xzed/1",
	"zed-editor",
	"anvil",
	"anvil/1",
	"mezair_desktop",
	"mezairdesktop",
	"windows-ai-studio",
	"windows ai studio",
	"foundry_toolkit9",
	"factory",
	"factory-cli/1",
	"droid/1",
	"android/1",
	"factory-droid",
	"kimi-code",
	"kimi_codex",
	"kimi-cli",
	"kimi-cli/1",
	"qwencode",
	"qwencode/1",
	"qwen_code",
	"qwen-coder",
	"mimocode",
	"xmimocode",
	"x mimo-code",
	"traycer",
	"traycerx",
	"x-traycer-y",
	"crush/1",
	"xcrush/1",
	"charm_crush/1",
	"https://charm.land/crush",
	"hermes-agent",
	"hermes_agent/1",
	"HermesAgent",
	"HermesAgent/1",
	"pi-agent",
	"api-agent",
	"pi_coding-agent",
	"pi-coding-agents",
	"soulforge",
	"soulforge/1",
	"empryo",
	"empryox",
	"autohand",
	"autohand/2",
	"autohand-code",
	"devpass-code",
	"devpass_code",
	"opencode",
	"opencode/1",
	"opencode-cli",
	"my-opencode-cli-x",
	"openclaw",
	"MyClawBot",
	"kilo/1",
	"kilo",
	"kilo_code",
	"claude-code",
	"claude-coder",
	"claude-code_x",
];
