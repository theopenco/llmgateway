"use client";

import {
	AppWindow,
	AudioLines,
	Bot,
	Gauge,
	ImageIcon,
	MessageSquare,
	Route,
	ShieldCheck,
	SquareTerminal,
	Video,
	Zap,
} from "lucide-react";
import Link from "next/link";
import { useRef, useSyncExternalStore } from "react";

import { ProviderLogo } from "@/components/landing/provider-logo";
import Logo from "@/lib/icons/Logo";
import { cn } from "@/lib/utils";

import { MARKETING_STATS } from "@llmgateway/shared";

import { AnimatedBeam } from "./animated-beam";

import type { ComponentProps, ReactNode, RefObject } from "react";

const sources = [
	{ label: "Apps", icon: AppWindow },
	{ label: "Agents", icon: Bot },
	{ label: "Coding tools", icon: SquareTerminal },
];

const capabilities = [
	{ label: "Routing & fallbacks", icon: Route },
	{ label: "Cost tracking", icon: Gauge },
	{ label: "Guardrails", icon: ShieldCheck },
	{ label: "Caching", icon: Zap },
];

const providers: {
	id: ComponentProps<typeof ProviderLogo>["provider"];
	name: string;
}[] = [
	{ id: "openai", name: "OpenAI" },
	{ id: "anthropic", name: "Anthropic" },
	{ id: "google-ai-studio", name: "Google" },
	{ id: "xai", name: "xAI" },
	{ id: "deepseek", name: "DeepSeek" },
	{ id: "mistral", name: "Mistral" },
];

const endpoints = [
	{ label: "Chat", icon: MessageSquare },
	{ label: "Images", icon: ImageIcon },
	{ label: "Video", icon: Video },
	{ label: "Speech", icon: AudioLines },
];

const frame =
	"relative z-10 rounded-xl border-2 border-blue-600/25 bg-card shadow-lg shadow-blue-600/10 dark:border-blue-400/25 dark:shadow-black/40";

function Eyebrow({ children }: { children: ReactNode }) {
	return (
		<p className="mb-2 text-center font-mono text-[10px] font-medium uppercase tracking-[0.18em] text-blue-700 dark:text-blue-300">
			{children}
		</p>
	);
}

function Group({
	ref,
	title,
	href,
	children,
}: {
	ref: RefObject<HTMLAnchorElement | null>;
	title: string;
	href: "/providers" | "/models";
	children: ReactNode;
}) {
	return (
		<Link
			ref={ref}
			href={href}
			className={cn(
				frame,
				"block p-3 transition-colors hover:border-blue-600/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:hover:border-blue-400/60",
			)}
		>
			<p className="mb-3 text-center text-sm font-semibold text-foreground">
				{title}
			</p>
			{children}
		</Link>
	);
}

const subscribe = () => () => {};

/**
 * Your stack, through LLM Gateway, out to every provider and modality.
 * Rendered after hydration: case A only shows with JavaScript, and leaving
 * it out of the HTML keeps the home page's text-to-markup ratio up.
 */
