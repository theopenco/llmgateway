// Goldens for the statements behind sessions of end users, wallets and what providers state about themselves.
import { createRequire } from "node:module";

import { dbRequire, dist, rawRows, record, redis, save } from "../data/lib.mjs";

const cached = await dist("apps/gateway/dist/lib/cached-queries.js");
const { getEffectiveProviders } = await dist("packages/db/dist/index.js");
const { prepareValue } = createRequire(dbRequire.resolve("pg"))("./utils.js");
const wire = (value) => (value instanceof Date ? prepareValue(value) : value);

const queries = [];
async function capture(name, set, step) {
	await redis.flushall();
	const { statements, commands, coalesce } = await record(step);
	const statement = statements.at(-1);
	const read = commands.findLast(([command]) =>
		["get", "mget"].includes(command),
	);
	const from = commands.findLastIndex(([command]) => command === "setex");
	const put = commands
		.slice(from)
		.filter(([command]) => ["setex", "sadd", "expire"].includes(command));
	const entry = JSON.parse(put[0][3]);
	const raw = await rawRows(statement.sql, statement.params.map(prepareValue));
	queries.push({
		name,
		set,
		sql: statement.sql,
		params: statement.params.map(wire),
		coalesce: coalesce.at(-1) ?? null,
		read,
		put,
		now: entry.timestamp,
		oids: raw.oids,
		rows: raw.rows,
		rowsJson: JSON.stringify(entry.data),
	});
}

for (const set of [
	{ token: "es_test", wallet: "wallet-1" },
	{ token: "es_ünï 😀", wallet: "w'\\1\n" },
]) {
	await capture("end_user_session", set, () =>
		cached.findApiKeyByToken(set.token),
	);
	await capture("wallet", set, () => cached.findWalletById(set.wallet));
	await capture("wallet_fresh", set, () =>
		cached.findWalletByIdFresh(set.wallet),
	);
}
await capture("provider_claims", {}, () => getEffectiveProviders());

save("accounts", { queries });
process.exit(0);
