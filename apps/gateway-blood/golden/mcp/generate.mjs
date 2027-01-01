// What the compiled handler of `/mcp` answers, with both of its framings, and what its tools ask others for. Only lookups are made up.
// Also writes src/mcp_schema.blood.
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { exportSchemas } from "../zod/export.mjs";
import {
	describeMcp,
	LEGACY,
	send,
	STREAMABLE,
	stubs,
} from "../../scripts/export/mcp.mjs";

const { WT, TESTDATA } = process.env;
const { models } = await import(`${WT}/packages/models/dist/index.js`);
const { logger } = await import(`${WT}/packages/logger/dist/index.js`);
const shared = await import(`${WT}/packages/shared/dist/index.js`);
for (const level of ["debug", "info", "warn", "error"]) {
	logger[level] = () => {};
}
const gateway = createRequire(`${WT}/apps/gateway/package.json`);
const { z } = await import(
	pathToFileURL(gateway.resolve("zod")).href.replace(/index\.cjs$/, "index.js")
);
const types = await import(
	pathToFileURL(
		gateway.resolve("@modelcontextprotocol/sdk/types.js"),
	).href.replace("/dist/cjs/", "/dist/esm/")
);

// `mcp.ts` keeps this one to itself.
const request = z.object({
	jsonrpc: z.literal("2.0"),
	id: z.union([z.string(), z.number(), z.null()]).optional(),
	method: z.string().min(1),
	params: z.unknown().optional(),
});
writeFileSync(
	new URL("../../src/mcp_schema.blood", import.meta.url),
	exportSchemas({
		namespace: "gateway.mcp_schema",
		by: "golden/mcp/generate.mjs",
		schemas: {
			PAYLOAD: z.union([request, z.array(request).min(1)]),
			MESSAGE: types.JSONRPCMessageSchema,
			REQUEST: types.JSONRPCRequestSchema,
			INITIALIZE: types.InitializeRequestSchema,
			PING: types.PingRequestSchema,
			LIST_TOOLS: types.ListToolsRequestSchema,
			CALL_TOOL: types.CallToolRequestSchema,
			TASK: types.TaskAugmentedRequestParamsSchema,
			RESULT: types.CallToolResultSchema,
			ACCOUNT: shared.mcpAccountSchema,
			USAGE: shared.mcpUsageSchema,
			BREAKDOWN: shared.mcpUsageBreakdownSchema,
		},
		functions: {
			base64: (source) => source.includes("atob("),
			object: (source) => source.includes("typeof v === 'object'"),
			elicitation: (source) => source.includes("form"),
		},
	}),
);

// A few models of every kind are enough.
const isOver = (field) => (model) =>
	model.providers.every((provider) => provider[field] < new Date());
const kept = new Set([
	...models.slice(0, 12),
	...models.filter(isOver("deactivatedAt")).slice(0, 5),
	...models.filter(isOver("deprecatedAt")).slice(0, 5),
	...models.filter((model) => model.free).slice(0, 2),
	...models
		.filter(({ providers }) => providers.some((one) => one.imageGenerations))
		.slice(0, 6),
	...models.filter(({ family }) => family === "anthropic").slice(0, 3),
]);
const chosen = models.filter((model) => kept.has(model));
models.splice(0, models.length, ...chosen);
process.env.MCP_GATEWAY_URL = "https://gateway.example/";
process.env.API_BACKEND_URL = "http://api.example:4002/base/";
const book = await describeMcp(models);

// ---------------------------------------------------------------------------
const cases = [];
let played;
globalThis.fetch = async (url, { method, headers, body }) => {
	played.asked.push({ url: String(url), method, headers, body: body ?? null });
	const [status, text] = played.answers.shift() ?? [500, "nothing left"];
	if (status === 0) {
		throw new TypeError("fetch failed");
	}
	return new Response(text, {
		status,
		headers:
			String(url).endsWith("/audio/speech") && status === 200
				? { "content-type": "audio/mpeg" }
				: {},
	});
};
const realNow = Date.now;
/** Texts of the book that would fill the file. */
const inside = (text) => JSON.stringify(text).slice(1, -1);
const LONG = [
	["<tools>", book.tools.streamable[0]],
	["<legacy tools>", book.tools.legacy[0]],
	["<images>", inside(book.images[0])],
	["<image data>", inside(book.images[1])],
];

