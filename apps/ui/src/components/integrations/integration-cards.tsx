import { ArrowRight, Clock, Sparkles, Terminal, Zap } from "lucide-react";
import Link from "next/link";

import { Badge } from "@/lib/components/badge";
import { Button } from "@/lib/components/button";
import { Card } from "@/lib/components/card";

import {
	AnthropicIcon,
	MezairIcon,
	AutohandIcon,
	CodexIcon,
	ContinueIcon,
	CrushIcon,
	OpenClawIcon,
	ClineIcon,
	CursorIcon,
	DevPassCodeIcon,
	EmpryoIcon,
	GitHubCopilotIcon,
	HermesIcon,
	KiloCodeIcon,
	KimiIcon,
	MimoCodeIcon,
	N8nIcon,
	OpenCodeIcon,
	PiIcon,
	T3CodeIcon,
	VSCodeIcon,
} from "@llmgateway/shared/components";

import { botMarks } from "./bot-marks";

import type { ComponentType, SVGProps } from "react";

type IconComponent = ComponentType<SVGProps<SVGSVGElement>>;

interface Integration {
	name: string;
	description: string;
	href: string;
	icon: IconComponent;
	comingSoon: boolean;
	badge?: string;
}

export const integrations: Integration[] = [
	{
		name: "Slack bot",
		description:
			"Check project usage, choose a model and generate media in a Slack channel.",
		href: "/integrations/slack",
		icon: botMarks.slack,
		comingSoon: false,
	},
	{
		name: "Discord app",
		description:
			"Ask questions and make images, audio and video using your own credits.",
		href: "/integrations/discord",
		icon: botMarks.discord,
		comingSoon: false,
	},
	{
		name: "Oh My Pi",
		description:
			"Connect Oh My Pi to LLM Gateway or DevPass, discover models, and run coding tasks from your terminal.",
		href: "/guides/oh-my-pi",
		icon: PiIcon,
		comingSoon: false,
	},
	{
		name: "DevPass Code",
		description:
			"Our open-source terminal coding agent built for LLM Gateway. One browser login, every model, no per-provider keys.",
		href: "/guides/devpass-code",
		icon: DevPassCodeIcon,
		comingSoon: false,
	},
	{
		name: "Mezair",
		description:
			"Use LLM Gateway with Mezair, the chat-first desktop workspace for repo-aware agent delivery — connect with one browser login.",
		href: "/guides/mezair",
		icon: MezairIcon,
		comingSoon: false,
	},
	{
		name: "Empryo",
		description:
			"Use LLM Gateway with Empryo, the graph-powered coding agent — one browser login for terminal, desktop, and headless runs.",
		href: "/guides/empryo",
		icon: EmpryoIcon,
		comingSoon: false,
	},
	{
		name: "Autohand Code",
		description:
			"Use LLM Gateway with Autohand Code for autonomous AI-powered coding in your terminal, IDE, and Slack.",
		href: "/guides/autohand",
		icon: AutohandIcon,
		comingSoon: false,
	},
	{
		name: "Claude Code",
		description:
			"Use LLM Gateway with Claude Code for AI-powered terminal assistance and coding.",
		href: "/guides/claude-code",
		icon: AnthropicIcon,
		comingSoon: false,
	},
	{
		name: "Grok Build",
		description:
			"Route supported chat in Grok Build (formerly Cursor) through LLM Gateway. Tab completion stays separate.",
		href: "https://docs.llmgateway.io/guides/grok-build",
		icon: CursorIcon,
		comingSoon: false,
		badge: "Chat",
	},
	{
		name: "Codex CLI",
		description:
			"Use LLM Gateway with OpenAI's Codex CLI for AI-powered terminal coding.",
		href: "/guides/codex-cli",
		icon: CodexIcon,
		comingSoon: false,
	},
	{
		name: "Cline",
		description:
			"Use LLM Gateway with Cline for AI-powered coding assistance in VS Code.",
		href: "https://docs.llmgateway.io/guides/cline",
		icon: ClineIcon,
		comingSoon: false,
	},
	{
		name: "Continue CLI",
		description:
			"Use LLM Gateway with Continue's open-source AI code assistant CLI.",
		href: "/guides/continue",
		icon: ContinueIcon,
		comingSoon: false,
	},
	{
		name: "Crush",
		description:
			"Use LLM Gateway with Charm's Crush coding agent for AI-powered terminal coding.",
		href: "/guides/crush",
		icon: CrushIcon,
		comingSoon: false,
	},
	{
		name: "GitHub Copilot app",
		description:
			"Use LLM Gateway as a model provider in GitHub's Copilot desktop app for agent sessions with any model.",
		href: "/guides/github-copilot",
		icon: GitHubCopilotIcon,
		comingSoon: false,
		badge: "BYOK",
	},
	{
		name: "Hermes Agent",
		description:
			"Use LLM Gateway with Nous Research's Hermes Agent for terminal-based AI coding.",
		href: "/guides/hermes-agent",
		icon: HermesIcon,
		comingSoon: false,
	},
	{
		name: "Kilo Code",
		description:
			"Use LLM Gateway with Kilo Code in VS Code for autonomous AI coding with built-in provider support.",
		href: "/guides/kilo-code",
		icon: KiloCodeIcon,
		comingSoon: false,
	},
	{
		name: "Kimi Code",
		description:
			"Use LLM Gateway with Kimi Code CLI for autonomous terminal-based AI coding.",
		href: "/guides/kimi-code",
		icon: KimiIcon,
		comingSoon: false,
	},
	{
		name: "MiMo Code",
		description:
			"Use LLM Gateway with MiMo Code CLI for autonomous terminal-based AI coding.",
		href: "/guides/mimocode",
		icon: MimoCodeIcon,
		comingSoon: false,
	},
	{
		name: "n8n",
		description:
			"Connect n8n workflow automation to LLM Gateway for AI-powered workflows.",
		href: "https://docs.llmgateway.io/guides/n8n",
		icon: N8nIcon,
		comingSoon: false,
	},
	{
		name: "OpenCode",
		description:
			"Use LLM Gateway with OpenCode CLI for AI-powered development workflows.",
		href: "/guides/opencode",
		icon: OpenCodeIcon,
		comingSoon: false,
	},
	{
		name: "OpenCode Desktop",
		description:
			"Use LLM Gateway with OpenCode Desktop app — connect via GUI, no config files needed.",
		href: "/guides/opencode-desktop",
		icon: OpenCodeIcon,
		comingSoon: false,
	},
	{
		name: "OpenClaw",
		description:
			"Use LLM Gateway with OpenClaw for AI-powered chat across Discord, WhatsApp, Telegram, and more.",
		href: "/guides/openclaw",
		icon: OpenClawIcon,
		comingSoon: false,
	},
	{
		name: "Pi",
		description:
			"Use LLM Gateway with Pi coding agent for AI-powered terminal coding with any model.",
		href: "/guides/pi",
		icon: PiIcon,
		comingSoon: false,
	},
	{
		name: "T3 Code",
		description:
			"Run Claude Code, Codex, and OpenCode through LLM Gateway from T3 Code's desktop, web, and mobile apps.",
		href: "/guides/t3codes",
		icon: T3CodeIcon,
		comingSoon: false,
	},
	{
		name: "VS Code",
		description:
			"Use your PAYG or DevPass key in Copilot Chat and agent mode with the official LLM Gateway native extension.",
		href: "https://docs.llmgateway.io/guides/vscode",
		icon: VSCodeIcon,
		comingSoon: false,
	},
];

