import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import * as ts from "typescript-legacy";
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

/** `withSignInChallenge((headers) => …)`: the call whose callback receives the challenge headers. */
function isChallengeWrapper(node: ts.Node): node is ts.CallExpression {
	if (
		!ts.isCallExpression(node) ||
		!ts.isIdentifier(node.expression) ||
		node.expression.text !== "withSignInChallenge"
	) {
		return false;
	}
	const callback = node.arguments[0];
	const param =
		callback && ts.isArrowFunction(callback)
			? callback.parameters[0]
			: undefined;
	return (
		!!param && ts.isIdentifier(param.name) && param.name.text === "headers"
	);
}

function isSignInCall(node: ts.Node): node is ts.CallExpression {
	return (
		ts.isCallExpression(node) &&
		ts.isPropertyAccessExpression(node.expression) &&
		node.expression.name.text === "email" &&
		/(^|\.)signIn$/.test(node.expression.expression.getText())
	);
}

/** Whether an argument passes the callback's `headers` binding on as `headers`. */
function forwardsHeaders(call: ts.CallExpression): boolean {
	return call.arguments.some(
		(argument) =>
			ts.isObjectLiteralExpression(argument) &&
			argument.properties.some(
				(property) =>
					(ts.isShorthandPropertyAssignment(property) &&
						property.name.text === "headers") ||
					(ts.isPropertyAssignment(property) &&
						property.name.getText() === "headers" &&
						ts.isIdentifier(property.initializer) &&
						property.initializer.text === "headers"),
			),
	);
}

/** The `b` of `headers ? a : b`: the branch taken when there are no headers. */
function isNoHeadersBranch(call: ts.CallExpression): boolean {
	const parent = call.parent;
	return (
		ts.isConditionalExpression(parent) &&
		parent.whenFalse === call &&
		ts.isIdentifier(parent.condition) &&
		parent.condition.text === "headers"
	);
}

function signInProblems(file: string): string[] {
	const source = ts.createSourceFile(
		file,
		readFileSync(join(ROOT, file), "utf8"),
		ts.ScriptTarget.Latest,
		true,
		file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
	);
	const problems: string[] = [];
	const forwardingWrappers = new Set<ts.Node>();
	const wrappers: ts.Node[] = [];
	let calls = 0;
	const visit = (node: ts.Node) => {
		if (isChallengeWrapper(node)) {
			wrappers.push(node);
		}
		if (isSignInCall(node)) {
			calls++;
			const line =
				source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
			let wrapper: ts.Node | undefined = node.parent;
			while (wrapper && !isChallengeWrapper(wrapper)) {
				wrapper = wrapper.parent;
			}
			if (!wrapper) {
				problems.push(
					`line ${line}: signIn.email outside withSignInChallenge((headers) => …)`,
				);
			} else if (forwardsHeaders(node)) {
				forwardingWrappers.add(wrapper);
			} else if (!isNoHeadersBranch(node)) {
				problems.push(`line ${line}: signIn.email drops the challenge headers`);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	if (calls === 0) {
		problems.push("no signIn.email call");
	}
	for (const wrapper of wrappers) {
		if (!forwardingWrappers.has(wrapper)) {
			const line =
				source.getLineAndCharacterOfPosition(wrapper.getStart()).line + 1;
			problems.push(
				`line ${line}: no call in the wrapper forwards the headers`,
			);
		}
	}
	return problems;
}

describe("sign-in challenge on every login surface", () => {
	test("the list of password sign-in surfaces is complete", () => {
		expect(clientSurfaces()).toEqual(LOGIN_SURFACES);
	});

	test.each(LOGIN_SURFACES)("%s solves the challenge", (file) => {
		expect(signInProblems(file)).toEqual([]);
	});
});
