import { Suspense } from "react";

import Footer from "@/components/landing/footer";
import { HeroRSC } from "@/components/landing/hero-rsc";
import { AllModels } from "@/components/models/all-models";
import { fetchDirectoryProviders, fetchModels } from "@/lib/fetch-models";
import { pageTitle } from "@/lib/page-title";

export const metadata = {
	title: pageTitle("Tool-Calling Models - AI Models with Function Calling"),
	description:
		"Browse and compare AI models with tool and function calling support. Build agentic applications with models that can call APIs and execute functions.",
	openGraph: {
		title: "Tool-Calling Models - AI Models with Function Calling",
		description:
			"Browse and compare AI models with tool calling. Build agentic applications with function-calling capable LLMs.",
		type: "website",
	},
};

export default async function ToolsModelsPage() {
	const [models, providers] = await Promise.all([
		fetchModels(),
		fetchDirectoryProviders(),
	]);

	return (
		<Suspense>
			<AllModels
				footer={<Footer />}
				models={models}
				providers={providers}
				title="Tool-Calling Models"
				description="Models with function and tool calling support for building agentic applications"
				categoryFilter="tools"
			>
				<HeroRSC sticky={false} />
			</AllModels>
		</Suspense>
	);
}
