// batches/*: /v1/files and /v1/batches, with every row they write, change and delete.
import { gzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";

import { silence } from "../lib/answers.mjs";
import { casesWith, headersFor } from "../lib/cases.mjs";
import { encodeRequest } from "../lib/client.mjs";
import { orgId, SECRET, token, upsert } from "../lib/seed.mjs";
import { WORKTREE } from "../lib/stack.mjs";

const TENANT = "respond";
const { call } = casesWith({
	env: "openai",
	tenant: TENANT,
	upstream: silence(),
});
const projectId = (tenant) => `parity-project-${tenant}`;
const keyId = (tenant) => `parity-key-${tenant}`;

// The database ----------------------------------------------------------------------------------

const daysAhead = (days) =>
	new Date(Date.now() + days * 86_400_000).toISOString();
/** Times are the same for both gateways, which run seconds apart. */
const CREATED = "2026-02-03 04:05:06.789123";
const EXPIRES = daysAhead(20).replace(/T.*/, "T01:02:03.999Z");

const file = (id, over = {}, tenant = TENANT) =>
	upsert("batch_file", {
		id,
		created_at: CREATED,
		organization_id: orgId(tenant),
		project_id: projectId(tenant),
		api_key_id: keyId(tenant),
		purpose: "batch",
		filename: "requests.jsonl",
		bytes: 12,
		content: '{"a":"\u{1f6f9}"}\n',
		batch_id: null,
		expires_at: EXPIRES,
		...over,
	});
const batch = (id, over = {}, tenant = TENANT) =>
	upsert("batch", {
		id,
		created_at: CREATED,
		updated_at: CREATED,
		organization_id: orgId(tenant),
		project_id: projectId(tenant),
		api_key_id: keyId(tenant),
		endpoint: "/v1/chat/completions",
		input_file_id: "file-seeded",
		status: "validating",
		expires_at: EXPIRES,
		...over,
	});
const request = (batchId, line, over = {}) =>
	upsert("batch_request", {
		id: `batch_req_${batchId}_${line}`,
		batch_id: batchId,
		line_number: line,
		custom_id: `line-${line}`,
		body: "{}",
		status: "completed",
		response_status: 200,
		response_body: `{"id":"x","n":[1, 2.50],"text":"\\ud83d \u{1f6f9} \u2028"}`,
		request_id: `request-${line}`,
		error: null,
		...over,
	});

const clear = async (database, tenant) => {
	await database.query("delete from batch where organization_id = $1", [
		orgId(tenant),
	]);
	await database.query("delete from batch_file where organization_id = $1", [
		orgId(tenant),
	]);
};
const seeded =
	(rows, tenant = TENANT) =>
	async (redis, database) => {
		await clear(database, tenant);
		for (const row of rows) {
			await database.query(row);
		}
	};
const cleared =
	(tenant = TENANT) =>
	async (redis, database) =>
		await clear(database, tenant);

/** What is left, with random ids counted and times that are now said to be so. */
const written = (tenant) => async (database) => {
	const names = new Map();
	const plain = (rows) =>
		JSON.parse(
			JSON.stringify(rows).replace(
				/\b(?:file-|batch_)[0-9A-Za-z]{24}\b/g,
				(id) => {
					if (!names.has(id)) {
						names.set(id, `<${id.replace(/[-_].*/, "")} ${names.size}>`);
					}
					return names.get(id);
				},
			),
		);
	// What Postgres fills in itself is in the time zone of the server.
	const time = (column) =>
		`case when least(abs(extract(epoch from (now() at time zone 'utc') - ${column})), abs(extract(epoch from localtimestamp - ${column}))) < 60 then 'now' else ${column}::text end as ${column}`;
	const read = async (text) =>
		(await database.query(text, [orgId(tenant)])).rows;
	const files = await read(
		`select *, ${time("created_at")}, date_trunc('minute', expires_at - created_at)::text as kept,
			case when created_at > now() at time zone 'utc' - interval '1 minute' then null else expires_at end as expires_at,
			extract(microseconds from created_at)::int % 1000 as micros, md5(content) as content
		from batch_file where organization_id = $1 order by batch_file.created_at, id`,
	);
	const batches = await read(
		`select *, ${["created_at", "updated_at", "cancelling_at"].map(time).join(", ")}, (expires_at - created_at)::text as kept,
			case when created_at > now() at time zone 'utc' - interval '1 minute' then null else expires_at end as expires_at,
			extract(microseconds from created_at)::int % 1000 as micros
		from batch where organization_id = $1 order by batch.created_at, id`,
	);
	const requests = await read(
		"select batch_request.id, batch_request.status from batch_request join batch on batch.id = batch_id where organization_id = $1 order by 1",
	);
	const credentials = await read(
		`select batch_credential.* , ${time("batch_credential.created_at").replace(/ as .*/, " as created_at")} from batch_credential join batch on batch.id = batch_id where organization_id = $1`,
	);
	process.env.GATEWAY_API_KEY_HASH_SECRET ??= SECRET;
	const { decryptProviderKey } = await import(
		pathToFileURL(`${WORKTREE}/packages/shared/dist/provider-key-crypto.js`)
			.href
	);
	const seals = credentials.map(
		({ encrypted_token, created_at, batch_id, api_key_id }) => {
			const [prefix, version, secret, ...parts] = encrypted_token.split(":");
			const opened = decryptProviderKey(
				encrypted_token,
				`batch:${batch_id}`,
				orgId(tenant),
			);
			return {
				batch_id,
				created_at,
				api_key_id,
				format: `${prefix}:${version}:${secret}`,
				lengths: parts.map((part) => part.length),
				opens: opened === token(tenant),
			};
		},
	);
	return plain({ seals, batches, requests, files });
};

function ask(name, { tenant = TENANT, rows = [], before, after, ...rest }) {
	call(`batches/${name}`, {
		tenant,
		before: async (redis, database) => {
			await seeded(rows, tenant)(redis, database);
			await before?.(redis, database);
		},
		inspect: written(tenant),
		after: async (redis, database) => {
			await cleared(tenant)(redis, database);
			await after?.(redis, database);
		},
		...rest,
	});
}

// Uploads ---------------------------------------------------------------------------------------

const BOUNDARY = "----parity-form-0123456789abcdef";
const TYPE = `multipart/form-data; boundary=${BOUNDARY}`;
const formOf = (parts) =>
	Buffer.concat([
		...parts.flatMap(({ name, value, filename, type }) => [
			Buffer.from(
				`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"${
					filename === undefined ? "" : `; filename="${filename}"`
				}${type ? `\r\nContent-Type: ${type}` : ""}\r\n\r\n`,
			),
			Buffer.from(value),
			Buffer.from("\r\n"),
		]),
		Buffer.from(`--${BOUNDARY}--\r\n`),
	]);
const PURPOSE = { name: "purpose", value: "batch" };
const LINE = `${JSON.stringify({ custom_id: "1", method: "POST", url: "/v1/chat/completions", body: { model: "gpt-4o-mini", messages: [] } })}\n`;
const upload = (value = LINE, filename = "requests.jsonl") => ({
	name: "file",
	filename,
	type: "application/jsonl",
	value,
});

/** `parts` are fields, or a whole body. */
const uploads = (name, parts, { headers, ...options } = {}) =>
	ask(`upload/${name}`, {
		path: "/v1/files",
		body: Array.isArray(parts) ? formOf(parts) : parts,
		headers: { "Content-Type": TYPE, ...headers },
		...options,
	});

uploads("good", [PURPOSE, upload()], { expect: 200 });
uploads("file-first", [upload(), PURPOSE], { expect: 200 });
uploads("empty-file", [PURPOSE, upload("")], { expect: 200 });
uploads("byte-order-mark", [PURPOSE, upload("\ufeff{}\n")], { expect: 200 });
uploads(
	"odd-name",
	[PURPOSE, upload("{}", "a%22b \u{1f6f9} \u7d44\u7e54.jsonl")],
	{ expect: 200 },
);
uploads("no-name", [PURPOSE, upload("{}", "")], { expect: 200 });
uploads("two-files", [PURPOSE, upload("a"), upload("bb", "second.jsonl")], {
	expect: 200,
});
uploads(
	"more-fields",
	[
		PURPOSE,
		upload(),
		{ name: "expires_after[anchor]", value: "created_at" },
		{ name: "x[]", value: "1" },
	],
	{ expect: 200 },
);
uploads("large", [PURPOSE, upload(LINE.repeat(20_000))], {
	expect: 200,
	coldOnly: true,
});
uploads("compressed", gzipSync(formOf([PURPOSE, upload(LINE.repeat(2000))])), {
	expect: 200,
	headers: { "Content-Encoding": "gzip" },
});
uploads("type-in-capitals", [PURPOSE, upload()], {
	headers: { "Content-Type": `Multipart/Form-Data; Boundary=${BOUNDARY}` },
});
uploads("not-utf8", [PURPOSE, upload(Buffer.from([0x7b, 0xff, 0x7d]))], {
	expect: 400,
});
uploads(
	"half-a-character",
	[PURPOSE, upload(Buffer.from([0xed, 0xa0, 0xbd]))],
	{ expect: 400 },
);
uploads("nul", [PURPOSE, upload("a\u0000b")], { expect: 400 });
uploads("nul-and-not-utf8", [PURPOSE, upload(Buffer.from([0, 0xff]))], {
	expect: 400,
});
uploads("no-purpose", [upload()], { expect: 400 });
uploads("other-purpose", [{ name: "purpose", value: "fine-tune" }, upload()], {
	expect: 400,
});
uploads("empty-purpose", [{ name: "purpose", value: "" }, upload()], {
	expect: 400,
});
uploads("two-purposes", [PURPOSE, PURPOSE, upload()], { expect: 400 });
uploads(
	"purpose-is-a-file",
	[{ ...upload("batch"), name: "purpose" }, upload()],
	{ expect: 400 },
);
uploads("no-file", [PURPOSE], { expect: 400 });
uploads("file-is-text", [PURPOSE, { name: "file", value: "{}" }], {
	expect: 400,
});
uploads(
	"file-and-then-text",
	[PURPOSE, upload(), { name: "file", value: "{}" }],
	{ expect: 400 },
);
uploads("empty-body", Buffer.alloc(0), { expect: 400 });
uploads("empty-body-no-type", Buffer.alloc(0), {
	expect: 400,
	headers: { "Content-Type": null },
});
uploads("cut", formOf([PURPOSE, upload()]).subarray(0, -20), { expect: 400 });
uploads("no-boundary", [PURPOSE, upload()], {
	expect: 400,
	headers: { "Content-Type": "multipart/form-data" },
});
uploads("no-type", [PURPOSE, upload()], {
	expect: 415,
	headers: { "Content-Type": null },
});
uploads("json", '{"purpose":"batch"}', {
	expect: 415,
	headers: { "Content-Type": "application/json" },
});
uploads("type-with-charset", [PURPOSE, upload()], {
	expect: 415,
	headers: { "Content-Type": `${TYPE}; charset=utf-8` },
});
uploads("pairs", "purpose=batch&file=%7B%7D", {
	expect: 400,
	headers: {
		"Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
	},
});
uploads("pairs-no-purpose", "file=%7B%7D", {
	expect: 400,
	headers: { "Content-Type": "application/x-www-form-urlencoded" },
});
uploads("pairs-two-purposes", "purpose=a&purpose=b", {
	expect: 400,
	headers: { "Content-Type": "application/x-www-form-urlencoded" },
});
uploads("pairs-no-value", "purpose=batch", {
	expect: 415,
	headers: { "Content-Type": "application/x-www-form-urlencoded; charset=" },
});
uploads("no-credits", [PURPOSE, upload()], {
	expect: 402,
	tenant: "nocredits",
});
uploads("no-credits-no-form", [upload()], { expect: 400, tenant: "nocredits" });
uploads("keeps-nothing", [PURPOSE, upload()], {
	expect: 400,
	tenant: "respondzdr",
});
uploads("own-keys", [PURPOSE, upload()], {
	expect: 200,
	tenant: "apikeysmode",
});
uploads("enterprise", [PURPOSE, upload()], {
	expect: 200,
	tenant: "enterprise",
});
uploads("guest", [PURPOSE, upload()], { expect: 403, tenant: "guest_paying" });
uploads("too-many-bytes", [PURPOSE, upload()], {
	expect: 413,
	rows: Array.from({ length: 6 }, (_, i) =>
		file(`file-huge-${i}`, { bytes: i < 5 ? 2_147_483_647 : 5 }),
	),
});
uploads("nearly-too-many-bytes", [PURPOSE, upload("")], {
	expect: 200,
	rows: [
		...Array.from({ length: 5 }, (_, i) =>
			file(`file-huge-${i}`, { bytes: 2_147_483_647 }),
		),
		file("file-rest", { bytes: 5 }),
		file("file-gone", { bytes: 100, expires_at: "2026-02-04 00:00:00" }),
	],
});
/** A length is refused before anything is read. */
call("batches/upload/too-long", {
	expect: 413,
	path: "/v1/files",
	headers: [
		...headersFor(TENANT, undefined, {
			"Content-Type": TYPE,
			Connection: "close",
		}),
		["Content-Length", String(50 * 1024 * 1024 + 64 * 1024 + 1)],
	],
});
uploads("chunked", undefined, {
	expect: 200,
	steps: [
		{
			write: Buffer.concat([
				encodeRequest({
					method: "POST",
					path: "/v1/files",
					headers: headersFor(TENANT, undefined, {
						"Content-Type": TYPE,
						"Transfer-Encoding": "chunked",
					}),
				}),
				Buffer.from(`${formOf([PURPOSE, upload()]).length.toString(16)}\r\n`),
				formOf([PURPOSE, upload()]),
				Buffer.from("\r\n0\r\n\r\n"),
			]),
		},
		{ expect: 1 },
	],
});

// Who may ask -----------------------------------------------------------------------------------

const get = (name, path, options = {}) =>
	ask(name, { method: "GET", path, ...options });
for (const [tenant, expect] of [
	["keyoff", 401],
	["keydeleted", 401],
	["keyexpired", 401],
	["keylimit", 200],
	["orgdeleted", 410],
	["projectdeleted", 410],
	["projectspent", 200],
	["developerout", 403],
	["outsider", undefined],
	["guest_paying", 403],
	["wallet_key", undefined],
	["iam_key_deny_ip_cidrs_stops", 403],
	["iam_member_allow_ip_cidrs_stops", 403],
	["iam_key_allow_ip_cidrs_passes", 200],
	["iam_key_deny_models_stops", 200],
]) {
	get(`caller/${tenant}`, "/v1/batches", {
		tenant,
		expect,
		headers: { "x-forwarded-for": "203.0.113.7" },
	});
}
get("caller/nobody", "/v1/files", {
	expect: 401,
	headers: { Authorization: null },
});
get("caller/unknown", "/v1/files", {
	expect: 401,
	headers: { Authorization: "Bearer nope" },
});
get("caller/other-header", "/v1/files", {
	expect: 200,
	headers: { Authorization: null, "x-api-key": token(TENANT) },
});
uploads("nobody", [PURPOSE, upload()], {
	expect: 401,
	headers: { Authorization: null },
});
uploads("nobody-wrong-type", "x", {
	expect: 401,
	headers: { Authorization: null, "Content-Type": "text/plain" },
});

// Files -----------------------------------------------------------------------------------------

const FILES = [
	file("file-seeded"),
	file("file-b"),
	file("file-later", {
		created_at: "2026-02-03 04:05:06.789124",
		filename: "\u{1f6f9}.jsonl",
	}),
	file("file-out", {
		purpose: "batch_output",
		batch_id: "batch_seeded",
		content: null,
		created_at: "2026-01-01 00:00:00",
		api_key_id: null,
	}),
	file("file-err", {
		purpose: "batch_error",
		batch_id: "batch_seeded",
		content: null,
		created_at: "2026-01-02 00:00:00",
	}),
	file("file-gone", { expires_at: "2026-02-04 00:00:00" }),
];
const STATES = [
	"completed",
	"failed",
	"cancelled",
	"expired",
	"pending",
	"in_progress",
];
const REQUESTS = [
	...STATES.map((status, index) =>
		request("batch_seeded", index + 1, {
			status,
			...(index === 0
				? { custom_id: 'odd "id" \\ \u{1f6f9} \u2028\n' }
				: {
						response_status: index === 1 ? 500 : null,
						response_body: null,
						request_id: null,
						error: JSON.stringify({
							code: "batch_cancelled",
							message: `It "stopped" \u{1f6f9}`,
							line: 4,
						}),
					}),
		}),
	),
	request("batch_seeded", 9),
];
const FULL = [
	...FILES,
	batch("batch_seeded", { status: "completed" }),
	...REQUESTS,
];
const many = (count, over) => [
	...FILES,
	batch("batch_seeded", { status: "completed" }),
	{
		text: `insert into batch_request (id, batch_id, line_number, custom_id, body, status, response_status, response_body)
			select 'batch_req_' || n, 'batch_seeded', n * 3, 'line ' || n, '{}', $1, 200, '{"n":' || n || '}' from generate_series(1, $2) n`,
		values: [over, count],
	},
];

for (const [name, query, expect] of [
	["all", "", 200],
	["limit", "?limit=2", 200],
	["limit-exact", "?limit=5", 200],
	["limit-odd-number", "?limit=%200x2", 200],
	["limit-zero", "?limit=0", 400],
	["limit-empty", "?limit=", 400],
	["limit-most", "?limit=1000", 200],
	["limit-too-much", "?limit=1001", 400],
	["limit-no-number", "?limit=many", 400],
	["limit-fraction", "?limit=1.5", 400],
	["limit-twice", "?limit=1&limit=2", 400],
	["purpose", "?purpose=batch_output", 200],
	["purpose-after", "?purpose=batch&after=file-later&limit=1", 200],
	["purpose-unknown", "?purpose=x&limit=1&limit=2", 400],
	["purpose-empty", "?purpose=", 400],
	["after", "?after=file-seeded", 200],
	["after-last", "?after=file-out", 200],
	["after-gone", "?after=file-gone", 200],
	["after-empty", "?after=", 200],
	["after-unknown", "?after=file-nope%20%22", 400],
	["after-unknown-bad-limit", "?after=file-nope&limit=0", 400],
	["other-question", "?order=asc", 200],
]) {
	get(`files/${name}`, `/v1/files${query}`, { expect, rows: FILES });
}
get("files/none", "/v1/files", { expect: 200 });
get("files/bad-question-nobody", "/v1/files?purpose=x", {
	expect: 400,
	headers: { Authorization: null },
});
get("files/slash", "/v1/files/", { expect: 404 });

for (const [name, id, expect] of [
	["upload", "file-seeded", 200],
	["output", "file-out", 200],
	["gone", "file-gone", 404],
	["unknown", "file-%22nope%22%20%F0%9F%9B%B9", 404],
	["escaped", "file%2Dseeded", 200],
	["escaped-slash", "file%2Fseeded", 404],
	["no-utf8", "file-%ff", 404],
	["nul", "file-%00", undefined],
]) {
	get(`file/${name}`, `/v1/files/${id}`, { expect, rows: FULL });
	get(`content/${name}`, `/v1/files/${id}/content`, { expect, rows: FULL });
	ask(`delete/${name}`, {
		method: "DELETE",
		path: `/v1/files/${id}`,
		expect,
		rows: FULL,
	});
}
get("content/errors", "/v1/files/file-err/content", {
	expect: 200,
	rows: FULL,
});
get("content/empty-upload", "/v1/files/file-seeded/content", {
	expect: 200,
	rows: [file("file-seeded", { content: "" })],
});
get("content/lost-upload", "/v1/files/file-seeded/content", {
	expect: 200,
	rows: [file("file-seeded", { content: null })],
});
get("content/no-batch", "/v1/files/file-out/content", {
	expect: 200,
	rows: [file("file-out", { purpose: "batch_output" })],
});
get("content/no-rows", "/v1/files/file-out/content", {
	expect: 200,
	rows: [...FILES, batch("batch_seeded")],
});
get("content/pages", "/v1/files/file-out/content", {
	expect: 200,
	rows: many(2345, "completed"),
	coldOnly: true,
});
get("content/whole-page", "/v1/files/file-out/content", {
	expect: 200,
	rows: many(1000, "completed"),
	coldOnly: true,
});
get("content/large", "/v1/files/file-seeded/content", {
	expect: 200,
	rows: [file("file-seeded", { content: LINE.repeat(30_000) })],
	coldOnly: true,
});
ask("content/head", {
	method: "HEAD",
	path: "/v1/files/file-seeded/content",
	expect: 200,
	rows: FULL,
});
ask("content/head-output", {
	method: "HEAD",
	path: "/v1/files/file-out/content",
	expect: 200,
	rows: FULL,
});
ask("file/head", {
	method: "HEAD",
	path: "/v1/files/file-seeded",
	expect: 200,
	rows: FULL,
});
ask("delete/errors", {
	method: "DELETE",
	path: "/v1/files/file-err",
	expect: 200,
	rows: FULL,
});
ask("delete/pages", {
	method: "DELETE",
	path: "/v1/files/file-out",
	expect: 200,
	rows: many(5001, "completed"),
	coldOnly: true,
});
ask("delete/other-project", {
	method: "DELETE",
	path: "/v1/files/file-seeded",
	expect: 404,
	tenant: "enterprise",
	rows: [file("file-seeded")],
	after: cleared(),
});
const hold = (until) => async (redis, database) =>
	await database.query(
		"update organization set legal_hold_until = $2 where id = $1",
		[orgId(TENANT), until],
	);
ask("delete/on-hold", {
	method: "DELETE",
	path: "/v1/files/file-seeded",
	expect: 409,
	rows: FULL,
	before: hold(daysAhead(1)),
	after: hold(null),
});
ask("delete/hold-is-over", {
	method: "DELETE",
	path: "/v1/files/file-seeded",
	expect: 200,
	rows: FULL,
	before: hold("2026-01-01"),
	after: hold(null),
});
ask("file/post", {
	path: "/v1/files/file-seeded",
	body: {},
	expect: 404,
	rows: FULL,
});

// Batches ---------------------------------------------------------------------------------------

const GOOD = {
	input_file_id: "file-seeded",
	endpoint: "/v1/chat/completions",
	completion_window: "24h",
};
const create = (name, body, options = {}) =>
	ask(`create/${name}`, {
		path: "/v1/batches",
		body: typeof body === "string" ? body : { ...GOOD, ...body },
		rows: FILES,
		...options,
	});
create("good", {}, { expect: 200 });
create(
	"client-ip",
	{},
	{ expect: 200, headers: { "x-forwarded-for": "203.0.113.7" } },
);
create(
	"responses",
	{ endpoint: "/v1/responses", metadata: null },
	{ expect: 200 },
);
create(
	"embeddings",
	{ endpoint: "/v1/embeddings", metadata: {} },
	{ expect: 200 },
);
create(
	"metadata",
	{
		metadata: {
			2: "b",
			10: "x",
			1: "a",
			z: "\u{1f6f9} \u2028",
			"": "",
			"k\u0301": "1.0",
		},
	},
	{ expect: 200 },
);
create(
	"metadata-too-many",
	{
		metadata: Object.fromEntries(
			Array.from({ length: 17 }, (_, i) => [`k${i}`, "v"]),
		),
	},
	{ expect: 400 },
);
create(
	"metadata-long-key",
	{ metadata: { ["\u{1f6f9}".repeat(33)]: "v" } },
	{ expect: 400 },
);
create(
	"metadata-long-value",
	{ metadata: { a: "v".repeat(513) } },
	{ expect: 400 },
);
create(
	"metadata-numbers",
	{ metadata: { a: 1, b: [], c: "x" } },
	{ expect: 400 },
);
create(
	"metadata-half",
	'{"input_file_id":"file-seeded","endpoint":"/v1/responses","completion_window":"24h","metadata":{"a":"\\ud83d"}}',
	{},
);
create(
	"metadata-proto",
	'{"input_file_id":"file-seeded","endpoint":"/v1/responses","completion_window":"24h","metadata":{"__proto__":"a","b":"c"}}',
	{ expect: 200 },
);
create(
	"other-endpoint",
	{ endpoint: "/v1/images/generations", completion_window: "1h" },
	{ expect: 400 },
);
create("nothing", "{}", { expect: 400 });
create("list", "[]", { expect: 400 });
create("no-json", "{", { expect: 400 });
create("empty", "", {});
create("byte-order-mark", `\ufeff${JSON.stringify(GOOD)}`, {});
create("text", JSON.stringify(GOOD), {
	expect: 415,
	headers: { "Content-Type": "text/plain" },
});
create(
	"type-with-charset",
	{},
	{
		expect: 200,
		headers: { "Content-Type": "application/json; charset=utf-8" },
	},
);
create(
	"odd-type",
	{},
	{ headers: { "Content-Type": "text/application/json" } },
);
create("no-type", {}, { expect: 415, headers: { "Content-Type": null } });
create("nobody", {}, { expect: 401, headers: { Authorization: null } });
create("nobody-nothing", "{}", {
	expect: 400,
	headers: { Authorization: null },
});
create("no-such-file", { input_file_id: 'file-"nope"' }, { expect: 404 });
create("file-is-gone", { input_file_id: "file-gone" }, { expect: 404 });
create("file-of-results", { input_file_id: "file-out" }, { expect: 400 });
create(
	"bad-metadata-no-file",
	{ input_file_id: "nope", metadata: { a: "v".repeat(513) } },
	{ expect: 400 },
);
create("no-credits", {}, { expect: 402, tenant: "nocredits", rows: [] });
create("keeps-nothing", {}, { expect: 400, tenant: "respondzdr", rows: [] });
create(
	"own-keys",
	{},
	{
		expect: 200,
		tenant: "apikeysmode",
		rows: [file("file-seeded", {}, "apikeysmode")],
	},
);
const running = (
	count,
	status = "case n % 4 when 0 then 'validating' when 1 then 'in_progress' when 2 then 'finalizing' else 'cancelling' end",
) => ({
	text: `insert into batch (id, created_at, updated_at, organization_id, project_id, endpoint, input_file_id, status, expires_at)
		select 'batch_running_' || n, $1, $1, $2, $3, '/v1/responses', 'x', ${status}, $4 from generate_series(1, $5) n`,
	values: [CREATED, orgId(TENANT), projectId(TENANT), EXPIRES, count],
});
create("one-too-many", {}, { expect: 429, rows: [...FILES, running(100)] });
create(
	"the-last-one",
	{},
	{
		expect: 200,
		rows: [...FILES, running(99), batch("batch_done", { status: "completed" })],
	},
);

const COUNTED = { request_total: 9, request_completed: 1, request_failed: 0 };
const BATCHES = [
	batch("batch_seeded", {
		...COUNTED,
		status: "in_progress",
		in_progress_at: "2026-02-03 05:00:00.999",
		metadata: '{"b":"1","10":"x","9":"y"}',
	}),
	batch("batch_b", {
		...COUNTED,
		status: "cancelling",
		cancelling_at: "1969-12-31 23:59:59.5",
	}),
	batch("batch_c", {
		...COUNTED,
		status: "completed",
		created_at: "2026-02-03 04:05:06.789124",
		output_file_id: "file-out",
		error_file_id: "file-err",
		in_progress_at: CREATED,
		finalizing_at: CREATED,
		completed_at: CREATED,
	}),
	batch("batch_d", {
		status: "failed",
		created_at: "2026-01-01 00:00:00",
		failed_at: CREATED,
		errors: JSON.stringify([
			{ code: "invalid_json_line", message: "This \u{1f6f9}", line: 3 },
			{ code: "x", message: "y", param: "body.stream", line: null },
			{ code: "x", message: "y", param: null, more: 1 },
		]),
	}),
	batch("batch_e", {
		status: "expired",
		created_at: "2025-12-01 00:00:00",
		expired_at: CREATED,
		errors: "[]",
		metadata: "{}",
	}),
	batch("batch_f", {
		status: "cancelled",
		created_at: "2025-11-01 00:00:00",
		cancelled_at: CREATED,
		cancelling_at: CREATED,
	}),
	batch("batch_g", {
		...COUNTED,
		status: "finalizing",
		created_at: "2025-10-01 00:00:00",
	}),
	batch("batch_h", {
		status: "validating",
		created_at: "2025-09-01 00:00:00",
		client_ip: "203.0.113.9",
	}),
	...REQUESTS,
	request("batch_b", 1),
	request("batch_c", 1, { status: "failed" }),
];
for (const [name, query, expect] of [
	["all", "", 200],
	["limit", "?limit=3", 200],
	["limit-exact", "?limit=8", 200],
	["limit-too-much", "?limit=101", 400],
	["limit-twice", "?after=a&after=b&limit=1&limit=2", 400],
	["after", "?after=batch_seeded&limit=2", 200],
	["after-last", "?after=batch_h", 200],
	["after-unknown", "?after=file-seeded", 400],
]) {
	get(`list/${name}`, `/v1/batches${query}`, { expect, rows: BATCHES });
}
get("list/none", "/v1/batches", { expect: 200 });
ask("list/head", {
	method: "HEAD",
	path: "/v1/batches",
	expect: 200,
	rows: BATCHES,
});
get("batch/unknown", "/v1/batches/batch_nope", { expect: 404, rows: BATCHES });
get("batch/other-project", "/v1/batches/batch_seeded", {
	expect: 404,
	tenant: "enterprise",
	rows: BATCHES,
	after: cleared(),
});
ask("cancel/unknown", {
	path: "/v1/batches/batch_nope/cancel",
	expect: 404,
	rows: BATCHES,
});
ask("cancel/get", {
	method: "GET",
	path: "/v1/batches/batch_h/cancel",
	expect: 404,
	rows: BATCHES,
});
ask("cancel/with-a-body", {
	path: "/v1/batches/batch_h/cancel",
	body: "no json",
	headers: { "Content-Type": "text/plain" },
	rows: BATCHES,
});
for (const id of ["seeded", "b", "c", "d", "e", "f", "g", "h"]) {
	get(`batch/${id}`, `/v1/batches/batch_${id}`, { expect: 200, rows: BATCHES });
	ask(`cancel/${id}`, {
		path: `/v1/batches/batch_${id}/cancel`,
		rows: BATCHES,
	});
}

// A whole life ----------------------------------------------------------------------------------

const idOf = (responses, at) => JSON.parse(responses[at].body.toString()).id;
const plain = (method, path, body) => {
	const payload = body && JSON.stringify(body);
	return encodeRequest({
		method,
		path,
		headers: headersFor(TENANT, payload),
		body: payload,
	});
};
const form = formOf([PURPOSE, upload()]);
ask("life", {
	methods: ["POST", "POST", "GET", "GET", "POST", "GET", "DELETE", "GET"],
	steps: [
		{
			write: encodeRequest({
				method: "POST",
				path: "/v1/files",
				headers: headersFor(TENANT, form, { "Content-Type": TYPE }),
				body: form,
			}),
		},
		{ expect: 1 },
		...[
			(all) =>
				plain("POST", "/v1/batches", {
					...GOOD,
					input_file_id: idOf(all, 0),
					metadata: { a: "b" },
				}),
			(all) => plain("GET", `/v1/batches/${idOf(all, 1)}`),
			() => plain("GET", "/v1/batches"),
			(all) => plain("POST", `/v1/batches/${idOf(all, 1)}/cancel`),
			(all) => plain("GET", `/v1/files/${idOf(all, 0)}/content`),
			(all) => plain("DELETE", `/v1/files/${idOf(all, 0)}`),
			() => plain("GET", "/v1/files"),
		].flatMap((write, index) => [{ write }, { expect: index + 2 }]),
	],
});