async function record(
	name,
	headers,
	body,
	{ answers = [], uploads, keepsNothing = false, refuses } = {},
) {
	played = {
		asked: [],
		answers: answers.map(([status, text]) => [
			status,
			typeof text === "string" ? text : JSON.stringify(text),
		]),
	};
	const given = [...played.answers];
	const folder = uploads ? mkdtempSync(path.join(tmpdir(), "mcp-")) : undefined;
	if (folder) {
		process.env.UPLOAD_DIR = folder;
	}
	stubs.isZeroDataRetentionEnabled = () => keepsNothing;
	stubs.assertApiKeyWithinUsageLimits = () => {
		if (refuses) {
			throw new Error(refuses);
		}
	};
	const at = realNow();
	Date.now = () => at;
	const response = await send(headers, body);
	const text = await response.text();
	Date.now = realNow;
	const tidy = (value) =>
		LONG.reduce(
			(text, [name, long]) => text.replaceAll(long, name),
			folder ? value.replaceAll(folder, "/uploads") : value,
		);
	const files = folder
		? readdirSync(folder)
				.sort()
				.map((file) => [
					`/uploads/${file}`,
					readFileSync(path.join(folder, file)).toString("base64"),
				])
		: [];
	if (folder) {
		rmSync(folder, { recursive: true });
		delete process.env.UPLOAD_DIR;
	}
	cases.push({
		name,
		accept: headers.accept ?? "",
		type: headers["content-type"] ?? null,
		version: headers["mcp-protocol-version"] ?? null,
		body: typeof body === "string" ? body : JSON.stringify(body),
		now: at,
		saves: Boolean(uploads),
		keepsNothing,
		refuses: refuses ?? null,
		answers: given,
		asked: played.asked,
		files,
		status: response.status,
		kind: response.headers.get("content-type"),
		text: tidy(text),
	});
}

/** The same message in both framings. */
async function both(name, body, options) {
	await record(`${name}, streamable`, STREAMABLE, body, options);
	await record(`${name}, legacy`, LEGACY, body, options);
}
const message = (method, params, id = 1) => ({
	jsonrpc: "2.0",
	id,
	method,
	...(params === undefined ? {} : { params }),
});
const call = (name, args, id) =>
	message(
		"tools/call",
		{ name, ...(args === undefined ? {} : { arguments: args }) },
		id,
	);
const initialize = (protocolVersion, more = {}) =>
	message("initialize", {
		protocolVersion,
		capabilities: {},
		clientInfo: { name: "c", version: "1" },
		...more,
	});

