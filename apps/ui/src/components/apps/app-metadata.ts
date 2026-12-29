import {
	AnthropicIcon,
	MezairIcon,
	AutohandIcon,
	ClineIcon,
	CodexIcon,
	CursorIcon,
	DevPassCodeIcon,
	EmpryoIcon,
	KimiIcon,
	MimoCodeIcon,
	N8nIcon,
	OpenClawIcon,
	OpenCodeIcon,
	SoulForgeIcon,
} from "@llmgateway/shared/components";

import type React from "react";

export interface AppMetadata {
	displayName: string;
	url?: string;
	description: string;
	category: "coding" | "automation" | "other";
	Icon?: React.FC<React.SVGProps<SVGSVGElement>>;
}

export const APP_METADATA: Record<string, AppMetadata> = {
	"devpass-code": {
		displayName: "DevPass Code",
		url: "https://github.com/theopenco/devpass-code",
		description:
			"LLM Gateway's first-party terminal coding agent. One-click browser login connects it straight to your DevPass — no keys to copy.",
		category: "coding",
		Icon: DevPassCodeIcon,
	},
	"claude.com/claude-code": {
		displayName: "Claude Code",
		url: "https://claude.com/claude-code",
		description:
			"Anthropic's official CLI. Routes through LLM Gateway with two env vars to use any model, not just Claude.",
		category: "coding",
		Icon: AnthropicIcon,
	},
	cursor: {
		displayName: "Grok Build",
		url: "https://grok.com/product/build",
		description:
			"Desktop editor and coding agents. Route supported chat through LLM Gateway with a custom OpenAI base URL.",
		category: "coding",
		Icon: CursorIcon,
	},
	cline: {
		displayName: "Cline",
		url: "https://cline.bot",
		description:
			"Autonomous coding agent in VS Code. Plug in your DevPass key and let it ship.",
		category: "coding",
		Icon: ClineIcon,
	},
	codex: {
		displayName: "Codex CLI",
		url: "https://github.com/openai/codex",
		description:
			"OpenAI's open-source coding agent for the terminal. Works with any LLM Gateway model.",
		category: "coding",
		Icon: CodexIcon,
	},
	opencode: {
		displayName: "OpenCode",
		url: "https://opencode.ai",
		description:
			"Native LLM Gateway integration. Run `opencode`, `/connect`, paste your DevPass key.",
		category: "coding",
		Icon: OpenCodeIcon,
	},
	aider: {
		displayName: "Aider",
		url: "https://aider.chat",
		description:
			"AI pair programming in your terminal. Edits files in your local git repo.",
		category: "coding",
	},
	"continue.dev": {
		displayName: "Continue",
		url: "https://continue.dev",
		description:
			"Open-source AI assistant for VS Code and JetBrains. Models swap with one config line.",
		category: "coding",
	},
	windsurf: {
		displayName: "Windsurf",
		url: "https://codeium.com/windsurf",
		description:
			"Codeium's agentic editor. Uses LLM Gateway as a drop-in OpenAI-compatible endpoint.",
		category: "coding",
	},
	"roo-cline": {
		displayName: "Roo Code",
		url: "https://roocode.com",
		description:
			"Cline fork with extended autonomy. Same DevPass key, same flat price.",
		category: "coding",
	},
	"kilo-code": {
		displayName: "Kilo Code",
		url: "https://kilocode.ai",
		description:
			"Open-source AI coding agent for VS Code. Works with any provider via LLM Gateway.",
		category: "coding",
	},
	"kimi-code": {
		displayName: "Kimi Code",
		url: "https://github.com/MoonshotAI/kimi-code",
		description:
			"Open-source AI coding agent CLI by Moonshot AI. Point it at LLM Gateway to code with any model.",
		category: "coding",
		Icon: KimiIcon,
	},
	"mimo-code": {
		displayName: "MiMo Code",
		url: "https://mimo.xiaomi.com/mimocode",
		description:
			"AI-powered coding agent CLI by Xiaomi. Point it at LLM Gateway to code with any model.",
		category: "coding",
		Icon: MimoCodeIcon,
	},
	traycer: {
		displayName: "Traycer",
		url: "https://traycer.ai",
		description:
			"Plan-first coding layer for VS Code. Drafts the plan, then hands it to your agent of choice.",
		category: "coding",
	},
	"foundry-toolkit": {
		displayName: "Foundry Toolkit",
		url: "https://code.visualstudio.com/docs/intelligentapps/overview",
		description:
			"Microsoft's VS Code extension for building and evaluating agents. Compares models side by side.",
		category: "coding",
	},
	zed: {
		displayName: "Zed",
		url: "https://zed.dev",
		description:
			"High-performance editor with Assistant. Configure a custom OpenAI endpoint and you're in.",
		category: "coding",
	},
	"bolt.new": {
		displayName: "Bolt.new",
		url: "https://bolt.new",
		description:
			"StackBlitz's in-browser AI app builder. Generates and runs full-stack apps.",
		category: "coding",
	},
	"v0.dev": {
		displayName: "v0",
		url: "https://v0.dev",
		description:
			"Vercel's AI UI generator. Produces production-ready React components from prompts.",
		category: "coding",
	},
	"lovable.dev": {
		displayName: "Lovable",
		url: "https://lovable.dev",
		description:
			"Browser-based full-stack AI builder. Ships apps from a chat thread.",
		category: "coding",
	},
	autohand: {
		displayName: "Autohand",
		url: "https://autohand.ai",
		description:
			"Browser-based coding agent. Hands you a working app from a single prompt.",
		category: "coding",
		Icon: AutohandIcon,
	},
	mezair: {
		displayName: "Mezair",
		url: "https://mezair.dev/",
		description:
			"Chat-first desktop workspace for repo-aware agent delivery. Connects to LLM Gateway with one-click browser login.",
		category: "coding",
		Icon: MezairIcon,
	},
	empryo: {
		displayName: "Empryo",
		url: "https://empryo.com/",
		description: "The AI coding agent that edits symbols, not strings.",
		category: "coding",
		Icon: EmpryoIcon,
	},
	picasso: {
		displayName: "Picasso",
		url: "https://picassohq.com",
		description: "AI coding agent for the terminal and Mac.",
		category: "coding",
	},
	soulforge: {
		displayName: "SoulForge",
		url: "https://soulforge.proxysoul.com/",
		description:
			"Graph-powered coding agent. Treats code as structure, not strings.",
		category: "coding",
		Icon: SoulForgeIcon,
	},
	openclaw: {
		displayName: "OpenClaw",
		url: "https://openclaw.ai",
		description:
			"Open-source agent framework with first-class LLM Gateway support.",
		category: "coding",
		Icon: OpenClawIcon,
	},
	n8n: {
		displayName: "n8n",
		url: "https://n8n.io",
		description:
			"Workflow automation platform. Drop an LLM Gateway node into any workflow.",
		category: "automation",
		Icon: N8nIcon,
	},
};

const renamedSources = new Map([
	["anvil", "mezair"],
	["grok-build", "cursor"],
]);

export function getAppMetadata(source: string): AppMetadata {
	const known = APP_METADATA[renamedSources.get(source) ?? source];
	if (known) {
		return known;
	}
	return {
		displayName: source,
		description: "Custom integration sending traffic through LLM Gateway.",
		category: "other",
	};
}
