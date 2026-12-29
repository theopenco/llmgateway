import Link from "next/link";
import { Suspense } from "react";

import { HeroRSC } from "@/components/landing/hero-rsc";

import { BotSettings } from "./settings";

export const metadata = {
	title: "Slack and Discord connections",
	robots: { index: false },
};
export default function Page() {
	return (
		<>
			<HeroRSC />
			<main className="mx-auto max-w-3xl space-y-7 px-5 py-12 sm:py-16">
				<header className="space-y-3">
					<h1 className="text-balance text-3xl font-semibold tracking-tight sm:text-4xl">
						Slack and Discord
					</h1>
					<p className="text-muted-foreground">
						Install once per channel. Each person connects their own project for
						private replies.{" "}
						<Link
							className="whitespace-nowrap underline underline-offset-4"
							href="https://docs.llmgateway.io/features/channel-bots"
						>
							Command guide
						</Link>
					</p>
				</header>
				<Suspense fallback={<p>Loading connections…</p>}>
					<BotSettings />
				</Suspense>
			</main>
		</>
	);
}
