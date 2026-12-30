// archived/*: stored responses that move to a bucket, and what becomes of them there.
import { zstdCompressSync } from "node:zlib";

import { completion, reply, stream, chunks, events } from "../lib/answers.mjs";
import { casesWith, headersFor } from "../lib/cases.mjs";
import { encodeRequest } from "../lib/client.mjs";
import { orgId, upsert } from "../lib/seed.mjs";
import { sleep } from "../lib/stack.mjs";

const MODEL = "gpt-4o-mini";
const TENANT = "respond";
const PROJECT = `parity-project-${TENANT}`;
const TTL = 30 * 86_400;
const { call } = casesWith({
	model: MODEL,
	env: "archive",
	tenant: TENANT,
	coldOnly: true,
});

// The bucket --------------------------------------------------------------------------------------------------------

/** How often the bucket was asked for each. Both gateways begin at none. */
let tries;
const WRITES = "/upload/storage/v1/b/parity-responses/o";
const OBJECTS = "/storage/v1/b/parity-responses/o/";
const said = (res, status, body = "") => {
	res.writeHead(status, { "content-length": Buffer.byteLength(body) });
	res.end(body);
};
/** A number is the status of every answer, `reset` a connection that breaks, `late` an answer after `ms`. */
async function trouble(what, res, ms) {
	if (what === "reset") {
		res.destroy();
	} else if (what === "late") {
		await sleep(ms);
		said(res, 200, "{}");
	} else {
		said(res, what, '{"error":{"code":0}}');
	}
}
/**
 * The provider, and a bucket beside it with `objects`. `write`, `read` and `gone` say what goes wrong when one is written, read
 * or deleted; of a list the first try gets the first.
 */
const withBucket =
	(objects = {}, faults = {}, provider = answering) =>
	async (asked) => {
		const { req, res } = asked;
		const url = new URL(req.url, "http://x");
		const kind = { POST: "write", GET: "read", DELETE: "gone" }[req.method];
		const isWrite = url.pathname === WRITES;
		if (!isWrite && !url.pathname.startsWith(OBJECTS)) {
			await provider(asked);
			return;
		}
		const fault = [faults[kind]].flat();
		const now = fault[Math.min(tries[kind]++, fault.length - 1)];
		if (now) {
			await trouble(now, res, 4_000);
			return;
		}
		if (isWrite) {
			said(res, 200, "{}");
			return;
		}
		const name = decodeURIComponent(url.pathname.slice(OBJECTS.length));
		const found = objects[name.split("/").at(-1)];
		if (kind === "gone") {
			said(res, found ? 204 : 404);
		} else if (found) {
			const bytes = found();
			res.writeHead(200, {
				"content-type": "application/octet-stream",
				"content-length": bytes.length,
			});
			res.end(bytes);
		} else {
			said(res, 404, "No such object");
		}
	};
const isStream = ({ json }) => json.stream === true;
const answering = async (asked) =>
	await (isStream(asked) ? stream(events(chunks())) : reply(completion()))(
		asked,
	);

// What is there before ----------------------------------------------------------------------------------------------

const switched = (enabled) => async (database) => {
	await database.query(
		"delete from system_setting where id = 'responses_archive'",
	);
	if (enabled !== undefined) {
		await database.query(
			"insert into system_setting (id, enabled) values ('responses_archive', $1)",
			[enabled],
		);
	}
};
const LOADED = Math.floor(Date.now() / 60_000) * 60;
const seconds = () => Math.max(LOADED, Math.floor(Date.now() / 600_000) * 600);
const SAID = { type: "message", role: "user", content: "What is 2+2?" };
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
const TOOLS = [
	{ type: "function", name: "get_weather", parameters: { type: "object" } },
];
/** `resp_kept` as the bucket has it. `meta` and `shown` change its record and the object the client got. */
const made = ({ meta, shown, ...over } = {}) => {
	const created = seconds();
	const whole = {
		stored_at: (created - 3600) * 1000,
		meta: {
			model: "gpt-4o-mini-2024-07-18",
			instructions: "Be brief.",
			status: "completed",
			incomplete_details: null,
			reasoning: { effort: null, summary: null },
			usage: { input_tokens: 27, output_tokens: 16, total_tokens: 43 },
			created_at: created,
			response: {
				id: "resp_kept",
				object: "response",
				created_at: created,
				status: "completed",
				background: false,
				model: "gpt-4o-mini-2024-07-18",
				error: null,
				metadata: { a: "b" },
				...shown,
			},
			...meta,
		},
		input: [SAID, SAID],
		output: [THOUGHT, ANSWER],
		generated: [true, true],
		tools: TOOLS,
		...over,
	};
	return zstdCompressSync(JSON.stringify(whole));
};
const near =
	(bytes = made) =>
	async (storage) => {
		await storage.set(
			`responses:bundle:${PROJECT}:resp_kept`,
			bytes(),
			"EX",
			3600,
		);
	};
