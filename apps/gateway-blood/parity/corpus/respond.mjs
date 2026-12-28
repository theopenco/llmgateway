// respond/*: /v1/responses and /v1/conversations, with what they keep in the storage Redis.
import {
	chunks,
	completion,
	dropBeforeHeaders,
	events,
	pausing,
	reply,
	silence,
	stream,
} from "../lib/answers.mjs";
import { casesWith, headersFor } from "../lib/cases.mjs";
import { encodeRequest } from "../lib/client.mjs";
import { hashToken, orgId, upsert } from "../lib/seed.mjs";

const MODEL = "gpt-4o-mini";
const TENANT = "respond";
const PROJECT = `parity-project-${TENANT}`;
const TTL = 30 * 86_400;
const PIXEL =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const { call } = casesWith({ model: MODEL, env: "openai", tenant: TENANT });

// Both gateways are to find the same, a few seconds apart.
const LOADED = Math.floor(Date.now() / 60_000) * 60;
const seconds = () => Math.max(LOADED, Math.floor(Date.now() / 600_000) * 600);
const put = async (storage, key, value) =>
	await storage.set(
		key,
		typeof value === "string" ? value : JSON.stringify(value),
		"EX",
		TTL,
	);

// What is stored before a case ------------------------------------------------------------------

const SAID = { type: "message", role: "user", content: "What is 2+2?" };
const PICTURE = {
	type: "message",
	role: "user",
	id: "msg_mine",
	content: [
		{ type: "input_text", text: "Look" },
		{ type: "input_text", text: "here" },
	],
};
const ANSWER = {
	id: "msg_answer",
	type: "message",
	role: "assistant",
	status: "completed",
	content: [{ type: "output_text", text: "4 \ud83d", annotations: [] }],
};
const THOUGHT = {
	id: "rs_thought",
	type: "reasoning",
	summary: [{ type: "summary_text", text: "Adding" }],
	encrypted_content: "secret",
};
const CALL = {
	id: "fc_call",
	type: "function_call",
	call_id: "call_1",
	name: "get_weather",
	arguments: '{"city":"Berlin"}',
	status: "completed",
};
const TOOLS = [
	{ type: "function", name: "get_weather", parameters: { type: "object" } },
];

const items = async (storage) => {
	await put(storage, `responses:item:${PROJECT}:h_said`, SAID);
	await put(storage, `responses:item:${PROJECT}:h_picture`, PICTURE);
	for (const item of [ANSWER, THOUGHT, CALL]) {
		await put(storage, `responses:gen-item:${PROJECT}:${item.id}`, item);
	}
	await put(storage, `responses:tools:${PROJECT}:t_1`, TOOLS);
};

/** A stored response under `resp_seeded`. */
const stored =
	(over = {}, shown = {}, marks = {}) =>
	async (redis, database, port, storage) => {
		await items(storage);
		const created = seconds() - (over.age ?? 0);
		await put(storage, `responses:resp:${PROJECT}:resp_seeded`, {
			model: "gpt-4o-mini-2024-07-18",
			instructions: "Be brief.",
			status: "completed",
			incomplete_details: null,
			reasoning: { effort: null, summary: null },
			usage: {
				input_tokens: 27,
				output_tokens: 16,
				total_tokens: 43,
				input_tokens_details: { cached_tokens: 3 },
				output_tokens_details: { reasoning_tokens: 0 },
				cost: 0.0000136,
				cost_details: { total_cost: 0.0000136 },
			},
			created_at: created,
			inputRefs: ["h_said", "h_said", "h_picture"],
			outputRefs: ["gen:rs_thought", "gen:msg_answer"],
			refVersion: 2,
			response: {
				id: "resp_seeded",
				object: "response",
				created_at: created,
				status: "completed",
				background: false,
				model: "gpt-4o-mini-2024-07-18",
				error: null,
				metadata: { a: "b" },
				...shown,
			},
			toolsRef: "t_1",
			...over,
			age: undefined,
		});
		for (const [field, value] of Object.entries(marks)) {
			await put(
				storage,
				`responses:bg:${field}:${PROJECT}:resp_seeded`,
				typeof value === "function" ? value() : value,
			);
		}
	};
