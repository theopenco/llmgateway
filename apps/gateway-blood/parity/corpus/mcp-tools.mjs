// `/mcp`: who may ask, both transports, and tools that ask this gateway, the platform's API and the storage Redis.
import usage from "../../golden/mcp/usage.mjs";
import { reply } from "../lib/answers.mjs";
import { nextTenant } from "../lib/cases.mjs";
import { speak } from "../lib/formats.mjs";
import { hashToken, invalidateTables, token } from "../lib/seed.mjs";
import { exchange, read, register, revoke, talk } from "./mcp.mjs";

const BOTH = "application/json, text/event-stream";
const message = (method, params, id = 1) => ({
	jsonrpc: "2.0",
	id,
	method,
	...(params && { params }),
});
const call = (name, args = {}, id = 1) =>
	message("tools/call", { name, arguments: args }, id);
const HELLO = [{ role: "user", content: "Hello é" }];
const chat = { model: "openai/gpt-4o-mini", messages: HELLO };
const INITIALIZE = message("initialize", {
	protocolVersion: "2025-06-18",
	capabilities: {},
	clientInfo: { name: "parity", version: "1" },
});

const post = (tenant, body, headers = {}) => ({
	method: "POST",
	path: "/mcp",
	headers: { Authorization: `Bearer ${token(tenant)}`, ...headers },
	body: typeof body === "string" ? body : JSON.stringify(body),
});
const streamable = (tenant, body, headers) =>
	post(tenant, body, { Accept: BOTH, ...headers });
const legacy = (tenant, body, headers) =>
	post(tenant, body, {
		Accept: "application/json",
		"mcp-session-id": "s-1",
		...headers,
	});

/** The same message with both transports. */
function both(name, body, { tenant = nextTenant(), ...options } = {}) {
	const more = { tenant, expect: 200, ...options };
	talk(`mcp/streamable/${name}`, [streamable(tenant, body)], more);
	talk(`mcp/legacy/${name}`, [legacy(tenant, body)], more);
}

// Without a key -----------------------------------------------------------------------------------
const get = (headers = {}) => ({ method: "GET", path: "/mcp", headers });
for (const [name, request, expect] of [
	["discovery", get(), 200],
	["discovery-head", { ...get(), method: "HEAD" }, 200],
	["discovery-any-origin", get({ Origin: "https://evil.example" }), 403],
	["discovery-own-origin", get({ Origin: "https://llmgateway.io" }), 200],
	["discovery-api-origin", get({ Origin: "https://gateway.example.com" }), 200],
	// The address of a gateway that has none set, which these have.
	["discovery-other-origin", get({ Origin: "https://api.llmgateway.io" }), 403],
	["unknown-version", get({ "MCP-Protocol-Version": "1999-01-01" }), 400],
	["known-version", get({ "MCP-Protocol-Version": "2025-06-18" }), 401],
	["stream", get({ Accept: "text/event-stream" }), 401],
	["posted", streamable("t01", INITIALIZE, { Authorization: null }), 401],
	["options", { ...get(), method: "OPTIONS" }, 401],
	["put", { ...get(), method: "PUT" }, 401],
	["below", { ...get(), path: "/mcp/" }, 404],
	["wrong-key", streamable("nobody", INITIALIZE), 401],
	[
		"wrong-access",
		streamable("t01", INITIALIZE, { Authorization: "Bearer mcp_at_nothing" }),
		401,
	],
]) {
	talk(`mcp/door/${name}`, [request], { expect });
}

// Whose key it is ---------------------------------------------------------------------------------
for (const [tenant, expect] of Object.entries({
	keyoff: 401,
	keydeleted: 401,
	keyexpired: 401,
	projectdeleted: undefined,
	orgoff: undefined,
	outsider: undefined,
	developerout: undefined,
	developer: 200,
	keylimit: 200,
	iamdeny: 200,
	iam_key_allow_ip_cidrs_stops: undefined,
	iam_key_allow_ip_cidrs_passes: undefined,
})) {
	talk(`mcp/key/${tenant}`, [streamable(tenant, message("ping"))], {
		tenant,
		expect,
	});
	talk(`mcp/key/${tenant}-legacy`, [legacy(tenant, message("ping"))], {
		tenant,
		expect,
	});
}
talk(
	"mcp/key/x-api-key",
	[
		streamable("t03", message("ping"), {
			Authorization: null,
			"x-api-key": token("t03"),
		}),
	],
	{ tenant: "t03", expect: 200 },
);
{
	const tenant = nextTenant();
	const access = (answers) => ({
		Authorization: `Bearer ${read(answers[1]).access_token}`,
	});
	talk(
		"mcp/key/access-token",
		[
			register(tenant),
			exchange({ grant_type: "client_credentials" }),
			(answers) => streamable(tenant, message("ping"), access(answers)),
			revoke(1, "access_token"),
			(answers) => streamable(tenant, message("ping"), access(answers)),
		],
		{ tenant, expect: "201,200,200,200,401" },
	);
}

