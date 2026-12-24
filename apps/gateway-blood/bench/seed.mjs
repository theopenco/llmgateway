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
	const sql = `\\set ON_ERROR_STOP on
begin;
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
`;
	const result = spawnSync("psql", ["-qX", env.DATABASE_URL], {
		input: sql,
		env,
		encoding: "utf8",
	});
	if (result.status !== 0) {
		throw new Error(`seeding failed: ${result.stderr || result.error}`);
	}
	mkdirSync(dirname(keysFile), { recursive: true });
	writeFileSync(keysFile, `${tokens.join("\n")}\n`);
	return tenants;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	const { tenants } = options({ tenants: 2000 });
	console.log(`seeded ${seed(tenants)} tenants, keys in ${keysFile}`);
}
