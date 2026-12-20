import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "vitest";

// Every password sign-in of ours must solve the API's sign-in challenge, or it
// fails while the brake is engaged; an admin could not reach the off switch.
const LOGIN_SURFACES = [
	"apps/airside/src/app/login/page.tsx",
	"apps/code/src/app/login/page.tsx",
	"apps/mobile/src/auth/session.ts",
	"apps/playground/src/app/login/page.tsx",
	"apps/ui/src/app/login/page.tsx",
	"ee/admin/src/app/login/page.tsx",
];

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SIGN_IN_CALL = /\bsignIn\s*\.\s*email\s*\(/g;

function sourceFiles(dir: string): string[] {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries.flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			return entry.name === "node_modules" || entry.name.startsWith(".")
				? []
				: sourceFiles(path);
		}
		return /\.(ts|tsx)$/.test(entry.name) && !/\.(spec|test|e2e)\./.test(path)
			? [path]
			: [];
	});
}

function clientSurfaces(): string[] {
	return ["apps", "ee"]
		.flatMap((top) =>
			readdirSync(join(ROOT, top), { withFileTypes: true })
				.filter((entry) => entry.isDirectory() && entry.name !== "api")
				.flatMap((entry) => sourceFiles(join(ROOT, top, entry.name, "src"))),
		)
		.filter((file) => readFileSync(file, "utf8").search(SIGN_IN_CALL) >= 0)
		.map((file) => relative(ROOT, file))
		.sort();
}

describe("sign-in challenge on every login surface", () => {
	test("the list of password sign-in surfaces is complete", () => {
		expect(clientSurfaces()).toEqual(LOGIN_SURFACES);
	});

	test.each(LOGIN_SURFACES)("%s solves the challenge", (file) => {
		const source = readFileSync(join(ROOT, file), "utf8");
		const calls = Array.from(source.matchAll(SIGN_IN_CALL));
		expect(calls.length).toBeGreaterThan(0);
		for (const call of calls) {
			const before = source.slice(Math.max(0, call.index - 200), call.index);
			expect(before).toContain("withSignInChallenge(");
		}
	});
});