// Framing
for (const headers of [
	{ accept: "text/event-stream, application/json" },
	{
		accept: "application/json, text/event-stream",
		"content-type": "text/plain",
	},
	{
		accept: "application/json, text/event-stream",
		"content-type": "Application/JSON ; charset=utf-8",
	},
	{
		accept: "application/json, text/event-stream",
		"content-type": "application/json, text/plain",
	},
	{
		accept: "application/json, text/event-stream",
		"content-type": "application/jsonp",
	},
	{
		accept: "application/json, text/event-stream",
		"content-type": "application/json;",
	},
	{ "content-type": "application/json", "mcp-protocol-version": "2025-06-18" },
	{
		accept: "application/json",
		"content-type": "application/json",
		"mcp-protocol-version": "2025-11-25",
	},
	{
		accept: "application/json, text/event-stream",
		"content-type": "application/json",
		"mcp-protocol-version": "2024-11-05",
	},
]) {
	await record(`framing ${JSON.stringify(headers)}`, headers, message("ping"));
}
// Broken and odd messages
for (const body of [
	"",
	"{",
	"null",
	"5",
	'"x"',
	"[]",
	"{}",
	"[{}]",
	"[1]",
	message("ping", undefined, "text"),
	message("ping", undefined, null),
	message("ping", undefined, 1.5),
	message("ping", undefined, true),
	message("ping", undefined, 9007199254740993),
	message("ping", {}),
	message("ping", { _meta: { progressToken: 1, x: 2 } }),
	message("ping", { _meta: { progressToken: 1.5 } }),
	message("ping", []),
	message("ping", null),
	message("ping", "x"),
	{ jsonrpc: "2.0", method: "ping" },
	{ jsonrpc: "1.0", id: 1, method: "ping" },
	{ ...message("ping"), more: 1 },
	{ ...message(""), id: 2 },
	{ ...message("ping"), method: 5 },
	{ jsonrpc: "2.0", id: 1, result: {} },
	{ jsonrpc: "2.0", id: 1, error: { code: 1, message: "x" } },
	{ jsonrpc: "2.0", id: 1, error: { code: "x" } },
	{ jsonrpc: "2.0", method: "notifications/initialized" },
	message("notifications/initialized"),
	{
		jsonrpc: "2.0",
		method: "notifications/cancelled",
		params: { requestId: 1 },
	},
	message("resources/list"),
	message("prompts/list"),
	message("logging/setLevel", { level: "info" }),
	message("tasks/list"),
	message("completion/complete"),
	message('no "such" é'),
	message("constructor"),
	initialize("2025-11-25"),
	initialize("2025-06-18"),
	initialize("2024-10-07"),
	initialize("1999-01-01"),
	initialize("2025-11-25", {
		capabilities: {
			sampling: {},
			elicitation: {},
			roots: { listChanged: true },
			experimental: { a: {} },
		},
	}),
	initialize("2025-11-25", { capabilities: { elicitation: { form: {} } } }),
	initialize("2025-11-25", { capabilities: { sampling: 5 } }),
	initialize("2025-11-25", { clientInfo: {} }),
	initialize("2025-11-25", { capabilities: { experimental: { a: 1 } } }),
	initialize(5),
	message("initialize"),
	message("initialize", {}),
	initialize("2025-11-25", { capabilities: { elicitation: 5 } }),
	initialize("2025-11-25", { capabilities: { elicitation: null } }),
	initialize("2025-11-25", { capabilities: { elicitation: [] } }),
	message("tools/list"),
	message("tools/list", {}),
	message("tools/list", { cursor: "x" }),
	message("tools/list", { cursor: 5 }),
	message("ping", { task: {} }),
	message("ping", { task: { ttl: 5 } }),
	message("ping", { task: { ttl: "x" } }),
	message("ping", { task: null }),
	message("tools/list", { task: {} }),
	message("resources/list", { task: {} }),
	message("tools/call"),
	message("tools/call", {}),
	message("tools/call", null),
	message("tools/call", []),
	message("tools/call", "x"),
	message("tools/call", { name: 5 }),
	message("tools/call", { name: "" }),
	message("tools/call", { name: "chat", arguments: [] }),
	message("tools/call", { name: "chat", arguments: "x" }),
	message("tools/call", { name: "chat", arguments: null }),
	message("tools/call", { name: "list-image-models", task: { ttl: 1 } }),
	message("tools/call", {
		name: "list-image-models",
		_meta: { "io.modelcontextprotocol/related-task": { taskId: "x" } },
	}),
	message("tools/call", {
		name: "list-image-models",
		_meta: { "io.modelcontextprotocol/related-task": {} },
	}),
	message("tools/call", { name: "list-image-models", more: 1 }),
	call("nothing"),
	call("constructor"),
	call("toString"),
	call("__proto__"),
	call("hasOwnProperty"),
	call('é"\n'),
	call("Chat"),
	call(" chat"),
	[message("ping")],
	[
		message("ping"),
		message("nothing", undefined, "b"),
		{ jsonrpc: "2.0", method: "notifications/initialized" },
	],
	[message("ping"), message("tools/call", { name: "chat", arguments: [] })],
	[message("ping"), {}],
	[message("initialize"), message("tools/call"), call("nothing", {}, 5)],
]) {
	await both(`message ${JSON.stringify(body).slice(0, 90)}`, body);
}
await both("the tools of a server that saves", message("tools/list"), {
	uploads: true,
});
await both("the tools where nothing is kept", message("tools/list"), {
	uploads: true,
	keepsNothing: true,
});