export function GatewayDiagram() {
	const hydrated = useSyncExternalStore(
		subscribe,
		() => true,
		() => false,
	);
	const containerRef = useRef<HTMLDivElement>(null);
	const gatewayRef = useRef<HTMLDivElement>(null);
	const sourceRefs = [
		useRef<HTMLDivElement>(null),
		useRef<HTMLDivElement>(null),
		useRef<HTMLDivElement>(null),
	];
	const providersRef = useRef<HTMLAnchorElement>(null);
	const endpointsRef = useRef<HTMLAnchorElement>(null);

	if (!hydrated) {
		return (
			<div aria-hidden className="h-[46.3rem] sm:h-[25rem] md:h-[20.75rem]" />
		);
	}

	return (
		<div
			ref={containerRef}
			className="relative flex flex-col items-center gap-10 sm:grid sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:items-center sm:gap-8 xl:gap-10"
		>
			<div className="relative z-10 w-full max-w-72 sm:w-auto sm:max-w-none">
				<Eyebrow>Your stack</Eyebrow>
				<div className="flex gap-2 sm:flex-col sm:gap-4">
					{sources.map(({ label, icon: Icon }, i) => (
						<div
							key={label}
							ref={sourceRefs[i]}
							className={cn(
								frame,
								"flex min-w-0 flex-1 flex-col items-center gap-2 px-2 py-3 text-center sm:w-28 sm:flex-none",
							)}
						>
							<span className="flex size-10 items-center justify-center rounded-full bg-blue-600 text-white shadow-sm dark:bg-blue-500">
								<Icon className="size-5" aria-hidden />
							</span>
							<span className="text-[13px] font-medium leading-tight text-foreground">
								{label}
							</span>
						</div>
					))}
				</div>
			</div>

			<div
				ref={gatewayRef}
				className={cn(
					frame,
					"w-full max-w-72 rounded-2xl border-blue-600/45 p-4 sm:max-w-none dark:border-blue-400/45",
				)}
			>
				<div className="mx-auto flex w-fit items-center gap-2 rounded-full border bg-background px-3 py-1.5 shadow-sm">
					<Logo className="size-5" />
					<span className="text-base font-semibold tracking-tight">
						LLM Gateway
					</span>
				</div>
				<p className="mt-2 text-center font-mono text-[10px] uppercase tracking-[0.18em] text-muted-foreground">
					One OpenAI-compatible API
				</p>
				<ul className="mt-3 space-y-2">
					{capabilities.map(({ label, icon: Icon }) => (
						<li
							key={label}
							className="flex items-center gap-2 rounded-full border border-blue-600/20 bg-blue-600/[0.04] px-3.5 py-2 text-sm font-medium text-foreground dark:border-blue-400/20 dark:bg-blue-400/[0.06]"
						>
							<Icon
								className="size-4 shrink-0 text-blue-600 dark:text-blue-400"
								aria-hidden
							/>
							{label}
						</li>
					))}
				</ul>
			</div>

			<div className="relative z-10 flex w-full max-w-72 flex-col gap-3 sm:w-auto sm:max-w-none sm:gap-4">
				<Group
					ref={providersRef}
					href="/providers"
					title={`${MARKETING_STATS.providers} providers`}
				>
					<ul className="grid grid-cols-6 gap-1.5 sm:grid-cols-3">
						{providers.map((provider) => (
							<li
								key={provider.id}
								title={provider.name}
								className="flex aspect-square items-center justify-center rounded-lg border bg-background sm:size-13"
							>
								<ProviderLogo
									provider={provider.id}
									className="size-5 object-contain sm:size-7"
								/>
								<span className="sr-only">{provider.name}</span>
							</li>
						))}
					</ul>
				</Group>
				<Group
					ref={endpointsRef}
					href="/models"
					title={`${MARKETING_STATS.models} models`}
				>
					<ul className="grid grid-cols-2 gap-1.5">
						{endpoints.map(({ label, icon: Icon }) => (
							<li
								key={label}
								className="flex items-center gap-1.5 rounded-lg border bg-background px-2.5 py-2 text-xs font-medium text-muted-foreground"
							>
								<Icon className="size-4 text-foreground" aria-hidden />
								{label}
							</li>
						))}
					</ul>
				</Group>
			</div>

			{sourceRefs.map((ref, i) => (
				<AnimatedBeam
					key={sources[i].label}
					containerRef={containerRef}
					fromRef={ref}
					toRef={gatewayRef}
					pathColor="rgb(37 99 235)"
					pathOpacity={0.25}
					gradientStartColor="#2563eb"
					gradientStopColor="#38bdf8"
					delay={i * 0.4}
				/>
			))}
			{[providersRef, endpointsRef].map((ref, i) => (
				<AnimatedBeam
					key={i}
					containerRef={containerRef}
					fromRef={gatewayRef}
					toRef={ref}
					pathColor="rgb(37 99 235)"
					pathOpacity={0.25}
					gradientStartColor="#2563eb"
					gradientStopColor="#38bdf8"
					delay={(i + 3) * 0.4}
				/>
			))}
		</div>
	);
}
