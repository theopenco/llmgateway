// Records what stored responses and conversations ask of Redis, command by command with the replies, and what comes of it.
// A Redis of its own (port RESPOND_REDIS_PORT) stands behind a proxy that writes everything down. In the record, ids are numbered in
// the order they appear and times count from the step, so that the replay need not make the same ones.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import net from "node:net";

const { WT, TESTDATA } = process.env;
const PORT = Number(process.env.RESPOND_REDIS_PORT ?? 14409);
const server = spawn(
	"redis-server",
	["--port", String(PORT), "--save", "", "--appendonly", "no"],
	{ stdio: "ignore" },
);
process.on("exit", () => server.kill());

/** The first value in `buffer` from `at` on, or none while it is incomplete. */
function decode(buffer, at) {
	const end = buffer.indexOf("\r\n", at);
	if (end < 0) {
		return undefined;
	}
	const line = buffer.toString("utf8", at + 1, end);
	const kind = String.fromCharCode(buffer[at]);
	if (kind === "+") {
		return { value: { ok: line }, next: end + 2 };
	}
	if (kind === "-") {
		return { value: { error: line }, next: end + 2 };
	}
	if (kind === ":") {
		return { value: Number(line), next: end + 2 };
	}
	const count = Number(line);
	if (count < 0) {
		return { value: null, next: end + 2 };
	}
	if (kind === "$") {
		const from = end + 2;
		return buffer.length < from + count + 2
			? undefined
			: {
					value: buffer.toString("utf8", from, from + count),
					next: from + count + 2,
				};
	}
	const list = [];
	let next = end + 2;
	for (let n = 0; n < count; n++) {
		const one = decode(buffer, next);
		if (!one) {
			return undefined;
		}
		list.push(one.value);
		next = one.next;
	}
	return { value: list, next };
}

const asked = [];
const proxy = net.createServer((client) => {
	const redis = net.connect(PORT, "127.0.0.1");
	const open = [];
	const reader = (take) => {
		let rest = Buffer.alloc(0);
		return (chunk) => {
			rest = Buffer.concat([rest, chunk]);
			for (let one = decode(rest, 0); one; one = decode(rest, 0)) {
				take(one.value);
				rest = rest.subarray(one.next);
			}
		};
	};
	const requests = reader((args) => {
		const entry = { args, reply: null };
		open.push(entry);
		// A dead run's usage is looked for on the side, at a time of its own.
		if (
			args.some((arg) => arg.startsWith("responses:")) &&
			!args[1].startsWith("responses:bg:recovery:")
		) {
			asked.push(entry);
		}
	});
	const replies = reader((reply) => {
		open.shift().reply = reply;
	});
	client.on("data", (chunk) => {
		requests(chunk);
		redis.write(chunk);
	});
	redis.on("data", (chunk) => {
		replies(chunk);
		client.write(chunk);
	});
	client.on("error", () => redis.destroy());
	redis.on("error", () => client.destroy());
	client.on("close", () => redis.destroy());
});
await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
process.env.STORAGE_REDIS_HOST = "127.0.0.1";
process.env.STORAGE_REDIS_PORT = String(proxy.address().port);
process.env.REDIS_HOST = "127.0.0.1";
process.env.REDIS_PORT = String(PORT);
process.env.DATABASE_URL = "postgres://nobody@127.0.0.1:1/none";
delete process.env.GATEWAY_TIMEOUT_MS;

const from = (name) =>
	import(`${WT}/apps/gateway/dist/responses/tools/${name}.js`);
const state = await from("response-state");
const talk = await from("conversation-state");
const { storageRedisClient } = await import(
	`${WT}/packages/cache/dist/index.js`
);
const PROJECT = "proj_1";