const running = (marks, over = {}) =>
	stored(
		{ status: "queued", usage: undefined, outputRefs: [], ...over },
		{ background: true, status: "queued" },
		marks,
	);

/** A conversation `conv_seeded` with `count` items. */
const talk =
	(count = 4) =>
	async (redis, database, port, storage) => {
		await items(storage);
		await put(storage, `responses:conv:${PROJECT}:conv_seeded`, {
			created_at: seconds(),
			metadata: { topic: "sums" },
		});
		const refs = ["h_said", "gen:rs_thought", "gen:msg_answer", "h_picture"];
		await storage.rpush(
			`responses:conv-items:${PROJECT}:conv_seeded`,
			...Array.from({ length: count }, (_, n) =>
				JSON.stringify({ id: `it_${n}`, ref: refs[n % 4] }),
			),
		);
	};

const row = (columns) =>
	upsert("log", {
		request_id: "legacy",
		organization_id: orgId(TENANT),
		project_id: PROJECT,
		api_key_id: `parity-key-${TENANT}`,
		duration: 1,
		requested_model: MODEL,
		used_model: `openai/${MODEL}`,
		used_provider: "openai",
		response_size: 1,
		mode: "credits",
		used_mode: "credits",
		created_at: new Date().toISOString(),
		updated_at: new Date().toISOString(),
		...columns,
	});
/** A response from before the storage, in the log table. Postgres takes no half characters. */
const legacy = async (redis, database) => {
	await database.query(
		row({
			id: "resp_legacy",
			responses_api_data: JSON.stringify({
				input: [SAID, { type: "item_reference", id: "msg_answer" }],
				output: [
					{
						...ANSWER,
						id: "msg_legacy",
						content: [{ type: "output_text", text: "4", annotations: [] }],
					},
				],
				instructions: "Be old.",
				model: MODEL,
				usage: { input_tokens: 5, output_tokens: 2 },
				created_at: 1_766_000_000,
			}),
		}),
	);
};

/** The session of an end user, `es_respond`. */
const session = async (redis, database) => {
	const stamps = {
		project_id: "parity-project-respondusers",
		organization_id: orgId("respondusers"),
		created_at: "2026-01-02 10:20:30.12",
		updated_at: "2026-01-02 10:20:30.12",
	};
	const created_by = "parity-user-respondusers";
	const links = {
		end_customer_id: "parity-customer",
		wallet_id: "parity-wallet",
	};
	for (const [table, columns] of [
		["end_customer", { id: "parity-customer", external_id: "c1", ...stamps }],
		[
			"wallet",
			{
				id: links.wallet_id,
				end_customer_id: links.end_customer_id,
				balance: "7.25",
				...stamps,
			},
		],
		[
			"api_key",
			{
				...stamps,
				organization_id: undefined,
				id: "parity-key-customer",
				created_by,
				description: "end users",
				token_hash: "parity-customer",
				token_masked: "none",
				key_type: "end_user_customer",
				end_customer_wallet_id: links.wallet_id,
			},
		],
		[
			"end_user_session",
			{
				...stamps,
				...links,
				id: "parity-session",
				created_by,
				token_hash: hashToken("es_respond"),
				expires_at: "2099-01-01 00:00:00",
			},
		],
	]) {
		const known = Object.entries(columns).filter(
			([, value]) => value !== undefined,
		);
		await database.query(upsert(table, Object.fromEntries(known)));
	}
};
const forget = async (redis, database) => {
	await database.query("delete from log where id = 'resp_legacy'");
};

const at = (path, method = "GET", more = {}) => ({
	path: `/v1/responses${path}`,
	method,
	...more,
});
const of = (path, method = "GET", more = {}) => ({
	path: `/v1/conversations${path}`,
	method,
	...more,
});

// Reading, cancelling and deleting --------------------------------------------------------------