// Input of every tool
for (const [name, args, answer] of [
	["generate-audio", { model: "voice", input: "Welcome" }, "mock audio"],
	[
		"generate-video",
		{ model: "clip", prompt: "A wave", seconds: 5 },
		{
			id: "job_1",
			status: "queued",
			model: "clip",
			progress: 0,
			ignored: "hidden",
		},
	],
	[
		"get-video",
		{ video_id: "job_1" },
		{
			id: "job_1",
			status: "completed",
			content: [{ url: "https://example.com/video.mp4" }],
			expires_at: 777,
		},
	],
]) {
	await both(name + " result", call(name, args), { answers: [[200, answer]] });
	await both(name + " invalid", call(name, {}));
	await both(name + " refused", call(name, args), {
		answers: [[400, { error: { message: "Invalid parameters" } }]],
	});
}
const HELLO = [{ role: "user", content: "Hello é" }];
for (const [tool, inputs] of Object.entries({
	chat: [
		undefined,
		{},
		{ model: "m" },
		{ model: 5, messages: "x" },
		{ model: "m", messages: [{ role: "tool", content: 5 }, {}] },
		{ model: "m", messages: HELLO, temperature: 3, max_tokens: 0 },
		{ model: "m", messages: HELLO, stream: "x" },
		{ model: "m", messages: [], temperature: -1 },
	],
	"list-models": [
		{ limit: 0 },
		{ limit: 1.5 },
		{ limit: "x" },
		{ family: 5 },
		{ include_deactivated: "x" },
		{ limit: 1e300 },
		{ limit: null },
	],
	"generate-image": [
		{},
		{ prompt: 5 },
		{ prompt: "x", n: 11 },
		{ prompt: "x", n: 0, size: 5 },
	],
	"generate-nano-banana": [
		{},
		{ prompt: "x", aspect_ratio: "2:1" },
		{ prompt: "x", filename: 5 },
	],
	"get-account": [{ x: 1 }, { x: 1, y: 2 }],
	"get-usage": [
		{ from: "yesterday" },
		{ x: 1 },
		{ granularity: "week" },
		{ from: "2026-02-30" },
	],
	"get-usage-breakdown": [
		{},
		{ group_by: "x", limit: 0, offset: -1 },
		{
			group_by: "app",
			sort_by: "x",
			limit: 101,
			offset: 10001,
			from: "x",
			more: 1,
		},
	],
	"list-shared-sessions": [
		{ limit: 0 },
		{ limit: 21 },
		{ limit: 1.5 },
		{ x: 1 },
	],
	"get-shared-session": [{}, { id: "x" }, { id: "A".repeat(32) }],
})) {
	for (const input of inputs) {
		await both(`input of ${tool} ${JSON.stringify(input)}`, call(tool, input));
	}
}

// Lists of models
for (const input of [
	undefined,
	{},
	{ limit: 3 },
	{ limit: 500 },
	{ include_deactivated: true, limit: 500 },
	{ exclude_deprecated: true, limit: 500 },
	{ exclude_deprecated: true, include_deactivated: true, limit: 500 },
	{ family: "OpenAI" },
	{ family: "anthropic", limit: 2 },
	{ family: "" },
	{ family: "nobody" },
	{ family: "ßa" },
	{ family: "éa" },
	{ family: "ÉÀ x" },
]) {
	await record(
		`models ${JSON.stringify(input)}`,
		STREAMABLE,
		call("list-models", input),
	);
}
await both("image models", call("list-image-models", {}));

