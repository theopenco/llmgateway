// What TypeScript makes of the headers that name the tool behind a request. chat.ts has no function for
// it, so `toolOf` repeats its steps.
import { writeFileSync } from "node:fs";

import { agents } from "../../scripts/export/agents.mjs";

const gateway = async (path) =>
	await import(new URL(`../../../gateway/dist/${path}`, import.meta.url).href);
const { validateSource } = await gateway("chat/tools/validate-source.js");
const { detectCodingAgentFromUserAgent } = await gateway(
	"chat/tools/detect-coding-agent.js",
);
const { normalizeLogSource } = await gateway("lib/normalize-log-source.js");
const {
	detectCodingAgentFromReferer,
	detectCodingAgentFromTitle,
	isRecognizedCodingAgent,
	normalizeSourceToAgentId,
} = await import(
	new URL("../../../../packages/shared/dist/index.js", import.meta.url).href
);

const USER_AGENTS = [
	"",
	" ",
	"curl/8.7.1",
	"node",
	"OpenAI/Python 2.8.0",
	"AsyncOpenAI/Python 2.8.0",
	"OpenAI/JS 6.1.0",
	"python-requests/2.31",
	"axios/1.7",
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
	"okhttp/4.12 Android",
	"incline/1",
	"cline_x/1",
	"decline",
	"authorized/1",
	"zeditor",
	"rootcode",
	"roo code",
	"scrollo-code",
	"kilocodex",
	"grokbuild/2",
	"grok build/2",
	"cursor/1",
	"my cursor/1",
	"xcursor-llm",
	"n8n",
	"n8n ",
	" n8n",
	"n8n x",
	"n8nx",
	"n8n/1.2",
	"an8n-workflow",
	"claude/1",
	"claude-cli",
	"x claude-cli/1",
	"codex",
	"codex/1",
	"xcodex/1",
	"codex-cli",
	"codex_clix",
	"codex_exec",
	"codextui/1",
	"codex-tui/1",
	"codex_vscode/2",
	"copilot",
	"xcopilotx",
	"xcopilotcli",
	"copilot_cli9",
	"GitHubCopilotChat/0.26.7",
	"xgithubcopilotx",
	"aider/1",
	"raider/1",
	"continue/1",
	"to continue/1",
	"continue-dev",
	"continue-development",
	"windsurf",
	"codeium",
	"codeium/1",
	"zed/1",
	"xzed/1",
	"zed-editor",
	"anvil",
	"anvil/1",
	"mezair_desktop",
	"mezairdesktop",
	"windows-ai-studio",
	"windows ai studio",
	"foundry_toolkit9",
	"factory",
	"factory-cli/1",
	"droid/1",
	"android/1",
	"factory-droid",
	"kimi-code",
	"kimi_codex",
	"kimi-cli",
	"kimi-cli/1",
	"qwencode",
	"qwencode/1",
	"qwen_code",
	"qwen-coder",
	"mimocode",
	"xmimocode",
	"x mimo-code",
	"traycer",
	"traycerx",
	"x-traycer-y",
	"crush/1",
	"xcrush/1",
	"charm_crush/1",
	"https://charm.land/crush",
	"hermes-agent",
	"hermes_agent/1",
	"HermesAgent",
	"HermesAgent/1",
	"pi-agent",
	"api-agent",
	"pi_coding-agent",
	"pi-coding-agents",
	"soulforge",
	"soulforge/1",
	"empryo",
	"empryox",
	"autohand",
	"autohand/2",
	"autohand-code",
	"devpass-code",
	"devpass_code",
	"opencode",
	"opencode/1",
	"opencode-cli",
	"my-opencode-cli-x",
	"openclaw",
	"MyClawBot",
	"kilo/1",
	"kilo",
	"kilo_code",
	"claude-code",
	"claude-coder",
	"claude-code_x",
];

function toolOf({ source: given, referer, title, userAgent }) {
	let source = validateSource(given, referer);
	source ||= detectCodingAgentFromUserAgent(userAgent);
	if (source) {
		source = normalizeSourceToAgentId(source);
	}
	if (!isRecognizedCodingAgent(source)) {
		source = detectCodingAgentFromTitle(title) ?? source;
	}
	if (!isRecognizedCodingAgent(source)) {
		source = detectCodingAgentFromReferer(referer) ?? source;
	}
	if (source && !isRecognizedCodingAgent(source)) {
		source = detectCodingAgentFromUserAgent(userAgent) ?? source;
	}
	return source;
}

function answer(headers) {
	try {
		const source = toolOf(headers);
		return {
			logged: normalizeLogSource(source) ?? undefined,
			isAgent: isRecognizedCodingAgent(source),
		};
	} catch {
		return { refused: true };
	}
}

/** The same numbers every time. */
let state = 7;
const pick = (list) => {
	state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
	return list[(state >>> 8) % list.length];
};

const names = [
	...agents.list.flatMap(({ id, names: known }) => [id, ...known]),
	...Object.keys(agents.logged),
	...[
		"my-app",
		"example.com/tool",
		"www.example.com",
		"Codex",
		"some-Claw",
		"",
	],
];
const spelled = (name) =>
	pick([
		name,
		name,
		`https://${name}`,
		`http://www.${name}`,
		`www.${name}`,
		name.toUpperCase(),
		`${name}?x=1`,
	]);
const titles = [
	...agents.list.flatMap(({ titles: known }) => known),
	...[
		"Hermes Agent",
		" HERMES AGENT ",
		"hermes agents",
		"My App",
		"",
		"Claude Code",
	],
];
const referers = [
	...[
		"https://hermes-agent.nousresearch.com/x?y",
		"HERMES-AGENT.NOUSRESEARCH.COM",
	],
	...[
		"https://hermes-agentxnousresearch.com",
		"https://openrouter.ai/",
		"not a site",
	],
	...[
		"https://www.lovable.dev",
		"https://bolt.new",
		"https://evil-claw.example",
	],
];
const headers = [
	...USER_AGENTS.map((userAgent) => ({ userAgent })),
	...[...new Set(names)].map((source) => ({ source })),
	...titles.map((title) => ({ title, source: "my-app" })),
	...referers.map((referer) => ({ referer })),
	...Array.from({ length: 700 }, () => ({
		source: pick([undefined, undefined, spelled(pick(names))]),
		referer: pick([undefined, pick(referers), spelled(pick(names))]),
		title: pick([undefined, pick(titles)]),
		userAgent: pick([undefined, "OpenAI/JS 6.1.0", pick(USER_AGENTS)]),
	})),
];
const rows = headers.map((given) => ({ ...given, ...answer(given) }));
writeFileSync(
	`${process.env.TESTDATA}/source.json`,
	`${JSON.stringify({ agents, cases: rows })}\n`,
);
const count = (test) => rows.filter(test).length;
console.log(
	`source: ${rows.length} callers, ${count(({ isAgent }) => isAgent)} agents, ${count(({ logged }) => logged)} named in the log, ${count(({ refused }) => refused)} refused`,
);
process.exit(0);
