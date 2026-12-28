// Bodies for /v1/messages: what clients send, what they should not, and mixtures of both. Each is a text, because
// repeated keys, odd numbers and halves of characters do not survive JSON.stringify.
import { dice, MORE } from "./route.mjs";

const HOUR = { type: "ephemeral", ttl: "1h" };
const SHORT = { type: "ephemeral" };
const PIXEL = "iVBORw0KGgoAAAANSUhEUg==";
const image = {
	type: "image",
	source: { type: "base64", media_type: "image/png", data: PIXEL },
};
const linked = {
	type: "image",
	source: { type: "url", url: 'https://example.com/a.png?b=1&c="2"' },
};
const pdf = {
	type: "document",
	source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" },
	title: "Report é",
};
const note = {
	type: "document",
	source: { type: "text", media_type: "text/plain", data: 'Grüße 👋\n"x"' },
};
const call = (id, input = { path: "a.txt" }, name = "read") => ({
	type: "tool_use",
	id,
	name,
	input,
});
const result = (id, content, more = {}) => ({
	type: "tool_result",
	tool_use_id: id,
	content,
	...more,
});
const search = (id, name = "web_search") => ({
	type: "server_tool_use",
	id,
	name,
	input: { query: "weather" },
});
const found = (id, sealed = "abc") => ({
	type: "web_search_tool_result",
	tool_use_id: id,
	content: [
		{
			type: "web_search_result",
			url: "https://example.com",
			title: "T",
			encrypted_content: sealed,
			page_age: null,
		},
	],
});
const tool = (name, more = {}) => ({
	name,
	description: `Does ${name}`,
	input_schema: {
		type: "object",
		properties: { path: { type: "string" }, 2: {}, 1: {} },
		required: ["path"],
	},
	...more,
});

const base = { model: "claude-sonnet-5", max_tokens: 1024 };
const user = (content) => ({ role: "user", content });
const assistant = (content, more = {}) => ({
	role: "assistant",
	content,
	...more,
});
const chat = (...messages) => ({ ...base, messages });

