import {
	AudioLines,
	Film,
	Folder,
	ImagePlus,
	MessageSquare,
	PenTool,
	Scale,
	ScrollText,
	Users,
} from "lucide-react";

import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import {
	ProductClosingCta,
	ProductFeatureGrid,
	ProductHero,
	ProductScreenshot,
	productJsonLd,
} from "@/components/products/product-sections";
import { getConfig } from "@/lib/config-server";

import { MARKETING_STATS } from "@llmgateway/shared/marketing";

import type { Metadata } from "next";

const title = "Lounge — AI Chat and Creative Studios";
const description =
	"Lounge combines multi-model chat, media generation, decision models, and shared project context. Optional memberships start at $9/month.";

export const metadata: Metadata = {
	title,
	description,
	alternates: { canonical: "/products/lounge" },
	openGraph: {
		title,
		description,
		url: "https://llmgateway.io/products/lounge",
		type: "website",
	},
};

const studios = [
	{
		icon: MessageSquare,
		title: "Chat",
		description: `Choose from ${MARKETING_STATS.chatModels} chat models across Lounge plans. Switch mid-conversation, fork a chat, or share a read-only snapshot.`,
	},
	{
		icon: Users,
		title: "Group Chat",
		description:
			"Choose two to five models to discuss a topic. They respond in turn over five messages per round. Use comparison mode for independent replies side by side.",
	},
	{
		icon: ImagePlus,
		title: "Image Studio",
		description:
			"Generate images from prompts and compare outputs in a grid. Use a reference image with models that support edits.",
	},
	{
		icon: Film,
		title: "Video Studio",
		description:
			"Create clips and preview them inline. Resolution, duration, and audio options depend on the model.",
	},
	{
		icon: AudioLines,
		title: "Audio Studio",
		description:
			"Turn text into speech. Choose a voice, adjust supported audio settings, and download the result.",
	},
	{
		icon: Scale,
		title: "Decision Studio",
		description:
			"Ask a yes/no, pick-one, or rating question and get a typed answer with probabilities.",
	},
	{
		icon: PenTool,
		title: "Canvas",
		description:
			"Build UIs from JSON specs with a live preview, then export the result to PDF or PNG.",
	},
	{
		icon: Folder,
		title: "Projects",
		description:
			"Keep related chats together with shared instructions, reference files, and memories.",
	},
	{
		icon: ScrollText,
		title: "Skills",
		description:
			"Reusable instruction sets that shape how models respond — apply them to any conversation.",
	},
];

export default function LoungeProductPage() {
	const config = getConfig();
	const jsonLd = productJsonLd({
		slug: "lounge",
		name: "Lounge",
		description,
	});

	return (
		<>
			{jsonLd.map((schema, i) => (
				<script
					key={i}
					type="application/ld+json"
					// eslint-disable-next-line @eslint-react/dom/no-dangerously-set-innerhtml
					dangerouslySetInnerHTML={{ __html: JSON.stringify(schema) }}
				/>
			))}
			<Navbar />
			<main className="min-h-screen bg-background">
				<ProductHero
					accent="amber"
					eyebrow="Product · Lounge"
					title="One workspace for chat and creation."
					subtitle="The members' lounge for AI."
					description="Compare replies, generate images, video, and speech, and run group chats. Memberships start at $9/month. Plus and Pro include frontier chat models."
					ctas={[
						{
							label: "Open Lounge",
							href: config.playgroundUrl,
							external: true,
						},
						{
							label: "See membership pricing",
							href: `${config.playgroundUrl}/pricing`,
							external: true,
							variant: "outline",
						},
					]}
					stats={[
						{ value: MARKETING_STATS.chatModels, label: "Chat models" },
						{ value: "3", label: "Membership tiers" },
						{ value: "$9/mo", label: "Starting price" },
					]}
				/>

				<div className="mx-auto max-w-6xl space-y-24 px-6 py-20 md:space-y-36 md:py-28">
					<section className="space-y-24 md:space-y-32">
						<ProductScreenshot
							slug="playground"
							alt="Lounge chat with multiple frontier AI models"
							title="One chat for every model"
							description="Claude Opus, GPT-5, Gemini Pro, and Grok in a single conversation view — with real-time usage and per-message cost."
						/>
						<ProductScreenshot
							slug="image-studio"
							alt="Lounge Image Studio generating images with multiple AI models"
							title="Image Studio"
							description="Generate and edit images with multiple providers and compare outputs side by side with adjustable settings."
						/>
						<ProductScreenshot
							slug="video-studio"
							alt="Lounge Video Studio generating AI videos"
							title="Video Studio"
							description="Create AI-generated videos with Sora, Veo, Kling, and more — resolution, duration, and audio options in one interface."
						/>
						<ProductScreenshot
							slug="audio-studio"
							alt="Lounge Audio Studio generating speech from text"
							title="Audio Studio"
							description="Text to speech with ElevenLabs, OpenAI, and Gemini voices — pick a voice, generate, and download."
						/>
						<ProductScreenshot
							slug="decision-studio"
							alt="Lounge Decision Studio answering typed questions with probabilities"
							title="Decision Studio"
							description="Decision models answer yes/no, pick-one, and rating questions about any text or image with calibrated probabilities — compare GPT-6 Luna, Microsoft-Decision-1, and Jev on the same input."
						/>
					</section>

					<ProductFeatureGrid
						title="Everything in the Lounge"
						features={studios}
						columns={4}
					/>
				</div>

				<ProductClosingCta
					accent="amber"
					title="Take a seat in the Lounge"
					description="Memberships start at $9/month. Refund the latest active membership payment within 14 days if you have used less than 10% of its credits."
					ctas={[
						{
							label: "Open Lounge",
							href: config.playgroundUrl,
							external: true,
						},
					]}
				/>
			</main>
			<Footer />
		</>
	);
}