const named = async (storage) => {
	for (const id of ["msg_answer", "rs_thought"]) {
		await storage.set(
			`responses:gen-in:${PROJECT}:${id}`,
			"resp_kept",
			"EX",
			TTL,
		);
	}
};
const itself =
	(item, key = `gen-item:${PROJECT}:${item.id}`) =>
	async (storage) => {
		await storage.set(`responses:${key}`, JSON.stringify(item), "EX", TTL);
	};
const buried = async (storage) => {
	await storage.set(
		`responses:resp:${PROJECT}:resp_kept`,
		'{"deleted":true}',
		"EX",
		TTL,
	);
};
const marked = (field, value) => async (storage) => {
	await storage.set(
		`responses:bg:${field}:${PROJECT}:resp_kept`,
		typeof value === "function" ? value() : value,
		"EX",
		TTL,
	);
};
const held = async (_, database) => {
	await database.query(
		"update organization set legal_hold_until = '2099-01-01' where id = $1",
		[orgId(TENANT)],
	);
};
const letGo = async (database) => {
	await database.query(
		"update organization set legal_hold_until = null where id = $1",
		[orgId(TENANT)],
	);
	await database.query("delete from log where id = 'resp_kept'");
	await database.query(
		"delete from system_setting where id = 'responses_archive'",
	);
};
const legacy = async (_, database) => {
	await database.query(
		upsert("log", {
			id: "resp_kept",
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
			responses_api_data: JSON.stringify({
				input: [SAID],
				output: [{ ...ANSWER, id: "msg_legacy", content: [] }],
				model: MODEL,
			}),
		}),
	);
};
/** `on` is the switch, and `first` what is put into the storage and the database. */
const given = (first = [], on = true) => ({
	before: async (_, database, __, storage) => {
		tries = { write: 0, read: 0, gone: 0 };
		await switched(on)(database);
		for (const one of [first].flat()) {
			await one(storage, database);
		}
	},
	after: async (_, database) => await letGo(database),
});
const at = (path, method, first, on, more = {}) => ({
	path: `/v1/responses${path}`,
	method,
	settleMs: 400,
	...given(first, on),
	upstream: withBucket(),
	...more,
});
const asking = (body, first, on, more) =>
	at("", "POST", first, on, {
		body: { model: MODEL, input: "Say hello.", ...body },
		...more,
	});

// Storing -----------------------------------------------------------------------------------------------------------

for (const [name, on] of Object.entries({
	on: true,
	off: false,
	never: undefined,
})) {
	for (const streams of [false, true]) {
		call(
			`archived/store/${name}${streams ? "-stream" : ""}`,
			asking(
				{ stream: streams, tools: TOOLS, instructions: "Be brief." },
				[],
				on,
			),
		);
	}
}
call("archived/store/unstored", asking({ store: false }));
for (const [name, faults] of Object.entries({
	"fails-once": { write: [500, undefined] },
	"fails-twice": { write: 500 },
	refused: { write: 403 },
	"breaks-off": { write: "reset" },
})) {
	call(
		`archived/store/${name}`,
		asking({}, [], true, { upstream: withBucket({}, faults), settleMs: 900 }),
	);
}
call(
	"archived/store/background",
	asking({ background: true }, [], true, { settleMs: 1800 }),
);
call(
	"archived/store/background-fails",
	asking({ background: true }, [], true, {
		settleMs: 1800,
		upstream: withBucket(
			{},
			{},
			reply({ error: { message: "no" } }, { status: 400 }),
		),
	}),
);

// Going on and reading ----------------------------------------------------------------------------------------------

