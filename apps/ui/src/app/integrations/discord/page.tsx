import { BotPage } from "@/components/integrations/bot-page";

const title = "LLM Gateway Discord app";
const description =
	"Add the LLM Gateway Discord app to a channel. Ask questions, check usage and generate images, audio and video with your own project credits.";
const url = "https://llmgateway.io/integrations/discord";
export const metadata = {
	title,
	description,
	alternates: { canonical: url },
	openGraph: { title, description, url, type: "website" },
	twitter: { card: "summary_large_image", title, description },
};
export default function Page() {
	return <BotPage platform="discord" />;
}