const OPS = {
	store: ({ data, compaction }) =>
		state.storeResponse(
			data.id,
			data,
			PROJECT,
			compaction
				? { isGeneratedOutput: (item) => item.type === "compaction" }
				: {},
		),
	get: ({ id }) => state.getStoredResponse(id, PROJECT),
	delete: ({ id }) => state.deleteStoredResponse(id, PROJECT),
	resolve: ({ items }) =>
		state.resolveItemReferences(items, PROJECT, { legacyFallback: false }),
	cancel: ({ id }) => state.claimBackgroundOutcome(id, PROJECT, "cancelled"),
	claim: ({ id, run }) => state.claimBackgroundRunOutcome(id, PROJECT, run),
	beat: ({ id }) => state.markBackgroundStarted(id, PROJECT),
	bury: ({ id }) => state.reapplyBackgroundDeletion(id, PROJECT),
	bill: ({ id, usage }) => state.storeBackgroundUsage(id, PROJECT, usage),
	create: ({ metadata, items }) =>
		talk
			.createConversation(PROJECT, metadata, items)
			.then(({ conversation }) => conversation),
	talk: ({ id }) => talk.getConversation(PROJECT, id),
	update: ({ id, metadata }) =>
		talk.updateConversationMetadata(PROJECT, id, metadata),
	forget: ({ id }) => talk.deleteConversation(PROJECT, id),
	items: ({ id }) => talk.getConversationItems(PROJECT, id),
	append: ({ id, sent, made, reservation }) =>
		talk
			.appendConversationItems(
				PROJECT,
				id,
				[
					...sent.map((item) => ({ item, generated: false })),
					...made.map((item) => ({ item, generated: true })),
				],
				reservation ? { reservation } : {},
			)
			.then(({ result, items }) => ({
				result,
				ids: items.map((one) => one.id),
			})),
	reserve: ({ id, count, ttl }) =>
		talk.reserveConversationTurn(PROJECT, id, count, ttl),
	release: ({ id, reservation }) =>
		talk.releaseConversationTurn(PROJECT, id, reservation),
	drop: ({ id, item }) => talk.deleteConversationItem(PROJECT, id, item),
	// Not replayed: what others do to Redis.
	raw: ({ args }) => storageRedisClient.call(...args),
};

let names;
let began;
const written = (value) =>
	JSON.stringify(value)
		.replace(
			/\b(conv|msg|item)_[0-9A-Za-z]{24}\b|\b[0-9A-Za-z]{24}(?=:\d)/g,
			(id) => {
				if (!names.has(id)) {
					names.set(id, names.size + 1);
				}
				return `${id.includes("_") ? `${id.split("_")[0]}_` : ""}#${names.get(id)}`;
			},
		)
		.replace(/(?<![0-9A-Za-z.])(\d{10}|\d{13})(?![0-9A-Za-z.])/g, (digits) => {
			const isSeconds = digits.length === 10;
			const ms = Number(digits) * (isSeconds ? 1000 : 1);
			return Math.abs(ms - began) > 60 * 86_400_000
				? digits
				: `<${isSeconds ? "s" : "ms"}${Math.round((ms - began) / 20_000) * 20}>`;
		});

const scenarios = [];
async function scenario(name, play) {
	await storageRedisClient.flushall();
	names = new Map();
	const steps = [];
	await play(async (op, args = {}) => {
		began = Date.now();
		asked.length = 0;
		const sentArgs = written(args);
		let result;
		try {
			result = (await OPS[op](args)) ?? null;
		} catch (error) {
			result = { thrown: true };
		}
		if (op !== "raw") {
			steps.push({
				op,
				args: sentArgs,
				commands: asked.map((entry) => [
					written(entry.args),
					written(entry.reply),
				]),
				result: written(result),
			});
		}
		return result;
	});
	scenarios.push({ name, steps });
}

const user = (text, id) => ({
	...(id && { id }),
	type: "message",
	role: "user",
	content: text,
});
const answer = (id, text = "hello \ud83d") => ({
	id,
	type: "message",
	role: "assistant",
	status: "completed",
	content: [{ type: "output_text", text, annotations: [] }],
});
const response = (over = {}) => ({
	id: "resp_1",
	object: "response",
	created_at: Math.floor(Date.now() / 1000),
	status: "completed",
	model: "m",
	output: ["left out"],
	instructions: "left out",
	usage: { left: "out" },
	tools: [{ type: "function", name: "f", parameters: { 2: 1, b: 1, 1: 1 } }],
	metadata: { a: "b" },
	background: false,
	...over,
});
const data = (over = {}) => ({
	id: "resp_1",
	input: [user("hi"), user("hi"), user("mine", "msg_mine")],
	output: [
		answer("msg_out"),
		{
			id: "fc_1",
			type: "function_call",
			call_id: "c",
			name: "f",
			arguments: "{}",
		},
	],
	instructions: "be brief",
	model: "m",
	status: "completed",
	incomplete_details: null,
	reasoning: { effort: "low", summary: null },
	usage: { input_tokens: 5, cost: 1e-7 },
	created_at: Math.floor(Date.now() / 1000),
	response: response(over.shown),
	...over,
	shown: undefined,
});
const responseKey = (id) => `responses:resp:${PROJECT}:${id}`;
const mark = (field, id) => `responses:bg:${field}:${PROJECT}:${id}`;