const write = (method, path, body) => {
	const payload = body && JSON.stringify(body);
	return encodeRequest({
		method,
		path: `/v1/responses${path}`,
		headers: headersFor(TENANT, payload),
		body: payload,
	});
};
/** Sends each request once the one before is answered. One can be made from the answers so far. */
const inTurn = (...requests) => ({
	methods: requests.map(([method]) => method),
	steps: requests.flatMap(([method, path, body, ms], n) => [
		...(ms ? [{ sleep: ms }] : []),
		{
			write: (answers) =>
				write(
					method,
					typeof path === "function" ? path(answers) : path,
					typeof body === "function" ? body(answers) : body,
				),
		},
		{ expect: n + 1 },
	]),
});
const everywhere = { resp_kept: made };
const old = () => made({ stored_at: 1_700_000_000_000 });
const PLACES = {
	near: { first: near() },
	far: { objects: everywhere },
	"far-switched-off": { objects: everywhere, on: false },
	"far-never": { objects: everywhere, on: undefined },
	"near-never": { first: near(), on: undefined },
	nowhere: {},
	"old-near": { first: near(old) },
	"old-far": { objects: { resp_kept: old } },
	broken: { first: near(() => Buffer.from("no zstd")) },
	"no-json": { first: near(() => zstdCompressSync("{")) },
	"buried-near": { first: [near(), buried] },
	"buried-far": { first: buried, objects: everywhere },
	"marked-near": { first: [near(), marked("deleted", "1")] },
	"away-once": { objects: everywhere, faults: { read: [503, undefined] } },
	away: { objects: everywhere, faults: { read: 503 } },
	"away-legacy": { first: legacy, faults: { read: 503 } },
	"nowhere-legacy": { first: legacy },
	forbidden: { objects: everywhere, faults: { read: 403 } },
	"breaks-off": { objects: everywhere, faults: { read: "reset" } },
	"id-taken": {
		first: itself({ ...ANSWER, status: "incomplete" }),
		objects: everywhere,
	},
	failed: {
		first: near(() =>
			made({ meta: { status: "failed", error: { code: "x", message: "y" } } }),
		),
	},
};
for (const [name, place] of Object.entries(PLACES)) {
	const { first = [], objects = {}, faults } = place;
	const on = "on" in place ? place.on : true;
	const more = { upstream: withBucket(objects, faults) };
	call(`archived/read/${name}`, at("/resp_kept", "GET", first, on, more));
	call(
		`archived/go-on/${name}`,
		asking({ previous_response_id: "resp_kept" }, first, on, more),
	);
	call(
		`archived/delete/${name}`,
		at("/resp_kept", "DELETE", first, on, {
			...more,
			...inTurn(["DELETE", "/resp_kept"], ["DELETE", "/resp_kept"]),
		}),
	);
}
const first = (answers) => JSON.parse(answers[0].body.toString()).id;
const hello = { model: MODEL, input: "Say hello.", tools: TOOLS };
call("archived/live", {
	...at("", "POST", [], true, { settleMs: 700 }),
	...inTurn(
		["POST", "", hello],
		["GET", (answers) => `/${first(answers)}`, undefined, 300],
		["GET", (answers) => `/${first(answers)}/input_items`],
		[
			"POST",
			"",
			(answers) => ({ ...hello, previous_response_id: first(answers) }),
		],
		["DELETE", (answers) => `/${first(answers)}`],
		["GET", (answers) => `/${first(answers)}`],
	),
});
call("archived/live-background", {
	...at("", "POST", [], true, { settleMs: 1500 }),
	...inTurn(
		["POST", "", { ...hello, background: true }],
		["GET", (answers) => `/${first(answers)}`, undefined, 1500],
		["POST", (answers) => `/${first(answers)}/cancel`],
		["DELETE", (answers) => `/${first(answers)}`],
		["GET", (answers) => `/${first(answers)}`],
	),
});
call(
	"archived/read/items",
	at("/resp_kept/input_items?order=asc", "GET", [], true, {
		upstream: withBucket({ resp_kept: made }),
	}),
);
call("archived/read/odd-id", at("/a%20b%2Fc", "GET"));
call("archived/read/long-id", at(`/${"a".repeat(129)}`, "GET"));
call(
	"archived/read/compact",
	at("/compact", "POST", [], true, {
		body: { model: MODEL, previous_response_id: "resp_kept" },
		upstream: withBucket({ resp_kept: made }),
	}),
);

/** The same for both gateways, from when the first needs it. */
const once = (make) => {
	let value;
	return () => (value ??= make());
};
const queued = () =>
	made({
		meta: { status: "queued", usage: undefined },
		shown: { background: true, status: "queued" },
	});
