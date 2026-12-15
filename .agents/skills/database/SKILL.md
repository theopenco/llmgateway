---
name: database
description: Query and change the LLM Gateway Postgres schema with Drizzle — reads, raw SQL, analytics and usage queries, the log table versus the hourly aggregation tables, used_model ids, cost sums, cached queries, and new columns. Use when editing packages/db/src/schema.ts, writing Drizzle or raw SQL, building dashboards, stats, or usage reports, adding an organization column, or pushing and seeding the local database. For migration files use the migrations skill.
---

# Database

Run commands from the repository root.

- `pnpm push` — push the schema to the dev (`pnpm push-dev`) and test (`pnpm push-test`) databases.
- `pnpm seed` — seed data.
- `pnpm run setup` runs `docker compose down -v` (deletes all local Postgres and Redis data in the compose project), then pushes and seeds. Confirm your project name with the `local-stack` skill first.

## Schema changes

Edit `packages/db/src/schema.ts`, then use the `migrations` skill. Refresh the
local schema with `pnpm push` (then `pnpm seed` if needed); `pnpm run setup`
wipes local data. Production applies migrations before rolling out
new images, so new code may rely on new columns and backfills at startup.

A new `organization` column goes into `SerializedOrganization`'s `Omit` list
(`packages/db/src/types.ts`) when internal, or into the `/orgs` response schemas
when the dashboard shows it; `apps/ui` derives its type from it. Confirm with a
full `pnpm build`.

## Queries

- Use Drizzle's object syntax; reads via `db().query.<table>.findMany()` / `findFirst()`.
- Columns are camelCase in TypeScript and snake_case in the database (tables use `snakeCase.table`, so `column.name` is the snake_case name); raw SQL uses `user_id`, not `userId`.
- Usage and analytics read the hourly aggregation tables: `project_hourly_stats`, `project_hourly_model_stats` (adds `used_model`/`used_provider`), `project_hourly_source_stats` (adds `source`), `api_key_hourly_stats`, `api_key_hourly_model_stats`, `global_model_stats`, `global_source_stats`. Join `project` → `organization` for org fields such as `billing_email`. Query `log` only for data no aggregate holds (payloads, `request_id` lookups, individual finish reasons), and say why.
- `log` can hold billions of rows, takes an insert per request, and holds prompts, completions, and tool payloads. Retention nulls its payload columns but never deletes rows, so an unbounded scan covers the full history.
- Bound every `log` read by an indexed leading column (`project_id`, `api_key_id`, …) and by `created_at` on both ends. A keyset cursor written as `created_at > c OR (created_at = c AND id > i)` gives no index lower bound; add `created_at >= c`. `EXPLAIN (ANALYZE, BUFFERS)` against data skewed toward one large org, where plans that are cheap for small orgs flip to scans from the start of the index.
- `created_at` has microsecond precision and a JS `Date` keeps milliseconds, so a cursor round-tripped through Drizzle re-matches its own row. Keep the cursor as text or compare `date_trunc('milliseconds', created_at)`.
- Select `log` payload columns only when the feature needs them, and send them outside the platform only on an explicit opt-in.
- The gateway request path reads no `log` rows at all; hot-path signals come from Redis counters maintained on the write path or small cached rows.
- `used_model` stores `provider/model[:region]`. Compare with catalogue ids after `split_part(split_part(used_model, '/', 2), ':', 1)` (as in `stats-calculator.ts`), and use the same shape in seeds and fixtures.
- Cost columns are `real`, and `SUM(real)` accumulates in float4. Sum as `SUM(CAST(col AS DOUBLE PRECISION))`; for exact reads `SUM(CAST(CAST(col AS DOUBLE PRECISION) AS NUMERIC))`. `real::numeric` rounds to 6 digits.
- Serialise per-entity read-modify-write (credits, top-ups, seats, referrals, points) with `SELECT pg_advisory_xact_lock(...)` as the first statement in the transaction, as in `apps/api/src/stripe.ts`, `apps/api/src/utils/lounge-points.ts`, `apps/api/src/utils/personal-org.ts`, `apps/api/src/lib/enterprise-seats.ts` and `apps/api/src/lib/referral-eligibility.ts`. Key it with `hashtext('<namespace>:<id>')`, or a fixed constant for a global lock. Request code uses only the xact variant, which releases at commit; session locks are for the migration runner (`packages/db/src/migrate.ts`) and the test harness. For plain settings updates, validate state at each write boundary instead.

## Cached client

The cached client stores positional driver rows. Cache keys are namespaced by
`SCHEMA_CACHE_VERSION` (derived from `schema.ts`) and `runMigrations` clears
them, so a column change needs no manual bump.