/** Bodies the schema takes. */
const good = {
	plain: chat(user("Hello")),
	"empty text": chat(user("")),
	"no messages": chat(),
	"every setting": {
		...chat(user("Hello")),
		temperature: 0.5,
		top_p: 1,
		stop_sequences: ["a", "b", "c", "d", "e"],
		stream: true,
		metadata: { user_id: "u-1", other: { a: 1 } },
		thinking: { type: "enabled", budget_tokens: 2048, display: "omitted" },
		output_config: {
			effort: "max",
			format: {
				type: "json_schema",
				schema: { type: "object", 10: 1, 9: 2 },
				strict: true,
			},
			extra: 1,
		},
		top_k: 5,
		container: "c",
		service_tier: "auto",
	},
	"no stop sequences": { ...chat(user("a")), stop_sequences: [] },
	"system text": { ...chat(user("a")), system: 'You are\n"terse".' },
	"system empty": { ...chat(user("a")), system: "" },
	"system no blocks": { ...chat(user("a")), system: [] },
	"system blocks": {
		...chat(user("a")),
		system: [
			{ type: "text", text: "x-anthropic-billing-header: cc_version=2" },
			{ type: "text", text: "Two", citations: null },
		],
	},
	"system marked": {
		...chat(user("a")),
		system: [
			{ type: "text", text: "One" },
			{ type: "text", text: "Two", cache_control: HOUR },
			{ type: "text", text: "", cache_control: { ...SHORT, scope: "global" } },
		],
	},
	"late system": chat(
		user("a"),
		{ role: "system", content: "Be brief" },
		{ role: "developer", content: [{ type: "text", text: "Now" }] },
	),
	"text blocks": chat(
		user([
			{ type: "text", text: "One " },
			{ type: "text", text: "two" },
		]),
		assistant([{ type: "text", text: "Three" }]),
	),
	"no blocks": chat(user([]), assistant([]), { role: "system", content: [] }),
	"marked text": chat(
		user([
			{ type: "text", text: "One" },
			{ type: "text", text: "two", cache_control: SHORT },
			{ type: "text", text: "" },
		]),
	),
	pictures: chat(user([{ type: "text", text: "See" }, image, linked])),
	documents: chat(
		user([pdf, note, { type: "text", text: "Read", cache_control: SHORT }]),
	),
	"document without a name": chat(
		user([
			{ ...pdf, title: null },
			{ ...note, title: "" },
		]),
	),
	"document empty": chat(
		user([{ ...note, source: { type: "text", data: "" } }]),
	),
	"document by url": chat(
		user([
			{
				type: "document",
				source: { type: "url", url: "https://example.com/a.pdf" },
			},
		]),
	),
	"document by id": chat(
		user([
			result("t1", "x"),
			{ type: "document", source: { type: 'fi"le', file_id: "f" } },
		]),
	),
	"document without a kind": chat(
		user([{ type: "document", source: { type: "base64", data: "eA==" } }]),
	),
	"document with odd data": chat(
		user([
			{
				type: "document",
				source: { type: "base64", media_type: "application/pdf", data: 5 },
			},
		]),
	),
	"document of blocks": chat(
		user([{ type: "document", source: { type: "content", content: "text" } }]),
	),
	"tool loop": {
		...chat(
			user("Read it"),
			assistant([{ type: "text", text: "Sure" }, call("t1"), call("t2")]),
			user([result("t1", "A"), result("t2", "B")]),
			assistant([call("t3", {})]),
			user([result("t3", undefined)]),
		),
		tools: [tool("read"), tool("write", { cache_control: SHORT })],
	},
	"tool input": chat(
		assistant([
			call("t1", { b: 1, 2: "two", 1: "one", a: [1.5, 1e21, 1e-7, -0, null] }),
			call("t2", { text: 'Grüße \u2028 \u0007 "q" \\ / 👋' }),
		]),
	),
	"tool results as parts": chat(
		user([
			result("t1", [
				{ type: "text", text: "A", cache_control: HOUR },
				{ type: "text", text: "B" },
			]),
			result("t1", [{ type: "text", text: "C" }], { is_error: true }),
			result("t2", [], { cache_control: SHORT }),
			result("t2", "again"),
			{ type: "text", text: "And now?" },
		]),
	),
	"markers of results": chat(
		user([
			result("t1", [{ type: "text", text: "A", cache_control: HOUR }], {
				cache_control: SHORT,
			}),
			result("t2", [
				{ type: "text", text: "A", cache_control: null },
				{ type: "text", text: "B", cache_control: { any: 1 } },
				{ type: "text", text: "C", cache_control: null },
			]),
			result("t3", "text", { cache_control: SHORT }),
			result("t3", "more"),
			result("t4", [{ cache_control: false }]),
			result("t5", [{ cache_control: 0 }, { cache_control: "" }]),
		]),
	),
	"odd parts of results": chat(
		user([
			result("t1", [
				null,
				1,
				"x",
				[{ cache_control: SHORT }],
				{ 5: 1, a: { cache_control: SHORT }, 3: 2 },
				true,
			]),
		]),
	),
	"pictures in results": chat(
		user([
			result("t1", [
				{ type: "text", text: "Shot" },
				image,
				linked,
				{ type: "text", text: 5 },
				{ type: "other", a: 1 },
				null,
				"text",
				{ type: "image", source: { type: "file" } },
			]),
			result("t1", "after"),
			result("t1", ""),
			result("t1", undefined),
			result("t2", [
				{ type: "image", source: { type: "base64" }, cache_control: SHORT },
				{ type: "image", source: { type: "url" } },
				{ type: "image", source: null },
			]),
		]),
	),
	references: chat(
		user([
			result("t1", [
				{ type: "tool_reference", tool_name: "read" },
				{ type: "text", text: "x" },
				{ type: "tool_reference", tool_name: "b", cache_control: SHORT },
			]),
			result("t2", "none"),
		]),
	),
	"results and more": chat(
		user([
			result("t1", "A"),
			{ type: "text", text: "B", cache_control: SHORT },
		]),
		user([result("t1", "A"), image, { type: "text", text: "" }]),
		user([result("t1", "A"), pdf, { type: "text", text: "" }, image]),
		user([
			result("t1", "A"),
			{ type: "text", text: "" },
			{ type: "thinking", thinking: "x" },
		]),
	),
	"results of an assistant": chat(
		assistant([result("t1", "A")]),
		assistant([result("t1", "A"), call("t2")]),
		{ role: "system", content: [result("t1", "A"), image, pdf] },
	),
	"calls of a user": chat(user([call("t1"), { type: "text", text: "a" }])),
	thinking: chat(
		assistant([
			{ type: "thinking", thinking: "Hm", signature: "EqQB" },
			{ type: "text", text: "Ok" },
		]),
		assistant([
			{ type: "redacted_thinking", data: "Emwx" },
			{ type: "thinking", thinking: "", signature: "aws-bedrock:EqQB" },
			{ type: "thinking", thinking: "no", signature: "" },
			{ type: "thinking", thinking: "none" },
			{ type: "redacted_thinking", data: "" },
			{ type: "redacted_thinking", data: "Anthropic:x" },
			{ type: "thinking", thinking: "odd", signature: "9a:x" },
			{ type: "thinking", thinking: "odd", signature: "a:" },
			{ type: "thinking", thinking: "odd", signature: "a_b:c" },
			call("t1"),
		]),
		assistant([{ type: "thinking", thinking: "Alone", signature: "EqQB" }]),
		user([
			{ type: "thinking", thinking: "Mine", signature: "EqQB" },
			{ type: "text", text: "Ok" },
		]),
	),
	"thinking beside pictures": chat(
		assistant([
			{ type: "thinking", thinking: "Hm", signature: "EqQB" },
			image,
			{ type: "text", text: "Ok", cache_control: SHORT },
		]),
	),
	searches: chat(
		assistant([
			{ type: "text", text: "Let me look" },
			search("s1"),
			found("s1"),
			{ type: "text", text: "Found" },
		]),
		assistant([search("s1"), found("s1", ""), search("s2"), found("s2")]),
		assistant([search("s1", "code_execution"), found("s1")]),
		assistant([found("s9")]),
		assistant([search("s1"), call("t1")]),
		user([search("s1"), found("s1")]),
		user([search("s1"), { type: "text", text: "x" }]),
	),
	"search blocks keep the rest": chat(
		assistant([
			{
				caller: { type: "direct" },
				input: { b: 1, a: 2 },
				name: "web_fetch",
				id: "s1",
				type: "server_tool_use",
				7: 1,
			},
			{
				content: { type: "web_fetch_result", url: "u", __proto__: null },
				type: "web_fetch_tool_result",
				tool_use_id: "s1",
				retrieved_at: null,
			},
			search("s2", "tool_search_tool_regex_20251119"),
			{
				type: "tool_search_tool_result",
				tool_use_id: "s2",
				content: {
					type: "tool_search_tool_search_result",
					tool_references: [],
				},
			},
			{ type: "web_search_tool_result", tool_use_id: "s2", content: {} },
			{ type: "web_search_tool_result", tool_use_id: "s2", content: [null, 1] },
			{ type: "web_search_tool_result", tool_use_id: "s2" },
		]),
	),
	"unknown blocks": chat(
		user([
			{ type: "container_upload", file_id: "f" },
			{ type: "text", text: "a" },
			{ type: "mcp_tool_use", id: "m" },
		]),
		user([{ type: "container_upload" }]),
		{ role: "tool", content: [{ type: "new" }], tool_call_id: "c" },
	),
	"changed tools": {
		...chat(user("a"), {
			role: "system",
			content: [
				{
					type: "tool_addition",
					tool: { type: "tool_reference", name: "read" },
					cache_control: SHORT,
				},
				{
					type: "tool_addition",
					tool: {
						type: "tool_definition",
						definition: tool("late", { cache_control: HOUR }),
					},
				},
				{
					type: "tool_removal",
					tool: { type: "tool_reference", name: "write" },
				},
			],
		}),
		tools: [
			tool("read", { defer_loading: true }),
			tool("write", { defer_loading: true }),
			tool("eager", { defer_loading: false }),
		],
	},
	"changed tools and back": {
		...chat(
			user([
				{
					type: "tool_addition",
					tool: { type: "tool_reference", name: "read" },
				},
				{
					type: "tool_addition",
					tool: { type: "tool_definition", definition: tool("late") },
				},
			]),
			user([
				{
					type: "tool_removal",
					tool: { type: "tool_reference", name: "read" },
				},
				{
					type: "tool_removal",
					tool: {
						type: "tool_definition",
						definition: tool("late", { cache_control: SHORT }),
					},
				},
				{
					type: "tool_addition",
					tool: {
						type: "tool_definition",
						definition: tool("read", { description: "inline" }),
					},
				},
				{
					type: "tool_addition",
					tool: { type: "tool_definition", definition: tool("z") },
				},
				{
					type: "tool_addition",
					tool: { type: "tool_definition", definition: tool("y") },
				},
				{
					type: "tool_addition",
					tool: {
						type: "tool_definition",
						definition: tool("z", { description: "newer" }),
					},
				},
			]),
		),
		tools: [tool("read", { defer_loading: true })],
	},
	"only inline tools": chat(
		user([
			{
				type: "tool_addition",
				tool: {
					type: "tool_definition",
					definition: tool("late", { defer_loading: true }),
				},
			},
		]),
	),
	"custom tools": {
		...chat(user("a")),
		tools: [
			tool("a", { type: "custom", strict: true, allowed_callers: ["direct"] }),
			tool("b", { strict: false, eager_input_streaming: false }),
			tool("c", { cache_control: null, eager_input_streaming: true }),
			tool("d", { description: undefined, allowed_callers: [], other: 1 }),
			{ name: "e", input_schema: {} },
			tool("f", { description: "" }),
		],
	},
	"server tools": {
		...chat(user("a")),
		tools: [
			{ type: "web_search_20250305", name: "web_search" },
			{
				type: "web_search_20260209",
				name: "web_search",
				max_uses: 0,
				allowed_domains: ["a.com"],
				blocked_domains: [],
				user_location: { type: "approximate", city: "Berlin", other: 1 },
				cache_control: SHORT,
			},
			{
				type: "web_fetch_20250910",
				name: "web_fetch",
				max_uses: 2,
				allowed_domains: [],
				blocked_domains: ["b.com"],
				citations: { enabled: true, x: 1 },
				max_content_tokens: 100,
			},
			{ type: "web_fetch_20250910", name: "fetch" },
			{ type: "web_fetch", name: "web_fetch" },
			{ type: "tool_search_tool_regex_20251119", name: "search" },
			{ type: "tool_search_tool_bm25" },
			{ type: "tool_search_tool_bm25", name: "" },
			{ type: "bash_20250124", name: "bash" },
			{ type: "custom", name: "no schema" },
			{ type: "web_search_x", name: "odd", input_schema: { a: 1 } },
			{ name: "odd", type: "custom", input_schema: {}, strict: null },
		],
		tool_choice: { type: "auto" },
	},
	"only dropped tools": {
		...chat(user("a")),
		tools: [{ type: "bash_20250124", name: "bash" }],
		tool_choice: { type: "any", disable_parallel_tool_use: true },
	},
	"no tools": {
		...chat(user("a")),
		tools: [],
		tool_choice: { type: "any" },
	},
	"openai messages": chat(
		assistant("Calling", {
			tool_calls: [
				{
					id: "c1",
					type: "function",
					function: { name: "read", arguments: '{"a": 1}', x: 1 },
					index: 0,
				},
			],
		}),
		{ role: "tool", content: "A", tool_call_id: "c1", name: "read" },
		{ role: "tool", content: [{ text: "A", type: "text", x: 1 }, image] },
		assistant("", { tool_calls: [] }),
		assistant([], { tool_calls: [] }),
		assistant([{ x: 1, text: "a", type: "text" }, call("t1"), pdf], {
			tool_calls: [],
			function_call: { name: "x", arguments: "" },
		}),
		{ role: "user", content: "x", name: "n", tool_calls: [] },
	),
	"old functions": chat(
		assistant("", { function_call: { name: "f", arguments: "{}" } }),
		assistant([], {
			function_call: { name: "g", arguments: { b: 1, 1: 2 } },
		}),
		assistant("x", {
			function_call: { id: "own", name: "h", arguments: "" },
		}),
		{ role: "function", content: "1", name: "f" },
		{ role: "function", content: "2", name: "g", tool_call_id: "given" },
		{ role: "function", content: [{ type: "text", text: "3" }], name: "g" },
		{ role: "function", content: "4", name: "h" },
		{ role: "function", content: "5", name: "h" },
		{ role: "function", content: "6" },
	),
	"session as an object": {
		...chat(user("a")),
		metadata: {
			user_id: JSON.stringify({ device_id: "d", session_id: " 5b6c " }),
		},
	},
	"session as an object without one": {
		...chat(user("a")),
		metadata: { user_id: JSON.stringify({ device_id: "d", session_id: " " }) },
	},
	"session in a broken object": {
		...chat(user("a")),
		metadata: { user_id: '{"session_id": session_12-ab_c' },
	},
	"session in a name": {
		...chat(user("a")),
		metadata: { user_id: "user_1_account_2_session_3-A session_4" },
	},
	"session is all": { ...chat(user("a")), metadata: { user_id: "  abc " } },
	"session is blank": { ...chat(user("a")), metadata: { user_id: " \t" } },
	"session is empty": { ...chat(user("a")), metadata: { user_id: "" } },
	"long user": {
		...chat(user("a")),
		metadata: { user_id: "u".repeat(129) },
	},
	"long user of emoji": {
		...chat(user("a")),
		metadata: { user_id: "👋".repeat(128) },
	},
	"a deep object": chat(
		assistant([
			call("t1", JSON.parse(`${'{"a":['.repeat(40)}1${"]}".repeat(40)}`)),
		]),
	),
	"safeguards without a header": {
		...chat(user("a")),
		safeguards: [{ type: "dangerous_tool_use" }],
	},
	"no safeguards": { ...chat(user("a")), safeguards: [] },
};
for (const type of ["auto", "any", "none"]) {
	good[`choice ${type}`] = {
		...chat(user("a")),
		tools: [tool("a")],
		tool_choice: { type },
	};
	good[`choice ${type} alone`] = {
		...chat(user("a")),
		tools: [tool("a")],
		tool_choice: { type, disable_parallel_tool_use: true },
	};
}
for (const [name, choice] of Object.entries({
	tool: { type: "tool", name: "a" },
	"tool alone": { type: "tool", name: "a", disable_parallel_tool_use: true },
	"tool together": {
		type: "tool",
		name: "a",
		disable_parallel_tool_use: false,
	},
	"openai text": "required",
	"openai object": { type: "function", function: { name: "a" } },
	null: null,
	list: [{ type: "auto" }],
})) {
	good[`choice ${name}`] = {
		...chat(user("a")),
		tools: [tool("a")],
		tool_choice: choice,
	};
}
for (const [name, thinking] of Object.entries({
	enabled: { type: "enabled" },
	budget: { type: "enabled", budget_tokens: 1024 },
	adaptive: { type: "adaptive" },
	"adaptive budget": { type: "adaptive", budget_tokens: 5, display: "x" },
	disabled: { type: "disabled" },
	future: { type: "future" },
})) {
	good[`thinking ${name}`] = { ...chat(user("a")), thinking };
	good[`thinking ${name} with effort`] = {
		...chat(user("a")),
		thinking,
		output_config: { effort: "none" },
	};
}
for (const [name, format] of Object.entries({
	null: null,
	text: { type: "text" },
	"no schema": { type: "json_schema" },
	schema: { type: "json_schema", schema: {} },
	"other type": { type: "xml", schema: {} },
})) {
	good[`format ${name}`] = { ...chat(user("a")), output_config: { format } };
}

