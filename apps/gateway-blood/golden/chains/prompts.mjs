// Goldens for src/prompts.blood: the statements behind managed prompts, and what applyPromptReference makes of
// bodies. The rows come from here, not from Postgres.
import { writeFileSync } from "node:fs";

import { dbRequire, dist, record, redis } from "../data/lib.mjs";

const { SCHEMA_CACHE_VERSION } = await dist("packages/db/dist/index.js");
const cached = await dist("apps/gateway/dist/lib/cached-queries.js");
const { applyPromptReference, promptResponseHeaders } = await dist(
	"apps/gateway/dist/lib/prompt-template.js",
);

const AT = "2026-01-02 03:04:05.678";
/** The one row of each table, set by each case. */
let store = {};
const seen = [];
const columns = (sql) =>
	[...sql.slice(0, sql.indexOf(" from ")).matchAll(/"(\w+)"/g)].map(
		([, name]) => name,
	);
const pg = dbRequire("pg");
const query = pg.Client.prototype.query;
pg.Client.prototype.query = function (config, values, callback) {
	const table = config?.text?.match(/ from "(\w+)"/)?.[1];
	if (!table || !(table in store)) {
		return query.call(this, config, values, callback);
	}
	seen.push({
		sql: config.text,
		params: Array.isArray(values) ? values : config.values,
	});
	const row = store[table];
	const rows = row
		? [columns(config.text).map((name) => row[name] ?? null)]
		: [];
	const answer = { rows, fields: [] };
	if (callback) {
		setImmediate(callback, null, answer);
		return undefined;
	}
	return Promise.resolve(answer);
};

const prompt = (row = {}) => ({
	id: "prompt-1",
	created_at: AT,
	updated_at: AT,
	organization_id: "org-1",
	project_id: "project-1",
	name: "greeting",
	latest_version: 3,
	...row,
});
const version = (row = {}) => ({
	id: "version-1",
	created_at: AT,
	prompt_id: "prompt-1",
	version: 2,
	messages: [{ role: "system", content: "Be brief." }],
	parameters: {},
	variables: [],
	...row,
});

const queries = [];
for (const [ref, selector] of [
	["greeting", {}],
	['p"é"\n', { label: "staging" }],
	["prompt-1", { version: 7 }],
]) {
	const project = "project 'x'";
	store = {
		prompt: prompt(),
		prompt_version: version(),
		prompt_label: { version: 2 },
	};
	seen.length = 0;
	await redis.flushall();
	const { commands, coalesce } = await record(() =>
		cached.findPromptVersion(project, ref, selector),
	);
	const reads = commands.filter(([command]) => command === "mget");
	const puts = commands.filter(([command]) => command === "setex");
	for (const [i, { sql, params }] of seen.entries()) {
		const key = puts[i][1];
		queries.push({
			project,
			ref,
			...selector,
			table: sql.match(/ from "(\w+)"/)[1],
			sql,
			params,
			coalesce: coalesce[0],
			read: reads[i],
			put: commands.filter(
				([command, first, last], at) =>
					(command === "setex" && first === key) ||
					(command === "sadd" && last === key) ||
					(command === "expire" && commands[at - 1]?.[2] === key),
			),
			now: JSON.parse(puts[i][3]).timestamp,
			rows: JSON.stringify(JSON.parse(puts[i][3]).data),
		});
	}
}

const LONG_X = "x".repeat(100_000);
const LONG_Y = "y".repeat(100_001);
const LONG_FACE = "\u{1F600}".repeat(50_000);
const say = (content, role = "user") => ({ role, content });
const SETTINGS = {
	temperature: 0.2,
	top_p: null,
	max_tokens: 100,
	frequency_penalty: 0,
	presence_penalty: -1,
	reasoning_effort: "low",
	other: 1,
};
const references = [
	{ prompt: { id: "greeting" } },
	{ prompt: { id: "greeting", version: 2 } },
	{ prompt: { id: "greeting", label: "staging" } },
	{ prompt: { id: "greeting", version: 1, label: "staging" } },
	{ prompt: { id: "" } },
	{ prompt: { id: "z".repeat(101) } },
	{ prompt: { id: "z".repeat(100) } },
	{ prompt: { id: "\u{1F600}".repeat(51) } },
	{ prompt: { id: 7 } },
	{ prompt: {} },
	{ prompt: null },
	{ prompt: "greeting" },
	{ prompt: [] },
	{ prompt: { id: "a", version: 0 } },
	{ prompt: { id: "a", version: 1.5 } },
	{ prompt: { id: "a", version: null } },
	{ prompt: { id: "a", version: 9007199254740992 } },
	{ prompt: { id: "a", label: "1st" } },
	{ prompt: { id: "a", label: "" } },
	{ prompt: { id: "a", label: `a${"b".repeat(50)}` } },
	{ prompt: { id: "a", label: "v1.2-rc_3" } },
	{ prompt: { id: "a", variables: [] } },
	{ prompt: { id: "a", variables: { x: null } } },
	{ prompt: { id: "a", variables: { x: { y: 1 } } } },
	{ prompt: { id: "a", variables: null } },
	{ model: "@prompt/greeting" },
	{ model: "@prompt/greeting@latest" },
	{ model: "@prompt/greeting@12" },
	{ model: "@prompt/greeting@0" },
	{ model: "@prompt/greeting@012" },
	{ model: "@prompt/greeting@" },
	{ model: "@prompt/@x" },
	{ model: "@prompt/" },
	{ model: "@prompt/a@b@c" },
	{ model: `@prompt/${"z".repeat(101)}` },
	{ model: "@prompt/é ü" },
	{ model: "@prompt/a@99999999999999999999999" },
	{ model: "@prompt/greeting", prompt: { id: "greeting" } },
	{ model: "@Prompt/greeting" },
	{ model: "gpt-4o-mini" },
	{ model: 5 },
	{},
];
const versions = [
	{},
	{ model: "gpt-4o-mini", parameters: SETTINGS },
	{ model: "", parameters: { temperature: 1 } },
	{ messages: [] },
	{
		model: "openai/gpt-4o",
		messages: [
			say("You greet {{ name }} {{name}}, {{n}} times: {{yes}}.", "system"),
			say(
				"{{x.y-z}} {{_a}} {{1a}} {{}} {{ a b }} {{{name}}} {{\u00a0name\n}} {{name}",
			),
		],
	},
	{
		messages: [
			{
				content: "{{toString}}{{b}}{{a}}{{b}}",
				extra: 1,
				role: "developer",
			},
		],
	},
	{ messages: [say("$& $1 {{name}} \u{1F600} é {{ name")] },
];
const bodies = [
	{ model: "gpt-4o", messages: [say("Then this.")], temperature: 0.9 },
	{ messages: "none", stream: true },
	{ temperature: null, reasoning: { effort: "high" }, top_p: 0.5 },
	{ reasoning: { max_tokens: 5 }, 7: "seven", n: 1 },
	{ reasoning: null, reasoning_effort: null },
	{ reasoning: { effort: null } },
	{ model: null },
];
const names = { name: "Ada", n: 1.5, yes: true };
const variables = [
	undefined,
	names,
	{ ...names, "x.y-z": "{{name}} $& $1", _a: "" },
	{ name: "\ud800", n: -0, yes: 1e21, a: LONG_X, b: "x" },
	{ b: LONG_Y, toString: "s", a: 0.1 },
	{ b: LONG_FACE, toString: "s", a: false },
	{ b: 5e-324, 2: "two", toString: "s", a: 123456789012345680000 },
];

