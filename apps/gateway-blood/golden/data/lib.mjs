// Shared harness for the data-layer goldens: runs the compiled TypeScript against the isolated
// Postgres and a private Redis, and records the SQL and the exact Redis commands it produced.
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";

import { watch } from "./wire.mjs";

const { WT, GOLDEN_OUT, REDIS_PORT } = process.env;
export const dist = (path) => import(`${WT}/${path}`);

export const dbRequire = createRequire(`${WT}/packages/db/package.json`);
const cacheRequire = createRequire(`${WT}/packages/cache/package.json`);
const pg = dbRequire("pg");
const { Redis } = cacheRequire("ioredis");

if (!GOLDEN_OUT) {
	throw new Error(
		"run through generate.sh: the goldens must not touch the shared Redis",
	);
}

const statements = [];
const query = pg.Client.prototype.query;
pg.Client.prototype.query = function (config, values, callback) {
	if (config && typeof config === "object" && config.text && !config.golden) {
		statements.push({
			sql: config.text,
			params: Array.isArray(values) ? values : (config.values ?? []),
		});
	}
	return query.call(this, config, values, callback);
};

export const redis = new Redis(Number(REDIS_PORT), "127.0.0.1");
const seen = watch(Redis, new Set([redis]));

/** Runs `step` and returns what it did on the wire. SWR mirror traffic is left out. */
export async function record(step) {
	await settle();
	statements.length = 0;
	seen.length = 0;
	const value = await step();
	await settle();
	const commands = seen.splice(0);
	return {
		value,
		statements: statements.splice(0),
		commands: commands.filter(
			(args) => !args.some((arg) => arg.startsWith("swr:v2:")),
		),
		coalesce: commands
			.filter(
				(args) => args[0] === "set" && args[1].startsWith("swr:v2:throttle:"),
			)
			.map((args) => args[1].split(":").slice(5).join(":")),
	};
}

async function settle() {
	await new Promise((resolve) => setTimeout(resolve, 15));
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

/** The result as Postgres sends it: type oids plus text cells. */
export async function rawRows(text, values = []) {
	const result = await client.query({
		text,
		values,
		golden: true,
		rowMode: "array",
		types: { getTypeParser: () => (value) => value },
	});
	return {
		oids: result.fields.map((field) => field.dataTypeID),
		rows: result.rows,
	};
}

export function save(name, value) {
	writeFileSync(
		`${GOLDEN_OUT}/data-${name}.json`,
		`${JSON.stringify(value, null, "\t")}\n`,
	);
	for (const [key, item] of Object.entries(value)) {
		console.log(
			`${name}.${key}: ${Array.isArray(item) ? `${item.length} cases` : item}`,
		);
	}
}
