// Seeds the benchmark tenants straight into the isolated database: per tenant one user, one
// pay-as-you-go organization with credits, one project (mode credits) and one API key.
// Idempotent: a second run resets the same rows. Usage: node seed.mjs [--tenants 2000]
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

import { gatewayEnv, keysFile, options } from "./lib.mjs";

const pad = (index) => String(index).padStart(5, "0");

export function tenantToken(index) {
	return `llmgtwy_bench${pad(index)}K7qXw2VnR9tLzB4mHsD8cYpF`;
}

function psql(sql) {
	const env = gatewayEnv();
	const result = spawnSync("psql", ["-qXAt", env.DATABASE_URL], {
		input: `\\set ON_ERROR_STOP on\n${sql}`,
		env,
		encoding: "utf8",
	});
	if (result.status !== 0) {
		throw new Error(`psql failed: ${result.stderr || result.error}`);
	}
	return result.stdout.trim();
}

const tenantsFrom = (first, count) =>
	`select lpad(n::text, 5, '0') as n from generate_series(${first}, ${first + count - 1}) as n`;

/** Makes customers of old standing out of these tenants. The images of new ones are moderated first. */
export function seedCustomers(first, count) {
	psql(`begin;
create temp table bench_old on commit drop as ${tenantsFrom(first, count)};
update organization set created_at = now() - interval '90 days' where id in (select 'bench-org-' || n from bench_old);
insert into project_hourly_stats (id, project_id, hour_timestamp, credits_cost)
	select 'bench-stats-' || n, 'bench-project-' || n, date_trunc('hour', now() - interval '60 days'), 250 from bench_old
	on conflict do nothing;
commit;`);
}

/** A finished video for each of these tenants, which the provider knows as `upstreamId`, `{n}` being the tenant. */
export function seedVideos(first, count, upstreamId) {
	psql(`begin;
delete from video_job where id like 'bench-video-%';
delete from log where id like 'bench-video-log-%';
create temp table bench_video on commit drop as ${tenantsFrom(first, count)};
insert into log (id, request_id, organization_id, project_id, api_key_id, duration, requested_model, used_model, used_provider, response_size, mode, used_mode)
	select 'bench-video-log-' || n, 'bench-video-' || n, 'bench-org-' || n, 'bench-project-' || n, 'bench-key-' || n, 1000, 'openai/sora-2', 'openai/sora-2', 'openai', 0, 'credits', 'credits' from bench_video;
insert into video_job (id, request_id, log_id, organization_id, project_id, api_key_id, mode, used_mode, model, used_provider, used_model, provider_config_index, upstream_id, prompt, status, progress, completed_at)
	select 'bench-video-' || n, 'bench-video-' || n, 'bench-video-log-' || n, 'bench-org-' || n, 'bench-project-' || n, 'bench-key-' || n, 'credits', 'credits', 'sora-2', 'openai', 'sora-2', 0, replace('${upstreamId}', '{n}', n), 'A cat', 'completed', 100, now() from bench_video;
commit;`);
}

/** How many downloads of these videos the gateways have noted. */
export const countDownloads = () =>
	Number(
		psql(
			"select sum(video_download_count) from log where id like 'bench-video-log-%';",
		),
	);

export function seed(tenants) {
	const env = gatewayEnv();
	// Same fingerprint as packages/shared/src/api-key-hash.ts: HMAC-SHA256 of the token.
	const secret = env.GATEWAY_API_KEY_HASH_SECRET;
	const tokens = Array.from({ length: tenants }, (_, index) =>
		tenantToken(index),
	);
	const rows = tokens.map((token, index) =>
		[pad(index), createHmac("sha256", secret).update(token).digest("hex")].join(
			"\t",
		),
	);
	psql(`begin;
create temp table bench_tenant (n text primary key, token_hash text not null) on commit drop;
copy bench_tenant from stdin;
${rows.join("\n")}
\\.
insert into "user" (id, name, email, email_verified, onboarding_completed)
	select 'bench-user-' || n, 'Bench ' || n, 'bench-' || n || '@example.com', true, true from bench_tenant
	on conflict (id) do nothing;
insert into organization (id, name, safety_identifier, billing_email, credits, retention_level, status)
	select 'bench-org-' || n, 'Bench ' || n, 'org_bench' || n, 'bench-' || n || '@example.com', 100000, 'retain', 'active' from bench_tenant
	on conflict (id) do update set credits = excluded.credits, retention_level = excluded.retention_level, status = excluded.status;
insert into user_organization (id, user_id, organization_id, role)
	select 'bench-uo-' || n, 'bench-user-' || n, 'bench-org-' || n, 'owner' from bench_tenant
	on conflict (id) do nothing;
insert into project (id, name, organization_id, mode, status)
	select 'bench-project-' || n, 'Bench ' || n, 'bench-org-' || n, 'credits', 'active' from bench_tenant
	on conflict (id) do update set mode = excluded.mode, status = excluded.status;
insert into api_key (id, token_hash, token_masked, description, status, project_id, created_by)
	select 'bench-key-' || n, token_hash, 'llmgtwy_bench••••', 'Bench ' || n, 'active', 'bench-project-' || n, 'bench-user-' || n from bench_tenant
	on conflict (id) do update set token_hash = excluded.token_hash, status = excluded.status;
commit;
analyze "user", organization, user_organization, project, api_key;
`);
	mkdirSync(dirname(keysFile), { recursive: true });
	writeFileSync(keysFile, `${tokens.join("\n")}\n`);
	return tenants;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	const { tenants } = options({ tenants: 2000 });
	console.log(`seeded ${seed(tenants)} tenants, keys in ${keysFile}`);
}
