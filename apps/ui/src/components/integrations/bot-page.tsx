import {
	ArrowUpRight,
	Hash,
	LockKeyhole,
	Terminal,
	AudioLines as WaveIcon,
} from "lucide-react";
import Image from "next/image";
import Link from "next/link";

import Footer from "@/components/landing/footer";
import { HeroRSC } from "@/components/landing/hero-rsc";
import { Button } from "@/lib/components/button";

import { botMarks, botNames, type BotPlatform } from "./bot-marks";

export function BotPage({ platform }: { platform: BotPlatform }) {
	const slack = platform === "slack";
	const Mark = botMarks[platform];
	const name = botNames[platform];
	const examples = slack
		? [
				[
					"usage 7d by model",
					"See which models handled the most requests over seven UTC dates.",
				],
				[
					"credits",
					"Check the organization balance if you’re an owner or admin.",
				],
				[
					"audio Welcome to the launch briefing.",
					"Turn a sentence into a voice clip you can play in Slack.",
				],
			]
		: [
				[
					"image An observatory on a floating island",
					"See the image in your private reply.",
				],
				[
					"video A telescope turns toward the stars",
					"Get a five-second clip in the same reply when it’s ready.",
				],
				[
					"usage today",
					"Check the requests, tokens and costs you can see today.",
				],
			];
	return (
		<>
			<HeroRSC />
			<main className="mx-auto max-w-6xl px-5 pb-24 sm:px-8">
				<section className="grid items-center gap-12 py-16 md:py-24 lg:grid-cols-2 lg:gap-16">
					<div>
						<div className="mb-6 flex items-center gap-3 text-sm font-medium">
							<Mark
								className={
									"size-7 " +
									(slack ? "" : "text-[#5865f2] dark:text-indigo-400")
								}
							/>
							LLM Gateway for {name}
						</div>
						<h1 className="text-balance text-5xl font-semibold tracking-[-0.055em] sm:text-6xl">
							{slack
								? "Ask from Slack. Keep costs in view."
								: "Give your Discord server a creative studio."}
						</h1>
						<p className="mt-6 max-w-md text-pretty text-lg leading-relaxed text-muted-foreground">
							{slack
								? "Check usage, pick a model or turn a launch note into audio. Everyone uses their own project and gets a private reply."
								: "Make images, voice clips and videos with a slash command. Each member chooses a model and uses their own project credits."}
						</p>
						<div className="mt-8 flex flex-wrap items-center gap-4">
							<Button size="lg" asChild>
								<Link
									href={
										slack ? "/bots?platform=slack" : "/bots?platform=discord"
									}
								>
									Add to {name}
									<ArrowUpRight />
								</Link>
							</Button>
							<Link
								className="text-sm font-medium underline-offset-4 hover:underline"
								href="https://docs.llmgateway.io/learn/channel-bots"
							>
								Setup guide
							</Link>
						</div>
					</div>
					<div
						className={
							"relative isolate overflow-hidden rounded-[2rem] border p-5 py-12 sm:p-10 sm:py-20 " +
							(slack ? "bg-[#421638]" : "bg-[#272669]")
						}
					>
						<div
							aria-hidden
							className="absolute inset-0 -z-10"
							style={{
								background: slack
									? "radial-gradient(ellipse at bottom left,#ef8366,transparent 65%), radial-gradient(ellipse at top right,#ae4785,transparent 70%)"
									: "radial-gradient(ellipse at bottom left,#72dcec,transparent 65%), radial-gradient(ellipse at top right,#8763f9,transparent 76%)",
							}}
						/>
						<div className="rounded-2xl border border-white/20 bg-background p-5 shadow-2xl sm:p-7">
							<div className="mb-6 flex items-center gap-2 border-b pb-4 font-semibold">
								<Hash className="size-4" />
								{slack ? "launch" : "worldbuilding"}
								<span className="ml-auto text-xs font-normal text-muted-foreground">
									Example
								</span>
							</div>
							<p className="font-mono text-sm leading-6">
								<span className="rounded bg-sky-500/10 px-1.5 py-1 font-semibold text-sky-700 dark:text-sky-300">
									/llmgateway
								</span>{" "}
								{slack
									? "Write a five-word launch headline about private replies."
									: "image A green glass lighthouse at dusk"}
							</p>
							<div className="mt-8 flex items-center gap-2 text-sm font-semibold">
								<WaveIcon className="size-5" /> LLM Gateway
							</div>
							{slack ? (
								<p className="mt-2 text-xl font-medium tracking-tight">
									One channel. Your answers, privately.
								</p>
							) : (
								<Image
									src="/integrations/discord-lighthouse.webp"
									alt="A lighthouse built from green glass, lit against a dusk sky"
									width={960}
									height={600}
									priority
									className="mt-3 w-full rounded-xl"
								/>
							)}
							<div className="mt-5 flex items-center gap-1.5 text-xs text-muted-foreground">
								<LockKeyhole className="size-3" />
								Only visible to you
							</div>
						</div>
					</div>
				</section>
				<section className="border-t py-14">
					<h2 className="text-3xl font-semibold tracking-tight">
						Try it in your channel
					</h2>
					<p className="mt-3 text-muted-foreground">
						Start with <code>/llmgateway</code>. To pick a model, put{" "}
						<code>--model</code> and its{" "}
						<Link href="/models" className="underline underline-offset-4">
							catalog ID
						</Link>{" "}
						before the prompt.
					</p>
					<div className="mt-8 grid gap-6 md:grid-cols-3">
						{examples.map(([text, desc]) => (
							<div key={text} className="border-l-2 pl-5">
								<Terminal className="mb-4 size-5 text-muted-foreground" />
								<code className="text-sm font-medium">{text}</code>
								<p className="mt-3 text-sm leading-relaxed text-muted-foreground">
									{desc}
								</p>
							</div>
						))}
					</div>
				</section>
				<section className="grid gap-8 border-t py-12 md:grid-cols-2">
					<div>
						<h2 className="text-xl font-semibold">No shared channel balance</h2>
						<p className="mt-2 leading-relaxed text-muted-foreground">
							Connect a project key on LLM Gateway. Paste only the one-time code
							into the slash command. Usage and credit checks use{" "}
							<Link href="/mcp" className="underline underline-offset-4">
								MCP
							</Link>{" "}
							without a model charge.
						</p>
					</div>
					<div>
						<h2 className="text-xl font-semibold">
							Airside alerts for your provider
						</h2>
						<p className="mt-2 leading-relaxed text-muted-foreground">
							Opt in to channel-wide warnings when a model mapping hits 40%
							errors over four hours. Only credit traffic counts, with at least
							250 requests and no retried errors.
						</p>
					</div>
				</section>
			</main>
			<Footer />
		</>
	);
}