/** Bodies that JSON.stringify could not write. */
const raw = {
	"repeated keys": `{"model":"a","model":"b","max_tokens":5,"max_tokens":6,"messages":[{"role":"user","content":"x","content":"y"}]}`,
	"repeated keys in an input": `{"model":"a","max_tokens":5,"messages":[{"role":"assistant","content":[{"type":"tool_use","id":"a","name":"n","input":{"b":1,"a":2,"b":3,"10":1,"9":2,"-1":3,"01":4,"4294967295":5,"4294967294":6}}]}]}`,
	"a prototype": `{"model":"a","max_tokens":5,"__proto__":{"stream":true},"messages":[{"role":"assistant","content":[{"type":"tool_use","id":"a","name":"n","input":{"__proto__":1,"a":{"__proto__":{"x":1}},"constructor":2}},{"type":"server_tool_use","id":"s","name":"web_search","__proto__":{"q":1},"z":1}]}]}`,
	numbers: `{"model":"a","max_tokens":1.5e2,"temperature":0.10,"top_p":1E-1,"messages":[{"role":"assistant","content":[{"type":"tool_use","id":"a","name":"n","input":{"a":1.0,"b":-0,"c":1e400,"d":123456789012345678901234567890,"e":0.1e-6,"f":5E-324}}]}]}`,
	"max tokens with a fraction": `{"model":"a","max_tokens":1.25,"messages":[]}`,
	"halves of characters": `{"model":"a","max_tokens":5,"messages":[{"role":"user","content":"a\\ud83d"},{"role":"user","content":[{"type":"text","text":"x\\ud83d"},{"type":"text","text":"\\ude00y"}]},{"role":"assistant","content":[{"type":"tool_use","id":"a","name":"n","input":{"a":"\\ude00","b":"\\ud83d\\ude00"}}]}]}`,
	"halves of characters in results": `{"model":"a","max_tokens":5,"messages":[{"role":"assistant","content":[{"type":"tool_use","id":"a","name":"n","input":{}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"a","content":[{"type":"text","text":"x\\ud83d"}]}]}]}`,
	// In Blood they stand in for halves.
	"private characters": `{"model":"a","max_tokens":5,"messages":[{"role":"user","content":"\u{10d800}"},{"role":"assistant","content":[{"type":"tool_use","id":"a","name":"n","input":{"\u{10d800}":["\u{10dfff}\\ud83d"]}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"a","content":[{"type":"text","text":"\u{10d800}"},{"type":"text","text":"\\ude00"}]}]}]}`,
	"private characters as escapes": `{"model":"a","max_tokens":5,"messages":[{"role":"user","content":"\\udbf6\\udc00"},{"role":"assistant","content":[{"type":"tool_use","id":"a","name":"n","input":{"\\uDBF7\\uDFFF":1}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"a","content":[{"type":"text","text":"\\udbf6\\udc00"}]}]}]}`,
	escapes: `{"model":"\\u0061\\/b","max_tokens":5,"messages":[{"role":"user","\\u0063ontent":"\\u00e9\\t\\b\\f\\r\\u001f\\u007f\\u2028"}]}`,
	spaces: ` {\n\t"model" : "a" , "max_tokens":5,\r\n"messages" : [ { "role":"user" , "content" : [ ] } ] } `,
	"null system": `{"model":"a","max_tokens":5,"system":null,"messages":[]}`,
};

