import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { estimateRunCost } from "./run-cost.js";

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));

function script(name: string): string {
	return fileURLToPath(new URL(name, import.meta.url));
}

let dir: string;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "coding-agents-spec-"));
});

afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** Starts the matrix with a fake `claude` that only prints its environment. */
function runMatrix(...args: string[]) {
	const fake = join(dir, "claude");
	writeFileSync(fake, "#!/bin/sh\nenv\n");
	chmodSync(fake, 0o755);
	return spawnSync(
		process.execPath,
		[
			"--import",
			"tsx",
			script("./matrix.ts"),
			"--clis",
			"claude",
			"--scenarios",
			"image",
			"--bin-dir",
			dir,
			"--out",
			join(dir, "out"),
			...args,
		],
		{
			cwd: packageRoot,
			encoding: "utf8",
			timeout: 25_000,
			env: {
				PATH: process.env.PATH,
				HOME: "/home/developer",
				// The matrix accepts it as harmless, but no CLI should inherit it.
				INIT_CWD: "/not-for-the-cli",
				LLM_GATEWAY_API_KEY: "gateway-key",
			},
		},
	);
}

describe("matrix", () => {
	it("shows the cost, then starts the CLI with a clean environment", () => {
		const { stdout } = runMatrix();
		const env = readFileSync(
			join(dir, "out", "claude-azure_gpt_6_luna-image-t1.jsonl"),
			"utf8",
		);
		expect(env).toContain("ANTHROPIC_AUTH_TOKEN=gateway-key");
		expect(env).not.toContain("not-for-the-cli");
		expect(env).not.toContain("HOME=/home/developer");
		expect(stdout).toMatch(
			/estimated cost up to about \$\d+\.\d\d[^]*claude-azure_gpt_6_luna-image \.\.\./,
		);
	});

	it("refuses a remote gateway without --allow-remote", () => {
		const { status, stdout, stderr } = runMatrix(
			"--base-url",
			"https://gateway.example.com",
		);
		expect(status).not.toBe(0);
		expect(stderr).toContain("pass --allow-remote");
		expect(stdout).toBe("");
	});
});

describe("estimateRunCost", () => {
	const run = {
		clis: ["codex"],
		models: ["azure/gpt-6-luna"],
		scenarios: ["session"],
	};

	it("grows with the number of CLIs", () => {
		const one = estimateRunCost(run);
		const two = estimateRunCost({ ...run, clis: ["codex", "claude"] });
		expect(one?.gt(0)).toBe(true);
		expect(two?.toString()).toBe(one?.times(2).toString());
	});

	it("does not guess for a model it does not know", () => {
		expect(estimateRunCost({ ...run, models: ["nope"] })).toBeNull();
	});
});

describe("fault proxy", () => {
	async function freePort(): Promise<number> {
		const server = createServer();
		await new Promise<void>((resolve) => {
			server.listen(0, "127.0.0.1", resolve);
		});
		const address = server.address();
		await new Promise((resolve) => {
			server.close(resolve);
		});
		if (!address || typeof address === "string") {
			throw new Error("expected a TCP address");
		}
		return address.port;
	}

	it("answers on loopback only and stops when idle", async () => {
		const port = await freePort();
		const proxy = spawn(
			process.execPath,
			[
				"--import",
				"tsx",
				script("./fault-proxy.ts"),
				"--port",
				String(port),
				"--upstream",
				"http://127.0.0.1:9",
				"--idle-minutes",
				"0.05",
			],
			{ cwd: packageRoot, stdio: ["ignore", "pipe", "inherit"] },
		);
		try {
			const exited = new Promise<number | null>((resolve) => {
				proxy.on("close", resolve);
			});
			await new Promise<void>((resolve) => {
				proxy.stdout.once("data", () => resolve());
			});
			const local = await fetch(`http://127.0.0.1:${port}/__fault`);
			expect(local.status).toBe(200);
			await local.text();
			const lan = Object.values(networkInterfaces())
				.flat()
				.find((address) => address?.family === "IPv4" && !address.internal);
			// A machine without a network has no other address to try.
			if (lan) {
				await expect(
					fetch(`http://${lan.address}:${port}/__fault`),
				).rejects.toThrow("fetch failed");
			}
			expect(await exited).toBe(0);
		} finally {
			proxy.kill("SIGKILL");
		}
	});
});