call("respond/read", at("/resp_seeded", "GET", { before: stored() }));
call(
	"respond/read-include",
	at("/resp_seeded?include[]=reasoning.encrypted_content", "GET", {
		before: stored(),
	}),
);
call("respond/read-unknown", at("/resp_nowhere"));
call("respond/read-odd-id", at("/a%20b%2Fc%25d"));
call("respond/read-head", at("/resp_seeded", "HEAD", { before: stored() }));
call(
	"respond/read-routing-metadata",
	at("/resp_seeded", "GET", {
		before: stored(
			{},
			{ metadata: { a: "b", request_id: "x", routing: [{}], cached: true } },
		),
	}),
);
call(
	"respond/read-incomplete",
	at("/resp_seeded", "GET", {
		before: stored({
			status: "incomplete",
			response: undefined,
			toolsRef: undefined,
			reasoning: null,
		}),
	}),
);
call(
	"respond/read-failed",
	at("/resp_seeded", "GET", {
		before: stored({
			status: "failed",
			error: { code: "x", message: "y" },
			usage: undefined,
		}),
	}),
);
call(
	"respond/read-legacy",
	at("/resp_legacy", "GET", { before: legacy, after: forget }),
);
call(
	"respond/read-legacy-items",
	at("/resp_legacy/input_items?order=asc", "GET", {
		before: legacy,
		after: forget,
	}),
);
call("respond/read-queued", at("/resp_seeded", "GET", { before: running({}) }));
call(
	"respond/read-running",
	at("/resp_seeded", "GET", {
		before: running({ started: () => String(seconds() * 1000) }),
	}),
);
call(
	"respond/read-dead",
	at("/resp_seeded", "GET", {
		before: running({}, { age: 300 }),
		settleMs: 300,
	}),
);
call(
	"respond/read-cancelled",
	at("/resp_seeded", "GET", {
		before: running({
			outcome: "cancelled",
			usage: '{"input_tokens":3,"cost":0.25}',
		}),
	}),
);
call(
	"respond/read-deleted-run",
	at("/resp_seeded", "GET", { before: running({ deleted: "1" }) }),
);
for (const [name, headers] of Object.entries({
	"no-key": { Authorization: null },
	"bad-key": { Authorization: "Bearer nobody" },
})) {
	call(`respond/read-${name}`, at("/resp_seeded", "GET", { headers }));
	call(
		`respond/create-${name}`,
		at("", "POST", { headers, body: { model: MODEL, input: "hi" } }),
	);
	call(`respond/talk-${name}`, of("", "POST", { headers, body: {} }));
}
for (const tenant of ["keyoff", "keyexpired", "orgdeleted", "projectdeleted"]) {
	call(`respond/read-${tenant}`, at("/resp_seeded", "GET", { tenant }));
	call(
		`respond/create-${tenant}`,
		at("", "POST", { tenant, body: { model: MODEL, input: "hi" } }),
	);
}
for (const tenant of ["projectspent", "memberspent", "teamspent"]) {
	call(`respond/read-${tenant}`, at("/resp_nowhere", "GET", { tenant }));
	call(
		`respond/create-${tenant}`,
		at("", "POST", { tenant, body: { model: MODEL, input: "hi" } }),
	);
}
for (const [name, query] of Object.entries({
	plain: "",
	asc: "?order=asc&limit=2",
	after: "?after=h_said&order=asc&include=reasoning.encrypted_content",
	repeat: "?after=h_said_1&order=asc",
	"bad-limit": "?limit=0",
	"bad-order": "?order=up",
	"bad-after": "?after=nowhere",
})) {
	call(
		`respond/input-items-${name}`,
		at(`/resp_seeded/input_items${query}`, "GET", { before: stored() }),
	);
	call(
		`respond/talk-items-${name}`,
		of(
			`/conv_seeded/items${query.replace("h_said_1", "it_1").replace("h_said", "it_0")}`,
			"GET",
			{ before: talk() },
		),
	);
}
call("respond/input-items-unknown", at("/resp_nowhere/input_items"));
call("respond/delete", at("/resp_seeded", "DELETE", { before: stored() }));
call("respond/delete-unknown", at("/resp_nowhere", "DELETE"));
call(
	"respond/delete-running",
	at("/resp_seeded", "DELETE", {
		before: running({ started: () => String(seconds() * 1000) }),
	}),
);
call(
	"respond/cancel-plain",
	at("/resp_seeded/cancel", "POST", { before: stored() }),
);
call("respond/cancel-unknown", at("/resp_nowhere/cancel", "POST"));
call(
	"respond/cancel-queued",
	at("/resp_seeded/cancel", "POST", { before: running({}) }),
);
call(
	"respond/cancel-finished",
	at("/resp_seeded/cancel", "POST", {
		before: stored({}, { background: true }),
	}),
);

