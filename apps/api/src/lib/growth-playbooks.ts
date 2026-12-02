import type { GrowthChannel, GrowthSequenceStep } from "@llmgateway/db";

export interface PlaybookTarget {
	key: string;
	name: string;
	url: string;
	category: string;
	notes?: string;
}

export interface GrowthPlaybook {
	key: string;
	name: string;
	channel: GrowthChannel;
	goal: string;
	utmCampaign: string;
	sequence: GrowthSequenceStep[];
	targets: PlaybookTarget[];
}

/**
 * Variables filled in when an email is composed: {{firstName}}, {{company}},
 * {{name}} (the prospect: newsletter, podcast or company), {{personalization}}
 * (one line written per prospect), {{link}} (llmgateway.io with the campaign
 * UTM tags) and {{sender}}.
 */
export const TEMPLATE_VARIABLES = [
	"firstName",
	"company",
	"name",
	"personalization",
	"link",
	"sender",
] as const;

const enterpriseSequence: GrowthSequenceStep[] = [
	{
		delayDays: 0,
		subject: "model provider sprawl",
		body: `Hi {{firstName}},

{{personalization}}

Teams running AI features on more than one model provider usually hit the same wall: a key and a bill per provider, no single view of spend per feature, and an outage at one provider taking the feature down with it.

LLM Gateway puts every major model behind one OpenAI-compatible API, with spend limits per team, automatic fallback between providers, and audit logs. It is open source, so {{company}} can also run it in its own cloud.

Worth a look?

{{sender}}`,
	},
	{
		delayDays: 3,
		subject: "when a provider goes down",
		body: `Hi {{firstName}},

Different angle from my last note. When one model provider has a bad hour, most teams find out from their users.

The gateway routes each request to a healthy provider for the same model and retries elsewhere when one fails, so the feature stays up without code changes. Live uptime per model and provider is public here: {{link}}

Would that be useful for {{company}}?

{{sender}}`,
	},
	{
		delayDays: 5,
		subject: "cost per feature",
		body: `Hi {{firstName}},

One thing teams tell us they lack is cost per feature: which product surface, team or customer is driving model spend.

Every request through the gateway is tagged and priced, so finance gets one invoice and engineering gets spend by project, key and model. If it helps, I can set up a free workspace so your team can point one service at it and see the numbers.

Open to that?

{{sender}}`,
	},
	{
		delayDays: 7,
		subject: "closing the loop",
		body: `Hi {{firstName}},

I have not heard back, so I will assume model routing is not a priority for {{company}} right now and stop here.

If that changes, reply to this thread and I will pick it up. Docs are at {{link}} in the meantime.

{{sender}}`,
	},
];

const newsletterSequence: GrowthSequenceStep[] = [
	{
		delayDays: 0,
		subject: "a tool for {{name}} readers",
		body: `Hi {{firstName}},

{{personalization}}

Your readers build with LLMs, so this may fit an upcoming issue: LLM Gateway is an open-source, OpenAI-compatible API for 300+ models with routing, fallback and cost tracking, plus live uptime and price comparisons across providers at {{link}}

Happy to send a 50-word blurb and a free credit code for {{name}} readers. If you only run paid placements, could you share your rates?

{{sender}}`,
	},
	{
		delayDays: 4,
		subject: "data for an issue",
		body: `Hi {{firstName}},

Following up with something more useful than a pitch: we track price and uptime for every model across providers. If you ever want numbers for a story (which provider is cheapest for a given model this week, who had the most downtime), I can pull them for you.

{{sender}}`,
	},
	{
		delayDays: 7,
		subject: "last note",
		body: `Hi {{firstName}},

I will stop here. If a slot opens up for {{name}}, or you want the data I mentioned, just reply.

{{sender}}`,
	},
];

