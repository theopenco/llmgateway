import { BotPage } from "@/components/integrations/bot-page";

export const metadata = {
	title: "LLM Gateway Slack bot",
	description:
		"Add the LLM Gateway Slack bot to a channel. Ask questions, check usage and generate images, audio and video with your own project credits.",
	alternates: { canonical: "https://llmgateway.io/integrations/slack" },
};
export default function Page() {
	return <BotPage platform="slack" />;
}
