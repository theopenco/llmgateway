// Runs the helpers of svc_account in TypeScript and in Blood over one database and compares what they say, what they ask
// Redis and what they write. Every request is asked twice: with an empty cache and with a full one.
//   PARITY_WORKTREE=… PARITY_SLOT=… PROBE=<build of gateway.services_probe> GATEWAY_CATALOGUE=… node golden/services/live.mjs [part of a tenant's name]
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Monitor } from "../../parity/lib/monitor.mjs";
import {
	connectDatabase,
	hashToken,
	IAM_TENANTS,
	KEY_TENANTS,
	LIMIT_TENANTS,
	orgId,
	SECRET,
	seed,
	token,
	upsert,
} from "../../parity/lib/seed.mjs";
import {
	connectRedis,
	portsOf,
	privateDatabase,
	WORKTREE,
} from "../../parity/lib/stack.mjs";
import * as purse from "./live-purse.mjs";

const only = process.argv[2] ?? "";
const [TYPESCRIPT, BLOOD, NOWHERE] = [901, 902, 903].map(
	(port) => port + portsOf(0).redis.main - 521,
);
const IP = "203.0.113.7";
const ENVIRONMENT = {
	NODE_ENV: "production",
	HOSTED: "true",
	CLIENT_IP_HEADER: "x-forwarded-for",
	GATEWAY_API_KEY_HASH_SECRET: SECRET,
	REDIS_HOST: "127.0.0.1",
	STORAGE_REDIS_HOST: "127.0.0.1",
	LOG_LEVEL: "fatal",
	TZ: "UTC",
};
Object.assign(process.env, ENVIRONMENT, {
	REDIS_PORT: String(TYPESCRIPT),
	STORAGE_REDIS_PORT: String(TYPESCRIPT),
});
const failures = [];
const started = [];
let clean = async () => {};

const DAY = 86_400_000;
const at = (days) =>
	new Date(Date.now() + days * DAY)
		.toISOString()
		.slice(0, 23)
		.replace("T", " ");
const developer = { columns: { role: "developer" } };
const policy = (value) => JSON.stringify({ enabled: true, ...value });
/** Kinds of customers the parity tenants do not have. */
const MORE = {
	devpass: {
		org: {
			...{ kind: "devpass", dev_plan: "lite", credits: "0" },
			...{ dev_plan_credits_limit: "29", dev_plan_credits_used: "3.5" },
			...{ dev_plan_expires_at: at(20), dev_plan_premium_week_start: at(-2) },
		},
	},
	devpassempty: {
		org: {
			...{ kind: "devpass", dev_plan: "pro", credits: "0" },
			...{ dev_plan_credits_limit: "29", dev_plan_credits_used: "29" },
		},
	},
	devpassover: { org: { kind: "devpass", dev_plan: "none", credits: "3" } },
	chatplan: {
		org: {
			...{ kind: "chat", chat_plan: "starter", credits: "0" },
			...{ chat_plan_credits_limit: "5", chat_plan_credits_used: "1" },
		},
	},
	policyok: {
		org: { provider_compliance_policy: policy({ requireGdpr: true }) },
	},
	policytraining: {
		org: { provider_compliance_policy: policy({ blockApiTraining: true }) },
	},
	policyzero: {
		org: { provider_compliance_policy: policy({ zeroDataRetention: true }) },
	},
	policykey: {
		key: {
			provider_compliance_policy: policy({ blockedProviders: ["openai"] }),
		},
	},
	policyboth: {
		org: { provider_compliance_policy: policy({ allowedModels: ["gpt-4o"] }) },
		key: { provider_compliance_policy: policy({ allowedCountries: ["US"] }) },
	},
	policyoff: {
		org: {
			provider_compliance_policy: JSON.stringify({
				...{ enabled: false, requireSoc2: true, zeroDataRetention: true },
			}),
		},
	},
	policydeclared: {
		org: { provider_compliance_policy: policy({ requireSoc2Type2: true }) },
	},
	restricted: {
		org: {
			provider_access_restriction: JSON.stringify({
				...{ mode: "deny", providers: ["openai"], models: [], mappings: [] },
			}),
		},
	},
	blocked: { org: { status: "deleted", block_reason: "staff wrote this" } },
	childsafety: {
		org: { status: "inactive", block_reason: "child_safety_review" },
	},
	risky: { org: { risk_flagged: true } },
	ungranted: { member: developer, ungranted: ["user_project"] },
	teamungranted: { team: {}, ungranted: ["organization_team_project"] },
	memberless: { ungranted: ["user_organization"] },
	projectless: { project: { status: "deleted" } },
	defaults: {
		...{ member: developer, spent: "5" },
		org: {
			...{ default_developer_period_usage_limit: "4", credits: "-1" },
			default_developer_period_usage_duration_value: 1,
			default_developer_period_usage_duration_unit: "week",
		},
	},
	teambudget: {
		...{ spent: "5", member: { columns: { usage_limit: "100" } } },
		team: {
			columns: {
				...{ period_usage_limit: "5", period_usage_duration_value: 2 },
				period_usage_duration_unit: "day",
			},
		},
	},
	hourly: {
		spent: "5",
		project: {
			...{ period_usage_limit: "5.000001", period_usage_duration_value: 1 },
			period_usage_duration_unit: "hour",
		},
	},
	ended: { key: { expires_at: at(-1) } },
	ending: { key: { expires_at: at(1) } },
	inactive: { key: { status: "inactive" } },
	platform: { key: { key_type: "platform_secret" } },
	publishable: { key: { key_type: "platform_publishable" } },
	users: { project: { end_user_enabled: true, mode: "hybrid" } },
	usersoff: { project: { end_user_enabled: false } },
	usersorigin: {
		project: {
			end_user_enabled: true,
			allowed_origins: JSON.stringify(["https://shop.example"]),
		},
	},
};