// The streamable transport ------------------------------------------------------------------------
for (const [name, body, headers, expect] of [
	["initialize", INITIALIZE, {}, 200],
	["list", message("tools/list"), {}, 200],
	["notification", { jsonrpc: "2.0", method: "notifications/x" }, {}, 202],
	["unknown", message("resources/list"), {}, 200],
	["batch", [message("ping")], {}, 400],
	["no-json", "{", {}, 400],
	["no-message", "{}", {}, 400],
	["empty", "", {}, 400],
	["text", message("ping"), { "Content-Type": "text/plain" }, 415],
	["nul", call("chat", { ...chat, model: "a\0b" }), {}, undefined],
	[
		"version-only",
		message("ping"),
		{ Accept: "*/*", "MCP-Protocol-Version": "2025-11-25" },
		406,
	],
	["own-origin", message("ping"), { Origin: "https://llmgateway.io" }, 200],
]) {
	const tenant = nextTenant();
	talk(`mcp/streamable/${name}`, [streamable(tenant, body, headers)], {
		tenant,
		expect,
	});
}
for (const method of ["GET", "HEAD", "DELETE", "PUT"]) {
	talk(
		`mcp/streamable/method-${method.toLowerCase()}`,
		[{ ...streamable("t04", ""), method, body: undefined }],
		{ tenant: "t04", expect: 405 },
	);
}
{
	const tenant = nextTenant();
	talk(
		"mcp/streamable/one-connection",
		[INITIALIZE, message("tools/list"), call("list-image-models")].map((body) =>
			streamable(tenant, body),
		),
		{ tenant, expect: "200,200,200" },
	);
}

// The transport of older clients ------------------------------------------------------------------
for (const [name, body, headers, expect] of [
	["initialize", INITIALIZE, {}, 200],
	["list", message("tools/list"), {}, 200],
	[
		"notification",
		{ jsonrpc: "2.0", method: "notifications/initialized" },
		{},
		200,
	],
	["unknown", message("resources/list"), {}, 200],
	[
		"batch",
		[
			message("ping"),
			message("nothing", undefined, "b"),
			call("list-image-models"),
		],
		{},
		200,
	],
	["thrown", call("chat", []), {}, 500],
	["no-json", "{", {}, 400],
	["no-message", "[]", {}, 400],
	["empty", "", {}, 400],
	["text", message("ping"), { "Content-Type": "text/plain" }, 200],
	["new-session", message("ping"), { "mcp-session-id": null }, 200],
]) {
	const tenant = nextTenant();
	talk(`mcp/legacy/${name}`, [legacy(tenant, body, headers)], {
		tenant,
		expect,
	});
}
for (const [method, expect] of Object.entries({
	DELETE: 204,
	PUT: 405,
	HEAD: 405,
	OPTIONS: 405,
})) {
	talk(
		`mcp/legacy/method-${method.toLowerCase()}`,
		[
			{
				...legacy("t05", "", { Accept: "text/event-stream" }),
				method,
				body: undefined,
			},
		],
		{ tenant: "t05", expect },
	);
}
const open = (tenant, headers = {}) => ({
	method: "GET",
	path: "/mcp",
	staysOpen: true,
	headers: {
		Authorization: `Bearer ${token(tenant)}`,
		Accept: "text/event-stream",
		"mcp-session-id": "s-1",
		...headers,
	},
});
const pause = { sleep: 300 };
{
	const tenant = nextTenant();
	const same = (body) => ({ beside: legacy(tenant, body) });
	talk(
		"mcp/stream/answers",
		[
			open(tenant, { "x-forwarded-proto": "https" }),
			same(message("ping")),
			same([message("tools/list"), call("chat", chat, 7)]),
			same(message("nothing")),
			pause,
		],
		{ tenant, expect: "200,200,200,200" },
	);
	talk(
		"mcp/stream/other-session",
		[
			open(tenant),
			{ beside: legacy(tenant, message("ping"), { "mcp-session-id": "s-2" }) },
			pause,
		],
		{ tenant, expect: "200,200" },
	);
	talk(
		"mcp/stream/given-up",
		[
			open(tenant),
			{
				beside: { ...legacy(tenant, ""), method: "DELETE", body: undefined },
				method: "DELETE",
			},
			same(message("ping")),
			pause,
		],
		{ tenant, expect: "200,204,200" },
	);
	const other = nextTenant();
	const foreign = { ...legacy(other, ""), body: undefined };
	talk(
		"mcp/stream/foreign",
		[
			open(tenant),
			{ beside: legacy(other, message("ping")) },
			{ beside: { ...foreign, method: "DELETE" }, method: "DELETE" },
			{ beside: open(other), method: "GET" },
			{ beside: legacy(other, "[]") },
			pause,
		],
		{ tenant, expect: "200,403,403,403,400" },
	);
	talk(
		"mcp/stream/unnamed",
		[open(tenant, { "mcp-session-id": null }), pause],
		{ tenant, expect: 200 },
	);
	let held;
	const become = async (redis, database, status) => {
		await database.query(
			"update api_key set status = $1 where token_hash = $2",
			[status, hashToken(token(tenant))],
		);
		await invalidateTables(redis, ["api_key"]);
	};
	talk(
		"mcp/stream/key-switched-off",
		[
			open(tenant),
			{
				run: async () => {
					// The next request has read its key before this counts.
					setTimeout(() => void become(...held, "inactive"), 150);
				},
			},
			{ beside: legacy(tenant, call("chat", chat)) },
			pause,
		],
		{
			tenant,
			expect: "200,200",
			upstream: async (given) => {
				await new Promise((resolve) => setTimeout(resolve, 500));
				await speak()(given);
			},
			before: (redis, database) => {
				held = [redis, database];
			},
			after: async (redis, database) => await become(redis, database, "active"),
		},
	);
}