// Conversations ---------------------------------------------------------------------------------

call("respond/talk-create-empty", of("", "POST"));
call(
	"respond/talk-create",
	of("", "POST", {
		before: talk(),
		body: {
			metadata: { b: "1", 1: "2" },
			items: [
				SAID,
				{ role: "user", content: "x" },
				{ type: "item_reference", id: "msg_answer" },
				{ type: "item_reference", id: "nowhere" },
			],
		},
	}),
);
call(
	"respond/talk-create-wrong",
	of("", "POST", { body: { metadata: { a: 5 }, items: [{ type: "x" }] } }),
);
call("respond/talk-create-not-json", of("", "POST", { body: "{" }));
call(
	"respond/talk-create-deep",
	of("", "POST", { body: `{"items":${"[".repeat(200)}${"]".repeat(200)}}` }),
);
call(
	"respond/talk-create-very-deep",
	of("", "POST", { body: `${"[".repeat(3000)}${"]".repeat(3000)}` }),
);
call(
	"respond/talk-create-zdr",
	of("", "POST", { tenant: "respondzdr", body: {} }),
);
call("respond/talk-read", of("/conv_seeded", "GET", { before: talk() }));
call("respond/talk-read-unknown", of("/conv_nowhere"));
call(
	"respond/talk-update",
	of("/conv_seeded", "POST", {
		before: talk(),
		body: { metadata: { z: "1" } },
	}),
);
call(
	"respond/talk-update-wrong",
	of("/conv_seeded", "POST", { before: talk(), body: {} }),
);
call(
	"respond/talk-update-unknown",
	of("/conv_nowhere", "POST", { body: { metadata: {} } }),
);
call("respond/talk-delete", of("/conv_seeded", "DELETE", { before: talk() }));
call("respond/talk-delete-unknown", of("/conv_nowhere", "DELETE"));
call("respond/talk-items-unknown", of("/conv_nowhere/items"));
call(
	"respond/talk-add",
	of("/conv_seeded/items", "POST", {
		before: talk(),
		body: {
			items: [
				SAID,
				PICTURE,
				{ type: "function_call_output", id: "it_1", call_id: "c", output: "x" },
			],
		},
	}),
);
call(
	"respond/talk-add-none",
	of("/conv_seeded/items", "POST", { before: talk(), body: { items: [] } }),
);
call(
	"respond/talk-add-unknown",
	of("/conv_nowhere/items", "POST", { body: { items: [SAID] } }),
);
call(
	"respond/talk-add-full",
	of("/conv_seeded/items", "POST", {
		before: talk(1000),
		body: { items: [SAID] },
	}),
);
call(
	"respond/talk-item",
	of("/conv_seeded/items/it_1", "GET", { before: talk() }),
);
call(
	"respond/talk-item-unknown",
	of("/conv_seeded/items/nowhere", "GET", { before: talk() }),
);
call(
	"respond/talk-item-delete",
	of("/conv_seeded/items/it_1", "DELETE", { before: talk() }),
);
call(
	"respond/talk-item-delete-unknown",
	of("/conv_seeded/items/nowhere", "DELETE", { before: talk() }),
);

// Refusals of POST /v1/responses ----------------------------------------------------------------

const refused = (name, body, more = {}) =>
	call(`respond/refused-${name}`, at("", "POST", { body, ...more }));