for (const [name, marks] of Object.entries({
	queued: [],
	running: [
		marked(
			"started",
			once(() => String(Date.now())),
		),
	],
	dead: [marked("started", "1700000000000")],
	cancelled: [
		marked("outcome", "cancelled"),
		marked("usage", '{"input_tokens":3,"output_tokens":1,"total_tokens":4}'),
	],
})) {
	for (const [method, path] of [
		["GET", ""],
		["POST", "/cancel"],
		["DELETE", ""],
	]) {
		call(
			`archived/background/${name}-${method.toLowerCase()}`,
			at(`/resp_kept${path}`, method, [near(queued), ...marks], true, {
				settleMs: 800,
			}),
		);
	}
}

// Deleting ----------------------------------------------------------------------------------------------------------

call(
	"archived/delete/held",
	at("/resp_kept", "DELETE", [near(), held], true, {
		upstream: withBucket(everywhere),
	}),
);
call(
	"archived/delete/fails",
	at("/resp_kept", "DELETE", near(), true, {
		upstream: withBucket(everywhere, { gone: 500 }),
	}),
);
call(
	"archived/delete/fails-once",
	at("/resp_kept", "DELETE", near(), true, {
		upstream: withBucket(everywhere, { gone: [500, undefined] }),
	}),
);
call(
	"archived/delete/again",
	at("/resp_kept", "DELETE", buried, true, {
		upstream: withBucket(everywhere),
	}),
);
call(
	"archived/delete/record",
	at(
		"/resp_kept",
		"DELETE",
		async (storage) => {
			await storage.set(
				`responses:resp:${PROJECT}:resp_kept`,
				JSON.stringify({
					model: MODEL,
					status: "completed",
					created_at: seconds(),
					inputRefs: [],
					outputRefs: [],
					refVersion: 2,
				}),
				"EX",
				TTL,
			);
		},
		true,
		{ upstream: withBucket(everywhere) },
	),
);

// References --------------------------------------------------------------------------------------------------------

const REFERENCES = {
	near: [[near(), named], {}],
	far: [named, everywhere],
	nowhere: [named, {}],
	unnamed: [near(), {}],
	away: [named, everywhere, { read: 503 }],
	"away-copies": [
		[named, itself(ANSWER), itself(THOUGHT)],
		everywhere,
		{ read: 503 },
	],
	"away-one-copy": [[named, itself(ANSWER)], everywhere, { read: 503 }],
	"not-made": [[near(() => made({ generated: [false, true] })), named], {}],
};
const references = [
	SAID,
	{ type: "item_reference", id: "msg_answer" },
	{ type: "item_reference", id: "rs_thought" },
	{ type: "item_reference", id: "msg_answer" },
	{ type: "item_reference", id: "msg_nowhere" },
	SAID,
];
for (const [name, [first, objects, faults]] of Object.entries(REFERENCES)) {
	const more = { upstream: withBucket(objects, faults) };
	call(
		`archived/reference/${name}`,
		asking({ input: references }, first, true, more),
	);
	call(`archived/reference/${name}-conversation`, {
		...at("", "POST", first, true, more),
		path: "/v1/conversations",
		body: { items: references },
	});
}
/** Items of `count` responses, each of them kept by itself. The last one is nowhere. */
const several = (count) => {
	const numbers = Array.from({ length: count }, (_, n) => n);
	const one = (n) => ({
		...ANSWER,
		id: `msg_${n}`,
		content: [{ type: "output_text", text: `${n}`, annotations: [] }],
	});
	return {
		first: async (storage) => {
			for (const n of numbers) {
				await storage.set(
					`responses:gen-in:${PROJECT}:msg_${n}`,
					`resp_${n}`,
					"EX",
					TTL,
				);
			}
		},
		objects: Object.fromEntries(
			numbers
				.slice(0, -1)
				.map((n) => [
					`resp_${n}`,
					() => made({ output: [one(n)], generated: [true] }),
				]),
		),
		input: [
			SAID,
			...numbers.map((n) => ({ type: "item_reference", id: `msg_${n}` })),
		],
	};
};
for (const count of [3, 12]) {
	const { first, objects, input } = several(count);
	call(
		`archived/reference/of-${count}`,
		asking({ input }, first, true, { upstream: withBucket(objects) }),
	);
	call(
		`archived/reference/of-${count}-away`,
		asking({ input }, first, true, {
			upstream: withBucket(objects, { read: 503 }),
		}),
	);
}
call(
	"archived/reference/off",
	asking({ input: references }, [near(), named], false),
);
