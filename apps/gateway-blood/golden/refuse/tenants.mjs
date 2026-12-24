// Tenants in every state that makes the gateway refuse a request. Ids start with `refuse-` and every
// statement is an upsert, so writing them twice changes nothing.
import { createHmac } from "node:crypto";

const SECRET = "llmgateway-dev-api-key-hash-secret";
const DAY = 86_400_000;
const stampAt = (ms) =>
	new Date(ms).toISOString().replace("T", " ").replace("Z", "");
const hourAgo = (hours) => {
	const at = new Date(Date.now() - hours * 3_600_000);
	at.setUTCMinutes(0, 0, 0);
	return stampAt(at.getTime());
};
const month = {
	period_usage_limit: "1",
	period_usage_duration_value: 1,
	period_usage_duration_unit: "month",
};

/**
 * `org`, `member`, `project` and `key` are extra columns. `team` adds a team with these columns,
 * `grant` and `teamGrant` project access, `spent` an hour of usage, `member: null` leaves the key's
 * creator outside the organization.
 */
export const TENANTS = {
	ok: {},
	nocredits: { org: { credits: "0" } },
	negative: { org: { credits: "-3.5" } },
	keyoff: { key: { status: "inactive" } },
	keydeleted: { key: { status: "deleted" } },
	keyexpired: { key: { expires_at: "2026-02-01 00:00:00" } },
	keylater: { key: { expires_at: "2126-02-01 00:00:00" } },
	orgoff: { org: { status: "inactive" } },
	orgdeleted: { org: { status: "deleted" } },
	orgblocked: {
		org: { status: "deleted", block_reason: ' "fraud" – see mail ' },
	},
	orgreview: {
		org: { status: "inactive", block_reason: "child_safety_review" },
	},
	orgreviewed: {
		org: { status: "deleted", block_reason: "child_safety_review" },
	},
	orgrisk: { org: { risk_flagged: true } },
	projectoff: { project: { status: "inactive" } },
	projectdeleted: { project: { status: "deleted" } },
	keylimit: { key: { usage_limit: "1", usage: "1.5" } },
	keylimitzero: { key: { usage_limit: "0" } },
	keylimitok: { key: { usage_limit: "100", usage: "1.5" } },
	keyperiod: {
		key: {
			...month,
			current_period_usage: "2",
			current_period_started_at: stampAt(Date.now() - DAY),
		},
	},
	keyperiodover: {
		key: {
			...month,
			current_period_usage: "2",
			current_period_started_at: stampAt(Date.now() - 40 * DAY),
		},
	},
	keyperiodnew: { key: month },
	projectlimit: { project: { usage_limit: "1" }, key: { usage: "1.25" } },
	projectlimitok: { project: { usage_limit: "100" }, key: { usage: "1.25" } },
	projectperiod: { project: month, spent: "2.5" },
	projectperiodok: {
		project: { ...month, period_usage_limit: "100" },
		spent: "2.5",
	},
	memberout: { member: null },
	developer: { member: { role: "developer" } },
	developerok: { member: { role: "developer" }, grant: true },
	projectadmin: { member: { role: "project_admin" } },
	projectadminok: { member: { role: "project_admin" }, grant: true },
	teamout: { member: { role: "developer" }, team: {}, grant: true },
	teamok: {
		member: { role: "developer" },
		team: {},
		grant: true,
		teamGrant: true,
	},
	memberlimit: { member: { usage_limit: "1" }, key: { usage: "3" } },
	memberlimitok: { member: { usage_limit: "10" }, key: { usage: "3" } },
	memberperiod: { member: month, spent: "2.5" },
	teamlimit: {
		member: { role: "developer" },
		team: { usage_limit: "1" },
		grant: true,
		teamGrant: true,
		key: { usage: "3" },
	},
	teamperiod: {
		member: { role: "developer" },
		team: month,
		grant: true,
		teamGrant: true,
		spent: "2.5",
	},
	orglimit: {
		org: { default_developer_usage_limit: "1" },
		member: { role: "developer" },
		grant: true,
		key: { usage: "3" },
	},
	apikeys: { project: { mode: "api-keys" } },
	hybridpoor: { project: { mode: "hybrid" }, org: { credits: "0" } },
	rpm: { org: { trust_tier_override: 0 } },
	inflight: { org: { trust_tier_override: 0 } },
	inflightraised: { org: { trust_tier_override: 1 } },
	capdaily: { org: { trust_tier_override: 0 } },
	capmonthly: { org: { trust_tier_override: 1 } },
	hold: { org: { trust_tier_override: 0, credits: "1.005" } },
	holddaily: { org: { trust_tier_override: 0 } },
	enterprise: { org: { plan: "enterprise" } },
	enterprisebusy: { org: { plan: "enterprise" } },
	pro: { org: { plan: "pro" } },
	noretention: { org: { retention_level: "none", credits: "0" } },
	iamdeny: { rule: ["deny_models", { models: ["gpt-4o-mini"] }] },
};