refused("not-json", "{");
refused("empty", "");
refused(
	"deep",
	`{"model":"${MODEL}","input":${"[".repeat(200)}${"]".repeat(200)}}`,
);
refused("nothing", {});
refused("items", {
	model: MODEL,
	input: [{ role: "user", content: [{ type: "input_text" }] }, { type: "x" }],
});
refused("background-stream", {
	model: MODEL,
	input: "hi",
	background: true,
	stream: true,
});
refused("both-histories", {
	model: MODEL,
	input: "hi",
	conversation: "conv_seeded",
	previous_response_id: "resp_seeded",
});
refused("zdr", { model: MODEL, input: "hi" }, { tenant: "respondzdr" });
refused("conversation-unstored", {
	model: MODEL,
	input: "hi",
	conversation: "conv_seeded",
	store: false,
});
refused("background-unstored", {
	model: MODEL,
	input: "hi",
	background: true,
	store: false,
});
refused("previous-unknown", {
	model: MODEL,
	input: "hi",
	previous_response_id: "resp_nowhere",
});
refused(
	"previous-unfinished",
	{ model: MODEL, input: "hi", previous_response_id: "resp_seeded" },
	{ before: running({}) },
);
refused("conversation-unknown", {
	model: MODEL,
	input: "hi",
	conversation: "conv_nowhere",
});
refused(
	"conversation-full",
	{ model: MODEL, input: "hi", conversation: "conv_seeded" },
	{ before: talk(1000) },
);
refused("model", { model: "no-such-model", input: "hi" });
refused("no-credits", { model: MODEL, input: "hi" }, { tenant: "nocredits" });
for (const [name, body] of Object.entries({
	"not-json": "{",
	wrong: { input: 5 },
	nothing: { model: MODEL },
	"previous-unknown": { model: MODEL, previous_response_id: "resp_nowhere" },
})) {
	call(`respond/compact-${name}`, at("/compact", "POST", { body }));
}

// Responses -------------------------------------------------------------------------------------

const answered = (message, choice) => reply(completion({ message, choice }));
const WITH_CALL = answered(
	{
		content: null,
		tool_calls: [
			{
				id: "call_9",
				type: "function",
				function: { name: "get_weather", arguments: '{"city":"Rome"}' },
			},
		],
	},
	{ finish_reason: "tool_calls" },
);
const both = (name, body, more = {}) => {
	call(
		`respond/${name}`,
		at("", "POST", { body: { model: MODEL, ...body }, ...more }),
	);
	call(
		`respond/${name}-stream`,
		at("", "POST", { body: { model: MODEL, ...body, stream: true }, ...more }),
	);
};
both("text", { input: "Say hello." });
both("text-unstored", { input: "Say hello.", store: false });
both(
	"text-zdr",
	{ input: "Say hello.", store: false },
	{ tenant: "respondzdr" },
);
both("items", {
	instructions: "Be brief.",
	metadata: { a: "b" },
	user: "u",
	input: [
		SAID,
		THOUGHT,
		ANSWER,
		CALL,
		{ type: "function_call_output", call_id: "call_1", output: "sunny" },
	],
	tools: TOOLS,
});
/** Half a character, and one that stands in for a half in Blood. */
const ODD = "\u{10d800} \ud83d";
both("odd-items", {
	input: [
		SAID,
		CALL,
		{
			type: "function_call_output",
			call_id: "call_1",
			output: [{ type: "input_text", text: ODD }],
		},
		{ type: "custom_tool_call", call_id: "call_2", name: "sh", input: ODD },
		{ type: "custom_tool_call_output", call_id: "call_2", output: ODD },
	],
	tools: TOOLS,
});
both(
	"previous",
	{ input: "And 3+3?", previous_response_id: "resp_seeded" },
	{ before: stored() },
);
both(
	"previous-legacy",
	{ input: "And 3+3?", previous_response_id: "resp_legacy" },
	{ before: legacy, after: forget },
);
both(
	"reference",
	{
		input: [
			SAID,
			{ type: "item_reference", id: "msg_answer" },
			{ type: "item_reference", id: "nowhere" },
			SAID,
		],
	},
	{ before: stored() },
);
both(
	"conversation",
	{ input: "And 3+3?", conversation: "conv_seeded" },
	{ before: talk() },
);
both(
	"conversation-failed",
	{ input: "And 3+3?", conversation: { id: "conv_seeded" } },
	{
		before: talk(),
		upstream: reply(
			{ error: { message: "no", type: "invalid_request_error" } },
			{ status: 400 },
		),
	},
);
call(
	"respond/tool-call",
	at("", "POST", {
		body: { model: MODEL, input: "Weather?", tools: TOOLS },
		upstream: WITH_CALL,
	}),
);
call(
	"respond/length",
	at("", "POST", {
		body: { model: MODEL, input: "Long", max_output_tokens: 20 },
		upstream: answered({}, { finish_reason: "length" }),
	}),
);
call(
	"respond/compact",
	at("/compact", "POST", {
		body: {
			model: MODEL,
			input: [SAID, ANSWER, CALL],
			instructions: "Keep sums.",
		},
	}),
);
call(
	"respond/compact-previous",
	at("/compact", "POST", {
		before: stored(),
		body: { model: MODEL, previous_response_id: "resp_seeded" },
	}),
);
call(
	"respond/background",
	at("", "POST", {
		body: { model: MODEL, input: "Say hello.", background: true },
		settleMs: 1500,
	}),
);
call(
	"respond/background-conversation",
	at("", "POST", {
		before: talk(),
		body: {
			model: MODEL,
			input: "Say hello.",
			background: true,
			conversation: "conv_seeded",
		},
		settleMs: 1500,
	}),
);
call(
	"respond/background-failed",
	at("", "POST", {
		body: { model: MODEL, input: "Say hello.", background: true },
		upstream: reply(
			{ error: { message: "no", type: "invalid_request_error" } },
			{ status: 400 },
		),
		settleMs: 1500,
	}),
);
call(
	"respond/leaves",
	at("", "POST", {
		body: { model: MODEL, input: "Say hello.", stream: true },
		upstream: pausing(events(chunks()), 1200),
		hangUpAfter: { events: 1, ms: 400 },
		settleMs: 2500,
	}),
);
call(
	"respond/silence",
	at("", "POST", {
		body: { model: MODEL, input: "Say hello." },
		upstream: silence(),
		hangUpAfter: { ms: 300 },
		settleMs: 9000,
		timeoutMs: 30_000,
	}),
);