const podcastSequence: GrowthSequenceStep[] = [
	{
		delayDays: 0,
		subject: "guest idea for {{name}}",
		body: `Hi {{firstName}},

{{personalization}}

Guest idea: what we learned routing traffic across 300+ models and dozens of providers. Topics your listeners might like:

- why the same model differs in price and latency from one provider to the next
- what actually fails in production (rate limits, silent truncation, provider outages) and how fallback handles it
- running an open-source gateway in your own cloud

I can come with real numbers. Would one of these fit {{name}}?

{{sender}}`,
	},
	{
		delayDays: 6,
		subject: "re: guest idea",
		body: `Hi {{firstName}},

One more angle in case it fits better: a live teardown of how a coding agent spends tokens, with the cost per task broken down by model. Happy to adapt to your format.

{{sender}}`,
	},
];

const partnerSequence: GrowthSequenceStep[] = [
	{
		delayDays: 0,
		subject: "{{name}} + llm gateway",
		body: `Hi {{firstName}},

{{personalization}}

A growing number of {{name}} users already point it at LLM Gateway, which gives them 300+ models through one OpenAI-compatible endpoint. We would like to make that easier and send people your way too:

- we publish a {{name}} setup guide and feature it in our dashboard and docs
- you list LLM Gateway as a provider or in your docs
- we fund free credits for your users to try it

Worth a quick chat?

{{sender}}`,
	},
	{
		delayDays: 5,
		subject: "re: {{name}} + llm gateway",
		body: `Hi {{firstName}},

To make this low effort on your side: we can write the guide and the docs PR ourselves and send it for your review. Interested?

{{sender}}`,
	},
];

const t = (
	key: string,
	name: string,
	url: string,
	category: string,
	notes?: string,
): PlaybookTarget => ({ key, name, url, category, notes });

