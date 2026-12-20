import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * The internal block category and comment (`organization_block`,
 * `organization_note`) are staff only. Only admin code may read them: no
 * customer-facing route, customer audit log, invoice, email, gateway or
 * dashboard. A new reader outside this list fails here; add it only if it is
 * staff-only too.
 */
const ALLOWED = [
	/^packages\/db\/src\/(schema|organization-block|child-safety-review)\.ts$/,
	/^packages\/db\/migrations\//,
	/^packages\/scripts\/src\/backfill-block-notes(-lib)?\.ts$/,
	/^apps\/api\/src\/lib\/organization-blocks\.ts$/,
	/^apps\/api\/src\/routes\/admin(-org-blocks)?\.ts$/,
	/^ee\/admin\//,
	// Generated OpenAPI types (gitignored), which list admin routes too.
	/\/v1\.d\.ts$/,
	/\.spec\.ts$/,
];

const INTERNAL =
	/\b(tables|query)\.organization(Block|Note)\b|\b(organization_block|organization_note|internalComment|internal_comment)\b/;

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
		} else if (/\.(ts|tsx|mts|js|mjs|sql)$/.test(entry.name)) {
			yield path;
		}
	}
}

describe("internal block notes stay staff only", () => {
	it("are read only by admin code", () => {
		const offenders: string[] = [];
		for (const root of ROOTS) {
			for (const file of sourceFiles(join(repoRoot, root))) {
				const path = relative(repoRoot, file).split("\\").join("/");
				if (ALLOWED.some((pattern) => pattern.test(path))) {
					continue;
				}
				if (INTERNAL.test(readFileSync(file, "utf8"))) {
					offenders.push(path);
				}
			}
		}
		expect(offenders).toEqual([]);
	});

	it("recognises a reader", () => {
		const reader = readFileSync(
			join(repoRoot, "apps/api/src/routes/admin-org-blocks.ts"),
			"utf8",
		);
		expect(INTERNAL.test(reader)).toBe(true);
	});
});