// Streams that do not end well, and what else a chat may answer -----------------------------------

const streamed = (name, upstream, body = {}, more = {}) =>
	call(
		`respond/stream-${name}`,
		at("", "POST", {
			body: { model: MODEL, input: "Say hello.", stream: true, ...body },
			upstream,
			...more,
		}),
	);
const talking = { conversation: "conv_seeded" };
const some = chunks().slice(0, 4);
const boom = { error: { message: "boom", type: "server_error", code: "oops" } };
streamed("cut", stream(events(chunks()), { cutAfter: 900 }));
streamed(
	"cut-conversation",
	stream(events(chunks()), { cutAfter: 900 }),
	talking,
	{ before: talk() },
);
streamed("error", stream(events([...some, boom])));
streamed("error-conversation", stream(events([...some, boom])), talking, {
	before: talk(),
});
streamed("error-first", stream(events([boom])));
streamed("no-done", stream(events(some).replace("data: [DONE]\n\n", "")));
streamed("empty", stream(""));
streamed("dropped", dropBeforeHeaders());
streamed("refused", reply(boom, { status: 500 }));
streamed("length", stream(events(chunks({ finish: "length" }))), talking, {
	before: talk(),
});
streamed("filtered", stream(events(chunks({ finish: "content_filter" }))));
streamed("no-usage", stream(events(chunks({ usage: null }))));
streamed("small-pieces", stream(events(chunks()), { size: 7 }), {
	tools: TOOLS,
});
streamed("leaves-conversation", pausing(events(chunks()), 1200), talking, {
	before: talk(),
	hangUpAfter: { events: 1, ms: 400 },
	settleMs: 2500,
});
streamed(
	"pause",
	async ({ res }) => {
		const text = events(chunks());
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write(text.slice(0, 900));
		await new Promise((resolve) => setTimeout(resolve, 17_500));
		res.end(text.slice(900));
	},
	{},
	{ timeoutMs: 40_000 },
);
call(
	"respond/leaves-whole",
	at("", "POST", {
		before: talk(),
		body: { model: MODEL, input: "Say hello.", ...talking },
		upstream: reply(completion(), { delayMs: 800 }),
		hangUpAfter: { ms: 300 },
		settleMs: 2500,
	}),
);
call(
	"respond/dropped",
	at("", "POST", {
		before: talk(),
		body: { model: MODEL, input: "Say hello.", ...talking },
		upstream: dropBeforeHeaders(),
	}),
);
call(
	"respond/not-json",
	at("", "POST", {
		body: { model: MODEL, input: "Say hello." },
		upstream: reply("<html>"),
	}),
);
call(
	"respond/compact-refused",
	at("/compact", "POST", {
		body: { model: MODEL, input: [SAID] },
		upstream: reply(boom, { status: 400 }),
	}),
);
call(
	"respond/compact-leaves",
	at("/compact", "POST", {
		body: { model: MODEL, input: [SAID] },
		upstream: reply(completion(), { delayMs: 800 }),
		hangUpAfter: { ms: 300 },
		settleMs: 2500,
	}),
);
call(
	"respond/compact-zdr",
	at("/compact", "POST", {
		tenant: "respondzdr",
		body: { model: MODEL, input: [SAID] },
	}),
);
call(
	"respond/picture",
	at("", "POST", {
		body: {
			model: MODEL,
			input: [
				{
					role: "user",
					content: [
						{ type: "input_text", text: "What is it?" },
						{
							type: "input_image",
							image_url: `data:image/png;base64,${PIXEL}`,
						},
					],
				},
			],
		},
	}),
);
// An answer the chat takes from its cache.
for (const stream of [false, true]) {
	call(
		`respond/cached${stream ? "-stream" : ""}`,
		at("", "POST", {
			tenant: "caching",
			warmUp: 1,
			body: {
				model: MODEL,
				input: "Say hello.",
				temperature: 0,
				store: false,
				stream,
			},
		}),
	);
}

