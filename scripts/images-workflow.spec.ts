import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const WORKFLOW = readFileSync(
	fileURLToPath(new URL("../.github/workflows/images.yml", import.meta.url)),
	"utf8",
);

/** The shell lines each job runs between a failed checkout and its retry. */
const scriptsBeforeRetry = WORKFLOW.split(/^ {8}id: checkout$/m)
	.slice(1)
	.map((job) => {
		const beforeRetry = job.split(/^ {6}- name: Retry checkout$/m)[0];
		const run = beforeRetry.split(/^ {8}run: \|$/m)[1] ?? "";
		return run.replace(/^ {10}/gm, "");
	});

// Git run from a hook exports GIT_DIR and friends; these repositories are ours.
const env = {
	...Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
	),
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
};

// The step finds processes through /proc, as on the Linux runners.
describe.skipIf(process.platform !== "linux")("images.yml checkout", () => {
	let root: string;
	let workspace: string;
	let children: ChildProcess[];

	const git = (cwd: string, ...args: string[]) => {
		const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
		expect(result.stderr + result.status).toBe("0");
		return result.stdout;
	};

	const createRepository = (name: string) => {
		const cwd = join(root, name);
		mkdirSync(cwd);
		git(cwd, "init", "--quiet", "--initial-branch=main");
		writeFileSync(join(cwd, ".gitattributes"), "file filter=wait\n");
		writeFileSync(join(cwd, "file"), "content\n");
		git(cwd, "add", ".");
		git(
			cwd,
			"-c",
			"user.name=test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"--quiet",
			"--message=test",
		);
		rmSync(join(cwd, "file"));
		return cwd;
	};

	/** Starts a checkout that holds the index lock until `finish` is called. */
	const startCheckout = async (cwd: string, name: string) => {
		const started = join(root, `${name}-started`);
		const go = join(root, `${name}-go`);
		const smudge = `touch '${started}'; until [ -e '${go}' ] || [ ! -d '${root}' ]; do sleep 0.05; done; cat`;
		const child = spawn(
			"git",
			["-c", `filter.wait.smudge=${smudge}`, "checkout", "--quiet", "--force"],
			{ cwd, env, stdio: ["ignore", "ignore", "pipe"] },
		);
		children.push(child);
		let stderr = "";
		child.stderr.on("data", (data) => (stderr += data));
		const exited = once(child, "close");
		await vi.waitFor(() => expect(existsSync(started)).toBe(true), 10_000);
		return {
			child,
			finish: async () => {
				writeFileSync(go, "");
				const [code] = await exited;
				return { code, stderr };
			},
		};
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "images-workflow-"));
		workspace = createRepository("workspace");
		children = [];
	});

	afterEach(() => {
		for (const child of children) {
			child.kill("SIGKILL");
		}
		rmSync(root, { recursive: true, force: true });
	});

	it("has a checkout retry in setup and both build jobs", () => {
		expect(scriptsBeforeRetry).toHaveLength(3);
		expect(new Set(scriptsBeforeRetry).size).toBe(1);
	});

	it("retries while the first checkout is still running", async () => {
		const elsewhere = await startCheckout(createRepository("other"), "other");
		const leftover = await startCheckout(workspace, "leftover");

		const step = spawnSync("bash", ["-e", "-c", scriptsBeforeRetry[0]], {
			cwd: workspace,
			env,
			encoding: "utf8",
		});
		expect(step.status).toBe(0);

		// actions/checkout removes a stale lock before it starts.
		rmSync(join(workspace, ".git/index.lock"), { force: true });
		const retry = await startCheckout(workspace, "retry");
		await leftover.finish();

		expect(await retry.finish()).toEqual({ code: 0, stderr: "" });
		expect(git(workspace, "status", "--porcelain")).toBe("");
		expect(await elsewhere.finish()).toEqual({ code: 0, stderr: "" });
	});
});