// Chats
const chat = (content, usage) => ({
	choices: [{ message: { role: "assistant", content } }],
	...(usage ? { usage } : {}),
});
const USAGE = { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 };
const talk = { model: "a/b", messages: HELLO };
for (const [name, input, answer] of [
	["plain", talk, [200, chat('Hi "é"\n', USAGE)]],
	[
		"every setting",
		{ ...talk, temperature: 0.5, max_tokens: 10.5, stream: true, more: 1 },
		[200, chat("Hi")],
	],
	["no text", talk, [200, chat(null, USAGE)]],
	["empty text", talk, [200, chat("", USAGE)]],
	[
		"odd usage",
		talk,
		[200, chat("Hi", { prompt_tokens: null, completion_tokens: 1.5 })],
	],
	["no choices", talk, [200, { choices: [] }]],
	["nothing", talk, [200, {}]],
	["null", talk, [200, "null"]],
	["parts", talk, [200, chat([{ type: "text", text: "x" }])]],
	["a number with usage", talk, [200, chat(5, USAGE)]],
	["halves", talk, [200, '{"choices":[{"message":{"content":"a\\ud83d"}}]}']],
	["no JSON", talk, [200, "<html>"]],
	["empty", talk, [200, ""]],
	["cut JSON", talk, [200, '{"a":']],
	["a refusal", talk, [402, { error: { message: "No credits", type: "x" } }]],
	[
		"a refusal with a message",
		talk,
		[429, { message: "Slow down", error: "x" }],
	],
	["a refusal in words", talk, [429, { error: "Slow down" }]],
	["a refusal without words", talk, [500, {}]],
	["a refusal that is null", talk, [500, "null"]],
	["a refusal that is a list", talk, [500, "[1]"]],
	["a refusal that is no JSON", talk, [502, "Bad gateway"]],
	["an empty refusal", talk, [503, ""]],
	[
		"a refusal of odd kinds",
		talk,
		[500, { message: ["a", null, 5, { b: 1 }], error: 1 }],
	],
	["a refusal with a number", talk, [500, { message: 0 }]],
	["no connection", talk, [0, ""]],
]) {
	await both(`chat: ${name}`, call("chat", input), { answers: [answer] });
}
await both("chat: beyond a limit", call("chat", talk), {
	refuses: "The API key has reached its limit",
});
await both(
	"a batch of tools",
	[call("chat", talk, 1), message("ping", undefined, 2), call("chat", talk, 3)],
	{
		answers: [
			[200, chat("one")],
			[500, "x"],
		],
	},
);

// Pictures
const PNG = Buffer.from("a picture").toString("base64");
const picture = (url) => ({ type: "image_url", image_url: { url } });
const drawn = (images, content) => ({
	choices: [{ message: { role: "assistant", content, images } }],
});
const DRAWN = {
	one: drawn([picture(`data:image/png;base64,${PNG}`)], "Here"),
	"several kinds": drawn(
		[
			picture(`data:image/jpeg;base64,${PNG}`),
			picture(`data:image/webp;x=1;BASE64,${PNG}`),
			picture("https://cdn.example/a.png"),
			picture(`data:image/tiff;base64,${PNG}`),
			picture(`data:;base64,${PNG}`),
		],
		null,
	),
	none: drawn([], "Cannot"),
	"no list": drawn(undefined, null),
	unreadable: drawn([
		picture("data:image/png,abc"),
		picture("data:image/png;base64,"),
		picture("data:x"),
		{ type: "other" },
		{ type: "image_url" },
		picture(""),
	]),
	"broken base64": drawn([picture("data:image/png;base64,a?b")], "x"),
	"base64 of odd length": drawn([picture("data:image/png;base64,abcde")]),
	"base64 with spaces": drawn([picture("data:image/png;base64,YWJj ZA==")]),
	"upper case": drawn([picture(`DATA:image/png;base64,${PNG}`)]),
	"empty text": drawn([picture("https://cdn.example/a.png")], ""),
	nothing: {},
};
for (const [name, answer] of Object.entries(DRAWN)) {
	await both(`image: ${name}`, call("generate-image", { prompt: "a cat" }), {
		answers: [[200, answer]],
	});
	await record(
		`banana: ${name}`,
		STREAMABLE,
		call("generate-nano-banana", { prompt: "a cat" }),
		{ answers: [[200, answer]] },
	);
	await record(
		`banana, saved: ${name}`,
		STREAMABLE,
		call("generate-nano-banana", { prompt: "a cat" }),
		{ answers: [[200, answer]], uploads: true },
	);
}
await both(
	"image: every setting",
	call("generate-image", { prompt: "x", model: "m", size: "1x1", n: 2.5 }),
	{ answers: [[200, DRAWN.one]] },
);
await both("image: refused", call("generate-image", { prompt: "x" }), {
	answers: [[400, { error: { message: "no" } }]],
});
await both("image: no connection", call("generate-image", { prompt: "x" }), {
	answers: [[0, ""]],
});