export const token = (name) => `refuse-token-${name}`;

const hash = (value) =>
	createHmac("sha256", SECRET).update(value).digest("hex");

function rows(name, tenant) {
	const stamps = {
		created_at: "2026-01-02 10:20:30.5",
		updated_at: "2026-01-02 10:20:30.5",
	};
	const id = (kind) => `refuse-${kind}-${name}`;
	const out = [
		[
			"user",
			{
				id: id("user"),
				email: `refuse-${name}@example.com`,
				name: `Refuse ${name}`,
				...stamps,
			},
		],
		[
			"organization",
			{
				id: id("org"),
				name: `Refuse ${name}`,
				billing_email: `refuse-${name}@example.com`,
				safety_identifier: `org_refuse_${name}`,
				credits: "100",
				retention_level: "retain",
				...stamps,
				...tenant.org,
			},
		],
		[
			"project",
			{
				id: id("project"),
				name: `Refuse ${name}`,
				organization_id: id("org"),
				mode: "credits",
				...stamps,
				...tenant.project,
			},
		],
	];
	if (tenant.team) {
		out.push([
			"organization_team",
			{
				id: id("team"),
				name: "Team",
				organization_id: id("org"),
				...stamps,
				...tenant.team,
			},
		]);
	}
	if (tenant.member !== null) {
		out.push([
			"user_organization",
			{
				id: id("member"),
				user_id: id("user"),
				organization_id: id("org"),
				role: "owner",
				...(tenant.team ? { team_id: id("team") } : {}),
				...stamps,
				...tenant.member,
			},
		]);
	}
	if (tenant.grant) {
		out.push([
			"user_project",
			{
				id: id("grant"),
				user_organization_id: id("member"),
				project_id: id("project"),
				...stamps,
			},
		]);
	}
	if (tenant.teamGrant) {
		out.push([
			"organization_team_project",
			{
				id: id("teamgrant"),
				team_id: id("team"),
				project_id: id("project"),
				...stamps,
			},
		]);
	}
	out.push([
		"api_key",
		{
			id: id("key"),
			project_id: id("project"),
			created_by: id("user"),
			description: `Refuse ${name}`,
			token_hash: hash(token(name)),
			token_masked: "refuse-•••••",
			...stamps,
			...tenant.key,
		},
	]);
	if (tenant.rule) {
		out.push([
			"api_key_iam_rule",
			{
				id: id("rule"),
				api_key_id: id("key"),
				rule_type: tenant.rule[0],
				rule_value: JSON.stringify(tenant.rule[1]),
				...stamps,
			},
		]);
	}
	if (tenant.spent) {
		out.push([
			"api_key_hourly_stats",
			{
				id: id("stats"),
				api_key_id: id("key"),
				project_id: id("project"),
				hour_timestamp: hourAgo(5),
				cost: Number(tenant.spent),
				...stamps,
			},
		]);
	}
	return out;
}

export async function seed(client) {
	for (const [name, tenant] of Object.entries(TENANTS)) {
		for (const [table, row] of rows(name, tenant)) {
			const columns = Object.keys(row);
			const known = await client.query(
				"select column_name from information_schema.columns where table_name = $1",
				[table],
			);
			const has = new Set(known.rows.map((found) => found.column_name));
			const used = columns.filter((column) => has.has(column));
			await client.query(
				`insert into "${table}" (${used.map((c) => `"${c}"`).join(", ")}) values (${used.map((_, i) => `$${i + 1}`).join(", ")}) on conflict (id) do update set ${used
					.filter((c) => c !== "id")
					.map((c) => `"${c}" = excluded."${c}"`)
					.join(", ")}`,
				used.map((c) => row[c]),
			);
		}
	}
}
