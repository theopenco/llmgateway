// Goldens for src/listing_queries.blood: the statements behind `/v1/models` and `/v1/credits`, from the real helper and the
// real endpoint.
import { writeFileSync } from "node:fs";

import { dist, record, redis } from "../data/lib.mjs";

const { SCHEMA_CACHE_VERSION, loadDiscountResolver } = await dist(
	"packages/db/dist/index.js",
);
const { app } = await dist("apps/gateway/dist/app.js");
const credits = async () => {
	const answer = await app.request("/v1/credits", {
		headers: { authorization: "Bearer test-token" },
	});
	if (answer.status !== 200) {
		throw new Error(`credits: ${answer.status} ${await answer.text()}`);
	}
};
// A process names what it shares only once in a while, so each case asks for somebody else.
const ODD = 'org "é"\n';
const everybody = async () => await loadDiscountResolver(null);

const queries = [];
// `mark` is in the statement alone, `shared` begins the name under which requests share it.
for (const [name, mark, shared, organization, step] of [
	["listed_discounts", ' from "discount"', "discountResolver:", "", everybody],
	[
		"listed_discounts",
		' from "discount"',
		"discountResolver:",
		ODD,
		() => loadDiscountResolver(ODD),
	],
	[
		"listed_carrier_discounts",
		' from "provider_routing_settings"',
		"discountResolver:",
		"another-org",
		() => loadDiscountResolver("another-org"),
	],
	[
		"credits_used",
		"::double precision",
		"aisdkCredits:",
		"test-org-id",
		credits,
	],
]) {
	await redis.flushall();
	const { statements, commands, coalesce } = await record(step);
	const place = statements.findIndex(({ sql }) => sql.includes(mark));
	const { sql, params } = statements[place];
	// Each statement is looked for and then written. The last one of the endpoint is that of the credits.
	const puts = commands.flatMap(([command, key], at) =>
		command === "setex" && key.startsWith("drizzle:cache:") ? [[key, at]] : [],
	);
	const nth = step === credits ? puts.length - 1 : place;
	const [key, start] = puts[nth];
	const put = commands
		.slice(start, puts[nth + 1]?.[1])
		.filter(([command]) => ["setex", "sadd", "expire"].includes(command));
	queries.push({
		name,
		organization,
		sql,
		params,
		coalesce: coalesce.find((one) => one.startsWith(shared)),
		read: commands.find(
			(args) => ["get", "mget"].includes(args[0]) && args.includes(key),
		),
		put,
		now: JSON.parse(put[0][3]).timestamp,
		rows: JSON.stringify(JSON.parse(put[0][3]).data),
	});
}
writeFileSync(
	`${process.env.TESTDATA}/listing-queries.json`,
	`${JSON.stringify({ version: SCHEMA_CACHE_VERSION, queries })}\n`,
);
process.exit(0);