/** Bodies the schema refuses, a complaint or several each. */
const bad = {
	null: null,
	list: [],
	text: "x",
	number: 5,
	empty: {},
	"wrong types": {
		model: 5,
		max_tokens: "5",
		messages: "x",
		system: 5,
		temperature: "1",
		top_p: null,
		stop_sequences: "x",
		tools: {},
		stream: "yes",
		metadata: [],
		thinking: "on",
		output_config: 5,
		safeguards: {},
	},
	"out of range": {
		...chat(user("a")),
		max_tokens: 0,
		temperature: 1.5,
		top_p: -0.1,
		thinking: { type: "enabled", budget_tokens: 0 },
	},
	"below zero": {
		...chat(user("a")),
		max_tokens: -5,
		temperature: -1,
		top_p: 2,
		thinking: { type: "enabled", budget_tokens: 1.5 },
	},
	"thinking without a type": { ...chat(user("a")), thinking: {} },
	"thinking with a large budget": {
		...chat(user("a")),
		thinking: { type: "enabled", budget_tokens: 1e300 },
	},
	effort: { ...chat(user("a")), output_config: { effort: "huge" } },
	"effort null": { ...chat(user("a")), output_config: { effort: null } },
	format: { ...chat(user("a")), output_config: { format: { type: 5 } } },
	"format schema": {
		...chat(user("a")),
		output_config: { format: { type: "json_schema", schema: [] } },
	},
	role: chat({ role: "model", content: "x" }),
	"no role": chat({ content: "x" }),
	"no content": chat({ role: "user" }),
	"null content": chat(user("a"), assistant(null)),
	"content of a number": chat(user(5)),
	"content of an object": chat(user({ type: "text", text: "x" })),
	"message is text": chat("x", null, 5),
	"block without a type": chat(user([{ text: "x" }])),
	"block is text": chat(user(["x", null])),
	"text without a text": chat(user([{ type: "text" }])),
	"text marked wrongly": chat(
		user([{ type: "text", text: "x", cache_control: null }]),
	),
	"text marked for a day": chat(
		user([
			{
				type: "text",
				text: "x",
				cache_control: { type: "ephemeral", ttl: "1d" },
			},
		]),
	),
	"text marked for good": chat(
		user([{ type: "text", text: "x", cache_control: { type: "persistent" } }]),
	),
	"picture without a source": chat(user([{ type: "image" }])),
	"picture from a file": chat(
		user([{ type: "image", source: { type: "file", file_id: "f" } }]),
	),
	"picture without data": chat(
		user([
			{ type: "image", source: { type: "base64", media_type: "image/png" } },
		]),
	),
	"document without a source": chat(user([{ type: "document" }])),
	"document with a number as title": chat(user([{ ...pdf, title: 5 }])),
	"call without input": chat(
		assistant([{ type: "tool_use", id: "a", name: "b" }]),
	),
	"call with a list": chat(assistant([call("a", [])])),
	"call without a name": chat(
		assistant([{ type: "tool_use", id: "a", input: {} }]),
	),
	"result without an id": chat(user([{ type: "tool_result", content: "x" }])),
	"result of an object": chat(user([result("a", { a: 1 })])),
	"result with an odd flag": chat(user([result("a", "x", { is_error: "no" })])),
	"thinking of nothing": chat(assistant([{ type: "thinking" }])),
	"redacted without data": chat(assistant([{ type: "redacted_thinking" }])),
	"search without an id": chat(assistant([{ type: "server_tool_use" }])),
	"search result of text": chat(
		assistant([
			{ type: "web_search_tool_result", tool_use_id: "a", content: "x" },
		]),
	),
	"fetch result of a list": chat(
		assistant([
			{ type: "web_fetch_tool_result", tool_use_id: "a", content: [] },
		]),
	),
	"tool change without a tool": chat(user([{ type: "tool_addition" }])),
	"tool change of another kind": chat(
		user([{ type: "tool_removal", tool: { type: "tool", name: "x" } }]),
	),
	"tool change with a bad definition": chat(
		user([
			{
				type: "tool_addition",
				tool: { type: "tool_definition", definition: { name: "x" } },
			},
		]),
	),
	"openai picture": chat(
		user([
			{ type: "text", text: "x" },
			{ type: "image_url", image_url: { url: "u" } },
		]),
	),
	"openai tools": {
		...chat(user("a")),
		tools: [
			{ type: "function", function: { name: "a", parameters: {} } },
			tool("b"),
			{ type: "function", function: null },
		],
	},
	"openai everything": {
		...chat(
			assistant(null, { tool_calls: [] }),
			user([{ type: "input_text", text: "x" }, { type: "file" }]),
			user([{ type: "refusal" }]),
			user([{ type: "text" }]),
		),
		tools: [{ type: "function", function: {} }],
	},
	"openai parameters": {
		model: "a",
		messages: [],
		max_completion_tokens: 5,
		response_format: { type: "json_object" },
	},
	"tool without a name": { ...chat(user("a")), tools: [{ input_schema: {} }] },
	"tool with a bad schema": {
		...chat(user("a")),
		tools: [{ name: "a", input_schema: "x" }],
	},
	"tool with a bad marker": {
		...chat(user("a")),
		tools: [tool("a", { cache_control: { type: "x" } })],
	},
	"tool with bad flags": {
		...chat(user("a")),
		tools: [
			tool("a", {
				defer_loading: 1,
				strict: "x",
				allowed_callers: "x",
				eager_input_streaming: null,
				description: 5,
			}),
		],
	},
	"search tool with a number as name": {
		...chat(user("a")),
		tools: [{ type: "tool_search_tool_regex", name: 5 }],
	},
	"server tool with bad options": {
		...chat(user("a")),
		tools: [
			{
				type: "web_fetch_20250910",
				name: "web_fetch",
				max_uses: "1",
				allowed_domains: [1],
				citations: true,
				max_content_tokens: 0.5,
				user_location: { type: "exact" },
			},
		],
	},
	"tools of text": { ...chat(user("a")), tools: ["read", null] },
	choice: {
		...chat(user("a")),
		tools: [tool("a")],
		tool_choice: { type: "tool" },
	},
	"choice with an odd flag": {
		...chat(user("a")),
		tool_choice: { type: "any", disable_parallel_tool_use: "yes" },
	},
	"system of numbers": { ...chat(user("a")), system: [5, { type: "text" }] },
	"system of a picture": {
		...chat(user("a")),
		system: [{ type: "image", text: "x" }],
	},
	metadata: { ...chat(user("a")), metadata: { user_id: 5 } },
	"metadata null": { ...chat(user("a")), metadata: null },
	safeguards: { ...chat(user("a")), safeguards: [{}, "x", { type: 5 }] },
	"openai calls": chat(
		assistant("", {
			tool_calls: [
				{ id: 1, type: "custom", function: { name: "a" } },
				{ function: "x" },
			],
			function_call: { arguments: 5 },
		}),
	),
	"many complaints": chat(
		...Array.from({ length: 9 }, (_, i) => user([{ type: "text", text: i }])),
		...Array.from({ length: 9 }, () => ({ role: "x" })),
	),
	"the same complaint twice": {
		...chat(user("a")),
		tools: [{ name: 5 }, { name: 5 }],
	},
};
const rawBad = {
	"infinite limit": `{"model":"a","max_tokens":1e999,"temperature":-1e999,"messages":[]}`,
	"broken json": `{"model":"a",`,
	nothing: ``,
	"broken text": `{"model":"a"}}`,
};

