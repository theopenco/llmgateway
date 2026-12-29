import { BotPage } from "@/components/integrations/bot-page";

const title = "LLM Gateway Slack bot";
const description =
	"Add the LLM Gateway Slack bot to a channel. Ask questions, check usage and generate images, audio and video with your own project credits.";
const url = "https://llmgateway.io/integrations/slack";
export const metadata = {
	title,
	description,
	alternates: { canonical: url },
	openGraph: { title, description, url, type: "website" },
	twitter: { card: "summary_large_image", title, description },
};
export default function Page() {
	return <BotPage platform="slack" />;
}