function DevPlansCta() {
	return (
		<a
			href="https://devpass.llmgateway.io"
			target="_blank"
			rel="noopener noreferrer"
			className="group relative mb-10 block overflow-hidden rounded-2xl border border-border/60 bg-gradient-to-br from-background via-background to-muted/40 transition-all duration-500 hover:border-foreground/20 hover:shadow-[0_0_40px_-12px_rgba(0,0,0,0.15)] dark:hover:shadow-[0_0_40px_-12px_rgba(255,255,255,0.06)]"
		>
			<div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top_right,_var(--tw-gradient-stops))] from-foreground/[0.03] via-transparent to-transparent" />
			<div className="relative flex flex-col gap-8 p-8 sm:p-10 md:flex-row md:items-center md:justify-between md:gap-12">
				<div className="flex-1 space-y-4">
					<div className="flex items-center gap-3">
						<div className="flex h-10 w-10 items-center justify-center rounded-lg bg-foreground text-background">
							<Terminal className="h-5 w-5" strokeWidth={1.5} />
						</div>
						<h3 className="text-xl font-semibold tracking-tight sm:text-2xl">
							DevPass
						</h3>
						<Badge className="border-transparent bg-foreground/10 text-foreground text-[11px] font-medium tracking-wide uppercase">
							New
						</Badge>
					</div>
					<p className="max-w-lg text-[15px] leading-relaxed text-muted-foreground">
						One monthly allowance across Claude Code, Cline, compatible Grok
						Build chat models and other supported coding tools.
					</p>
					<div className="flex flex-wrap items-center gap-x-5 gap-y-2 pt-1 text-sm text-muted-foreground">
						<span className="flex items-center gap-1.5">
							<Zap className="h-3.5 w-3.5" />
							From $29/mo
						</span>
						<span className="hidden sm:inline text-border">|</span>
						<span className="flex items-center gap-1.5">
							<Sparkles className="h-3.5 w-3.5" />
							One coding key
						</span>
					</div>
				</div>
				<div className="shrink-0">
					<Button
						size="lg"
						className="pointer-events-none gap-2 rounded-lg px-6 text-sm font-medium"
						tabIndex={-1}
					>
						Get started
						<ArrowRight className="h-4 w-4 transition-transform duration-300 group-hover:translate-x-0.5" />
					</Button>
				</div>
			</div>
		</a>
	);
}