await both(
	"banana: refused",
	call("generate-nano-banana", { prompt: "x", aspect_ratio: "16:9" }),
	{ answers: [[400, { message: "no" }]] },
);
await both(
	"banana: beyond a limit",
	call("generate-nano-banana", { prompt: "x" }),
	{ refuses: "Budget" },
);
await both(
	"banana: nothing kept",
	call("generate-nano-banana", { prompt: "x", filename: "a/b" }),
	{ answers: [[200, DRAWN.one]], uploads: true, keepsNothing: true },
);
for (const filename of [
	"cat",
	"cat.jpg",
	"cat.tar.gz",
	".hidden",
	"a.",
	"..",
	".",
	"...",
	"a/b",
	"a\\b",
	"c:x",
	"C:",
	"",
	"ü é.png",
	"1:2",
]) {
	for (const [name, answer] of [
		["one", DRAWN.one],
		["several", DRAWN["several kinds"]],
	]) {
		await record(
			`banana named ${JSON.stringify(filename)}: ${name}`,
			STREAMABLE,
			call("generate-nano-banana", { prompt: "x", filename }),
			{ answers: [[200, answer]], uploads: true },
		);
	}
}

// Usage
const questions = {
	"get-account": [{}],
	"get-usage": [
		{},
		{ from: "2026-01-01", to: "2026-01-31", granularity: "hour" },
	],
	"get-usage-breakdown": [
		{ group_by: "model" },
		{
			offset: 10,
			limit: 5,
			sort_by: "cost",
			group_by: "api_key",
			to: "2026-02-28",
		},
	],
};
const { default: usage } = await import("./usage.mjs");
for (const [tool, inputs] of Object.entries(questions)) {
	for (const [index, input] of inputs.entries()) {
		for (const [name, answer] of [
			["good", [200, usage[tool]]],
			["more than asked", [200, { ...usage[tool], more: 1 }]],
			["incomplete", [200, {}]],
			["no JSON", [200, "x"]],
			["400", [400, "{}"]],
			["401", [401, "{}"]],
			["403", [403, "{}"]],
			["500", [500, "{}"]],
			["no connection", [0, ""]],
		].slice(0, index === 0 ? undefined : 1)) {
			await both(
				`${tool} ${JSON.stringify(input)}: ${name}`,
				call(tool, input),
				{ answers: [answer] },
			);
		}
	}
}

// Three files, so that none gets too large.
const files = {
	mcp: { book, cases: [] },
	"mcp-legacy": { cases: [] },
	"mcp-streamable": { cases: [] },
};
for (const one of cases) {
	const framing = /, (legacy|streamable)$/.exec(one.name)?.[1];
	files[framing ? `mcp-${framing}` : "mcp"].cases.push(one);
}
for (const [file, content] of Object.entries(files)) {
	const output = JSON.stringify(content);
	writeFileSync(`${TESTDATA}/${file}.json`, `${output}\n`);
	console.log(file, content.cases.length, "cases", output.length, "bytes");
}
process.exit(0);