/** A session of an end user in the project of `tenant`, with whatever is different about it. */
function session(name, tenant, change = {}) {
	const owner = {
		project_id: `parity-project-${tenant}`,
		organization_id: orgId(tenant),
	};
	const customer = `live-customer-${name}`;
	const wallet = `live-wallet-${name}`;
	return [
		[
			"end_customer",
			{ id: customer, external_id: name, ...owner, ...change.customer },
		],
		[
			"wallet",
			{
				id: wallet,
				end_customer_id: customer,
				balance: "7.25",
				...owner,
				...change.wallet,
			},
		],
		[
			"api_key",
			{
				...{ id: `live-aggregate-${name}`, project_id: owner.project_id },
				...{ created_by: `parity-user-${tenant}`, description: "end users" },
				...{ token_hash: `live-hash-${name}`, token_masked: "none" },
				...{ key_type: "end_user_customer", end_customer_wallet_id: wallet },
				...change.key,
			},
		],
		[
			"end_user_session",
			{
				...{ id: `live-session-${name}`, token_hash: hashToken(`es_${name}`) },
				...{ expires_at: at(1), end_customer_id: customer, wallet_id: wallet },
				...{ created_by: `parity-user-${tenant}`, usage: "0.5", ...owner },
				...change.session,
			},
		],
	];
}
const SESSIONS = {
	plain: ["users"],
	poor: ["users", { wallet: { balance: "-0.01" } }],
	test: ["users", { wallet: { mode: "test" } }],
	frozen: ["users", { wallet: { status: "frozen" } }],
	gone: ["users", { customer: { status: "blocked" } }],
	late: ["users", { session: { expires_at: at(-1) } }],
	over: ["users", { session: { status: "inactive" } }],
	keyless: ["users", { key: { status: "inactive" } }],
	closed: ["usersoff"],
	origin: ["usersorigin"],
	scoped: [
		"users",
		{ session: { scope: JSON.stringify({ models: ["gpt-4o"] }) } },
	],
	fits: [
		"users",
		{ session: { scope: JSON.stringify({ models: ["gpt-4o-mini", "x"] }) } },
	],
	limited: ["users", { session: { usage_limit: "0.5" } }],
	period: [
		"users",
		{
			session: {
				...{ period_usage_limit: "1", period_usage_duration_value: 1 },
				...{ period_usage_duration_unit: "day", current_period_usage: "2" },
				current_period_started_at: at(-0.5),
			},
		},
	],
};

try {
	await main();
} finally {
	await clean();
	for (const child of started) {
		child.kill();
	}
}
console.log(
	failures.length ? `${failures.length} differences` : "no difference",
);
process.exit(failures.length ? 1 : 0);