await scenario("a response, read, continued and deleted", async (run) => {
	await run("get", { id: "resp_1" });
	await run("store", { data: data() });
	await run("get", { id: "resp_1" });
	await run("resolve", {
		items: [
			user("x"),
			{ type: "item_reference", id: "msg_out" },
			{ type: "item_reference", id: "msg_mine" },
			{ type: "item_reference", id: "nowhere" },
			{ type: "item_reference" },
			"text",
			null,
		],
	});
	await run("resolve", { items: [user("x")] });
	// The same id with other content goes under its hash, and nothing is written over.
	await run("store", {
		data: data({
			id: "resp_2",
			output: [answer("msg_out", "other"), answer("")],
		}),
	});
	await run("get", { id: "resp_2" });
	await run("delete", { id: "resp_1" });
	await run("get", { id: "resp_1" });
	await run("delete", { id: "resp_1" });
});
await scenario("tools added in the input", async (run) => {
	const added = (name, id) => ({
		...(id && { id }),
		type: "additional_tools",
		role: "developer",
		tools: [{ type: "function", name, parameters: { 2: 1, b: 1 } }],
	});
	await run("store", {
		data: data({
			id: "resp_tools",
			input: [added("a"), user("hi"), added("b", "at_1"), added("b")],
		}),
	});
	await run("get", { id: "resp_tools" });
	await run("resolve", {
		items: [{ type: "item_reference", id: "at_1" }, added("c", "at_2")],
	});
});
await scenario("odd forms of responses", async (run) => {
	await run("store", {
		data: {
			id: "resp_3",
			input: [],
			output: [],
			model: "m",
			status: "failed",
			error: { code: "c", message: "m" },
		},
	});
	await run("get", { id: "resp_3" });
	await run("store", {
		data: data({
			id: "resp_4",
			shown: { tools: [], error: null },
			status: "incomplete",
			incomplete_details: { reason: "content_filter" },
			usage: undefined,
			instructions: undefined,
		}),
	});
	await run("get", { id: "resp_4" });
	await run("store", {
		compaction: true,
		data: data({
			id: "resp_5",
			response: undefined,
			input: [],
			output: [
				answer("msg_theirs"),
				{ id: "cmp_1", type: "compaction", encrypted_content: "x" },
			],
		}),
	});
	await run("get", { id: "resp_5" });
	await run("resolve", {
		items: [
			{ type: "item_reference", id: "msg_theirs" },
			{ type: "item_reference", id: "cmp_1" },
		],
	});
	// Written before generated items had keys of their own, without what later records have.
	await run("raw", {
		args: [
			"set",
			`responses:item:${PROJECT}:gen:x`,
			JSON.stringify(answer("gen:x")),
		],
	});
	await run("raw", {
		args: [
			"set",
			responseKey("resp_6"),
			JSON.stringify({
				inputRefs: ["gen:x", "gone"],
				outputRefs: ["gen:x"],
				response: { a: 1, tools: 1 },
			}),
		],
	});
	await run("get", { id: "resp_6" });
	for (const [n, text] of [
		"{",
		"null",
		"5",
		'{"inputRefs":["a"]}',
		'{"deleted":false}',
		'{"inputRefs":[],"outputRefs":[],"toolsRef":"lost","response":{}}',
	].entries()) {
		await run("raw", { args: ["set", responseKey(`resp_x${n}`), text] });
		await run("get", { id: `resp_x${n}` });
	}
	await run("raw", { args: ["set", `responses:gen-item:${PROJECT}:bad`, "{"] });
	await run("resolve", { items: [{ type: "item_reference", id: "bad" }] });
});
await scenario("responses in the background", async (run) => {
	const now = () => Date.now();
	const queue = (id, age = 0) =>
		run("store", {
			data: data({
				id,
				status: "queued",
				output: [],
				usage: undefined,
				created_at: Math.floor(now() / 1000) - age,
				shown: { background: true, status: "queued" },
			}),
		});
	await queue("resp_a");
	await run("get", { id: "resp_a" });
	await run("beat", { id: "resp_a" });
	await run("get", { id: "resp_a" });
	await run("claim", { id: "resp_a", run: "one" });
	await run("claim", { id: "resp_a", run: "one" });
	await run("claim", { id: "resp_a", run: "two" });
	await run("cancel", { id: "resp_a" });
	await run("get", { id: "resp_a" });
	await run("bury", { id: "resp_a" });
	await run("delete", { id: "resp_a" });
	await run("store", {
		data: data({ id: "resp_a", shown: { background: true } }),
	});
	await run("get", { id: "resp_a" });
	await run("bury", { id: "resp_a" });

	await queue("resp_b");
	await run("cancel", { id: "resp_b" });
	await run("get", { id: "resp_b" });
	await run("beat", { id: "resp_b" });
	await run("get", { id: "resp_b" });
	await run("bill", { id: "resp_b", usage: { cost: 0.25, input_tokens: 3 } });
	await run("get", { id: "resp_b" });

	// Never started, silent, too old, and claimed by a run that died.
	await queue("resp_c", 100);
	await run("get", { id: "resp_c" });
	await queue("resp_d", 140);
	await run("get", { id: "resp_d" });
	await run("get", { id: "resp_d" });
	await queue("resp_e", 140);
	await run("raw", {
		args: ["set", mark("started", "resp_e"), String(now() - 60_000)],
	});
	await run("get", { id: "resp_e" });
	await run("raw", { args: ["set", mark("started", "resp_e"), "never"] });
	await run("get", { id: "resp_e" });
	await queue("resp_f", 1_600);
	await run("beat", { id: "resp_f" });
	await run("get", { id: "resp_f" });
	await queue("resp_g", 140);
	await run("claim", { id: "resp_g", run: "one" });
	await run("get", { id: "resp_g" });
});
await scenario("conversations", async (run) => {
	const { id } = await run("create", {
		metadata: { b: "1", 1: "2" },
		items: [user("one"), user("two", "msg_two"), { type: "reasoning" }],
	});
	await run("talk", { id });
	await run("items", { id });
	await run("update", { id, metadata: {} });
	await run("append", {
		id,
		sent: [
			user("three", "msg_two"),
			user("one"),
			{ type: null, content: "x" },
			{ type: "item_reference", id: "msg_two" },
		],
		made: [answer("msg_made"), answer("msg_made", "again")],
	});
	await run("items", { id });
	await run("append", { id, sent: [], made: [] });
	await run("drop", { id, item: "msg_two" });
	await run("drop", { id, item: "msg_two" });
	const first = await run("reserve", { id, count: 990, ttl: 1_800_000 });
	await run("reserve", { id, count: 500, ttl: 1_800_000 });
	await run("append", {
		id,
		sent: Array.from({ length: 4 }, () => user("no room")),
		made: [],
	});
	await run("append", {
		id,
		sent: [user("kept")],
		made: [answer("msg_kept")],
		reservation: first.reservation,
	});
	const second = await run("reserve", { id, count: 3, ttl: 1_800_000 });
	await run("release", { id, reservation: second.reservation });
	await run("raw", { args: ["del", `responses:gen-item:${PROJECT}:msg_made`] });
	await run("items", { id });
	const third = await run("reserve", { id, count: 3, ttl: 1_800_000 });
	await run("forget", { id });
	await run("forget", { id });
	await run("append", {
		id,
		sent: [user("late")],
		made: [],
		reservation: third.reservation,
	});
	for (const op of ["talk", "items"]) {
		await run(op, { id });
	}
	await run("update", { id, metadata: {} });
	await run("reserve", { id, count: 1, ttl: 1_000 });
	await run("drop", { id, item: "x" });
	await run("raw", {
		args: ["set", `responses:conv:${PROJECT}:conv_bad`, "{"],
	});
	await run("talk", { id: "conv_bad" });
	await run("raw", {
		args: ["set", `responses:conv:${PROJECT}:conv_bad`, "{}"],
	});
	await run("raw", {
		args: ["set", `responses:conv-items:${PROJECT}:conv_bad`, "x"],
	});
	await run("items", { id: "conv_bad" });
});

writeFileSync(
	`${TESTDATA}/respond-state.json`,
	`${JSON.stringify({ scenarios }).replaceAll('{"op"', '\n{"op"')}\n`,
);
console.log(scenarios.map(({ name, steps }) => `${name}: ${steps.length}`));
process.exit(0);
