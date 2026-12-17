import { execFileSync } from "node:child_process";
import {
	constants,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { cp } from "node:fs/promises";
import {
	checkBudget,
	commands,
	empryoBin,
	fingerprint,
	grade,
	limits,
	prepareSuite,
	runProcess,
	selectAgents,
	withProxy,
} from "./harness.mjs";
import {
	certificatesValid,
	indexed,
	linkRuntime,
	taskReady,
} from "./setup.mjs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { redactPaths, workRoot } from "./redact.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const { values: opts } = parseArgs({
	options: {
		agents: { type: "string", default: "empryo,claude-code,opencode" },
		models: { type: "string" },
		tasks: { type: "string" },
		reps: { type: "string", default: "1" },
		concurrency: { type: "string", default: "3" },
		"timeout-min": { type: "string", default: "25" },
		"grade-timeout-min": { type: "string", default: "5" },
		"max-spend": { type: "string" },
		"min-credits": { type: "string", default: "2" },
		suite: { type: "string", default: new Date().toISOString().slice(0, 10) },
	},
});

const apiKey = process.env.LLM_GATEWAY_API_KEY;
if (!apiKey) {
	throw new Error("Set LLM_GATEWAY_API_KEY");
}
const certs = join(workRoot, "certs");
const taskConfig = JSON.parse(readFileSync(join(here, "tasks.json"), "utf8"));
const pricing = JSON.parse(readFileSync(join(here, "models.json"), "utf8"));
const modelConfig = pricing.models;
const agents = selectAgents(opts.agents);
const guard = limits(opts["min-credits"], opts["max-spend"]);
const modelKeys = opts.models?.split(",") ?? Object.keys(modelConfig);
const taskIds = opts.tasks?.split(",") ?? taskConfig.tasks.map((t) => t.id);
const tasks = taskConfig.tasks.filter((t) => taskIds.includes(t.id));
if (
	tasks.length !== taskIds.length ||
	new Set(modelKeys).size !== modelKeys.length ||
	modelKeys.some((key) => !Object.hasOwn(modelConfig, key))
)
	throw new Error("Unknown or duplicate task or model");
if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(opts.suite))
	throw new Error("Invalid --suite");
function positive(name, multiplier = 1) {
	const n = Number(opts[name]) * multiplier;
	if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647)
		throw new Error(`Invalid --${name}`);
	return n;
}
const reps = positive("reps");
const concurrency = positive("concurrency");
const timeoutMs = positive("timeout-min", 60000);
const gradeTimeoutMs = positive("grade-timeout-min", 60000);
const resultsRoot = join(here, "results", opts.suite);
const scratchRoot = join(workRoot, "runs", opts.suite);

const empryoConfig = {
	cache: { ttl: "5m", coldPrune: false },
	compaction: { onResume: false },
	heavyWork: { slots: 0 },
	agentFeatures: {
		appendOnlyInstructions: true,
		turnAudit: false,
		finishNudge: "off",
		requestMap: false,
		fixHistory: false,
		editEchoes: false,
		codeMode: "off",
		learnedResidency: "off",
	},
	skills: { autoManage: false, rememberSession: false, autoLoad: [] },
	disabledTools: ["skills"],
	liveSkills: false,
	soulstack: { autoUpdate: false },
	instructionFiles: [],
};

const sh = (cmd, args, cwd) =>
	execFileSync(cmd, args, {
		cwd,
		timeout: 30000,
		killSignal: "SIGKILL",
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: 64 * 1024 * 1024,
	}).toString();

async function account() {
	const res = await fetch("https://internal.llmgateway.io/mcp/account", {
		headers: { Authorization: `Bearer ${apiKey}` },
		signal: AbortSignal.timeout(15000),
	});
	if (!res.ok) {
		throw new Error(`account check returned HTTP ${res.status}`);
	}
	const body = await res.json();
	return {
		usage: body.apiKey?.usageUsd ?? null,
		limit: body.apiKey?.usageLimitUsd,
		credits: body.creditsBalanceUsd ?? null,
	};
}