const HEADERS = {
	agent: {
		"user-agent": "claude-cli/2.1.200 (external, cli)",
		"x-session-id": " s-1 ",
		"anthropic-version": "2023-06-01",
		"anthropic-beta": "context-1m-2025-08-07",
		"x-app": "cli",
	},
	everything: {
		"x-session-affinity": "aff",
		"session-id": "third",
		"x-source": "example.com",
		"x-debug": "true",
		"http-referer": "https://example.com/x",
		origin: "https://example.com",
		"x-forwarded-for": "10.0.0.1, 10.0.0.2",
		"x-no-fallback": "",
		"x-no-cache": "true",
		"x-llmgateway-team": "blue",
		"X-LLMGateway-Thinking-Type": "enabled",
		"x-llmgateway-": "none",
		"x-internal-api-origin": "forged:responses",
		"x-internal-client-cache-markers": "true",
		"x-request-id": " my-request ",
	},
	"blank sessions": {
		"x-session-id": " ",
		"x-session-affinity": "",
		session_id: "under",
	},
	safeguards: {
		"anthropic-beta":
			"a, dangerous-tool-use-2026-05-01 ,,auto-mode-classifier-2026-01-02,auto-mode-classifier-2026-1-2,dangerous-tool-use-2026-05-01x",
	},
	"other betas": { "anthropic-beta": "context-1m-2025-08-07," },
	interactions: { "x-google-interactions": "true" },
	"interactions off": { "x-google-interactions": " false ", origin: "" },
	"interactions empty": {
		"x-google-interactions": "",
		"x-forwarded-for": "",
		"x-no-cache": "",
	},
};

