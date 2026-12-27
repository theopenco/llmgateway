// Puts the log rows both gateways left on their queues through the compiled worker, each side into a database of its own,
// and compares everything the worker made of them: the stored rows, credits, usage of keys, wallets, statistics.
//   PARITY_ROWS=<file> node parity.mjs --start …     keeps the rows of a run, a comparison a line
//   node worker.mjs <file>                           compares what becomes of them
// PARITY_TENANTS names a database to copy, for rows of other tenants than those of lib/seed.mjs.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { connectDatabase, seed } from "./lib/seed.mjs";
import {
	connectRedis,
	portsOf,
	privateDatabase,
	WORKTREE,
} from "./lib/stack.mjs";

const QUEUE = "log_queue_production";
/** Made up or read from the clock in every run: only whether there is a value, and its type, can be compared. */
const PER_RUN = new Set([
	...["id", "request_id", "trace_id", "retried_by_log_id"],
	...["upstream_client_request_id", "upstream_request_id"],
	...["duration", "time_to_first_token", "time_to_first_reasoning_token"],
	// Of the tenants' own keys, encrypted anew for each database.
	"token_ciphertext",
]);

const comparisons = readFileSync(process.argv[2], "utf8")
	.split("\n")
	.filter(Boolean)
	.map((line) => JSON.parse(line));
const started = [];
const failures = [];
const databases = [];

/** Rows in the order they were queued, with the case they are from. */
function rowsOf(side) {
	return comparisons.flatMap(({ name, a, b }) => {
		const own = side === "a" ? a : b;
		if (a.length !== b.length) {
			throw new Error(`${name}: ${a.length} rows against ${b.length}`);
		}
		return own.map((text) => ({ name, text, id: JSON.parse(text).id }));
	});
}

