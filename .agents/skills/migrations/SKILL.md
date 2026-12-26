---
name: migrations
description: Generate, review, edit, apply, or resolve conflicts for Drizzle database migrations in this repo. Use when changing packages/db/src/schema.ts, running pnpm migrations or pnpm migrate, touching packages/db/migrations, reviewing migration diffs, or handling migration merge conflicts.
---

# Migrations

Use this workflow for database schema changes and migration conflicts.

## What belongs in a migration

Every install, self-hosted included, runs every migration, so only generic
changes belong in one: schema, and data changes that apply to every install the
same way, picking rows by a condition. A backfill still goes through
application code or a script (see Locking). Never write one for:

- A specific model or provider, picked by its id, model id or name: listings, claims, delisting, retirement dates, prices, provider ids in saved settings.
- A one-off fix for one production database.

Do those instead:

- Catalogue models and mappings: edit `packages/models` (`add-model` skill); the worker syncs them to the database.
- Airside listings and claims: a maintainer uses admin (delist under **Providers → the provider → Airside listings**).
- Anything admin cannot do: hand the maintainer the exact statement to run by hand, outside this repository.

If a merged migration breaks this rule, clear only the offending statement:
replace it with `SELECT 1;` under a one-line `-- No-op:` comment saying what was
removed and why. Keep the folder, file, snapshot and every generic statement
unchanged.

## Default: use generated SQL

Assume Drizzle applies migrations cleanly and tracks which have run.
Generate, review, and commit the migration without adapting its SQL by default.

Do not add `IF NOT EXISTS`, `IF EXISTS`, existence probes, or duplicate-object
handlers for hypothetical reruns, partial application, or schema drift. The one
exception is index changes: every `CREATE INDEX` uses `IF NOT EXISTS` and every
`DROP INDEX` uses `IF EXISTS` (see Locking).
Regenerating an unmerged migration after syncing with `main` does not justify
compatibility with its earlier branch version. A speculative review warning is
not evidence that a migration ran outside the normal workflow.

## How Drizzle tracks migrations

- Each migration is a folder `packages/db/migrations/<YYYYMMDDHHMMSS>_<name>/` holding `migration.sql` and `snapshot.json`.
- The migrator records each applied folder name in `drizzle.__drizzle_migrations.name` and applies every local folder whose name is missing, regardless of timestamp. A branch migration older than migrations already on `main` still runs after merge.
- The folder name is the tracking key: never rename or delete a merged migration folder. A renamed folder runs again.
- Each `snapshot.json` (format 9) stores that migration's schema deltas, not the full schema, and lists its parents in `prevIds`. `drizzle-kit` replays that graph, and an open leaf merges into the next generated diff, so a snapshot with a wrong parent makes `pnpm migrations` emit destructive DROPs.
- After a `drizzle-kit` upgrade, `pnpm migrations:check` may report a snapshot "is not of the latest version": run `pnpm migrations:up` and commit the converted `snapshot.json` files. It leaves `migration.sql` and folder names untouched.

## Generate migrations

- Run all commands from the repository root.
- CI allows at most one new migration per PR (`scripts/check-new-migrations.sh`). For follow-up schema changes, delete and regenerate the PR’s unmerged migration instead of adding another; never delete a merged migration.
- Make schema changes in `packages/db/src/schema.ts`. Tables use `snakeCase.table`, which maps camelCase fields to snake_case columns.
- Generate the migration with `pnpm migrations --name <name>`. It also runs the commutativity check below.
- Name it after the change in snake_case, at most four words: `<table>_<column>` for an added column, `<table>` for a new table, `<index_name>` for an index, and a `drop_` or `rename_` prefix for destructive changes (`project_description`, `api_key_status_idx`, `drop_transaction_note`). Never keep Drizzle's random default name.
- If one migration mixes changes, name the destructive one; if that is unclear, split the schema change into separate migrations.
- Review the new `packages/db/migrations/<timestamp>_<name>/` folder; confirm the SQL matches the name.

## How migrations run

`runMigrations` (`packages/db/src/migrate.ts`) applies each pending migration in
its own transaction on one connection with `lock_timeout` (5s), a
`statement_timeout`, and an advisory lock that serializes runners. A lock
timeout or deadlock rolls that migration back and retries with backoff, then
fails naming the blocking sessions. `pnpm migrate` applies; `pnpm migrate
--check` is a read-only preflight. Production runs the same entry point
(`node dist/migrate.js`) as a job before rollout, with
`MIGRATIONS_REQUIRE_PREBUILT_INDEXES=true`.

## Locking

Every `ALTER TABLE` takes ACCESS EXCLUSIVE until the migration commits, and
queued app queries wait behind the request. `pnpm migrations:lint` (CI) checks
migrations created since the lint was added:

- Every `CREATE INDEX` uses `IF NOT EXISTS` and every `DROP INDEX` uses `IF EXISTS`, on new tables too; never `CONCURRENTLY` in `migration.sql` (it runs in a transaction). An index prebuilt `CONCURRENTLY` then makes the statement a no-op, and an install that skipped that step (self-hosted, dev, CI) still builds it inline.
- With `MIGRATIONS_REQUIRE_PREBUILT_INDEXES=true` (production) the deploy refuses until each index change on an existing table was built or dropped `CONCURRENTLY`, and prints the commands. List them under "Manual steps" in the PR and run them before merging (see Editing generated migrations). `-- migrate:allow-blocking-index` above a statement opts out for a small table.
- Schema only: no backfills or one-time data fixes in `migration.sql`. A data `UPDATE` runs under the `ALTER`'s ACCESS EXCLUSIVE until commit, its scan cost depends on each deployment's data, and every install (self-hosted included) runs it. Backfill from application code or a batched script.
- Flagged unless acknowledged: altering more than one existing table in one migration, `ALTER COLUMN ... TYPE`, `SET NOT NULL`, a `FOREIGN KEY` without `NOT VALID`, and `ADD COLUMN` with a volatile default. Prefer expand/contract (add, backfill in batches, then constrain in a later PR). Otherwise acknowledge with `-- migrate:reviewed <why this is safe or the manual step>` above the statement (anywhere in the file for the multi-table rule).

## Backward compatibility

Migrations run before rollout and are never reverted, so the previous release
runs on the new schema during every rollout and after any rollback. Full-row
Drizzle queries (`select()`, relational queries without `columns`,
`returning()`) name every `schema.ts` column, as does code that references one
directly, so a column the previous release still declares must still exist.
Additive changes (new tables, nullable columns, columns with a DEFAULT) are
safe.

Remove a column or table in two deployed PRs:

1. Remove every use and the field from `schema.ts`, without a migration.
2. After step 1 is deployed, run `pnpm migrations --name drop_<table>_<column>`
   and put `-- migrate:contract #<step 1 PR>` above the DROP. Until it merges,
   every `pnpm migrations` run emits that DROP.

Rename by adding the new column, writing both, backfilling, switching reads,
then dropping the old one. Change a unique constraint or index by adding the new
one first and dropping the old one once no deployed `onConflict` targets it.
`pnpm migrations:lint` flags DROP TABLE/COLUMN/INDEX, RENAME, DROP CONSTRAINT
(except `*_fk`), DROP DEFAULT, and ADD COLUMN NOT NULL without DEFAULT unless
the statement carries `-- migrate:contract <reason>`. A `-- migrate:reviewed`
reason on SET NOT NULL or a type change must also cover what the previous
release writes.

## Editing generated migrations

- Do not write a migration by hand from scratch. Generate it first with `pnpm migrations --name <name>`.
- The operational exception is avoiding locks on huge tables, especially when creating indexes. Treat all history tables as large when reviewing locking behavior.
- If that requires adaptation (including `IF [NOT] EXISTS` on index changes and lint markers), edit only the generated `migration.sql`.
- Never manually edit any `snapshot.json`.
- If the TypeScript schema is wrong, fix `packages/db/src/schema.ts` and regenerate instead of patching snapshots.
- Use snake_case column names in SQL.

For an index change on an existing table, run the `CONCURRENTLY` form against
production with psql in autocommit before the deploy (`CREATE [UNIQUE] INDEX
CONCURRENTLY IF NOT EXISTS ...`, `DROP INDEX CONCURRENTLY IF EXISTS ...`), then
confirm `pg_index.indisvalid`; drop an INVALID index `CONCURRENTLY` and retry.
The migration's `IF [NOT] EXISTS` statement is then a no-op. Keep the generated
snapshots exactly as Drizzle wrote them.

## Syncing with main

Migration folders from different branches do not conflict in git. After merging `main`, run:

```bash
pnpm migrations:check
```

It reports non-commutative migrations: branch migrations that touch the same objects as migrations merged to `main` since the branch point. If it passes, keep the branch migration as-is. If it fails, regenerate the branch migration on top of `main`:

1. Note any locking adaptation in your branch's `migration.sql`; regeneration emits vanilla SQL and drops it.
2. After `git fetch origin main`, confirm the folder is new on your branch (`git diff --name-only --diff-filter=A origin/main...HEAD -- packages/db/migrations` lists its files), delete only that folder, then run `pnpm migrations --name <same name>`.
3. Re-apply only still-required locking adaptations. Do not carry speculative fallbacks forward.

Never resolve conflicts in migration SQL or snapshot JSON by hand, and never run the `drizzle-kit generate --fix-conflicts` that `check` suggests: it deletes the conflicting migrations on both sides, including the one already merged to `main`.

## Validation

- Inspect `git diff packages/db/src/schema.ts packages/db/migrations/`.
- Confirm snapshot changes came from `pnpm migrations`, not manual edits.
- Run `pnpm migrations:lint` and `pnpm format` after changes.
- Run `pnpm build` after schema or migration changes.