/** Conversations put together at random from the pieces above. */
function mixtures(count) {
	const { one, below, chance } = dice(7);
	const blocks = Object.values(good)
		.flatMap(({ messages }) => messages)
		.flatMap(({ content }) => (Array.isArray(content) ? content : []));
	const broken = Object.values(bad)
		.flatMap((body) => body?.messages ?? [])
		.flatMap?.((message) => message?.content ?? []);
	const tools = Object.values(good).flatMap((body) => body.tools ?? []);
	const settings = Object.values(good).map(
		({ messages: _messages, tools: _tools, ...rest }) => rest,
	);
	const cases = {};
	for (let i = 0; i < count; i++) {
		const spoiled = i % 5 === 4;
		const messages = Array.from({ length: 1 + below(5) }, () => ({
			role: one(["user", "user", "assistant", "assistant", "system", "tool"]),
			content: chance(0.15)
				? one(["", "text", "ü"])
				: Array.from({ length: below(6) }, () =>
						spoiled && chance(0.15) ? one(broken) : one(blocks),
					),
			...(chance(0.05) && { name: "n", tool_call_id: "c" }),
		}));
		cases[`mixture ${i}`] = {
			...one(settings),
			messages,
			...(chance(0.4) && {
				tools: Array.from({ length: below(5) }, () => one(tools)),
			}),
		};
	}
	return cases;
}

