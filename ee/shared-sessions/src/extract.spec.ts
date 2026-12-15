import { describe, expect, it, vi } from "vitest";

import {
	analyzeConversation,
	developerText,
	extractTouchedFiles,
	extractWorkspace,
	redactForStorage,
	sharedSessionId,
	truncateMiddle,
} from "./extract.js";

import type { BaseMessage } from "@llmgateway/models";

const reminder =
	"<system-reminder>\nAs you answer, you can use this context: # claudeMd ...\n</system-reminder>";

describe("developerText", () => {
	it("keeps only what the developer typed", () => {
		expect(
			developerText([
				{ type: "text", text: reminder },
				{ type: "text", text: "Fix the flaky refund test" },
			]),
		).toBe("Fix the flaky refund test");
		expect(
			developerText(
				"<environment_context>\n  <cwd>/repo</cwd>\n</environment_context>\nAdd retries",
			),
		).toBe("Add retries");
		expect(
			developerText(
				"<task>\nRename the helper\n</task>\n<environment_details>\n# VSCode Visible Files\n</environment_details>",
			),
		).toBe("Rename the helper");
	});

	it("reads harness-only and marker messages as empty", () => {
		expect(developerText(reminder)).toBe("");
		expect(developerText("[Request interrupted by user]")).toBe("");
		expect(
			developerText([
				{ type: "tool_result", tool_use_id: "call-1", content: "ok" },
			]),
		).toBe("");
	});

	it("leaves an unclosed harness tag in place", () => {
		expect(developerText("why is <system-reminder> printed twice?")).toBe(
			"why is <system-reminder> printed twice?",
		);
	});

	it.each([
		["unclosed tags", "<system-reminder>".repeat(10_000)],
		["tags that never end", "<system-reminder ".repeat(10_000)],
		["long attributes", `<system-reminder ${"a".repeat(250)}`.repeat(700)],
	])("stays linear on %s", (_name, hostile) => {
		const started = performance.now();
		developerText(hostile);
		expect(performance.now() - started).toBeLessThan(500);
	});
});

describe("extractWorkspace", () => {
	it.each([
		[
			"Working directory: /Users/dev/payments-api\nPlatform: darwin",
			"/Users/dev/payments-api",
		],
		[
			" - Primary working directory: /Users/dev/payments-api/",
			"/Users/dev/payments-api",
		],
		[
			"<environment_context>\n  <cwd>/home/dev/api</cwd>\n</environment_context>",
			"/home/dev/api",
		],
		["# Current Working Directory (/work/app) Files\nsrc/", "/work/app"],
		["Current working directory: `C:\\src\\app`.", "C:\\src\\app"],
	])("reads %j", (text, expected) => {
		expect(extractWorkspace([text])).toBe(expected);
	});

	it("ignores text without an absolute path", () => {
		expect(extractWorkspace(["Working directory: the usual one"])).toBeNull();
		expect(extractWorkspace(["no directory here"])).toBeNull();
	});
});

describe("analyzeConversation", () => {
	const system: BaseMessage = {
		role: "system",
		content: "You are a coding agent.\nWorking directory: /repo/payments-api",
	};
	const firstTurn: BaseMessage[] = [
		system,
		{
			role: "user",
			content: [
				{ type: "text", text: reminder },
				{ type: "text", text: "Add idempotency keys to refunds" },
			],
		},
	];
	const toolLoop: BaseMessage[] = [
		...firstTurn,
		{
			role: "assistant",
			content: "",
			tool_calls: [
				{
					id: "call-1",
					type: "function",
					function: { name: "Read", arguments: '{"file_path":"a.ts"}' },
				},
			],
		},
		{ role: "tool", tool_call_id: "call-1", content: "file body" },
	];

	it("reads the first and the latest developer message", () => {
		const snapshot = analyzeConversation([
			...toolLoop,
			{ role: "assistant", content: "Done." },
			{ role: "user", content: "Now cover it with a test" },
		]);
		expect(snapshot).toMatchObject({
			firstPrompt: "Add idempotency keys to refunds",
			latestPrompt: "Now cover it with a test",
			multiTurn: true,
			workspace: "/repo/payments-api",
		});
	});

	it("keeps one prompt key through a tool loop and changes it per turn", () => {
		const opening = analyzeConversation(firstTurn);
		const looping = analyzeConversation(toolLoop);
		expect(opening?.multiTurn).toBe(false);
		expect(looping?.promptKey).toBe(opening?.promptKey);
		expect(looping?.threadKey).toBe(opening?.threadKey);

		const repeated = (count: number) =>
			analyzeConversation([
				system,
				...Array.from({ length: count }, (): BaseMessage[] => [
					{ role: "user", content: "continue" },
					{ role: "assistant", content: "ok" },
				]).flat(),
				{ role: "user", content: "continue" },
			]);
		expect(repeated(1)?.promptKey).not.toBe(repeated(2)?.promptKey);
		expect(repeated(1)?.threadKey).toBe(repeated(2)?.threadKey);
	});

	it("finds the working directory in a system message after the first prompt", () => {
		expect(
			analyzeConversation([
				{ role: "system", content: "You are Claude Code." },
				{ role: "user", content: "Add retries" },
				{
					role: "system",
					content:
						"# Environment\n - Primary working directory: /private/tmp/payments-api\n - Platform: darwin",
				},
			])?.workspace,
		).toBe("/private/tmp/payments-api");
	});

	it("returns null without a developer message", () => {
		expect(
			analyzeConversation([system, { role: "user", content: reminder }]),
		).toBeNull();
		expect(analyzeConversation([system])).toBeNull();
	});
});

