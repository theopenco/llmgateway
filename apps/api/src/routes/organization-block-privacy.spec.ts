import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * Block records, staff notes and retained sign-in records
 * (`organization_block`, `organization_note`, `sign_in_record`) are staff
 * only. Any mention of them, or of the internal comment fields, outside the
 * files below fails here, however it is spelled in code: a property, a
 * destructured or aliased import, a query or raw SQL. No customer-facing
 * route, customer audit log, invoice, email, gateway or dashboard may read
 * them. Add a file only if everything it does with them is staff only. The
 * behavioural guard is admin-org-block-flow.spec.ts.
 */
const ALLOWED: { path: RegExp; why: string }[] = [
	{
		path: /^packages\/db\/src\/(schema|organization-block|sign-in-record|child-safety-review)\.ts$/,
		why: "table definitions and their writers",
	},
	{ path: /^packages\/db\/migrations\//, why: "migrations" },
	{
		path: /^packages\/scripts\/src\/backfill-block-notes(-lib)?\.ts$/,
		why: "one-off staff backfill",
	},
	{
		path: /^apps\/api\/src\/lib\/organization-blocks\.ts$/,
		why: "admin block, unblock and reason change",
	},
	{
		path: /^apps\/api\/src\/lib\/sign-in-record\.ts$/,
		why: "writes the record at sign-in; the flag only marks a review item",
	},
	{
		path: /^apps\/api\/src\/routes\/admin(-org-blocks|-org-details|-crm)?\.ts$/,
		why: "admin routes",
	},
	{
		path: /^apps\/worker\/src\/services\/sign-in-record-retention\.ts$/,
		why: "backfill and retention purge",
	},
	{ path: /^ee\/admin\//, why: "admin dashboard" },
	{
		path: /\/v1\.d\.ts$/,
		why: "generated OpenAPI types (gitignored), which list admin routes",
	},
	{ path: /\.spec\.ts$/, why: "tests" },
];

const INTERNAL =
	/\b(organizationBlock|organizationNote|signInRecord|organization_block|organization_note|sign_in_record|internalComment|internal_comment|unblockComment|unblock_comment)\b/;

const ROOTS = ["apps", "ee", "packages"];
const SKIP = new Set(["node_modules", "dist", ".next", ".turbo", "coverage"]);
const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));

function* sourceFiles(dir: string): Generator<string> {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (SKIP.has(entry.name) || entry.name.startsWith(".")) {
			continue;
		}
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			yield* sourceFiles(path);
		} else if (/\.(ts|tsx|mts|cts|js|mjs|cjs|sql)$/.test(entry.name)) {
			yield path;
		}
	}
}

describe("internal block notes and sign-in records stay staff only", () => {
	it("are mentioned only by staff code", () => {
		const offenders: string[] = [];
		for (const root of ROOTS) {
			for (const file of sourceFiles(join(repoRoot, root))) {
				const path = relative(repoRoot, file).split("\\").join("/");
				if (ALLOWED.some((entry) => entry.path.test(path))) {
					continue;
				}
				if (INTERNAL.test(readFileSync(file, "utf8"))) {
					offenders.push(path);
				}
			}
		}
		expect(offenders).toEqual([]);
	});

	it.each([
		"const { organizationBlock: blocks } = tables;",
		'import { organizationNote as notes } from "@llmgateway/db";',
		'const t = tables["organizationBlock"];',
		"await db.query.signInRecord.findMany();",
		"select internal_comment from organization_block",
		"select ip_address from sign_in_record",
		"return { comment: block.internalComment };",
	])("catches %s", (source) => {
		expect(INTERNAL.test(source)).toBe(true);
	});

	it("does not catch the customer-visible reason", () => {
		expect(INTERNAL.test("org.blockReason ?? user.blockReason")).toBe(false);
	});
});