function agentCommand(agent, model, prompt, workdir, home) {
	const gatewayId = model.gatewayId;
	if (agent === "claude-code") {
		const config = {
			ANTHROPIC_BASE_URL: "https://api.llmgateway.io",
			ANTHROPIC_MODEL: gatewayId,
			ANTHROPIC_DEFAULT_OPUS_MODEL: gatewayId,
			ANTHROPIC_DEFAULT_SONNET_MODEL: gatewayId,
			ANTHROPIC_DEFAULT_HAIKU_MODEL: gatewayId,
			CLAUDE_CODE_SUBAGENT_MODEL: gatewayId,
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
			DISABLE_AUTOUPDATER: "1",
		};
		return {
			config,
			cmd: "claude",
			args: [
				"-p",
				prompt,
				"--dangerously-skip-permissions",
				"--output-format",
				"json",
			],
			env: {
				...config,
				ANTHROPIC_AUTH_TOKEN: apiKey,
				ANTHROPIC_API_KEY: "",
			},
		};
	}
	if (agent === "opencode") {
		const configDir = join(home, ".config", "opencode");
		mkdirSync(configDir, { recursive: true });
		const config = {
			$schema: "https://opencode.ai/config.json",
			provider: {
				llmgateway: {
					options: { apiKey: "{env:LLMGATEWAY_API_KEY}" },
					models: {
						[gatewayId]: {
							name: model.label,
							tool_call: true,
							reasoning: true,
						},
					},
				},
			},
			model: `llmgateway/${gatewayId}`,
			small_model: `llmgateway/${gatewayId}`,
			permission: { edit: "allow", bash: "allow", webfetch: "allow" },
			autoupdate: false,
			share: "disabled",
		};
		writeFileSync(
			join(configDir, "opencode.json"),
			JSON.stringify(config, null, 2),
		);
		return {
			config,
			cmd: "opencode",
			args: [
				"run",
				"--model",
				`llmgateway/${gatewayId}`,
				"--format",
				"json",
				"--auto",
				prompt,
			],
			env: { LLMGATEWAY_API_KEY: apiKey },
		};
	}
	if (agent === "empryo") {
		const empryoHome = linkRuntime(home);
		writeFileSync(
			join(empryoHome, "config.json"),
			JSON.stringify(empryoConfig, null, 2),
		);
		return {
			config: empryoConfig,
			cmd: empryoBin,
			args: [
				"--headless",
				"--json",
				"--mode",
				"auto",
				"--model",
				`llmgateway/${gatewayId}`,
				"--cwd",
				workdir,
				prompt,
			],
			env: {
				EMPRYO_HOME: empryoHome,
				LLM_GATEWAY_API_KEY: apiKey,
				EMPRYO_TELEMETRY: "0",
			},
		};
	}
	throw new Error(`unknown agent ${agent}`);
}

async function runOne({ task, agent, modelKey, rep }) {
	const model = modelConfig[modelKey];
	const runId = `${task.id}__${agent}__${modelKey}__r${rep}`;
	const runDir = join(resultsRoot, runId);
	if (existsSync(join(runDir, "result.json"))) {
		const saved = JSON.parse(readFileSync(join(runDir, "result.json"), "utf8"));
		if (saved.runId !== runId || saved.fingerprint !== digest)
			throw new Error("Incompatible result; choose a new --suite");
		console.log(`skip ${runId}`);
		return;
	}
	mkdirSync(runDir, { recursive: true });
	const scratch = join(scratchRoot, runId);
	rmSync(scratch, { recursive: true, force: true });
	const workdir = join(scratch, "repo");
	const home = join(scratch, "home");
	mkdirSync(home, { recursive: true });
	const shellPath = `export PATH="${process.env.PATH}"\n`;
	for (const rc of [
		".zprofile",
		".zshrc",
		".bash_profile",
		".bashrc",
		".profile",
	]) {
		writeFileSync(join(home, rc), shellPath);
	}
	await cp(join(workRoot, "bases", task.id), workdir, {
		recursive: true,
		mode: constants.COPYFILE_FICLONE,
		verbatimSymlinks: true,
	});
	sh("git", ["init", "-q"], workdir);
	writeFileSync(join(workdir, ".git", "info", "exclude"), ".empryo/\n");
	sh("git", ["add", "-A"], workdir);
	sh(
		"git",
		[
			"-c",
			"user.email=bench@example.com",
			"-c",
			"user.name=bench",
			"commit",
			"-qm",
			"base",
		],
		workdir,
	);

	const logFile = join(runDir, "requests.jsonl");
	rmSync(logFile, { force: true });
	const base = sh("git", ["rev-parse", "HEAD"], workdir).trim();
	const prompt = task.prompt + taskConfig.suffix;
	const command = agentCommand(agent, model, prompt, workdir, home);
	const startedAt = new Date().toISOString();
	const proc = await withProxy(certs, runId, logFile, (proxyUrl) => {
		const env = {
			PATH: process.env.PATH,
			TERM: "dumb",
			LANG: process.env.LANG ?? "en_US.UTF-8",
			HOME: home,
			SHELL: process.env.SHELL ?? "/bin/zsh",
			USER: process.env.USER,
			LOGNAME: process.env.LOGNAME,
			TMPDIR: process.env.TMPDIR,
			HTTPS_PROXY: proxyUrl,
			https_proxy: proxyUrl,
			NO_PROXY: "localhost,127.0.0.1",
			NODE_EXTRA_CA_CERTS: join(certs, "ca.crt"),
			CI: "1",
			...command.env,
		};
		console.log(`start ${runId}`);
		return runProcess(command.cmd, command.args, {
			cwd: workdir,
			env,
			stdoutFile: join(scratch, "agent.stdout"),
			stderrFile: join(scratch, "agent.stderr"),
			timeout: timeoutMs,
		});
	});
	const result = {
		runId,
		task: task.id,
		agent,
		model: modelKey,
		gatewayId: model.gatewayId,
		rep,
		startedAt,
		base,
		fingerprint: digest,
		...proc,
		...(await grade(task, workdir, runDir, base, gradeTimeoutMs)),
		agentVersion: versions[agent],
		agentConfig: command.config,
	};
	const stdout = readFileSync(join(scratch, "agent.stdout"), "utf8");
	writeFileSync(
		join(runDir, "agent-output.tail.txt"),
		redactPaths(stdout.slice(-20_000)),
	);
	const temp = join(runDir, "result.tmp");
	writeFileSync(temp, JSON.stringify(result, null, 2));
	renameSync(temp, join(runDir, "result.json"));
	console.log(
		`done ${runId} pass=${result.passed} wall=${Math.round(proc.wallMs / 1000)}s code=${proc.code}${proc.timedOut ? " TIMEOUT" : ""}`,
	);
}