export function IntegrationCards() {
	return (
		<div>
			<DevPlansCta />
			<div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
				{integrations.map((integration) => {
					const isExternal = integration.href.startsWith("http");
					const cardContent = (
						<Card
							className={`relative h-full p-6 transition-all duration-300 ${
								integration.comingSoon
									? "opacity-60 cursor-not-allowed"
									: "hover:border-primary/50 hover:shadow-lg"
							}`}
						>
							{integration.comingSoon && (
								<Badge
									variant="secondary"
									className="absolute top-4 right-4 gap-1"
								>
									<Clock className="h-3 w-3" />
									Coming Soon
								</Badge>
							)}
							{integration.badge && !integration.comingSoon && (
								<Badge variant="outline" className="absolute top-4 right-4">
									{integration.badge}
								</Badge>
							)}
							<div className="flex items-start gap-4">
								<div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-muted">
									<integration.icon className="h-6 w-6" />
								</div>
								<div className="flex-1 space-y-2">
									<div className="flex items-center gap-2">
										<h3 className="font-semibold">{integration.name}</h3>
										{!integration.comingSoon && (
											<ArrowRight className="h-4 w-4 text-muted-foreground opacity-0 -translate-x-2 transition-all group-hover:opacity-100 group-hover:translate-x-0" />
										)}
									</div>
									<p className="text-sm text-muted-foreground leading-relaxed">
										{integration.description}
									</p>
								</div>
							</div>
						</Card>
					);

					if (integration.comingSoon) {
						return <div key={integration.name}>{cardContent}</div>;
					}

					if (isExternal) {
						return (
							<a
								key={integration.name}
								href={integration.href}
								target="_blank"
								rel="noopener noreferrer"
								className="group"
							>
								{cardContent}
							</a>
						);
					}

					return (
						<Link
							key={integration.name}
							href={integration.href as any}
							className="group"
						>
							{cardContent}
						</Link>
					);
				})}
			</div>
		</div>
	);
}