/** Good bodies with one value somewhere taken away or made another. */
function mutations(count) {
	const { one, below } = dice(23);
	const bodies = Object.values(good);
	const others = [
		null,
		true,
		0,
		1.5,
		-1,
		"",
		"x",
		"auto",
		[],
		["x"],
		{},
		{ type: "text" },
		{ type: "x", text: 1 },
	];
	const cases = {};
	for (let i = 0; i < count; i++) {
		const body = structuredClone(one(bodies));
		let at = body;
		for (;;) {
			const keys = Object.keys(at);
			const key = one(keys);
			const next = at[key];
			if (
				next &&
				typeof next === "object" &&
				Object.keys(next).length > 0 &&
				below(6) > 0
			) {
				at = next;
				continue;
			}
			if (below(4) === 0 && !Array.isArray(at)) {
				delete at[key];
			} else {
				at[key] = one(others);
			}
			break;
		}
		cases[`mutation ${i}`] = body;
	}
	return cases;
}

export function cases() {
	const written = (group) =>
		Object.entries(group).map(([name, body]) => ({
			name,
			body: JSON.stringify(body),
			headers: {},
		}));
	const kept = (group) =>
		Object.entries(group).map(([name, body]) => ({ name, body, headers: {} }));
	const withHeaders = Object.entries(HEADERS).map(([name, headers]) => ({
		name: `headers: ${name}`,
		body: JSON.stringify({
			...chat(user("a")),
			metadata: { user_id: "fallback" },
			thinking: { type: "enabled" },
			safeguards: [{ type: "dangerous_tool_use", b: 1, 1: 2 }],
		}),
		headers,
	}));
	return [
		...written(good),
		...kept(raw),
		...withHeaders,
		...written(mixtures(220 * MORE)),
		...written(mutations(150 * MORE)),
		...written(bad),
		...kept(rawBad),
	];
}
