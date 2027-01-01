import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { shortid } from "../packages/db/src/schema.js";
import {
	AIRSIDE_API_KEY_PREFIX_PROD,
	GATEWAY_API_KEY_PREFIX_PROD,
	MASTER_KEY_PREFIX_PROD,
} from "../packages/shared/src/api-key-hash.js";

const SCRIPT = fileURLToPath(
	new URL("./check-gateway-keys.mjs", import.meta.url),
);
const PRE_PUSH = fileURLToPath(new URL("../.husky/pre-push", import.meta.url));
const REPOSITORY = fileURLToPath(new URL("..", import.meta.url));
const NO_COMMIT = "0".repeat(40);

// Made as in apps/api (api-key-roll.ts, master-keys.ts). Never write one down.
const createApiKey = () => GATEWAY_API_KEY_PREFIX_PROD + shortid(40);
const createMasterKey = () => MASTER_KEY_PREFIX_PROD + shortid(40);
const createAirsideKey = () => AIRSIDE_API_KEY_PREFIX_PROD + shortid(40);

let repo: string;

function run(command: string, args: string[], cwd: string, input = "") {
	const result = spawnSync(command, args, { cwd, input, encoding: "utf8" });
	return { status: result.status, output: result.stdout + result.stderr };
}

function git(...args: string[]): string {
	const { status, output } = run(
		"git",
		["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
		repo,
	);
	expect(output.concat(` [${status}]`)).toMatch(/\[0\]$/);
	return output.trim();
}

function commit(file: string, content: string): string {
	writeFileSync(join(repo, file), content);
	git("add", "--force", file);
	git("commit", "--quiet", "--no-verify", "-m", `add ${file}`);
	return git("rev-parse", "HEAD");
}

const checkFiles = () => run("node", [SCRIPT], repo);
const checkPush = (head: string, ref = "refs/heads/topic") =>
	run(
		"node",
		[SCRIPT, "--push", "origin"],
		repo,
		`${ref} ${head} ${ref} ${NO_COMMIT}\n`,
	);

beforeEach(() => {
	repo = mkdtempSync(join(tmpdir(), "check-gateway-keys-"));
	git("init", "--quiet", "--initial-branch=topic");
	git("config", "core.hooksPath", "/dev/null");
	commit("README.md", "hello\n");
});

afterEach(() => {
	rmSync(repo, { recursive: true, force: true });
});

describe("check-gateway-keys", () => {
	// The CI check: this spec runs on every pull request.
	it("finds no key in this repository", () => {
		expect(run("node", [SCRIPT], REPOSITORY)).toEqual({
			status: 0,
			output: "",
		});
	});

	it.each([
		["an API key", createApiKey],
		["a master key", createMasterKey],
		["an Airside API key", createAirsideKey],
	])("catches %s in a file and in a push, without printing it", (_, create) => {
		const key = create();
		const head = commit("config.txt", `first\nKEY="${key}"\n`);

		const files = checkFiles();
		expect(files.status).toBe(1);
		expect(files.output).toContain("config.txt:2");

		const push = checkPush(head);
		expect(push.status).toBe(1);
		expect(push.output).toContain("config.txt in commit");

		expect(files.output + push.output).not.toContain(key.slice(-40));
	});

	it("catches a key that a later commit of the push removes", () => {
		commit("config.txt", createApiKey());
		const head = commit("config.txt", "removed\n");

		expect(checkFiles().status).toBe(0);
		expect(checkPush(head).status).toBe(1);
	});

	it("does not check commits that a remote has already", () => {
		const pushed = commit("config.txt", createApiKey());
		git("update-ref", "refs/remotes/origin/topic", pushed);

		expect(checkPush(commit("other.txt", "fine\n")).status).toBe(0);
	});

	it("ignores placeholders, short examples and longer strings", () => {
		const head = commit(
			"docs.mdx",
			[
				"llmgtwy_",
				"llmgtwy_your_api_key_here",
				"llmgtwy_abc123",
				`llmgtwy_${"x".repeat(40)}`,
				`llmgmk_${"0123".repeat(10)}`,
				`${createApiKey()}${shortid(24)}`,
			].join("\n"),
		);

		expect(checkFiles()).toEqual({ status: 0, output: "" });
		expect(checkPush(head)).toEqual({ status: 0, output: "" });
	});

	it("still checks commits that only another remote has", () => {
		const head = commit("config.txt", createApiKey());
		git("update-ref", "refs/remotes/private/topic", head);

		expect(checkPush(head).status).toBe(1);
	});

	it("checks binary files, first commits and lines that look like a header", () => {
		git("config", "log.showRoot", "false");
		git("checkout", "--quiet", "--orphan", "first");
		const first = commit("key.bin", `\0${createApiKey()}\n`);
		expect(checkFiles().status).toBe(1);
		expect(checkPush(first).status).toBe(1);

		git("update-ref", "refs/remotes/origin/first", first);
		const header = commit("list.txt", `++ ${createApiKey()}\n`);
		expect(checkPush(header).status).toBe(1);
	});

	it("does not print a key in a file name", () => {
		const key = createApiKey();
		const head = commit(`${key}.txt`, `${key}\n`);

		for (const { status, output } of [checkFiles(), checkPush(head)]) {
			expect(status).toBe(1);
			expect(output).not.toContain(key.slice(-40));
		}
	});

	it("lets a push that deletes a branch through", () => {
		expect(checkPush(NO_COMMIT)).toEqual({ status: 0, output: "" });
	});
});

describe("pre-push hook", () => {
	const hook = (head: string, remoteRef: string) =>
		run(
			"sh",
			["-e", PRE_PUSH, "origin"],
			repo,
			`refs/heads/topic ${head} ${remoteRef} ${NO_COMMIT}\n`,
		);

	beforeEach(() => {
		cpSync(SCRIPT, join(repo, "scripts/check-gateway-keys.mjs"));
	});

	it("refuses a key and lets other commits through", () => {
		expect(hook(git("rev-parse", "HEAD"), "refs/heads/topic").status).toBe(0);
		const head = commit("config.txt", createApiKey());
		expect(hook(head, "refs/heads/topic").status).toBe(1);
	});

	it("still refuses a push to main", () => {
		const result = hook(git("rev-parse", "HEAD"), "refs/heads/main");
		expect(result.status).toBe(1);
		expect(result.output).toContain("refusing to push to main");
	});
});