// Tools that ask this gateway ---------------------------------------------------------------------
both("chat", call("chat", chat));
both(
	"chat-settings",
	call("chat", { ...chat, temperature: 0.5, max_tokens: 20 }),
);
both("chat-unknown-model", call("chat", { ...chat, model: "nobody" }));
both("chat-refused", call("chat", chat), {
	upstream: reply({ error: { message: "no" } }, { status: 400 }),
});
both("chat-provider-down", call("chat", chat), {
	upstream: reply("down", { status: 503 }),
});
both("chat-bad-input", call("chat", { model: 5 }));
both("chat-beyond-limit", call("chat", chat), { tenant: "keylimit" });
both("chat-member-spent", call("chat", chat), { tenant: "memberspent" });
both("chat-project-spent", call("chat", chat), { tenant: "projectspent" });
both("chat-no-credits", call("chat", chat), { tenant: "nocredits" });
both("chat-denied-model", call("chat", chat), { tenant: "iamdeny" });
for (const tenant of [
	"guest_paying",
	"guest_empty",
	"dev_fresh",
	"dev_spent",
]) {
	// What a guest's chat cost stays held until the worker bills it.
	both(`chat-${tenant}`, call("chat", chat), {
		tenant,
		leavesHeld: tenant === "guest_paying",
	});
	both(`list-${tenant}`, message("tools/list"), { tenant });
}
both("two-chats", [call("chat", chat, 1), call("chat", chat, 2)], {
	expect: undefined,
});
{
	const tenant = nextTenant();
	const itself = {
		"User-Agent": "Cliént/1",
		"X-Source": "parity.example",
		"HTTP-Referer": "https://app.example/",
		"X-Title": "Töol",
		"X-OpenRouter-Title": "Other",
		"X-Forwarded-For": "203.0.113.7, 10.0.0.1",
		"X-Request-Id": "mine",
		Origin: "https://llmgateway.io",
	};
	talk(
		"mcp/streamable/chat-about-itself",
		[streamable(tenant, call("chat", chat), itself)],
		{ tenant, expect: 200 },
	);
	// Another gateway answers the chats here, and that is the scripted provider: it shows the headers of the hop.
	for (const framing of [streamable, legacy]) {
		talk(
			`mcp/hop/${framing === legacy ? "legacy" : "streamable"}`,
			[
				framing(tenant, call("chat", chat), itself),
				framing(tenant, call("generate-image", { prompt: "a cat" })),
			],
			{ tenant, env: "hop", expect: "200,200", logsNothing: true },
		);
	}
	talk(
		"mcp/streamable/client-leaves",
		[{ ...streamable(tenant, call("chat", chat)), leavesAfter: 150 }],
		{
			tenant,
			upstream: async (given) => {
				await new Promise((resolve) => setTimeout(resolve, 500));
				await speak()(given);
			},
			settleMs: 600,
		},
	);
	talk(
		"mcp/legacy/chat-too-slow",
		[
			legacy(tenant, [call("chat", chat, 1), message("ping", undefined, 2)]),
			{ sleep: 6000 },
		],
		{
			tenant,
			expect: 200,
			slow: true,
			timeoutMs: 90_000,
			upstream: async (given) => {
				await new Promise((resolve) => setTimeout(resolve, 64_000));
				await speak()(given);
			},
		},
	);
}