async function redisOn(port) {
	const flags = [
		"--port",
		port,
		"--bind",
		"127.0.0.1",
		"--save",
		"",
		"--appendonly",
		"no",
	];
	const server = spawn("redis-server", flags.map(String), { stdio: "ignore" });
	started.push(server);
	const client = connectRedis(port);
	client.on("error", () => {});
	for (let i = 0; i < 100; i++) {
		if ((await client.ping().catch(() => "")) === "PONG") {
			const monitor = new Monitor(port);
			await monitor.start();
			monitor.ignore(client.stream.localPort);
			return { client, monitor };
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error(`no Redis on port ${port}`);
}

/** The program built from `src/services_probe.blood`, as a function. */
function probe(environment) {
	const child = spawn(process.env.PROBE, {
		env: { ...process.env, ...environment },
		stdio: ["pipe", "pipe", "pipe"],
	});
	started.push(child);
	let errors = "";
	child.stderr.on("data", (text) => (errors += text));
	child.once("exit", (code) => code && console.log(`probe: ${code} ${errors}`));
	const lines = createInterface({ input: child.stdout });
	return async (request) => {
		const answer = once(lines, "line");
		child.stdin.write(`${JSON.stringify(request)}\n`);
		return JSON.parse((await answer)[0]);
	};
}

/** Commands that decide something, without the copies for a database that is away, and their times. */
function shown(taken) {
	const commands = taken
		.filter(
			([name, ...rest]) =>
				!["info", "ping", "client", "select", "hello"].includes(name) &&
				!rest.some((text) => text.startsWith("swr:v2:")),
		)
		.map((args) =>
			args.map((text) =>
				purse.plain(text.replace(/"timestamp":\d+/, '"timestamp":0')),
			),
		);
	const reads = commands.filter(([name]) => ["get", "mget"].includes(name));
	const rest = commands.filter(([name]) => !["get", "mget"].includes(name));
	return [...reads, ...rest.map((args) => args.join(" ")).sort()].map(String);
}

async function main() {
	const { url, lock } = await privateDatabase(9);
	const db = await connectDatabase(url);
	clean = async () => {
		await db.end().catch(() => {});
		await lock.query(
			`drop database if exists ${new URL(url).pathname.slice(1)} with (force)`,
		);
		await lock.end();
	};
	await seed(db, 1, { isPrivate: true, more: { ...MORE, ...purse.TENANTS } });
	await db.query("delete from guardrail_violation");
	for (const [name, { ungranted = [] }] of Object.entries(MORE)) {
		for (const table of ungranted) {
			const id = {
				user_project: `parity-user-project-${name}`,
				organization_team_project: `parity-team-project-${name}`,
				user_organization: `parity-member-${name}`,
			}[table];
			await db.query(`delete from ${table} where id = $1`, [id]);
		}
	}
	const claims = [
		["provider_company", { id: "live-company", name: "Company", slug: "live" }],
		...[
			{ provider_id: "openai", soc2: 1 },
			{ provider_id: "groq", soc2: 2, gdpr: true },
		].map((row) => [
			"provider_claim",
			{
				...{ id: `live-claim-${row.provider_id}`, status: "active" },
				...{ provider_company_id: "live-company", matched_domain: "x.example" },
				...row,
			},
		]),
	];
	const sessions = Object.entries(SESSIONS).flatMap(
		([name, [tenant, change]]) => session(name, tenant, change),
	);
	for (const [table, row] of [...claims, ...purse.ROWS, ...sessions]) {
		const { rows } = await db.query(
			"select column_name, is_nullable, column_default from information_schema.columns where table_name = $1",
			[table],
		);
		const missing = rows.filter(
			(column) =>
				column.is_nullable === "NO" &&
				!column.column_default &&
				!(column.column_name in row),
		);
		const filled = Object.fromEntries(
			missing.map(({ column_name: name }) => [
				name,
				/_at$/.test(name) ? at(0) : "live",
			]),
		);
		const known = new Set(rows.map((column) => column.column_name));
		const kept = Object.entries({ ...filled, ...row }).filter(([name]) =>
			known.has(name),
		);
		await db.query(upsert(table, Object.fromEntries(kept)));
	}

	process.env.DATABASE_URL = url;
	const ts = await redisOn(TYPESCRIPT);
	const blood = await redisOn(BLOOD);
	const ask = {
		typescript: await typescript(),
		blood: probe({
			...{ DATABASE_URL: url, REDIS_PORT: String(BLOOD) },
			STORAGE_REDIS_PORT: String(BLOOD),
		}),
	};
	const compare = (what, ours, theirs) => {
		if (JSON.stringify(ours) === JSON.stringify(theirs)) {
			return;
		}
		failures.push(what);
		console.log(`${what}`);
		for (let i = 0; i < Math.max(ours.length, theirs.length); i++) {
			if (ours[i] !== theirs[i]) {
				const [a, b] = [String(ours[i]), String(theirs[i])];
				let same = 0;
				while (same < a.length && a[same] === b[same]) {
					same++;
				}
				// Of a long line only where it differs.
				const from = same < 300 ? 0 : same - 100;
				console.log(`  Blood      ${a.slice(from, from + 400)}`);
				console.log(`  TypeScript ${b.slice(from, from + 400)}`);
			}
		}
	};
	let count = 0;
	const steps = new Set();
	const taken = {};
	const queued = [];
	for (const request of requests()) {
		if (!request.name.includes(only)) {
			continue;
		}
		count++;
		await Promise.all([ts.client.flushall(), blood.client.flushall()]);
		for (const state of ["cold", "warm"]) {
			const what = `${request.name} ${state}`;
			const outcome = {};
			for (const [side, monitor] of [
				["typescript", ts.monitor],
				["blood", blood.monitor],
			]) {
				for (const command of request.before ?? []) {
					await (side === "blood" ? blood : ts).client.call(...command);
				}
				monitor.take();
				const since = performance.now();
				const said = await ask[side](request);
				(taken[`${side}, ${state}`] ??= []).push(performance.now() - since);
				await new Promise((resolve) => setTimeout(resolve, 25));
				const { rows } = await db.query(
					"delete from guardrail_violation returning organization_id, log_id, rule_id, rule_name, category, action_taken, matched_pattern, matched_content, content_hash, api_key_id, model, length(id) as id, abs(extract(epoch from now() at time zone 'utc' - created_at)) < 60 as is_fresh",
				);
				const { rows: logs } = await db.query(
					"delete from log returning to_json(log)::text as row, abs(extract(epoch from now() at time zone 'utc' - created_at)) < 60 as is_fresh",
				);
				const commands = monitor
					.take()
					.map(({ args }) => [args[0].toLowerCase(), ...args.slice(1)]);
				outcome[side] = {
					said,
					redis: shown(commands),
					rows: [
						...rows.map((row) => JSON.stringify(row)),
						...logs.map(({ row, is_fresh: isFresh }) =>
							purse.plain(
								`${isFresh} ${row.replace(/"(?:created|updated)_at":"[^"]*",/g, "")}`,
							),
						),
					],
					queued: commands
						.filter(
							([name, key]) => name === "lpush" && key.startsWith("log_queue_"),
						)
						.map(([, , text]) => text),
				};
			}
			compare(
				`${what} says`,
				onTime(outcome.blood.said, outcome.typescript.said),
				outcome.typescript.said,
			);
			compare(
				`${what} asks Redis`,
				outcome.blood.redis,
				outcome.typescript.redis,
			);
			compare(`${what} records`, outcome.blood.rows, outcome.typescript.rows);
			if (outcome.blood.queued.length + outcome.typescript.queued.length > 0) {
				queued.push({
					name: what,
					a: outcome.typescript.queued,
					b: outcome.blood.queued,
				});
			}
			if (request.isKnown && outcome.typescript.said[0] === "key: unknown") {
				throw new Error(`nobody seeded ${request.name}`);
			}
			for (const line of outcome.typescript.said) {
				steps.add(line.replace(/\S*(parity|live)-\S*/g, "…").slice(0, 110));
			}
		}
	}
	for (const block of blocks()) {
		if (!block.name.includes(only)) {
			continue;
		}
		count++;
		await Promise.all([ts.client.flushall(), blood.client.flushall()]);
		if (block.claimed) {
			const window = `child_safety_review:safety_identifier_blocked:${block.organizationId}`;
			for (const { client } of [ts, blood]) {
				await client.set(window, "somebody else", "EX", 60);
			}
		}
		for (const turn of ["first", "again"]) {
			const outcome = {};
			for (const [side, monitor] of [
				["typescript", ts.monitor],
				["blood", blood.monitor],
			]) {
				await db.query("delete from child_safety_review_case");
				await db.query("delete from platform_audit_log");
				for (const row of block.cases ?? []) {
					await db.query(upsert("child_safety_review_case", row));
				}
				await new Promise((resolve) => setTimeout(resolve, 25));
				monitor.take();
				await ask[side]({ helper: "block", ...block });
				await new Promise((resolve) => setTimeout(resolve, 25));
				const commands = monitor
					.take()
					.map(({ args }) => [args[0].toLowerCase(), ...args.slice(1)]);
				outcome[side] = {
					redis: shown(commands).map((line) =>
						line.replace(/[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}/g, "<token>"),
					),
					rows: await reviews(db),
				};
			}
			compare(
				`${block.name} ${turn} asks Redis`,
				outcome.blood.redis,
				outcome.typescript.redis,
			);
			compare(
				`${block.name} ${turn} records`,
				outcome.blood.rows,
				outcome.typescript.rows,
			);
			steps.add(
				`${block.name} ${turn}: ${outcome.typescript.redis.length} commands, ${outcome.typescript.rows.length} rows`,
			);
		}
	}
	console.log(`${count} requests, ${steps.size} different answers of helpers`);
	for (const [who, times] of Object.entries(taken)) {
		times.sort((a, b) => a - b);
		console.log(
			`${who}: ${times[times.length >> 1].toFixed(2)} ms in the middle`,
		);
	}
	if (process.env.SHOW) {
		console.log([...steps].sort().join("\n"));
	}

	// Without Postgres and with nothing remembered.
	const alone = probe({
		...{ DATABASE_URL: `postgres://postgres@127.0.0.1:${NOWHERE}/none` },
		...{ REDIS_PORT: String(BLOOD), STORAGE_REDIS_PORT: String(BLOOD) },
	});
	await blood.client.flushall();
	const request = {
		headers: { "x-api-key": token("t01") },
		model: "gpt-4o-mini",
	};
	compare("no Postgres", await alone(request), ["key: unavailable"]);
	if (process.env.PARITY_ROWS && queued.length) {
		await db.end();
		await bill(lock, new URL(url).pathname.slice(1), queued);
	}
}

function requests() {
	const model = "gpt-4o-mini";
	const found = [];
	const add = (name, headers, more = {}) =>
		found.push({
			...{ name, model, provider: "openai", requested: `openai/${model}` },
			headers: { "x-forwarded-for": IP, ...headers },
			...more,
		});
	const bearer = (value) => ({ authorization: `Bearer ${value}` });
	add("nobody", {});
	add("unknown", bearer("nobody-has-this"));
	add("malformed", { authorization: "Bearer a b", "x-api-key": token("t01") });
	add("no session", bearer("es_unknown"));
	add("two keys", { ...bearer(token("t01")), "x-api-key": "other" });
	const names = [
		...["t01", "t02", "nocredits", "negative", "orgoff", "orgdeleted"],
		...["projectlimit", "noretention", "hybrid", "apikeysmode", "enterprise"],
		...["pro", "unicode", "projectspent", "projectperiod", "projectperiodok"],
		...["memberspent", "memberperiod", "memberperiodok", "teamspent"],
		...["developerspent", ...Object.keys(IAM_TENANTS)],
		...[...Object.keys(KEY_TENANTS), ...Object.keys(LIMIT_TENANTS)],
		...Object.keys(MORE),
	];
	for (const name of names) {
		add(name, bearer(token(name)), {
			isKnown: !MORE[name]?.key?.key_type,
		});
	}
	for (const name of [
		"memberspent",
		"projectspent",
		"teambudget",
		"defaults",
	]) {
		add(`${name} for free`, bearer(token(name)), { free: true });
	}
	for (const name of Object.keys(SESSIONS)) {
		add(`session ${name}`, bearer(`es_${name}`));
	}
	for (const origin of ["https://shop.example", "https://evil.example"]) {
		add(`session from ${origin}`, { ...bearer("es_origin"), Origin: origin });
	}
	for (const name of [
		"policydeclared",
		"policyok",
		"policyzero",
		"restricted",
	]) {
		for (const provider of ["groq", "mistral", "anthropic", "nobody"]) {
			add(`${name} at ${provider}`, bearer(token(name)), {
				...{ provider, model: "llama-3.3-70b-instruct", requested: undefined },
			});
		}
	}
	for (const helper of ["read", "models"]) {
		for (const name of [
			...["t01", "ended", "inactive", "projectless", "risky", "ungranted"],
			...["platform", "childsafety"],
			...Object.keys(IAM_TENANTS).filter((key) => key.includes("_ip_")),
		]) {
			add(`${helper} ${name}`, bearer(token(name)), { helper });
		}
		add(`${helper} nobody`, {}, { helper });
		add(`${helper} empty key`, { "x-api-key": "" }, { helper });
		add(
			`${helper} without address`,
			{ ...bearer(token("t01")), "x-forwarded-for": "" },
			{ helper },
		);
		for (const name of ["plain", "frozen", "origin"]) {
			add(
				`${helper} session ${name}`,
				{ ...bearer(`es_${name}`), Origin: "https://evil.example" },
				{ helper },
			);
		}
	}
	return [...found, ...purse.requests()];
}

/** Providers that blocked an organization's safety identifier. */
function blocks() {
	const found = [];
	const add = (name, change = {}) => {
		const organizationId = `live-blocked-${name.replaceAll(" ", "-")}`;
		const cases = change.cases?.map((row, i) => ({
			...{ id: `live-case-${i}`, organization_id: organizationId },
			...{ hit_count: 3, first_seen_at: at(-2), last_seen_at: at(-1) },
			...{ top_request_id: "earlier", ...row },
		}));
		found.push({
			...{ name: `block ${name}`, organizationId, projectId: "live-project" },
			...{ apiKeyId: "live-key", requestId: 'live "request"' },
			...{ usedProvider: "openai", usedModel: "gpt-4o-mini" },
			...{ sentSafetyIdentifier: true, ...change, cases },
		});
	};
	add("new case");
	add("open case", { cases: [{ status: "open" }] });
	add("open case with a score", {
		cases: [{ status: "open", max_score: 0.93 }],
	});
	add("late case", { cases: [{ status: "open", last_seen_at: at(1) }] });
	add("closed case", { cases: [{ status: "dismissed" }] });
	add("reported elsewhere", { claimed: true });
	add("own key", { sentSafetyIdentifier: false });
	add("provider that gets none", { usedProvider: "groq" });
	add("provider nobody knows", { usedProvider: "nobody" });
	// Postgres takes no NUL, so nothing is written and the next block is reported again.
	add("row refused", { requestId: "live\u0000request" });
	return found;
}

/** The rows of reviews, without what is random. */
async function reviews(db) {
	const fresh = (column) =>
		`abs(extract(epoch from now() at time zone 'utc' - ${column})) < 60`;
	const found = [];
	for (const query of [
		`select status, organization_id, hit_count, max_score, top_request_id, auto_suspended, suspended_at, reviewers_alerted_at, length(id) > 0 as has_id, ${fresh("first_seen_at")} as is_new, ${fresh("last_seen_at")} as is_fresh, ${fresh("updated_at")} as is_updated, ${fresh("created_at")} as is_created, first_seen_at = last_seen_at as is_one from child_safety_review_case order by status, hit_count`,
		`select length(h.id) as id, h.organization_id, source, trigger, request_id, project_id, api_key_id, endpoint, provider, model, score, details, c.last_seen_at = h.created_at as is_last, ${fresh("h.created_at")} as is_fresh from child_safety_review_hit h join child_safety_review_case c on c.id = case_id`,
		`select length(a.id) as id, user_id, action, resource_type, resource_id = c.id as is_about_it, metadata::text, ${fresh("a.created_at")} as is_fresh from platform_audit_log a left join child_safety_review_case c on c.status = 'open'`,
	]) {
		const { rows } = await db.query(query);
		found.push(...rows.map((row) => JSON.stringify(row)));
	}
	return found;
}

/** The compiled helpers, asked in the order of src/services_probe.blood. */
async function typescript() {
	const load = async (path) =>
		await import(pathToFileURL(`${WORKTREE}/${path}`).href);
	const lib = (name) => load(`apps/gateway/dist/lib/${name}.js`);
	const { extractApiToken } = await lib("extract-api-token");
	const cached = await lib("cached-queries");
	const limits = await lib("api-key-usage-limits");
	const { assertOrganizationUsable } = await lib("organization-access");
	const sessions = await lib("end-user-session");
	const compliance = await lib("compliance");
	const iam = await lib("iam");
	const { getLicensedOrganizationEnvVariant } = await lib("enterprise");
	const { getAuthenticatedReadAccess } = await lib("gateway-read-access");
	const { reportBlockedSafetyIdentifier } = await lib(
		"report-blocked-safety-identifier",
	);
	const { waitForPendingWork } = await lib("pending-work");
	const { getModelsAccess } = await load(
		"apps/gateway/dist/models/model-access.js",
	);
	const { getClientIpFromRequest } = await load(
		"packages/shared/dist/client-ip.js",
	);
	const { models } = await load("packages/models/dist/index.js");
	const { HTTPException } = createRequire(
		`${WORKTREE}/apps/gateway/package.json`,
	)("hono/http-exception");
	const time = (date) => (date ? date.getTime() : 0);
	const step = async (run) => {
		try {
			return String((await run()) ?? "ok");
		} catch (error) {
			return error instanceof HTTPException || error.status
				? `${error.status} ${error.message} ${error.code ?? "-"}`
				: "unavailable";
		}
	};
	const askPurse = await purse.typescript();
	return async (request) => {
		if (request.helper === "block") {
			reportBlockedSafetyIdentifier(request);
			await waitForPendingWork(5000);
			return ["reported"];
		}
		if (request.helper && !["read", "models"].includes(request.helper)) {
			return await askPurse(request);
		}
		const headers = new Headers(request.headers);
		const c = {
			req: {
				header: (name) => headers.get(name) ?? undefined,
				raw: { headers },
			},
			header: () => {},
		};
		const said = [];
		if (request.helper) {
			const outcome = await step(async () => {
				if (request.helper === "read") {
					const { apiKey, iamRules } = await getAuthenticatedReadAccess(c);
					const { key, member, team } = iamRules;
					return `${apiKey.id} ${key.length} ${member.length} ${team.length}`;
				}
				const access = await getModelsAccess(c);
				return access
					? `${access.apiKey.id} ${access.project.id} ${access.organization.id} ${access.wallet?.id ?? "-"}`
					: "nobody";
			});
			return [`${request.helper}: ${outcome}`];
		}
		let key;
		const asked = await step(async () => {
			key = await cached.findApiKeyByToken(extractApiToken(c));
			return "unknown";
		});
		if (!key) {
			return [`key: ${asked}`];
		}
		const s = key.endUserSession;
		said.push(
			`key: ${key.id} ${key.status} ${key.keyType} ${key.createdBy} ${key.usage} ${key.usageLimit ?? "-"} ${key.currentPeriodUsage} ${key.periodUsageLimit ?? "-"} ${time(key.expiresAt)} ${key.endCustomerWalletId ?? "-"} ${
				s
					? `${s.id} ${s.walletId} ${s.endCustomerId} ${time(s.expiresAt)} ${s.walletStatus} ${s.endCustomerStatus} ${s.projectStatus} ${s.scope?.models?.join(",") ?? "*"}`
					: "-"
			}`,
		);
		let project = await cached.findProjectById(key.projectId);
		const organizationId = project.organizationId;
		said.push(
			`project: ${project.id} ${organizationId} ${project.mode} ${project.status} ${project.defaultRoutingStrategy} ${(project.allowedOrigins ?? []).join(",")}`,
		);
		const options = { free: request.free === true };
		const note = async (name, run) => said.push(`${name}: ${await step(run)}`);
		await note("member", () =>
			limits.assertMemberProjectAccess(key, organizationId),
		);
		await note("member budget", () =>
			limits.assertMemberWithinBudget(key.createdBy, organizationId, options),
		);
		await note("limits", () =>
			limits.assertApiKeyWithinUsageLimits(key, options),
		);
		await note("project budget", () =>
			limits.assertProjectWithinBudget(project, key, options),
		);
		let o = await cached.findOrganizationById(organizationId);
		said.push(
			`organization: ${o.id} ${o.name} ${o.status} ${o.kind} ${o.plan} ${o.credits} ${o.retentionLevel} ${o.devPlan} ${o.devPlanCreditsUsed}/${o.devPlanCreditsLimit} ${time(o.devPlanExpiresAt)} ${time(o.devPlanPremiumWeekStart)} ${o.chatPlan} ${o.chatPlanCreditsUsed}/${o.chatPlanCreditsLimit} ${o.trustTierOverride ?? -1} ${time(o.createdAt)} ${o.safetyIdentifier} ${o.contentFilterExempt}`,
		);
		await note("usable", () => assertOrganizationUsable(o));
		let wallet = null;
		const paid = await step(async () => {
			const payer = await sessions.applyEndUserSession(c, key, project, o);
			({ project, wallet } = payer);
			o = payer.organization;
		});
		said.push(
			`session: ${paid} ${project.mode} ${o.credits} ${o.devPlan} ${o.chatPlan} ${o.endUserWalletId ?? "-"} ${wallet ? `${wallet.id} ${wallet.balance} ${wallet.mode} ${wallet.status}` : "-"}`,
		);
		const model = models.find(({ id }) => id === request.model);
		await note("test wallet", () =>
			sessions.assertTestWalletModelAllowed(wallet, model),
		);
		await note("coding plan", () => {
			if (o.kind === "devpass" && o.devPlan !== "none") {
				throw new HTTPException(403, {
					message:
						"Embeddings are not available for coding plans. Coding plans only include text-based inference.",
				});
			}
		});
		said.push(`retention: ${compliance.getEffectiveRetentionLevel(o, key)}`);
		await note("access", async () => {
			const access = await iam.validateRequestModelAccess({
				...{ apiKey: key, organizationId, activeModelInfo: model },
				providerAccessRestriction: o.providerAccessRestriction,
				requestedModel: model.id,
				requestedProvider: request.provider,
				clientIp: getClientIpFromRequest(c),
			});
			if (!access.allowed) {
				iam.throwIamException(access.reason);
			}
			return [...new Set(access.allowedProviders)].join(" ");
		});
		await note("compliance", () =>
			compliance.assertProviderCompliant(
				o,
				request.provider,
				{
					...{ organizationId, modelId: model.id, apiKeyId: key.id },
					model: request.requested,
				},
				key,
			),
		);
		said.push(`variant: ${getLicensedOrganizationEnvVariant(o) ?? "-"}`);
		return said;
	};
}
/** Lets the worker store and bill the rows of both sides, in copies of the database they were made with. */
async function bill(lock, database, queued) {
	const file = process.env.PARITY_ROWS;
	// The worker stores an id once, and these requests name theirs.
	const numbered = queued.map(({ name, a, b }, index) => {
		const renamed = (text) =>
			text
				.replace(
					/"id":"(?:0123456789abcdefghij|9876543210abcdefghij)"/,
					`"id":"live${String(index).padStart(16, "0")}"`,
				)
				.replace('"traceId":""', '"traceId":null');
		return { name, a: a.map(renamed), b: b.map(renamed) };
	});
	writeFileSync(
		file,
		numbered.map((row) => `${JSON.stringify(row)}\n`).join(""),
	);
	// A database somebody is connected to cannot be copied.
	await lock.query(
		"select pg_terminate_backend(pid) from pg_stat_activity where datname = $1",
		[database],
	);
	const worker = spawn(
		"node",
		[fileURLToPath(new URL("../../parity/worker.mjs", import.meta.url)), file],
		{
			env: { ...process.env, PARITY_TENANTS: database },
			stdio: "inherit",
		},
	);
	started.push(worker);
	const [code] = await once(worker, "exit");
	if (code !== 0) {
		failures.push("what the worker makes of the log rows");
	}
}
/** Until a cap ends, a second can pass between one side's answer and the other's. */
function onTime(ours, theirs) {
	const wait = / after (\d+)$/;
	return ours.map((line, index) => {
		const due = theirs[index]?.match(wait)?.[1];
		const said = line.match(wait)?.[1];
		return due && said && Math.abs(due - said) === 1
			? line.replace(wait, ` after ${due}`)
			: line;
	});
}
