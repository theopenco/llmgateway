import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

it("starts PostHog with clean addresses", () => {
	const source = readFileSync(
		fileURLToPath(new URL("./providers.tsx", import.meta.url)),
		"utf8",
	);
	expect(source.match(/posthog\.init\([^)]*?\(/g)).toEqual([
		expect.stringMatching(/withCleanAddresses\($/),
	]);
});