async function work(side, index) {
	const { url, lock } = await privateDatabase(index);
	const tenants = process.env.PARITY_TENANTS;
	if (tenants) {
		const name = new URL(url).pathname.slice(1);
		await lock.query(`drop database ${name} with (force)`);
		await lock.query(`create database ${name} template ${tenants}`);
	}
	const db = await connectDatabase(url);
	databases.push(async () => {
		await db.end().catch(() => {});
		await lock.query(
			`drop database if exists ${new URL(url).pathname.slice(1)} with (force)`,
		);
		await lock.end();
	});
	if (!tenants) {
		await seed(db, 1, { isPrivate: true });
	}
	const port = portsOf(0).redis.main - 90 - index;
	const flags = ["--port", port, "--bind", "127.0.0.1", "--save", ""];
	const server = spawn(
		"redis-server",
		[...flags, "--appendonly", "no"].map(String),
		{
			stdio: "ignore",
		},
	);
	started.push(server);
	const redis = connectRedis(port);
	redis.on("error", () => {});
	while ((await redis.ping().catch(() => "")) !== "PONG") {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	const rows = rowsOf(side);
	if (new Set(rows.map(({ id }) => id)).size < rows.length) {
		throw new Error(
			"two rows have the same id, of which the worker stores one",
		);
	}
	const before = await dump(db);
	for (const { text } of rows) {
		await redis.lpush(QUEUE, text);
	}
	const child = spawn(
		"node",
		[fileURLToPath(new URL("./lib/bill.mjs", import.meta.url))],
		{
			env: {
				...{ PATH: process.env.PATH, HOME: process.env.HOME, WT: WORKTREE },
				...{
					NODE_ENV: "production",
					TZ: "UTC",
					LOG_LEVEL: "warn",
					HOSTED: "true",
				},
				...{ GATEWAY_API_KEY_HASH_SECRET: "worker", DATABASE_URL: url },
				...{ REDIS_HOST: "127.0.0.1", REDIS_PORT: String(port) },
				...{
					STORAGE_REDIS_HOST: "127.0.0.1",
					STORAGE_REDIS_PORT: String(port),
				},
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	started.push(child);
	let said = "";
	child.stdout.on("data", (text) => (said += text));
	child.stderr.on("data", (text) => (said += text));
	const [code] = await once(child, "exit");
	const refused = (await redis.keys(`${QUEUE}:refused:*`)).length;
	const spend = [];
	for (const key of (await redis.keys("spend_*")).sort()) {
		// The hash of a wallet names rows and times.
		const isCounter = (await redis.type(key)) === "string";
		spend.push(
			`${key} ${isCounter ? await redis.get(key) : await redis.hlen(key)}`,
		);
	}
	const state = { spend: spend.join("\n") };
	await redis.quit();
	return { said, code, refused, rows, state, before, after: await dump(db) };
}

/** Every table with rows, by the primary key where there is one. */
async function dump(db) {
	const { rows: names } = await db.query(
		"select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1",
	);
	const tables = new Map();
	for (const { table_name: name } of names) {
		const { rows } = await db.query(
			`select to_jsonb(t)::text as row from "${name}" t`,
		);
		if (rows.length) {
			tables.set(name, rows.map(({ row }) => row).sort());
		}
	}
	return tables;
}

const isTime = (name) => /_at$/.test(name);
const show = (value) => JSON.stringify(value)?.slice(0, 300);

/** Without the ids of rows and requests, moments in texts, and the closed port each gateway has of its own. */
const withoutIds = (value, ids) =>
	value === null || value === undefined
		? value
		: JSON.parse(
				JSON.stringify(value)
					.replace(/[0-9A-Za-z_]{20,45}/g, (word) =>
						ids.has(word) ? "<id>" : word,
					)
					.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "<time>")
					.replace(/127\.0\.0\.1:\d+/g, "<address>"),
			);

function compareRow(where, a, b, ids) {
	for (const column of new Set([...Object.keys(a), ...Object.keys(b)])) {
		const [ours, theirs] = [a[column], b[column]];
		if (PER_RUN.has(column) || isTime(column)) {
			if (
				(ours === null) !== (theirs === null) ||
				typeof ours !== typeof theirs
			) {
				failures.push(
					`${where}.${column}: ${show(ours)} against ${show(theirs)}`,
				);
			}
			continue;
		}
		const [left, right] = [withoutIds(ours, ids), withoutIds(theirs, ids)].map(
			withoutTimes,
		);
		if (JSON.stringify(left) !== JSON.stringify(right)) {
			failures.push(`${where}.${column}: ${show(left)} against ${show(right)}`);
		}
	}
}

/** Milliseconds an attempt took, inside JSON columns. */
const withoutTimes = (value) =>
	value && typeof value === "object"
		? JSON.parse(
				JSON.stringify(value, (key, inner) =>
					/(?:duration|Ms|timestamp)$/i.test(key) && typeof inner === "number"
						? 0
						: inner,
				),
			)
		: value;

function idsOf(texts) {
	const ids = new Set();
	for (const { text } of texts) {
		for (const [word] of text.matchAll(/[0-9A-Za-z_]{20,45}/g)) {
			ids.add(word);
		}
	}
	return ids;
}

let code = 1;
try {
	const a = await work("a", 7);
	const b = await work("b", 8);
	for (const side of [a, b]) {
		if (side.code !== 0 || side.refused) {
			failures.push(
				`the worker ended with ${side.code}, ${side.refused} rows refused: ${side.said.slice(-600)}`,
			);
		}
	}
	if (process.env.SHOW) {
		console.log(b.said);
	}
	console.log(`TypeScript's rows: ${a.said.trim().split("\n").at(-1)}`);
	console.log(`Blood's rows:      ${b.said.trim().split("\n").at(-1)}`);
	const ownA = idsOf(a.rows);
	const ownB = idsOf(b.rows);
	// Only what one side alone has is an id. Names stay.
	const ids = new Set(
		[...ownA]
			.filter((word) => !ownB.has(word))
			.concat([...ownB].filter((word) => !ownA.has(word))),
	);
	const [logA, logB] = [a, b].map(
		({ after }) =>
			new Map(
				(after.get("log") ?? [])
					.map((row) => JSON.parse(row))
					.map((row) => [row.id, row]),
			),
	);
	a.rows.forEach(({ name, id }, index) => {
		const [left, right] = [logA.get(id), logB.get(b.rows[index].id)];
		if (!left || !right) {
			failures.push(
				`${name}: stored ${Boolean(left)} against ${Boolean(right)}`,
			);
			return;
		}
		compareRow(name, left, right, ids);
		const [next, other] = [
			[a.rows, left],
			[b.rows, right],
		].map(([rows, row]) =>
			rows.findIndex((one) => one.id === row.retried_by_log_id),
		);
		if (next !== other) {
			failures.push(
				`${name}.retried_by_log_id: another row than in TypeScript`,
			);
		}
	});
	const changed = [];
	for (const table of new Set([...a.after.keys(), ...b.after.keys()])) {
		const [left, right] = [a, b].map(({ after }) =>
			(after.get(table) ?? []).map((row) => JSON.parse(row)),
		);
		if (
			JSON.stringify(a.before.get(table)) !== JSON.stringify(a.after.get(table))
		) {
			changed.push(table);
		}
		if (table === "log") {
			continue;
		}
		if (left.length !== right.length) {
			failures.push(`${table}: ${left.length} rows against ${right.length}`);
			continue;
		}
		left.forEach((row, index) =>
			compareRow(`${table}[${row.id ?? index}]`, row, right[index], ids),
		);
	}
	if (a.state.spend !== b.state.spend) {
		failures.push(`spend keys: ${a.state.spend} against ${b.state.spend}`);
	}
	console.log(
		`${a.rows.length} rows of ${comparisons.length} comparisons; the worker changed ${changed.join(", ")}`,
	);
	const seen = new Map();
	for (const failure of failures) {
		const kind = failure.replace(/^[^:]*?\./, "").slice(0, 120);
		seen.set(kind, [...(seen.get(kind) ?? []), failure]);
	}
	for (const [, list] of seen) {
		console.log(`${list.length} × ${list[0]}`);
	}
	console.log(
		failures.length ? `${failures.length} differences` : "no difference",
	);
	code = failures.length ? 1 : 0;
} finally {
	for (const child of started) {
		child.kill();
	}
	for (const drop of databases) {
		await drop();
	}
}
process.exit(code);