describe("extractTouchedFiles", () => {
	const call = (name: string, args: unknown) => ({
		function: { name, arguments: JSON.stringify(args) },
	});

	it("reads edit, write and patch tool calls", () => {
		expect(
			extractTouchedFiles([
				call("Edit", { file_path: "src/refunds.ts", old_string: "a" }),
				call("write_to_file", { path: "src/keys.ts", content: "x" }),
				call("apply_patch", {
					input:
						"*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** Add File: src/new.ts\n+c\n*** End Patch",
				}),
				call("Edit", { file_path: "src/refunds.ts" }),
			]),
		).toEqual(["src/refunds.ts", "src/keys.ts", "src/app.ts", "src/new.ts"]);
	});

	it("reads a patch a shell command applies", () => {
		expect(
			extractTouchedFiles([
				call("exec_command", {
					cmd: "printf '%s\\n' '*** Begin Patch' '*** Update File: src/refunds.ts' '@@' '+x' '*** End Patch' | apply_patch",
					workdir: "/repo",
				}),
				call("exec_command", { cmd: "cat src/other.ts", workdir: "/repo" }),
			]),
		).toEqual(["src/refunds.ts"]);
	});

	it("ignores read-only tools, bad JSON and oversized arguments", () => {
		expect(
			extractTouchedFiles([
				call("Read", { file_path: "src/secret.ts" }),
				call("Bash", { command: "rm -rf dist" }),
				{ function: { name: "Edit", arguments: "{not json" } },
				call("Write", { file_path: "big.ts", content: "x".repeat(300_000) }),
			]),
		).toEqual([]);
		expect(extractTouchedFiles(null)).toEqual([]);
	});
});

describe("stored text", () => {
	it("redacts a pasted credential", () => {
		const token = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");
		const stored = redactForStorage(`use ${token} for the release script`);
		expect(stored.includes(token)).toBe(false);
		expect(stored).toContain("release script");
	});

	it("redacts a PEM private key whole, closed or cut off", () => {
		const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
		const pem = `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;
		const stored = redactForStorage(`key:\n${pem}\nuse it for deploys`);
		expect(stored.includes(body)).toBe(false);
		expect(stored).toContain("use it for deploys");
		for (const cut of [
			`-----BEGIN RSA PRIVATE KEY-----\n${body}`,
			`-----BEGIN PGP PRIVATE KEY BLOCK-----\n\n${body}`,
		]) {
			expect(redactForStorage(cut).includes(body)).toBe(false);
		}
	});

	it("keeps the start and the conclusion of a long answer", () => {
		const text = `START ${"x".repeat(5000)} END`;
		const shortened = truncateMiddle(text, 200);
		expect(shortened.length).toBeLessThanOrEqual(200);
		expect(shortened.startsWith("START")).toBe(true);
		expect(shortened.endsWith("END")).toBe(true);
	});

	it("keeps owners' sessions apart", () => {
		expect(sharedSessionId("alice", "s1")).not.toBe(
			sharedSessionId("bob", "s1"),
		);
		expect(sharedSessionId("alice", "s1")).toMatch(/^[a-f0-9]{32}$/);
	});

	it("keys stored ids with the deployment secret", () => {
		const id = sharedSessionId("alice", "s1");
		vi.stubEnv("GATEWAY_API_KEY_HASH_SECRET", "another-deployment");
		try {
			expect(sharedSessionId("alice", "s1")).not.toBe(id);
		} finally {
			vi.unstubAllEnvs();
		}
		expect(sharedSessionId("alice", "s1")).toBe(id);
	});
});
