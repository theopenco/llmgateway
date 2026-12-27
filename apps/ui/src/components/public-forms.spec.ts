import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const files = [
	"./enterprise/contact.tsx",
	"./report-abuse/report-abuse-form.tsx",
];

// A form that is submitted before hydration uses its own method.
describe("public forms", () => {
	it.each(files)("submits with POST: %s", (file) => {
		const source = readFileSync(
			fileURLToPath(new URL(file, import.meta.url)),
			"utf8",
		);
		const forms = source.match(/<form\b\s*[^\s>]*/g);
		expect(forms).toEqual([expect.stringMatching(/^<form\s+method="post"$/)]);
	});
});
