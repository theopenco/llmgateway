import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const apps = [
	"apps/ui",
	"apps/code",
	"apps/playground",
	"apps/airside",
	"ee/admin",
];
const pages = ["login", "signup", "forgot-password", "reset-password", "sso"];
const files = apps
	.flatMap((app) => pages.map((page) => `${app}/src/app/${page}/page.tsx`))
	.filter((file) => existsSync(fromRoot(file)));

function fromRoot(file: string) {
	return fileURLToPath(new URL(`../../../../${file}`, import.meta.url));
}

// A form that is submitted before hydration uses its own method.
describe("account forms", () => {
	it("finds the pages", () => {
		expect(files.length).toBeGreaterThanOrEqual(14);
	});

	it.each(files)("submits with POST: %s", (file) => {
		const forms = readFileSync(fromRoot(file), "utf8").match(
			/<form\b\s*[^\s>]*/g,
		);
		expect(forms).toEqual([expect.stringMatching(/^<form\s+method="post"$/)]);
	});
});
