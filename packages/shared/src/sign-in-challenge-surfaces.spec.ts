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

/** The source of `withSignInChallenge(...)` calls: from the name to the closing paren. */
function challengeWrappers(source: string): { start: number; end: number }[] {
	const wrappers: { start: number; end: number }[] = [];
	for (const match of Array.from(source.matchAll(/withSignInChallenge\(/g))) {
		let depth = 0;
		for (let i = match.index + match[0].length - 1; i < source.length; i++) {
			if (source[i] === "(") {
				depth++;
			} else if (source[i] === ")" && --depth === 0) {
				wrappers.push({ start: match.index, end: i });
				break;
			}
		}
	}
	return wrappers;
}

/** The argument list of the call whose `(` is at `open`. */
function callArguments(source: string, open: number): string {
	let depth = 0;
	for (let i = open; i < source.length; i++) {
		if (source[i] === "(") {
			depth++;
		} else if (source[i] === ")" && --depth === 0) {
			return source.slice(open + 1, i);
		}
	}
	return "";
}

/** Whether call arguments pass the callback's `headers` binding on as `headers`. */
function forwardsHeaders(args: string): boolean {
	return (
		/[{,]\s*headers\s*[,}]/.test(args) || /\bheaders\s*:\s*headers\b/.test(args)
	);
}

describe("sign-in challenge on every login surface", () => {
	test("the list of password sign-in surfaces is complete", () => {
		expect(clientSurfaces()).toEqual(LOGIN_SURFACES);
	});

	test.each(LOGIN_SURFACES)("%s solves the challenge", (file) => {
		const source = readFileSync(join(ROOT, file), "utf8");
		const wrappers = challengeWrappers(source);
		const calls = Array.from(source.matchAll(SIGN_IN_CALL));
		expect(calls.length).toBeGreaterThan(0);
		for (const call of calls) {
			// Inside a wrapper whose callback takes the challenge headers...
			const wrapper = wrappers.find(
				({ start, end }) => start < call.index && call.index < end,
			);
			expect(wrapper, `unwrapped signIn.email at ${call.index}`).toBeDefined();
			const wrapped = source.slice(wrapper!.start, wrapper!.end);
			expect(wrapped).toMatch(
				/^withSignInChallenge\(\s*(async\s*)?\(headers\)\s*=>/,
			);
			// ...and forwards them, or is the branch taken when there are none.
			const args = callArguments(source, call.index + call[0].length - 1);
			const before = source.slice(wrapper!.start, call.index);
			expect(
				forwardsHeaders(args) || /headers\s*\?[^:]*:\s*[\w.]*$/.test(before),
				`signIn.email at ${call.index} drops the challenge headers`,
			).toBe(true);
		}
		// Every wrapper has a call that forwards the headers when they are set.
		for (const wrapper of wrappers) {
			const wrapped = calls.filter(
				(call) => wrapper.start < call.index && call.index < wrapper.end,
			);
			expect(
				wrapped.some((call) =>
					forwardsHeaders(
						callArguments(source, call.index + call[0].length - 1),
					),
				),
			).toBe(true);
		}
	});
});
