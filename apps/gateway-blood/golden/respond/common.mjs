// What the golden data of answers and streams of /v1/responses share. Records nothing itself.
// GOLDEN_SCALE makes the scripts play more cases, GOLDEN_SEED others.
export const scale = Number(process.env.GOLDEN_SCALE ?? 1);

export const NOW = 1_700_000_123_456;
Date.now = () => NOW;

let state = Number(process.env.GOLDEN_SEED ?? 5);
export const random = (n) => {
	state = (state * 48271) % 2147483647;
	return state % n;
};
export const pick = (list) => list[random(list.length)];
export const some = (list, most) =>
	Array.from({ length: random(most + 1) }, () => pick(list));

// What nearly every answer repeats, and what is written for it, to keep the recordings small. The tests read this list.
export const USUAL = [
	[
		',"tools":[],"tool_choice":"auto","truncation":"disabled","parallel_tool_calls":true,"text":{"format":{"type":"text"}},"top_p":1,"presence_penalty":0,"frequency_penalty":0,"top_logprobs":0,"temperature":1',
		"<middle>",
	],
	[
		',"max_output_tokens":null,"max_tool_calls":null,"store":true,"background":false',
		"<limits>",
	],
	[',"safety_identifier":null,"prompt_cache_key":null', "<ends>"],
	[
		',"usage":{"input_tokens":0,"output_tokens":0,"total_tokens":0,"input_tokens_details":{"cached_tokens":0},"output_tokens_details":{"reasoning_tokens":0}}',
		"<usage>",
	],
	[',"previous_response_id":null,"instructions":null', "<front>"],
	[
		',"tools":[{"type":"function","name":"shell","description":null,"parameters":null,"strict":null},{"type":"function","strict":true,"name":"space__tool","parameters":{"1":2,"2":1,"type":"object"},"description":""},{"type":"web_search"}],"tool_choice":{"type":"function","name":"shell"},"truncation":"auto","parallel_tool_calls":false,"text":{"format":{"type":"json_schema","name":"x"}},"top_p":0.5,"presence_penalty":0.1,"frequency_penalty":-0.1,"top_logprobs":3,"temperature":0',
		"<other middle>",
	],
	...[
		["output_item.added", "output_index"],
		["output_item.done", "output_index"],
		["output_text.delta", "item_id"],
		["output_text.done", "item_id"],
		["content_part.added", "item_id"],
		["content_part.done", "item_id"],
		["output_text.annotation.added", "item_id"],
		["function_call_arguments.delta", "item_id"],
		["created", "response"],
		["completed", "response"],
	].map(([type, key]) => [
		`event: response.${type}\ndata: {"type":"response.${type}","${key}":`,
		`<${type}>`,
	]),
	[',"content_index":0', "<0>"],
	[',"sequence_number":', "<n>"],
	[
		'{"id":"resp_1","object":"response","created_at":1700000123,"completed_at":',
		"<response>",
	],
	[',"role":"assistant","content":[', "<says>"],
	['{"type":"output_text","text":', "<out>"],
	['"status":"completed"', "<ok>"],
	[',"incomplete_details":null,"model":"provider/model"', "<model>"],
	[',"service_tier":"default","metadata":{}', "<tier>"],
	[',"reasoning":{"effort":null,"summary":null}', "<reasoning>"],
	['"status":"in_progress"', "<runs>"],
	[
		'<created><response>null,<runs><model><front>,"output":[],"error":null<middle><reasoning><usage><limits><tier><ends>}<n>0}\n\n',
		"<begin>",
	],
	['<says><out>"","annotations":[]}],<ok>}', "<silent>"],
	[',"annotations":[]}', "<uncited>"],
	[
		'event: response.failed\ndata: {"type":"response.failed","response":<response>null,"status":"failed"',
		"<failed>",
	],
	['{"type":"function_call","id":', "<call>"],
	['{"type":"message","id":', "<message>"],
];

/** A text with its generated ids numbered in the order they appear and the usual members written short. */
export function short(text) {
	const seen = [];
	let out = text.replace(
		/(msg|fc|rs|ws|ig|call|cmp_gw)_[0-9A-Za-z]{24}/g,
		(id, kind) => {
			if (!seen.includes(id)) {
				seen.push(id);
			}
			return `${kind}_<${seen.indexOf(id) + 1}>`;
		},
	);
	for (const [long, name] of USUAL) {
		out = out.replaceAll(long, name);
	}
	return out;
}

export const REQUESTS = [
	{},
	{ include: ["reasoning.encrypted_content"] },
	{ include: ["web_search_call.action.sources"] },
	{
		include: ["web_search_call.action.sources", "reasoning.encrypted_content"],
		store: false,
		metadata: { b: "2", 1: "one", a: "\ud83d half" },
		reasoning: { effort: "high", summary: "auto", mode: "pro" },
		service_tier: "flex",
	},
	{
		previous_response_id: "resp_before",
		conversation: { id: "conv_1", more: 1 },
		instructions: 'Be "brief"\n\u2028',
		tools: [
			{ type: "function", name: "shell" },
			{
				type: "function",
				strict: true,
				name: "space__tool",
				parameters: { type: "object", 2: 1, 1: 2 },
				description: "",
			},
			{ type: "web_search" },
		],
		tool_choice: { type: "function", name: "shell" },
		truncation: "auto",
		parallel_tool_calls: false,
		text: { format: { type: "json_schema", name: "x" }, verbosity: "low" },
		top_p: 0.5,
		presence_penalty: 0.1,
		frequency_penalty: -0.1,
		top_logprobs: 3,
		temperature: 0,
		reasoning: { effort: null, summary: null, context: "all_turns" },
		max_output_tokens: 100,
		max_tool_calls: 4,
		store: true,
		background: false,
		safety_identifier: "user-1",
		prompt_cache_key: "key",
	},
	{ reasoning: null, metadata: {}, include: [], tools: [], text: {} },
];

