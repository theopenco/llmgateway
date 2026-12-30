import { Terminal } from "lucide-react";

import {
	AnthropicIcon,
	MezairIcon,
	AutohandIcon,
	ClineIcon,
	CodexIcon,
	CursorIcon,
	DevPassCodeIcon,
	EmpryoIcon,
	GitHubCopilotIcon,
	N8nIcon,
	OpenClawIcon,
	OpenCodeIcon,
	SoulForgeIcon,
} from "@llmgateway/shared/components";
import { modelViewKey } from "@llmgateway/shared/model-view";

import type { paths } from "@/lib/api/v1";
import type { ModelView } from "@llmgateway/shared/model-view";
import type { ComponentType, SVGProps } from "react";

export { formatCompactNumber as formatTokens } from "@llmgateway/shared/number-format";

export type ApiLog =
	paths["/logs"]["get"]["responses"][200]["content"]["application/json"]["logs"][number];

type IconComponent = ComponentType<SVGProps<SVGSVGElement>>;

export interface AgentDefinition {
	id: string;
	label: string;
	icon: IconComponent;
	sources: string[];
	guideUrl: string;
}

export const AGENTS: AgentDefinition[] = [
	{
		id: "devpass-code",
		label: "DevPass Code",
		icon: DevPassCodeIcon,
		sources: ["devpass-code"],
		guideUrl: "/guides/devpass-code",
	},
	{
		id: "claude-code",
		label: "Claude Code",
		icon: AnthropicIcon,
		sources: ["claude.com/claude-code"],
		guideUrl: "/guides/claude-code",
	},
	{
		id: "opencode",
		label: "OpenCode",
		icon: OpenCodeIcon,
		sources: ["opencode", "open-code"],
		guideUrl: "/guides/opencode",
	},
	{
		id: "grok-build",
		label: "Grok Build",
		icon: CursorIcon,
		sources: ["cursor", "grok-build"],
		guideUrl: "/guides/grok-build",
	},
	{
		id: "autohand",
		label: "Autohand Code",
		icon: AutohandIcon,
		sources: ["autohand"],
		guideUrl: "/guides/autohand",
	},
	{
		id: "mezair",
		label: "Mezair",
		icon: MezairIcon,
		sources: ["mezair", "anvil"],
		guideUrl: "/guides/mezair",
	},
	{
		id: "empryo",
		label: "Empryo",
		icon: EmpryoIcon,
		sources: ["empryo"],
		guideUrl: "/guides/empryo",
	},
	{
		id: "picasso",
		label: "Picasso",
		icon: Terminal,
		sources: ["picasso"],
		guideUrl: "https://picassohq.com",
	},
	{
		id: "soulforge",
		label: "SoulForge",
		icon: SoulForgeIcon,
		sources: ["soulforge"],
		guideUrl: "/guides/soulforge",
	},
	{
		id: "cline",
		label: "Cline",
		icon: ClineIcon,
		sources: ["cline"],
		guideUrl: "/guides/cline",
	},
	{
		id: "codex",
		label: "Codex CLI",
		icon: CodexIcon,
		sources: ["codex"],
		guideUrl: "/guides/codex",
	},
	{
		id: "github-copilot",
		label: "GitHub Copilot",
		icon: GitHubCopilotIcon,
		sources: ["github-copilot", "copilot"],
		guideUrl: "/guides/github-copilot",
	},
	{
		id: "n8n",
		label: "n8n",
		icon: N8nIcon,
		sources: ["n8n"],
		guideUrl: "/guides/n8n",
	},
	{
		id: "openclaw",
		label: "OpenClaw",
		icon: OpenClawIcon,
		sources: ["openclaw"],
		guideUrl: "/guides/openclaw",
	},
];

export const ALL_CODING_AGENT_SOURCES = AGENTS.flatMap((a) => a.sources);

const AGENT_BY_SOURCE = new Map<string, AgentDefinition>();
for (const agent of AGENTS) {
	for (const source of agent.sources) {
		AGENT_BY_SOURCE.set(source.toLowerCase(), agent);
	}
}

