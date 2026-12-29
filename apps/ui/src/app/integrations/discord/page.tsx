import { BotPage } from "@/components/integrations/bot-page";

export const metadata = {
	title: "LLM Gateway Discord app",
	description:
		"Add the LLM Gateway Discord app to a channel. Ask questions, check usage and generate images, audio and video with your own project credits.",
	alternates: { canonical: "https://llmgateway.io/integrations/discord" },
};
export default function Page() {
	return <BotPage platform="discord" />;
}
