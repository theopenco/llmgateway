import { execSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";

const LIB = "apps/api/src/lib/organization-blocks.ts";
const DB = "packages/db/src/organization-block.ts";
const CASES = "packages/db/src/child-safety-review.ts";
const ADMIN = "apps/api/src/routes/admin.ts";
const WORKER = "apps/worker/src/services/sign-in-record-retention.ts";

const MUTANTS = [
	["control", null],
	["control-2", null],
	["control-3", null],
	["control-4", null],
	[
		"hold-check",
		DB,
		"\treturn holders;\n}\n\n/**\n * Organizations blocked along",
		"\treturn new Map();\n}\n\n/**\n * Organizations blocked along",
	],
	[
		"hold-by-membership",
		DB,
		"for (const { userId, ...entry } of byMembership) {",
		"for (const { userId, ...entry } of byMembership.slice(0, 0)) {",
	],
	[
		"hold-old-block",
		DB,
		"for (const { userId, ...entry } of beforeRecords) {",
		"for (const { userId, ...entry } of beforeRecords.slice(0, 0)) {",
	],
	[
		"hold-disable-on-top",
		DB,
		"\t\t\t\teq(organizationBlock.organizationId, organization.id),\n\t\t\t\topenDeactivatingBlock,",
		"\t\t\t\teq(organizationBlock.organizationId, organization.id),\n\t\t\t\tisNull(organizationBlock.unblockedAt),",
	],
	[
		"hold-refusal",
		LIB,
		"if (held.length > 0 && !options.keepHeldMembers) {",
		"if (held.length < 0 && !options.keepHeldMembers) {",
	],
	[
		"hand-over",
		LIB,
		"for (const member of held) {\n\t\t\tawait leaveToHolder",
		"for (const member of held.slice(0, 0)) {\n\t\t\tawait leaveToHolder",
	],
	[
		"reason-check",
		LIB,
		"\t\t\t\tblock.deactivatedUserIds.includes(member.id) &&\n\t\t\t\tblock.customerReason === member.blockReason,",
		"\t\t\t\tblock.deactivatedUserIds.includes(member.id),",
	],
	[
		"pick-required",
		LIB,
		"plan.unaccounted.filter((member) => wanted.has(member.id))",
		"plan.unaccounted.filter((member) => wanted.has(member.id) || true)",
	],
	[
		"keep-earlier-reason",
		ADMIN,
		"\t\t\t\t\t\t\ttables.user.id,\n\t\t\t\t\t\t\tactiveMembers.map((member) => member.id),",
		"\t\t\t\t\t\t\ttables.user.id,\n\t\t\t\t\t\t\tmemberUserIds,",
	],
	[
		"old-block-older-than-records",
		DB,
		"\t\t\t\t\tand ${organizationBlock.createdAt} <= ${auditLog.createdAt}",
		"\t\t\t\t\tand false",
	],
	[
		"row-lock",
		LIB,
		'.orderBy(tables.organization.id)\n\t\t\t.for("update");\n\t\tconst previousStatus',
		".orderBy(tables.organization.id);\n\t\tconst previousStatus",
	],
	[
		"resume-suspension",
		LIB,
		"if (await isHeldByCase(tx, row.id)) {",
		'if (row.id === "" && (await isHeldByCase(tx, row.id))) {',
	],
	[
		"stamp-case",
		CASES,
		"\t\t.set({ suspendedAt: new Date() })\n\t\t.where(",
		"\t\t.set({ suspendedAt: null })\n\t\t.where(",
	],
	[
		"refuse-held-organization",
		LIB,
		"} else if (await isHeldByCase(tx, organizationId)) {",
		'} else if (organizationId === "" && (await isHeldByCase(tx, organizationId))) {',
	],
	[
		"advisory-lock",
		DB,
		"sql`SELECT pg_advisory_xact_lock(hashtext('organization_block'))`",
		"sql`SELECT 1`",
	],
	[
		"cascade-parent-check",
		ADMIN,
		"if (!parentBlock) {",
		'if (!parentBlock && parent.blockId === "") {',
	],
	[
		"own-block-stays",
		LIB,
		"(id) => !stillBlocked.some((block) => block.organizationId === id),",
		"(id) => !stillBlocked.some((block) => block.organizationId === id) || true,",
	],
	[
		"old-cascade",
		DB,
		"\treturn rows.map((row) => row.id);\n}\n\n/** Adds a staff-only",
		"\treturn rows.slice(0, 0).map((row) => row.id);\n}\n\n/** Adds a staff-only",
	],
	[
		"log-every-lifted-organization",
		LIB,
		"for (const id of result.closedOrganizationIds) {",
		"for (const id of [organizationId]) {",
	],
	[
		"delist-on-reason-change",
		LIB,
		"where ${inArray(sql`listed.id`, userIds)}",
		"where true",
		[
			"\t\t\t\t\t\t: [],\n\t\t\t\t})\n",
			"\t\t\t\t\t\t: sql`${b.deactivatedUserIds}`,\n\t\t\t\t})\n",
		],
	],
	[
		"retention-from-first-block",
		WORKER,
		"and coalesce(earlier.unblocked_at, 'infinity') > ${b.createdAt}",
		"and false",
	],
	[
		"hold-by-list",
		DB,
		"for (const { listedUserIds, ...entry } of byList) {",
		"for (const { listedUserIds, ...entry } of byList.slice(0, 0)) {",
	],
	[
		"restore-listed-who-left",
		LIB,
		"listedUserIds.length ? inArray(u.id, listedUserIds) : undefined,",
		"listedUserIds.length < 0 ? inArray(u.id, listedUserIds) : undefined,",
	],
];

const [shard, total] = (process.argv[2] ?? "1/1").split("/").map(Number);
const only = process.argv[3]?.split(",");
const out = "mutant-results";
mkdirSync(out, { recursive: true });
const run = (cmd, env = {}) =>
	spawnSync("bash", ["-c", cmd], {
		encoding: "utf8",
		env: { ...process.env, ...env },
		maxBuffer: 1 << 28,
	});
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

const results = [];
for (const [index, [name, file, find, replace, second]] of MUTANTS.entries()) {
	if (only ? !only.includes(name) : index % total !== shard - 1) {
		continue;
	}
	if (file) {
		const text = readFileSync(file, "utf8");
		const count = text.split(find).length - 1;
		if (count !== 1) {
			throw new Error(`${name}: anchor found ${count} times`);
		}
		let mutated = text.replace(find, () => replace);
		if (second) {
			if (mutated.split(second[0]).length !== 2) {
				throw new Error(`${name}: second anchor`);
			}
			mutated = mutated.replace(second[0], () => second[1]);
		}
		writeFileSync(file, mutated);
	}
	const diff = execSync("git diff -U0 -- apps packages").toString();
	const result = { name, file, diff };
	const build = run(
		"pnpm exec turbo run build --filter=@llmgateway/db --force && pnpm --filter api exec tsc --noEmit",
	);
	result.compiles = build.status === 0;
	if (!result.compiles) {
		result.buildOutput = strip(build.stdout + build.stderr).slice(-3000);
	}
	for (const f of readdirSync(".").filter((f) =>
		f.startsWith("model-report-"),
	)) {
		rmSync(f);
	}
	const model = run(
		"pnpm exec vitest run apps/api/src/routes/admin-org-block-model.spec.ts --reporter=json --outputFile=model.json",
		{ BLOCK_MODEL_REPORT: "model-report.json" },
	);
	writeFileSync(`${out}/${name}.model.log`, strip(model.stdout + model.stderr));
	const reports = readdirSync(".")
		.filter(
			(f) => f.startsWith("model-report-") && f !== "model-report-steps.json",
		)
		.map((f) => JSON.parse(readFileSync(f, "utf8")));
	const found = reports.flatMap((r) =>
		r.found.map((v) => ({ seed: r.seed, ...v })),
	);
	if (existsSync("model-report-steps.json")) {
		result.steps = JSON.parse(readFileSync("model-report-steps.json", "utf8"));
	}
	const invariants = {};
	for (const v of found) {
		invariants[v.violation.invariant] =
			(invariants[v.violation.invariant] ?? 0) + 1;
	}
	result.model = {
		status: model.status,
		seedsReported: reports.length,
		seedsFailing: reports.filter((r) => r.found.length > 0).length,
		sequences: reports.reduce((n, r) => n + r.sequences, 0),
		failingSequences: found.length,
		invariants,
		example: found[0],
	};
	const failed = (path) =>
		existsSync(path)
			? JSON.parse(readFileSync(path, "utf8")).testResults.flatMap((f) =>
					f.assertionResults
						.filter((t) => t.status === "failed")
						.map((t) => `${f.name.split("/").pop()}: ${t.title}`),
				)
			: ["no result file"];
	result.model.failedTests = failed("model.json");
	const others = run(
		"pnpm exec vitest run apps/api/src/routes/admin-org-unblock.spec.ts apps/api/src/routes/admin-org-block-race.spec.ts apps/api/src/routes/admin-org-block-notes.spec.ts apps/api/src/routes/admin-org-delete-credits.spec.ts apps/worker/src/services/sign-in-record-retention.spec.ts --reporter=json --outputFile=others.json",
	);
	writeFileSync(
		`${out}/${name}.others.log`,
		strip(others.stdout + others.stderr),
	);
	result.others = { status: others.status, failed: failed("others.json") };
	if (/^control|^row-lock$|^advisory-lock$|^cascade-parent-check$/.test(name)) {
		result.ordered = [];
		for (let i = 0; i < 5; i++) {
			const o = run(
				'pnpm exec vitest run apps/api/src/routes/admin-org-block-race.spec.ts -t "waits for|ends the cascade" --reporter=json --outputFile=ordered.json',
			);
			result.ordered.push([o.status, failed("ordered.json").length]);
			rmSync("ordered.json", { force: true });
		}
	}
	rmSync("model.json", { force: true });
	rmSync("others.json", { force: true });
	results.push(result);
	writeFileSync(
		`${out}/results-${shard}.json`,
		JSON.stringify(results, null, 2),
	);
	console.log(
		`RESULT ${JSON.stringify({ name, compiles: result.compiles, model: { ...result.model, example: undefined }, others: result.others })}`,
	);
	if (result.model.example) {
		console.log(
			`EXAMPLE ${name} seed ${result.model.example.seed} sequence ${result.model.example.sequence}: ${result.model.example.violation.invariant} (${result.model.example.violation.detail}) after ${result.model.example.log.join(" | ")}`,
		);
	}
	if (file) {
		execSync(`git checkout -- ${file}`);
	}
}