export function agentForSource(source: string): AgentDefinition | undefined {
	return AGENT_BY_SOURCE.get(source.toLowerCase());
}

export interface ModelUsage {
	id: string;
	provider: string;
	requestCount: number;
	promptTokens: number;
	completionTokens: number;
	totalTokens: number;
	cost: number;
	cachedInputCost: number;
}

export interface AgentStats {
	agent: AgentDefinition;
	requestCount: number;
	totalCost: number;
	totalTokens: number;
	totalPromptTokens: number;
	totalCompletionTokens: number;
	lastActive: Date;
	logs: ApiLog[];
	modelBreakdown: ModelUsage[];
}

/** `date` is the start of an hourly stats bucket, so minutes are not known. */
export function formatLastActive(date: Date): string {
	const now = new Date();
	const diff = now.getTime() - date.getTime();
	const hours = Math.floor(diff / (1000 * 60 * 60));
	const days = Math.floor(diff / (1000 * 60 * 60 * 24));

	if (hours < 1) {
		return "Recently";
	}
	if (hours < 24) {
		return `${hours}h ago`;
	}
	if (days < 7) {
		return `${days}d ago`;
	}
	return date.toLocaleDateString();
}

export function computeModelBreakdown(
	logs: ApiLog[],
	view: ModelView,
): ModelUsage[] {
	const map = new Map<string, ModelUsage>();
	for (const log of logs) {
		const provider = log.usedProvider || log.requestedProvider || "—";
		const id = modelViewKey(
			log.usedModel || log.requestedModel || "unknown",
			provider,
			view,
		);
		let entry = map.get(id);
		if (!entry) {
			entry = {
				id,
				provider,
				requestCount: 0,
				promptTokens: 0,
				completionTokens: 0,
				totalTokens: 0,
				cost: 0,
				cachedInputCost: 0,
			};
			map.set(id, entry);
		} else if (!entry.provider.split(", ").includes(provider)) {
			entry.provider += `, ${provider}`;
		}
		entry.requestCount += log.retriedByLogId ? 0 : 1;
		entry.promptTokens += Number(log.promptTokens ?? 0);
		entry.completionTokens += Number(log.completionTokens ?? 0);
		entry.totalTokens += Number(log.totalTokens ?? 0);
		entry.cost += log.cost ?? 0;
		entry.cachedInputCost += Number(log.cachedInputCost ?? 0);
	}
	return Array.from(map.values()).sort((a, b) => b.cost - a.cost);
}

export function computeAgentStats(logs: ApiLog[]): AgentStats[] {
	const stats: AgentStats[] = [];
	for (const agent of AGENTS) {
		const sources = agent.sources.map((s) => s.toLowerCase());
		const agentLogs = logs.filter((log) => {
			const src = String(log.source ?? "").toLowerCase();
			return src.length > 0 && sources.includes(src);
		});
		if (agentLogs.length === 0) {
			continue;
		}
		let totalCost = 0;
		let totalTokens = 0;
		let totalPromptTokens = 0;
		let totalCompletionTokens = 0;
		let lastActiveMs = -Infinity;
		for (const log of agentLogs) {
			totalCost += log.cost ?? 0;
			totalTokens += Number(log.totalTokens ?? 0);
			totalPromptTokens += Number(log.promptTokens ?? 0);
			totalCompletionTokens += Number(log.completionTokens ?? 0);
			const createdMs = new Date(log.createdAt).getTime();
			if (createdMs > lastActiveMs) {
				lastActiveMs = createdMs;
			}
		}
		stats.push({
			agent,
			requestCount: agentLogs.length,
			totalCost,
			totalTokens,
			totalPromptTokens,
			totalCompletionTokens,
			lastActive: new Date(lastActiveMs),
			logs: agentLogs,
			modelBreakdown: computeModelBreakdown(agentLogs, "canonical"),
		});
	}
	return stats.sort((a, b) => b.totalCost - a.totalCost);
}