const cases = [];
async function expand(body, { found = {}, key = "active", text } = {}) {
	const sent = text ?? JSON.stringify(body);
	store = {
		api_key: key && { id: "key-1", status: key, project_id: "project-1" },
		prompt: found && prompt(found.prompt),
		prompt_label: found && found.label !== null ? { version: 2 } : undefined,
		prompt_version:
			found && found.version !== null ? version(found.version) : undefined,
	};
	await redis.flushall();
	const out = {};
	try {
		const { body: made, applied } = await applyPromptReference(
			JSON.parse(sent),
			new Headers({ authorization: "Bearer key" }),
		);
		out.body = JSON.stringify(made);
		out.headers = applied && promptResponseHeaders(applied);
	} catch (error) {
		out.status = error.status ?? 0;
		out.message = error.message;
	}
	const row = store.prompt_version;
	cases.push({
		sent,
		key,
		prompt: store.prompt && {
			id: store.prompt.id,
			latest: store.prompt.latest_version,
		},
		label: store.prompt_label !== undefined,
		version: row && {
			version: row.version,
			messages: JSON.stringify(row.messages),
			model: row.model ?? null,
			parameters: JSON.stringify(row.parameters),
		},
		...out,
	});
}

for (const reference of references) {
	const body = { messages: [say("Hi")], ...reference };
	await expand(body, { found: { version: versions[1] } });
}
for (const [i, row] of versions.entries()) {
	const found = { version: row };
	for (const [j, body] of bodies.entries()) {
		const given = variables[(i + j) % variables.length];
		const reference = {
			id: "greeting",
			...(j % 2 && { version: 2 }),
			...(given && { variables: given }),
		};
		await expand({ ...body, prompt: reference }, { found });
	}
	for (const given of variables) {
		const reference = { id: "greeting", variables: given };
		await expand({ prompt: reference, model: "m" }, { found });
	}
	await expand({ model: "@prompt/greeting", max_tokens: 5 }, { found });
}
for (const reference of [
	{ prompt: { id: "greeting" } },
	{ model: "@prompt/greeting@4" },
	{ model: "@prompt/greeting@latest" },
]) {
	const row = versions[1];
	await expand(reference, { key: null });
	await expand(reference, { key: "inactive" });
	await expand(reference, { found: null });
	await expand(reference, { found: { version: null } });
	await expand(reference, { found: { label: null, version: row } });
	await expand(reference, {
		found: { prompt: { latest_version: 0 }, version: row },
	});
}
for (const text of [
	'{"prompt":{"id":"a","variables":{"__proto__":"x","name":"y","name":"z"}},"model":"m","model":"o"}',
	'{"prompt":{"id":"a","id":"greeting"},"__proto__":{"temperature":1},"messages":[{"role":"user","content":"\\ud800"}]}',
	'{"prompt":{"id":"a","variables":{"__proto__":"x"}}}',
]) {
	for (const row of [
		versions[1],
		{ messages: [say("{{name}}")] },
		{ messages: [say("{{__proto__}}")] },
	]) {
		await expand(null, { text, found: { version: row } });
	}
}

const json = JSON.stringify({ version: SCHEMA_CACHE_VERSION, queries, cases })
	.replaceAll(LONG_X, "<x>")
	.replaceAll(LONG_Y, "<y>")
	.replaceAll(LONG_FACE, "<face>");
writeFileSync(`${process.env.TESTDATA}/prompts.json`, `${json}\n`);
process.exit(0);