// Runs in the background ------------------------------------------------------------------------

const write = (method, path, body) => {
	const payload = body && JSON.stringify(body);
	return encodeRequest({
		method,
		path,
		headers: headersFor(TENANT, payload),
		body: payload,
	});
};
const idOf = (responses) => JSON.parse(responses[0].body.toString()).id;
/** Starts a run and goes on with what the steps make of its id. */
const run = (name, more, ...steps) =>
	call(`respond/${name}`, {
		...more,
		methods: ["POST", ...steps.map(([method]) => method)],
		steps: [
			{
				write: write("POST", "/v1/responses", {
					model: MODEL,
					input: "Say hello.",
					background: true,
					...more.body,
				}),
			},
			{ expect: 1 },
			...steps.flatMap(([method, path = "", ms = 700], n) => [
				{ sleep: ms },
				{
					write: (responses) =>
						write(method, `/v1/responses/${idOf(responses)}${path}`),
				},
				{ expect: n + 2 },
			]),
		],
	});
run(
	"run-polled",
	{ upstream: reply(completion(), { delayMs: 1200 }) },
	["GET"],
	["GET", "", 1500],
	["GET", "/input_items", 50],
	["POST", "/cancel", 50],
	["DELETE", "", 50],
	["GET", "", 50],
);
run(
	"run-cancelled",
	{ upstream: silence(), settleMs: 3000, timeoutMs: 30_000 },
	["POST", "/cancel"],
	["GET", "", 50],
	["POST", "/cancel", 50],
);
run(
	"run-cancelled-conversation",
	{
		before: talk(),
		body: { conversation: "conv_seeded" },
		upstream: silence(),
		settleMs: 3000,
		timeoutMs: 30_000,
	},
	["POST", "/cancel"],
);
run(
	"run-deleted",
	{ upstream: reply(completion(), { delayMs: 1200 }), settleMs: 2500 },
	["DELETE"],
	["GET", "", 50],
);
run("run-dropped", { upstream: dropBeforeHeaders(), settleMs: 3000 }, [
	"GET",
	"",
	9000,
]);
/** Asks twice, since what a dead run was billed is looked up behind the first answer. */
const twice = (name, path, more) =>
	call(`respond/${name}`, {
		...more,
		methods: ["GET", "GET"],
		steps: [
			{ write: write("GET", path) },
			{ expect: 1 },
			{ sleep: 500 },
			{ write: write("GET", path) },
			{ expect: 2 },
		],
	});
