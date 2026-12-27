// missing/*: Postgres refuses every query about one table while it answers all others. A request that TypeScript lets go on
// without knowing goes on here too, and one it refuses is refused.
import { casesWith } from "../lib/cases.mjs";
import { reply } from "../lib/answers.mjs";
import { speak } from "../lib/formats.mjs";
import { FOUR } from "../lib/providers.mjs";

const { chat, call } = casesWith({
	env: "all",
	model: FOUR.id,
	upstream: speak(),
	coldOnly: true,
});

const TABLES = [
	...["api_key", "api_key_hourly_stats", "api_key_iam_rule", "custom_model"],
	...["discount", "dynamic_route", "guardrail_config", "log", "model"],
	...["model_provider_mapping", "organization", "organization_team"],
	...["organization_team_iam_rule", "organization_team_project", "project"],
	...["project_hourly_stats", "prompt", "provider", "provider_claim"],
	...["provider_draft_model", "provider_key", "provider_routing_settings"],
	...["rate_limit", "routing_config", "routing_score_multiplier"],
	...["sso_provider", "system_setting", "transaction", "user", "user_iam_rule"],
	...["user_organization", "user_project"],
];
/** Whose requests ask the most of the database, each for something else. */
const TENANTS = [
	...["t02", "projectspent", "projectperiod", "memberspent", "memberperiod"],
	...["teamspent", "developerspent", "iam_all_scopes", "limit_tokens"],
	...["hybrid", "guest_paying"],
];
const EMBEDDED = reply({
	object: "list",
	model: "text-embedding-3-small",
	data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }],
	usage: { prompt_tokens: 3, total_tokens: 3 },
});

const without = (table) => ({
	before: async (_redis, database) => {
		await database.query(`alter table "${table}" rename to "${table}_away"`);
	},
	after: async (_redis, database) => {
		await database.query(`alter table "${table}_away" rename to "${table}"`);
	},
});
for (const table of TABLES) {
	for (const tenant of TENANTS) {
		// The cost of a guest's request stays held until the worker bills it.
		const given = {
			tenant,
			leavesHeld: tenant === "guest_paying",
			...without(table),
		};
		chat(`missing/${table}/${tenant}`, {}, given);
		call(`missing/${table}/${tenant}-embeddings`, {
			path: "/v1/embeddings",
			body: { model: "text-embedding-3-small", input: "Hello." },
			...given,
			upstream: EMBEDDED,
		});
	}
	chat(
		`missing/${table}/auto`,
		{ model: "auto" },
		{ tenant: "t02", ...without(table) },
	);
}