export const GROWTH_PLAYBOOKS: GrowthPlaybook[] = [
	{
		key: "enterprise-cold-email",
		name: "Enterprise cold email",
		channel: "cold_email",
		goal: "Book discovery calls with platform and AI engineering leads at companies shipping LLM features.",
		utmCampaign: "enterprise-outbound",
		sequence: enterpriseSequence,
		targets: [],
	},
	{
		key: "ai-newsletters",
		name: "AI and developer newsletters",
		channel: "newsletter",
		goal: "Get featured or listed in newsletters our buyers read; sponsor the ones with the best cost per signup.",
		utmCampaign: "newsletter",
		sequence: newsletterSequence,
		targets: [
			t("tldr-ai", "TLDR AI", "https://tldr.tech/ai", "AI news"),
			t(
				"tldr-webdev",
				"TLDR Web Dev",
				"https://tldr.tech/webdev",
				"Developers",
			),
			t("rundown-ai", "The Rundown AI", "https://www.therundown.ai", "AI news"),
			t(
				"bens-bites",
				"Ben's Bites",
				"https://www.bensbites.com",
				"AI builders",
			),
			t(
				"superhuman-ai",
				"Superhuman AI",
				"https://www.superhuman.ai",
				"AI news",
			),
			t(
				"the-neuron",
				"The Neuron",
				"https://www.theneurondaily.com",
				"AI news",
			),
			t("alphasignal", "AlphaSignal", "https://alphasignal.ai", "AI engineers"),
			t(
				"latent-space",
				"Latent Space",
				"https://www.latent.space",
				"AI engineers",
			),
			t("import-ai", "Import AI", "https://jack-clark.net", "AI research"),
			t(
				"the-batch",
				"The Batch",
				"https://www.deeplearning.ai/the-batch/",
				"AI news",
			),
			t(
				"last-week-in-ai",
				"Last Week in AI",
				"https://lastweekin.ai",
				"AI news",
			),
			t(
				"interconnects",
				"Interconnects",
				"https://www.interconnects.ai",
				"AI research",
			),
			t("unwind-ai", "Unwind AI", "https://www.theunwindai.com", "AI builders"),
			t("ai-tidbits", "AI Tidbits", "https://www.aitidbits.ai", "AI builders"),
			t(
				"pragmatic-engineer",
				"The Pragmatic Engineer",
				"https://newsletter.pragmaticengineer.com",
				"Engineering leaders",
			),
			t(
				"console-dev",
				"Console.dev",
				"https://console.dev",
				"Developer tools",
				"Reviews developer tools; submit via their site.",
			),
			t(
				"changelog-news",
				"Changelog News",
				"https://changelog.com/news",
				"Developers",
			),
			t(
				"javascript-weekly",
				"JavaScript Weekly",
				"https://javascriptweekly.com",
				"JavaScript",
			),
			t("node-weekly", "Node Weekly", "https://nodeweekly.com", "JavaScript"),
			t("bytes", "Bytes", "https://bytes.dev", "JavaScript"),
			t(
				"react-status",
				"React Status",
				"https://react.statuscode.com",
				"JavaScript",
			),
			t(
				"python-weekly",
				"Python Weekly",
				"https://www.pythonweekly.com",
				"Python",
			),
			t("golang-weekly", "Golang Weekly", "https://golangweekly.com", "Go"),
			t(
				"devops-weekly",
				"DevOps Weekly",
				"https://www.devopsweekly.com",
				"Platform teams",
			),
			t("pointer", "Pointer", "https://www.pointer.io", "Engineering leaders"),
			t(
				"hacker-newsletter",
				"Hacker Newsletter",
				"https://hackernewsletter.com",
				"Developers",
			),
			t("data-elixir", "Data Elixir", "https://dataelixir.com", "Data and ML"),
		],
	},
	{
		key: "directories",
		name: "Launch and AI directories",
		channel: "directory",
		goal: "List LLM Gateway, DevPass and the MCP server everywhere developers compare AI tools.",
		utmCampaign: "directory",
		sequence: [],
		targets: [
			t(
				"product-hunt",
				"Product Hunt",
				"https://www.producthunt.com",
				"Launch",
				"Plan each launch three weeks ahead; launch Tue to Thu at 12:01 AM PT.",
			),
			t(
				"devhunt",
				"DevHunt",
				"https://devhunt.org",
				"Launch",
				"Developer-tool launches.",
			),
			t("betalist", "BetaList", "https://betalist.com", "Launch"),
			t("fazier", "Fazier", "https://fazier.com", "Launch"),
			t("microlaunch", "Microlaunch", "https://microlaunch.net", "Launch"),
			t(
				"alternativeto",
				"AlternativeTo",
				"https://alternativeto.net",
				"Alternatives",
				"List as an alternative to OpenRouter, LiteLLM, Portkey and Vercel AI Gateway.",
			),
			t("saashub", "SaaSHub", "https://www.saashub.com", "Alternatives"),
			t(
				"g2",
				"G2",
				"https://www.g2.com",
				"Reviews",
				"Ten reviews are needed to appear on the grid; ask happy enterprise customers.",
			),
			t("stackshare", "StackShare", "https://stackshare.io", "Developer tools"),
			t(
				"taaft",
				"There's An AI For That",
				"https://theresanaiforthat.com",
				"AI tools",
			),
			t("toolify", "Toolify", "https://www.toolify.ai", "AI tools"),
			t("futurepedia", "Futurepedia", "https://www.futurepedia.io", "AI tools"),
			t("topai-tools", "TopAI.tools", "https://topai.tools", "AI tools"),
			t(
				"rundown-tools",
				"The Rundown Tools",
				"https://tools.therundown.ai",
				"AI tools",
			),
			t(
				"smithery",
				"Smithery",
				"https://smithery.ai",
				"MCP",
				"List the LLM Gateway MCP server.",
			),
			t("mcp-so", "mcp.so", "https://mcp.so", "MCP"),
			t("glama", "Glama", "https://glama.ai/mcp/servers", "MCP"),
			t("pulsemcp", "PulseMCP", "https://www.pulsemcp.com", "MCP"),
		],
	},
	{
		key: "podcasts",
		name: "Developer and AI podcasts",
		channel: "podcast",
		goal: "Land guest spots that reach engineers choosing model infrastructure.",
		utmCampaign: "podcast",
		sequence: podcastSequence,
		targets: [
			t(
				"latent-space-pod",
				"Latent Space Podcast",
				"https://www.latent.space/podcast",
				"AI engineers",
			),
			t(
				"practical-ai",
				"Practical AI",
				"https://changelog.com/practicalai",
				"AI engineers",
			),
			t(
				"the-changelog",
				"The Changelog",
				"https://changelog.com/podcast",
				"Developers",
			),
			t(
				"se-daily",
				"Software Engineering Daily",
				"https://softwareengineeringdaily.com",
				"Developers",
			),
			t("syntax", "Syntax", "https://syntax.fm", "Web developers"),
			t(
				"devtools-fm",
				"devtools.fm",
				"https://www.devtools.fm",
				"Developer tools",
			),
			t("twiml", "TWIML AI Podcast", "https://twimlai.com", "AI practitioners"),
			t(
				"podrocket",
				"PodRocket",
				"https://podrocket.logrocket.com",
				"Web developers",
			),
		],
	},
	{
		key: "communities",
		name: "Developer communities",
		channel: "community",
		goal: "Show up where builders ask which gateway or model to use, with useful posts rather than ads.",
		utmCampaign: "community",
		sequence: [],
		targets: [
			t(
				"show-hn",
				"Hacker News (Show HN)",
				"https://news.ycombinator.com/showhn.html",
				"Launch",
				"One Show HN per major release; answer every comment for the first hours.",
			),
			t(
				"r-localllama",
				"r/LocalLLaMA",
				"https://www.reddit.com/r/LocalLLaMA/",
				"Reddit",
				"Lead with the self-hosted, open-source angle.",
			),
			t(
				"r-chatgptcoding",
				"r/ChatGPTCoding",
				"https://www.reddit.com/r/ChatGPTCoding/",
				"Reddit",
				"DevPass and coding-agent setups.",
			),
			t(
				"r-selfhosted",
				"r/selfhosted",
				"https://www.reddit.com/r/selfhosted/",
				"Reddit",
				"Self-host guide and Docker setup.",
			),
			t(
				"r-llmdevs",
				"r/LLMDevs",
				"https://www.reddit.com/r/LLMDevs/",
				"Reddit",
			),
			t(
				"indie-hackers",
				"Indie Hackers",
				"https://www.indiehackers.com",
				"Founders",
			),
			t(
				"dev-to",
				"DEV Community",
				"https://dev.to",
				"Blog",
				"Cross-post technical blog posts with a canonical link.",
			),
			t("hashnode", "Hashnode", "https://hashnode.com", "Blog"),
			t(
				"lobsters",
				"Lobsters",
				"https://lobste.rs",
				"Developers",
				"Invite-only; post only deeply technical write-ups.",
			),
		],
	},
	{
		key: "integration-partners",
		name: "Integration partners",
		channel: "partnership",
		goal: "Get listed as a provider inside coding agents and AI apps, with co-marketing to their users.",
		utmCampaign: "partner",
		sequence: partnerSequence,
		targets: [
			t(
				"cline",
				"Cline",
				"https://cline.bot",
				"Coding agent",
				"Already ships a DevPass provider; ask for a featured spot and a joint guide.",
			),
			t("kilo-code", "Kilo Code", "https://kilocode.ai", "Coding agent"),
			t("roo-code", "Roo Code", "https://roocode.com", "Coding agent"),
			t("opencode", "OpenCode", "https://opencode.ai", "Coding agent"),
			t("continue", "Continue", "https://www.continue.dev", "Coding agent"),
			t("zed", "Zed", "https://zed.dev", "Editor"),
			t("aider", "Aider", "https://aider.chat", "Coding agent"),
			t("n8n", "n8n", "https://n8n.io", "Automation"),
			t("open-webui", "Open WebUI", "https://openwebui.com", "Chat app"),
			t("librechat", "LibreChat", "https://www.librechat.ai", "Chat app"),
			t("dify", "Dify", "https://dify.ai", "AI app builder"),
			t("flowise", "Flowise", "https://flowiseai.com", "AI app builder"),
		],
	},
];

export function findPlaybook(key: string): GrowthPlaybook | undefined {
	return GROWTH_PLAYBOOKS.find((playbook) => playbook.key === key);
}