const dead = {
	started: () => String(seconds() * 1000 - 3_600_000),
	outcome: "cancelled",
};
twice("run-dead-billed", "/v1/responses/resp_seeded", {
	before: async (redis, database, port, storage) => {
		await database.query(
			row({
				id: "resp_seeded",
				prompt_tokens: "12",
				completion_tokens: "5",
				total_tokens: "17",
				cached_tokens: "2",
				cost: 0.25,
				input_cost: 0.1,
				output_cost: 0.15,
			}),
		);
		await running(dead, { age: 3600 })(redis, database, port, storage);
	},
	after: async (redis, database) =>
		await database.query("delete from log where id = 'resp_seeded'"),
});
twice("run-dead-unbilled", "/v1/responses/resp_seeded", {
	before: running(dead, { age: 3600 }),
});
call(
	"respond/reference-legacy",
	at("", "POST", {
		before: legacy,
		after: forget,
		body: {
			model: MODEL,
			input: [SAID, { type: "item_reference", id: "msg_legacy" }],
		},
	}),
);

// Who may do what -------------------------------------------------------------------------------

for (const [name, request] of Object.entries({
	create: at("", "POST", { body: { model: MODEL, input: "hi" } }),
	"create-stream": at("", "POST", {
		body: { model: MODEL, input: "hi", stream: true },
	}),
	previous: at("", "POST", {
		body: { model: MODEL, input: "hi", previous_response_id: "resp_x" },
	}),
	reference: at("", "POST", {
		body: { model: MODEL, input: [{ type: "item_reference", id: "x" }] },
	}),
	conversation: at("", "POST", {
		body: { model: MODEL, input: "hi", conversation: "conv_x" },
	}),
	background: at("", "POST", {
		body: { model: MODEL, input: "hi", background: true },
	}),
	compact: at("/compact", "POST", { body: { model: MODEL, input: [SAID] } }),
	read: at("/resp_x"),
	delete: at("/resp_x", "DELETE"),
	talk: of("", "POST", { body: {} }),
})) {
	call(`respond/end-user-${name}`, {
		...request,
		tenant: "respondusers",
		before: session,
		headers: { Authorization: "Bearer es_respond" },
	});
}
for (const rule of ["allow_ip_cidrs", "deny_ip_cidrs"]) {
	for (const end of ["passes", "stops"]) {
		const tenant = `iam_key_${rule}_${end}`;
		const headers = { "x-forwarded-for": "203.0.113.7" };
		call(
			`respond/${rule}-${end}-read`,
			at("/resp_x", "GET", { tenant, headers }),
		);
		call(
			`respond/${rule}-${end}-background`,
			at("", "POST", {
				tenant,
				headers,
				body: { model: MODEL, input: "hi", background: true },
				settleMs: 1500,
			}),
		);
	}
}

// Prompts the project has stored ----------------------------------------------------------------

const prompts = async (redis, database) => {
	await database.query(
		upsert("prompt", {
			id: "parity-prompt",
			organization_id: orgId(TENANT),
			project_id: PROJECT,
			name: "greet",
			latest_version: 2,
		}),
	);
	for (const [version, model] of [
		[1, null],
		[2, MODEL],
	]) {
		await database.query(
			upsert("prompt_version", {
				id: `parity-prompt-${version}`,
				prompt_id: "parity-prompt",
				version,
				model,
				messages: JSON.stringify([{ role: "system", content: "Greet." }]),
			}),
		);
	}
	await database.query(
		upsert("prompt_label", {
			id: "parity-label",
			prompt_id: "parity-prompt",
			label: "live",
			version: 1,
		}),
	);
};
for (const [name, model] of Object.entries({
	latest: "@prompt/greet",
	first: "@prompt/greet@1",
	label: "@prompt/greet@live",
	unknown: "@prompt/nowhere",
})) {
	both(`prompt-${name}`, { model, input: "hi" }, { before: prompts });
}
for (const [name, body] of Object.entries({
	object: { prompt: { id: "greet" } },
	"object-version": { prompt: { id: "greet", version: "2" } },
	"object-without-model": { prompt: { id: "greet", version: "1" } },
	"object-beside-a-model": {
		prompt: { id: "greet", version: "1" },
		model: MODEL,
	},
	"object-unknown": { prompt: { id: "greet", version: "7" } },
	"object-huge-version": { prompt: { id: "greet", version: "4000000000" } },
})) {
	both(
		`prompt-${name}`,
		{ model: undefined, input: "hi", ...body },
		{ before: prompts },
	);
}