/** The input items whose tools the calls of the answers name. */
export const DECLARED = [
	{
		type: "additional_tools",
		tools: [
			{ type: "custom", name: "patch" },
			{ type: "function", name: "plain", parameters: {} },
			{
				type: "namespace",
				name: "space",
				tools: [
					{ type: "function", name: "tool", parameters: {} },
					{ type: "custom", name: "raw" },
				],
			},
		],
	},
];

export const SVG = '<svg xmlns="x"><path d="M0 0"/>é</svg>';
const base64 = (text) => Buffer.from(text, "utf8").toString("base64");
export const IMAGES = [
	{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
	{ url: "data:image/jpeg;base64,/9j/4AA=" },
	{ image_url: { url: null }, url: "data:image/x+y.z-1_;base64,QQ==" },
	{ image_url: { url: `data:image/svg+xml;base64,${base64(SVG)}` } },
	{ url: `data:image/svg+xml;base64,${base64("<svg/>")}` },
	{ url: "https://example.com/a.png" },
	{ url: "data:image/png;base64," },
	{ url: "data:image/;base64,AAAA" },
	{ url: "data:image/png,AAAA" },
	{ url: "data:text/plain;base64,AAAA" },
	{ url: "data:image/p g;base64,AAAA" },
	{ url: 'data:image/png;base64,"\ud83d,\\' },
	{ image_url: "data:image/png;base64,AAAA" },
	{ url: 5 },
	{},
	"image",
];
export const ANNOTATIONS = [
	{
		type: "url_citation",
		url_citation: { url: "https://a.example/?utm_source=openai", title: "A" },
	},
	{
		type: "url_citation",
		url_citation: {
			end_index: 9,
			start_index: 2,
			url: "https://b.example/?x=1&utm_source=openai&y=%20#z",
			2: "b",
			1: "a",
		},
	},
	{ type: "url_citation", url: "https://a.example/", title: null },
	{ url: "https://c.example/?utm_source=openai#top", type: "url_citation" },
	{
		type: "url_citation",
		url_citation: { type: "other", url: "https://d.example" },
	},
	{ type: "url_citation", url_citation: null, url: 5 },
	{ type: "url_citation", url_citation: ["x"], url: "https://e.example" },
	{
		type: "url_citation",
		url: "https://utm.example/?utm_source=openai2&utm_source=openai&utm_source=openai",
	},
	{ type: "file_citation", file_id: "f", url: "https://f.example" },
	{ type: "url_citation", url: "" },
	{},
	"text",
];
export const DETAILS = [
	{
		type: "reasoning.encrypted",
		format: "openai-responses-v1",
		data: "gAAA+1",
		id: "rs_upstream",
	},
	{
		type: "reasoning.encrypted",
		format: "openai-responses-v1",
		data: "gAAA+2",
	},
	{
		type: "reasoning.encrypted",
		format: "openai-responses-v1",
		data: 'x"\ude00',
		id: "",
	},
	{ type: "reasoning.encrypted", format: "openai-responses-v1", data: "" },
	{ type: "reasoning.encrypted", format: "anthropic-claude-v1", data: "a" },
	{
		type: "reasoning.text",
		format: "google-gemini-v1",
		signature: "sig",
		text: "t",
		2: 1,
		1: 2,
	},
	{ type: "reasoning.text", format: "google-gemini-v1", signature: "other" },
	{ type: "reasoning.text", format: "google-gemini-v1", signature: "" },
	{ type: "reasoning.summary", summary: "s" },
	"detail",
	7,
];
export const USAGES = [
	{
		prompt_tokens: 100,
		completion_tokens: 20,
		total_tokens: 120,
		prompt_tokens_details: {
			cached_tokens: 5,
			cache_write_tokens: 7,
			cache_creation: { ephemeral_5m_input_tokens: 7 },
			audio_tokens: 3,
		},
		completion_tokens_details: { reasoning_tokens: 9 },
		cost: 0.00012,
		cost_details: { upstream_inference_cost: 1e-7, total_cost: null },
	},
	{ prompt_tokens: 1, completion_tokens: null, prompt_tokens_details: null },
	{ total_tokens: 1.5, cost: null, completion_tokens_details: null },
	{ cost: "0.1", cost_details: null, prompt_tokens: "7" },
	{ completion_tokens_details: { reasoning_tokens: null }, cost_details: 0 },
	{},
	null,
	"usage",
	0,
];
export const METADATA = [
	{ used_provider: "openai", used_reasoning_effort: "low", 3: 1 },
	{ used_reasoning_effort: null, requested_service_tier: "flex" },
	{ requested_service_tier: "priority", used_service_tier: "priority" },
	{ requested_service_tier: null, used_service_tier: "priority" },
	{ a: "from the chat", b: { c: [1] } },
	{},
	null,
	undefined,
];
