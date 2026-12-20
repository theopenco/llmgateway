export interface TestimonialTweet {
	author: {
		name: string;
		handle: string;
		avatarUrl: string;
		verified: boolean;
	};
	/** The tweet's text; parts with an `href` are its mentions and links. */
	body: { text: string; href?: string }[];
}

// Copies of public tweets. Fetching them live left every card empty whenever
// X's tweet API refused requests.
export const TESTIMONIAL_TWEETS = {
	"2082200259560702374": {
		author: {
			name: "Marc-André Moreau",
			handle: "awakecoding",
			avatarUrl:
				"https://pbs.twimg.com/profile_images/1841178836286803970/aV__iVxp_normal.jpg",
			verified: true,
		},
		body: [
			{ text: "I found exactly what I was looking for: an " },
			{ text: "@llmgateway", href: "https://x.com/llmgateway" },
			{
				text: " DevPass MAX subscription that gives me 3X the amount of tokens for what I would normally pay with regular API pricing. There's a weekly limit for premium models, but that's the only limitation!  ",
			},
			{ text: "devpass.llmgateway.io", href: "https://devpass.llmgateway.io/" },
		],
	},
	"1970126770205757516": {
		author: {
			name: "pxng0lin",
			handle: "pxng0lin",
			avatarUrl:
				"https://pbs.twimg.com/profile_images/2128899524315774976/Njj43ePl_normal.jpg",
			verified: false,
		},
		body: [
			{ text: "@llmgateway", href: "https://x.com/llmgateway" },
			{
				text: " is my new OpenRouter.\n\nThe total models are less, but I luv the integration with my projects, the response and hell from the team and the cost (or rather lack of) to use it with Claude.\n\nI'm currently on $0.44 spending running my workflow with Claude Code! Win!",
			},
		],
	},
	"1967955025315106997": {
		author: {
			name: "nader dabit",
			handle: "dabit3",
			avatarUrl:
				"https://pbs.twimg.com/profile_images/1951619597695672321/c1FsysWP_normal.jpg",
			verified: true,
		},
		body: [
			{ text: "LLM Gateway - the Open Source Alternative of OpenRouter " },
			{ text: "@llmgateway", href: "https://x.com/llmgateway" },
			{ text: " feat. " },
			{ text: "@smakosh", href: "https://x.com/smakosh" },
			{ text: " and " },
			{ text: "@steebchen", href: "https://x.com/steebchen" },
			{ text: " " },
			{
				text: "x.com/i/broadcasts/1…",
				href: "https://x.com/i/broadcasts/1YpKkkPdYgAKj",
			},
		],
	},
	"1958630967700079065": {
		author: {
			name: "Stormix",
			handle: "stormix_dev",
			avatarUrl:
				"https://pbs.twimg.com/profile_images/2069007380671528960/xMU-JhMl_normal.jpg",
			verified: true,
		},
		body: [
			{ text: "Known " },
			{ text: "@steebchen", href: "https://x.com/steebchen" },
			{ text: " and " },
			{ text: "@smakosh", href: "https://x.com/smakosh" },
			{
				text: " for 8+ years! They’ve always shipped great stuff. Their latest project ",
			},
			{ text: "@llmgateway", href: "https://x.com/llmgateway" },
			{ text: " is no exception 🚀" },
		],
	},
	"1963180228991164808": {
		author: {
			name: "OpenAlternative",
			handle: "ossalternative",
			avatarUrl:
				"https://pbs.twimg.com/profile_images/1775860711815516160/AvboBFX9_normal.jpg",
			verified: true,
		},
		body: [
			{ text: "🚀 Just published: LLM Gateway " },
			{ text: "@llmgateway", href: "https://x.com/llmgateway" },
			{
				text: " — Unified API for all LLM providers with analytics\n\nRoute, manage, and analyze LLM requests across multiple providers with one API. Compatible with OpenAI format, includes usage analytics...\n\n",
			},
			{
				text: "openalternative.co/llm-gateway",
				href: "https://openalternative.co/llm-gateway",
			},
		],
	},
	"1969173545419767811": {
		author: {
			name: "Andy T",
			handle: "Andy_AJT",
			avatarUrl:
				"https://pbs.twimg.com/profile_images/2080234399493189632/DSzvb0lY_normal.jpg",
			verified: true,
		},
		body: [
			{
				text: "Wow. What a night, incredible builders, incredible venue & incredible team. The AI Hack Night was a complete success! Feeling incredibly grateful to ",
			},
			{ text: "@charlierward", href: "https://x.com/charlierward" },
			{ text: " for donating his space and " },
			{ text: "@llmgateway", href: "https://x.com/llmgateway" },
			{ text: "  for making it so easy for us to hack with any model." },
		],
	},
	"1951594045824024934": {
		author: {
			name: "Tanay Vaswani",
			handle: "iTanayVaswani",
			avatarUrl:
				"https://pbs.twimg.com/profile_images/2112972029846814720/zpvgHTqU_normal.jpg",
			verified: true,
		},
		body: [
			{
				text: "List 10 great open-source repositories 👇🏻\n\nI will go first:\n- ",
			},
			{ text: "@calcom", href: "https://x.com/calcom" },
			{ text: "\n- " },
			{ text: "@mail0dotcom", href: "https://x.com/mail0dotcom" },
			{ text: "\n- " },
			{ text: "@cap", href: "https://x.com/cap" },
			{ text: "\n- " },
			{ text: "@documenso", href: "https://x.com/documenso" },
			{ text: "\n- " },
			{ text: "@aisdk", href: "https://x.com/aisdk" },
			{ text: " (by " },
			{ text: "@vercel", href: "https://x.com/vercel" },
			{ text: ")\n- " },
			{ text: "@onyx_dot_app", href: "https://x.com/onyx_dot_app" },
			{ text: "\n- " },
			{ text: "@daytonaio", href: "https://x.com/daytonaio" },
			{ text: "\n- " },
			{ text: "@langfuse", href: "https://x.com/langfuse" },
			{ text: "\n- " },
			{ text: "@llmgateway", href: "https://x.com/llmgateway" },
			{ text: "\n- " },
			{ text: "@qdrant_engine", href: "https://x.com/qdrant_engine" },
		],
	},
	"1958469139632464022": {
		author: {
			name: "Developer DAO (🧱, 🚀)",
			handle: "developer_dao",
			avatarUrl:
				"https://pbs.twimg.com/profile_images/1762506843098595328/cI51manM_normal.png",
			verified: true,
		},
		body: [
			{ text: "Here's this week's DevDetails on " },
			{ text: "@llmgateway", href: "https://x.com/llmgateway" },
		],
	},
} satisfies Record<string, TestimonialTweet>;

export type TestimonialTweetId = keyof typeof TESTIMONIAL_TWEETS;

export const TESTIMONIAL_TWEET_IDS: TestimonialTweetId[] = [
	"1951594045824024934",
];