// Pictures ----------------------------------------------------------------------------------------
const PIXEL =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const draws = (images) =>
	speak({ images, usage: { image: 1290, output: 1300, cacheRead: 0 } });
const DRAWN = {
	tenant: "pinnedtier",
	upstream: draws([{ data: PIXEL }]),
};
const banana = (more) =>
	call("generate-nano-banana", { prompt: "a cat", ...more });
both("banana", banana({ aspect_ratio: "16:9" }), { ...DRAWN, env: "all" });
both("banana-saved", banana({ filename: "cat" }), { ...DRAWN, env: "office" });
both("banana-saved-as-named", banana(), { ...DRAWN, env: "office" });
both("banana-saved-twice", banana({ filename: "cat.webp" }), {
	...DRAWN,
	env: "office",
	upstream: draws([{ data: PIXEL }, { data: "UklGRg==", type: "image/webp" }]),
});
both("banana-not-kept", banana({ filename: "cat" }), {
	...DRAWN,
	env: "office",
	tenant: "noretention",
});
both("list-not-kept", message("tools/list"), {
	env: "office",
	tenant: "noretention",
});
both("banana-elsewhere", banana({ filename: "../cat" }), {
	...DRAWN,
	env: "office",
});
both(
	"image",
	call("generate-image", {
		prompt: "a cat",
		model: "google-vertex/gemini-2.5-flash-image",
		n: 1,
	}),
	{ ...DRAWN, env: "all" },
);
both("image-default-model", call("generate-image", { prompt: "a cat" }), {
	env: "all",
	tenant: "pinnedtier",
	upstream: reply({
		request_id: "r",
		output: {
			choices: [
				{
					finish_reason: "stop",
					message: {
						role: "assistant",
						content: [{ image: "https://cdn.example/a.png" }],
					},
				},
			],
		},
		usage: { image_count: 1, width: 1024, height: 1024 },
	}),
});
both(
	"image-from-a-chat-model",
	call("generate-image", { prompt: "x", model: chat.model }),
);

// Models ------------------------------------------------------------------------------------------
both("models", call("list-models"));
both(
	"models-all",
	call("list-models", { limit: 5000, include_deactivated: true }),
);
both(
	"models-family",
	call("list-models", {
		limit: 5000,
		family: "Anthropic",
		exclude_deprecated: true,
	}),
);
both("models-no-family", call("list-models", { family: "écoute" }));
both("image-models", call("list-image-models"));
for (const [name, args] of [
	["generate-audio", { model: "invalid-audio", input: "Hello" }],
	["generate-video", { model: "invalid-video", prompt: "A wave", seconds: 5 }],
	["get-video", { video_id: "missing-job" }],
]) {
	both(name + "-missing", call(name, args), { logsNothing: true });
	both(name + "-invalid", call(name, {}), { logsNothing: true });
}

// Usage -------------------------------------------------------------------------------------------
const asked = { logsNothing: true };
for (const [tool, args] of Object.entries({
	"get-account": {},
	"get-usage": { from: "2026-01-01", granularity: "hour" },
	"get-usage-breakdown": { group_by: "model", limit: 5 },
})) {
	both(tool, call(tool, args), { ...asked, upstream: reply(usage[tool]) });
}
for (const status of [400, 401, 403, 302, 500]) {
	both(`usage-${status}`, call("get-usage"), {
		...asked,
		upstream: reply({}, { status, headers: { location: "/elsewhere" } }),
	});
}
both("usage-broken-off", call("get-usage"), {
	...asked,
	upstream: reply(usage["get-usage"], { cutAt: 50 }),
});
both("usage-nobody", call("get-usage"), { ...asked, refuseUpstream: true });
{
	const tenant = nextTenant();
	talk(
		"mcp/streamable/usage-about-itself",
		[
			streamable(tenant, call("get-account"), {
				"X-Forwarded-For": "203.0.113.7, 10.0.0.1",
				"X-Title": "Tool",
				Origin: "https://llmgateway.io",
			}),
		],
		{ tenant, expect: 200, ...asked, upstream: reply(usage["get-account"]) },
	);
}