const version = (cmd) => {
	const value = sh(cmd, ["--version"]).trim().split("\n")[0];
	if (!value) throw new Error(`Missing version for ${cmd}`);
	return value;
};
const versions = Object.fromEntries(
	agents.map((agent) => [agent, version(commands[agent])]),
);
const tools = {
	node: process.version,
	bun: version("bun"),
	git: version("git"),
};
if (!certificatesValid(certs))
	throw new Error("Run setup.mjs to renew proxy certificates");
for (const task of tasks) {
	if (
		!taskReady(workRoot, task) ||
		(agents.includes("empryo") && !indexed(task))
	)
		throw new Error(`Run setup.mjs to prepare ${task.id}`);
}
const harness = fingerprint(
	["run.mjs", "setup.mjs", "harness.mjs", "proxy.mjs"].map((file) =>
		readFileSync(join(here, file), "utf8"),
	),
);
const digest = prepareSuite(resultsRoot, {
	agents,
	versions,
	tools,
	taskConfig,
	pricing,
	harness,
	empryoConfig,
	timeoutMs,
	gradeTimeoutMs,
});
const before = await account();
const usageBefore = before.usage;
checkBudget(before, guard, usageBefore);
const queue = [];
for (let rep = 1; rep <= reps; rep++) {
	for (const task of tasks) {
		for (const modelKey of modelKeys) {
			for (const agent of agents) {
				queue.push({ task, agent, modelKey, rep });
			}
		}
	}
}
await Promise.all(
	Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
		while (queue.length) {
			try {
				checkBudget(await account(), guard, usageBefore);
			} catch (err) {
				console.error(
					`stopping before ${queue.length} queued runs: ${err.message}`,
				);
				process.exitCode = 1;
				queue.length = 0;
				break;
			}
			const job = queue.shift();
			if (!job) {
				break;
			}
			try {
				await runOne(job);
			} catch (err) {
				process.exitCode = 1;
				queue.length = 0;
				console.error(
					`failed ${job.task.id} ${job.agent} ${job.modelKey}: ${err.stack ?? err}`,
				);
			}
		}
	}),
);
await new Promise((r) => setTimeout(r, 30_000));
const usageAfter = (await account()).usage;
const ledgerFile = join(resultsRoot, "key-usage.jsonl");
writeFileSync(
	ledgerFile,
	(existsSync(ledgerFile) ? readFileSync(ledgerFile, "utf8") : "") +
		JSON.stringify({
			at: new Date().toISOString(),
			usageBefore,
			usageAfter,
			agents,
			models: modelKeys,
			tasks: tasks.map((t) => t.id),
			reps: Number(opts.reps),
		}) +
		"\n",
);
console.log(`key usage: ${usageBefore} -> ${usageAfter}`);
