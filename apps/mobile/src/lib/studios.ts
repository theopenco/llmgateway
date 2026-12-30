import type { IconName } from "@/components/ui";

/** Everything the Lounge can do beyond chat, as the web app lists it. */
export const studios = [
	{
		route: "ImageStudio",
		title: "Image Studio",
		short: "Image",
		icon: "image",
	},
	{
		route: "VideoStudio",
		title: "Video Studio",
		short: "Video",
		icon: "video",
	},
	{
		route: "AudioStudio",
		title: "Audio Studio",
		short: "Audio",
		icon: "audio",
	},
	{ route: "VoiceCalls", title: "Voice calls", short: "Voice", icon: "phone" },
	{
		route: "GroupConversation",
		title: "Group discussion",
		short: "Group",
		icon: "group",
	},
	{
		route: "Comparison",
		title: "Compare models",
		short: "Compare",
		icon: "compare",
	},
	{ route: "Canvas", title: "Canvas", short: "Canvas", icon: "canvas" },
	{
		route: "DecisionStudio",
		title: "Decision Studio",
		short: "Decide",
		icon: "decide",
	},
	{
		route: "Transcription",
		title: "Live transcription",
		short: "Transcribe",
		icon: "transcript",
	},
	{ route: "Projects", title: "Projects", short: "Projects", icon: "folder" },
	{ route: "Skills", title: "Skills", short: "Skills", icon: "skills" },
	{ route: "Escape", title: "Sandbox Escape", short: "Escape", icon: "escape" },
] as const satisfies readonly {
	route: string;
	title: string;
	short: string;
	icon: IconName;
}[];

export type StudioRoute = (typeof studios)[number]["route"];
