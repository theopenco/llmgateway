// Goldens for src/routes_queries.blood: the statements behind free models, custom providers, carriers and
// dynamic routes, from the real query helpers.
import { writeFileSync } from "node:fs";

import { dist, record, redis } from "../data/lib.mjs";

const { SCHEMA_CACHE_VERSION } = await dist("packages/db/dist/index.js");
const cached = await dist("apps/gateway/dist/lib/cached-queries.js");
const { getPublishedDynamicRoute } = await dist(
	"apps/gateway/dist/lib/dynamic-route-loader.js",
);

const sets = [
	{
		org: "test-org-id",
		project: "test-project-id",
		key: "provider-key-1",
		name: "acme",
		provider: "acme-cloud",
		model: "gpt-4o-mini",
	},
	{
		org: 'org "é"\n',
		project: "p\\1\u0001",
		key: "k:'x'",
		name: "用户😀",
		provider: "a/b",
		model: 'm$1, $2 {"x":[1]}\u2028\u007f',
	},
	{ org: "", project: "", key: "", name: "", provider: "", model: "" },
];

const queries = [];
for (const set of sets) {
	const { org, project, key, name, provider, model } = set;
	for (const [query, step] of [
		["organization_user", () => cached.findUserFromOrganization(org)],
		["custom_provider_keys", () => cached.listCustomProviderKeys(org, name)],
		["custom_model", () => cached.findCustomModel(key, model)],
		["custom_models", () => cached.findActiveCustomModels(org)],
		["carrier_model", () => cached.findAirsideModel(provider, model)],
		["carrier_claim", () => cached.findAirsideCustomProvider(provider)],
		["published_route", () => getPublishedDynamicRoute(project, name)],
		// It takes nothing, so the first one says it all.
		...(set === sets[0]
			? [["carrier_pairs", () => cached.listAirsidePairs()]]
			: []),
	]) {
		await redis.flushall();
		const { statements, commands, coalesce } = await record(step);
		const read = commands.find(([command]) =>
			["get", "mget"].includes(command),
		);
		const put = commands.filter(([command]) =>
			["setex", "sadd", "expire"].includes(command),
		);
		if (statements.length !== 1 || !read || put[0]?.[0] !== "setex") {
			throw new Error(`${query}: ${statements.length} statements`);
		}
		queries.push({
			name: query,
			set,
			sql: statements[0].sql,
			params: statements[0].params,
			coalesce: coalesce[0],
			read,
			put,
			now: JSON.parse(put[0][3]).timestamp,
			rows: JSON.stringify(JSON.parse(put[0][3]).data),
		});
	}
}
writeFileSync(
	`${process.env.TESTDATA}/routes-queries.json`,
	`${JSON.stringify({ version: SCHEMA_CACHE_VERSION, queries })}\n`,
);
process.exit(0);