// Shared sessions ---------------------------------------------------------------------------------
const ID = (digit) => String(digit).repeat(32);
/** Sessions of a project in the storage Redis: its developer's, a teammate's, and one whose index entry is all that is left. */
const withSessions =
	(tenant) => async (redis, _database, _upstream, storage) => {
		const project = `parity-project-${tenant}`;
		const owner = `parity-user-${tenant}`;
		const store = async (id, ownerId, meta, turns, files) => {
			const key = `shared_sessions:s:${project}:${id}`;
			if (meta) {
				await storage.hset(`${key}:meta`, {
					sessionId: `s-${id}`,
					ownerId,
					...meta,
				});
				await storage.rpush(
					`${key}:turns`,
					...turns.map((turn) => JSON.stringify(turn)),
				);
				for (const [index, file] of files.entries()) {
					await storage.zadd(`${key}:files`, index, file);
				}
			}
			const at = Number(id[0]);
			await storage.zadd(`shared_sessions:idx:p:${project}`, at, id);
			await storage.zadd(`shared_sessions:idx:m:${project}:${ownerId}`, at, id);
		};
		const at = 1_766_500_000_123;
		await store(
			ID(3),
			owner,
			{
				agent: "codex",
				model: "m",
				workspace: "/w",
				title: "Títle",
				turns: "2",
				requests: "4",
				startedAt: String(at),
				updatedAt: String(at + 1000),
			},
			[
				{ k: "p", t: 'Do "it" 🚀', at },
				{ k: "a", t: `${"é".repeat(598)}🚀${"x".repeat(50)}`, at: at + 5 },
				{ k: "?", t: "x", at },
			],
			["a.ts", "b.ts"],
		);
		await store(
			ID(4),
			"parity-user-t01",
			{ agent: "someone", title: "Theirs", startedAt: "x" },
			[{ k: "p", t: "Hi", at }],
			[],
		);
		await store(ID(5), owner);
	};
for (const tenant of ["sharesown", "sharesall", "sharesout", "t06"]) {
	const more = {
		tenant,
		env: "office",
		before: withSessions(tenant),
		expect: undefined,
	};
	both(`sessions-${tenant}`, call("list-shared-sessions"), more);
	both(
		`sessions-limited-${tenant}`,
		call("list-shared-sessions", { limit: 1 }),
		more,
	);
	both(
		`session-own-${tenant}`,
		call("get-shared-session", { id: ID(3) }),
		more,
	);
	both(
		`session-theirs-${tenant}`,
		call("get-shared-session", { id: ID(4) }),
		more,
	);
	both(
		`session-gone-${tenant}`,
		call("get-shared-session", { id: ID(5) }),
		more,
	);
}

// Browsers ----------------------------------------------------------------------------------------
{
	const tenant = nextTenant();
	const origin = { Origin: "https://app.example.com" };
	talk(
		"mcp/browser/allowed",
		[streamable(tenant, message("ping"), origin), get(origin)],
		{ tenant, env: "browsers", expect: "200,200" },
	);
	talk(
		"mcp/browser/stream",
		[
			open(tenant, origin),
			{
				beside: {
					...legacy(tenant, "", origin),
					method: "DELETE",
					body: undefined,
				},
				method: "DELETE",
			},
		],
		{ tenant, env: "browsers", expect: "200,204" },
	);
	talk(
		"mcp/eu/both",
		[
			streamable(tenant, message("ping")),
			legacy(tenant, message("ping")),
			legacy(tenant, call("list-shared-sessions")),
			streamable(tenant, { jsonrpc: "2.0", method: "notifications/x" }),
		],
		{ tenant, env: "eu", expect: "200,200,200,202" },
	);
	talk(
		"mcp/browser/oauth",
		[
			register(tenant, {}, origin),
			{ path: "/.well-known/oauth-protected-resource/mcp", headers: origin },
			{
				path: "/oauth/token",
				method: "OPTIONS",
				headers: { ...origin, "Access-Control-Request-Method": "POST" },
			},
		],
		{ tenant, env: "browsers", expect: "201,200,204" },
	);
	talk(
		"mcp/browser/preflight",
		[
			{
				...get({ ...origin, "Access-Control-Request-Method": "POST" }),
				method: "OPTIONS",
			},
		],
		{ env: "browsers", expect: 204 },
	);
	talk(
		"mcp/browser/other",
		[streamable(tenant, message("ping"), { Origin: "https://evil.example" })],
		{ tenant, env: "browsers", expect: 403 },
	);
}
