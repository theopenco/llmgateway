import { spawnSync } from "node:child_process";

import { describe, expect, it } from "vitest";

import { buildCliEnv } from "./cli-env.js";

const source = {
	PATH: process.env.PATH,
	HOME: "/home/developer",
	DATABASE_URL: "postgres://secret",
	LLM_AZURE_API_KEY: "azure-secret",
	LLM_GATEWAY_API_KEY: "gateway-secret",
	GITHUB_TOKEN: "github-secret",
};

const cli = {
	home: "/tmp/agent-home",
	cwd: "/tmp",
	vars: { CODEX_HOME: "/tmp/agent-home", LLM_GATEWAY_API_KEY: "gateway-key" },
};

describe("buildCliEnv", () => {
	it("passes only the allow-listed and the CLI's own variables", () => {
		expect(Object.keys(buildCliEnv(source, cli)).sort()).toEqual([
			"CODEX_HOME",
			"HOME",
			"LLM_GATEWAY_API_KEY",
			"PATH",
			"PWD",
		]);
	});

	it("uses the isolated home", () => {
		expect(buildCliEnv(source, cli).HOME).toBe("/tmp/agent-home");
	});

	it("hides the developer's secrets from a spawned command", () => {
		const { stdout } = spawnSync("env", {
			env: buildCliEnv(source, cli),
			encoding: "utf8",
		});
		expect(stdout).toContain("LLM_GATEWAY_API_KEY=gateway-key");
		expect(stdout).not.toMatch(/secret|DATABASE_URL|AZURE|GITHUB/);
	});
});
