#!/usr/bin/env node
/**
 * Finds LLM Gateway API keys and master keys in the repository. General secret
 * scanners do not know their format.
 *
 *   node scripts/check-gateway-keys.mjs         every tracked file
 *   node scripts/check-gateway-keys.mjs --push  the commits about to be pushed;
 *                                               reads git's pre-push lines
 *
 * The format is `shortid(40)` (packages/db/src/schema.ts) behind the production
 * prefixes in packages/shared/src/api-key-hash.ts. Change it here when the length
 * changes there. A key is never printed.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const KEY = /(llmgtwy_|llmgmk_)([0-9A-Za-z]{40})(?![0-9A-Za-z])/g;

/** A placeholder such as 40 times "x". A random key has far more characters. */
const MIN_DISTINCT_CHARACTERS = 10;

function findKeyPrefixes(line) {
	return [...line.matchAll(KEY)]
		.filter(([, , secret]) => new Set(secret).size >= MIN_DISTINCT_CHARACTERS)
		.map(([, prefix]) => prefix);
}

/** Calls `onLine` for each line git prints; rejects when git fails. */
async function runGit(args, onLine, allowedCodes = [0]) {
	const child = spawn("git", args, { stdio: ["ignore", "pipe", "inherit"] });
	const closed = new Promise((resolve, reject) => {
		child.on("error", reject);
		child.on("close", resolve);
	});
	for await (const line of createInterface({ input: child.stdout })) {
		onLine(line);
	}
	const code = await closed;
	if (!allowedCodes.includes(code)) {
		throw new Error(`git ${args[0]} ended with code ${code}`);
	}
}

async function checkTrackedFiles() {
	const found = [];
	await runGit(
		["grep", "-I", "-n", "-E", "(llmgtwy|llmgmk)_[0-9A-Za-z]{40}"],
		(line) => {
			const [file, lineNumber] = line.split(":", 2);
			for (const prefix of findKeyPrefixes(line)) {
				found.push(`${file}:${lineNumber} (${prefix}…)`);
			}
		},
		// 1 means no match.
		[0, 1],
	);
	return found;
}

async function checkPushedCommits() {
	const heads = [];
	for await (const line of createInterface({ input: process.stdin })) {
		const head = line.split(" ")[1];
		// All zeros: the push deletes the branch.
		if (head && !/^0+$/.test(head)) {
			heads.push(head);
		}
	}
	if (heads.length === 0) {
		return [];
	}

	const found = [];
	let commit = "";
	let file = "";
	await runGit(
		[
			"log",
			"--patch",
			"--cc",
			"--unified=0",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
			"--format=commit %h",
			...heads,
			"--not",
			"--remotes",
		],
		(line) => {
			if (line.startsWith("commit ")) {
				commit = line.slice("commit ".length);
			} else if (line.startsWith("+++ ")) {
				file = line.slice("+++ ".length).replace(/^b\//, "");
			} else if (/^ ?\+/.test(line)) {
				for (const prefix of findKeyPrefixes(line)) {
					found.push(`${file} in commit ${commit} (${prefix}…)`);
				}
			}
		},
	);
	return found;
}

const found = process.argv.includes("--push")
	? await checkPushedCommits()
	: await checkTrackedFiles();

if (found.length > 0) {
	console.error("Found what looks like a real LLM Gateway key:");
	for (const place of new Set(found)) {
		console.error(` - ${place}`);
	}
	console.error(
		"Remove it, also from the commits that are not pushed yet, and roll the key if it was ever shared.",
	);
	process.exit(1);
}
