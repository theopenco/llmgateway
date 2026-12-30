import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// The provider-facing safety identifier is organization.safetyIdentifier,
// generated once per organization. Keep the public legal text in sync.
const files = [
	join(__dirname, "privacy.md"),
	join(__dirname, "../../components/legal/legal-summary.tsx"),
];

describe("safety identifier wording in legal text", () => {
	it.each(files)("describes a per-organization identifier in %s", (file) => {
		const text = readFileSync(file, "utf8").replace(/\s+/g, " ");
		expect(text).toMatch(/per[- ]organization/);
		expect(text).not.toMatch(/per[- ]API[- ]key identifier/i);
		expect(text).not.toContain("once per API key");
	});
});
