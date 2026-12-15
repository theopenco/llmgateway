import {
	CHEAPEST_MAX_INPUT_PRICE_PER_M,
	CHEAPEST_MAX_OUTPUT_PRICE_PER_M,
} from "@/lib/model-category-filters";

import {
	DEV_PLAN_PREMIUM_WEEKLY_PERCENT,
	HIGH_COST_INPUT_PRICE,
	HIGH_COST_OUTPUT_PRICE,
} from "@llmgateway/shared";

export interface ModelCategoryFaq {
	question: string;
	answer: string;
}

export interface ModelCategoryContent {
	metaTitle: string;
	metaDescription: string;
	heading: string;
	subheading: string;
	intro: string[];
	faqs: ModelCategoryFaq[];
}

export const modelCategoryContent = {
	roleplay: {
		metaTitle: "Best AI Models for Roleplay, Ranked by Real Usage",
		metaDescription:
			"Compare the best LLMs for roleplay and character chat — DeepSeek, Kimi K2, GLM, Claude, and more. See context windows and per-token pricing, and use any of them with one API key.",
		heading: "Best Models for Roleplay",
		subheading:
			"Models with strong character consistency, creative prose, and long context windows — compared by price and context size",
		intro: [
			"A good roleplay model needs three things: prose that stays in character over hundreds of messages, a context window large enough to hold character cards and long chat histories, and per-token pricing that doesn't punish long sessions. This page lists the models the roleplay community actually uses — from budget favorites like DeepSeek and GLM to premium options like Claude — with live pricing and context sizes for every provider.",
			"Every model here is available through the same OpenAI-compatible endpoint, so you can plug LLM Gateway into SillyTavern, RisuAI, or your own frontend with one API key, switch models mid-conversation, and fall back automatically when a provider has an outage.",
		],
		faqs: [
			{
				question: "What is the best AI model for roleplay?",
				answer:
					"Try the same scene with two models and compare how well each remembers details, follows your character notes and keeps a consistent voice. Check the cost of a long conversation, not just the first reply.",
			},
			{
				question: "Can I use these models with SillyTavern or my own frontend?",
				answer:
					"Yes. LLM Gateway exposes an OpenAI-compatible chat completions API, so any frontend that supports a custom base URL — SillyTavern, RisuAI, Agnai, or your own app — works by pointing it at the gateway and using your LLM Gateway API key.",
			},
			{
				question: "Which roleplay models have the largest context windows?",
				answer:
					"Claude Sonnet 5, GLM-5.2 and DeepSeek V4 Pro each have a provider offering at least a million tokens of context. Check the selected provider’s limit and leave room for the reply.",
			},
			{
				question: "How much does API roleplay cost compared to a subscription?",
				answer:
					"It depends on how much history you send with each turn and how long the replies are. Multiply each token count by its rate per million and divide by a million. Repeated context can cost less when the provider supports cached input.",
			},
		],
	},
	coding: {
		metaTitle: "Best LLMs for Coding, Ranked by Real Usage",
		metaDescription:
			"Compare the best AI models for coding — Claude Sonnet 5, GPT-5.3 Codex, Gemini 3.1 Pro, Qwen3 Coder, Kimi K2.7 Code, and DeepSeek V4 — by price, context window, and capabilities.",
		heading: "Best Models for Coding",
		subheading:
			"Frontier and open-weight models for code generation, review, and agentic coding — compared by price and context window",
		intro: [
			"A coding agent needs a model that can follow edits across files and call the tools its client provides. Compare context limits and tool support, then run the same change through your usual tests.",
			"Use the same OpenAI-compatible endpoint to compare models. Automatic failover depends on another eligible provider serving the model and supporting the features in your request.",
		],
		faqs: [
			{
				question: "What is the best LLM for coding?",
				answer:
					"For a starting comparison, try Claude Sonnet 5, GPT-5.3 Codex and Gemini 3.1 Pro Preview on the same repository task. Compare passing tests, review time and total request cost rather than just the first response.",
			},
			{
				question: "What is the cheapest model that is still good at coding?",
				answer:
					"Compare DeepSeek V4.1 Flash and Qwen3 Coder Flash on a few routine edits. Include the cost of retries, tool results and repeated repository context when comparing them to a more expensive model.",
			},
			{
				question:
					"Can I use these models with coding agents like Cline or Aider?",
				answer:
					"Yes. Any agent that supports an OpenAI-compatible endpoint or custom base URL can route through LLM Gateway with one API key — that includes Cline, Aider, Roo Code, and devpass-code — so you can mix models per task and see per-agent cost analytics.",
			},
			{
				question: "Do coding models need tool calling?",
				answer:
					"For agentic workflows, yes. Editing files, running tests, and searching a repo all happen through function calls, so pick a model with reliable tool calling — the capability icons in the list above show which provider mappings support tools. For plain autocomplete or one-shot generation, tool calling is optional.",
			},
		],
	},
	"creative-writing": {
		metaTitle: "Best LLMs for Creative Writing, Ranked by Real Usage",
		metaDescription:
			"Compare the best LLMs for creative writing and fiction — Kimi K2, Claude Opus, GPT-5.5, Gemini Pro, and more — by prose quality, context window, and price.",
		heading: "Best Models for Creative Writing",
		subheading:
			"Models with strong long-form prose, style control, and narrative consistency — compared by price and context window",
		intro: [
			"Creative writing stresses different muscles than coding or Q&A: voice, pacing, imagery, and the ability to hold a narrative together across an entire draft. Benchmark leaderboards rarely capture this, but a few models are consistently praised by writers — Moonshot's Kimi K2 line for expressive prose, Claude Opus and Sonnet for controlled literary style, and GPT-5.5 and Gemini Pro for versatile long-form drafting.",
			"Use them side by side through one API to find the voice that fits your project: draft with a budget open-weight model like DeepSeek or GLM, then do a polish pass with a frontier model — without juggling multiple provider accounts.",
		],
		faqs: [
			{
				question: "What is the best AI model for creative writing?",
				answer:
					"Kimi K2.5 and K2.6 have a strong reputation for vivid, natural prose, while Claude Opus 4.8 is favored for literary control and revision work. GPT-5.5 and Gemini 3.1 Pro are dependable all-rounders, and DeepSeek V4 is the best budget option for high-volume drafting.",
			},
			{
				question: "Which model is best for writing a novel?",
				answer:
					"Pick one with a context window that holds your whole manuscript: 200K tokens is roughly 150,000 words, and million-token models like Claude Sonnet 5, GLM-5.2, and DeepSeek V4 can keep an entire draft plus outline and notes in context, which keeps characters and plot threads consistent across chapters.",
			},
			{
				question: "How do I make AI writing sound less generic?",
				answer:
					"Model choice matters most — the models on this page were picked for distinctive prose. Beyond that, give the model reference passages in the voice you want, raise temperature slightly for ideation and lower it for revision, and iterate in short passes instead of asking for the full text at once.",
			},
			{
				question: "How much does drafting with these models cost?",
				answer:
					"For a draft with 130,000 output tokens, multiply the output price per million by 0.13. At $25 per million, that comes to $3.25 for output alone. Add the cost of your prompts, previous drafts and any billable reasoning.",
			},
		],
	},
	translation: {
		metaTitle: "Best LLMs for Translation, Ranked by Real Usage",
		metaDescription:
			"Compare the best AI models for translation — Gemini, GPT-5.4, Claude, Qwen, and DeepSeek — with strong multilingual coverage, long-document support, and per-token pricing.",
		heading: "Best Models for Translation",
		subheading:
			"Multilingual models with strong translation quality across major and low-resource languages — compared by price and context",
		intro: [
			"Modern LLMs now rival dedicated translation engines for most language pairs — and beat them on context awareness, tone, terminology consistency, and formatting. The strongest multilingual models are Google's Gemini line, OpenAI's GPT-5.4, Anthropic's Claude, and Alibaba's Qwen, which is particularly strong on Chinese and other Asian languages.",
			"Long context windows also change how translation work gets done: instead of translating strings in isolation, you can put an entire document plus a glossary into one prompt and keep terminology consistent throughout. For bulk workloads, budget models like Gemini Flash-Lite and DeepSeek V4 Flash bring the cost per translated word down to fractions of a cent.",
		],
		faqs: [
			{
				question: "What is the best LLM for translation?",
				answer:
					"Try the same passage with Gemini 3.1 Pro Preview, GPT-5.4 and Qwen3.7 Max. Ask a native speaker to compare tone and terminology. For bulk translation, include Gemini 3.1 Flash-Lite and DeepSeek V4 Flash in the cost comparison.",
			},
			{
				question: "Are LLMs better than Google Translate or DeepL?",
				answer:
					"For most content, yes — LLMs follow style guides, preserve formatting and placeholders, keep terminology consistent across a document, and adapt register on request. Dedicated engines still win on raw speed and per-character price for very simple, high-volume strings.",
			},
			{
				question: "How do I translate long documents?",
				answer:
					"Use a long-context model and send the whole document in one call: a million-token window fits roughly 750,000 words, and single-call translation keeps names and terminology consistent. If a document exceeds the window, chunk it and include a running glossary in each prompt.",
			},
			{
				question: "Which models handle low-resource languages best?",
				answer:
					"Coverage drops for languages with little training data. Gemini Pro and GPT-5.4 generally hold up best, but always test with your actual language pair before committing volume — with one API key you can run the same text through several models in minutes and compare.",
			},
		],
	},
	math: {
		metaTitle: "Best LLMs for Math, Ranked by Real Usage",
		metaDescription:
			"Compare the best AI models for math and quantitative reasoning — GPT-5.5 Pro, Claude Opus, DeepSeek V4, Gemini Pro, and Qwen thinking models — by accuracy, price, and reasoning support.",
		heading: "Best Models for Math",
		subheading:
			"Reasoning models for competition math, quantitative analysis, and step-by-step problem solving",
		intro: [
			"Math is where reasoning models earn their keep: spending thinking tokens before answering dramatically improves accuracy on competition problems, proofs, and multi-step quantitative work. The strongest options are OpenAI's Pro-tier models, Claude Opus, and Gemini Pro — and, at a much lower price, open-weight reasoners like DeepSeek V4, Qwen's thinking models, and Xiaomi's MiMo.",
			"All of them are available through the same API here, so you can tune thinking budgets, compare answers across models, and route easy problems to cheap models while sending the hard ones to a Pro tier.",
		],
		faqs: [
			{
				question: "What is the best LLM for math?",
				answer:
					"GPT-5.5 Pro and GPT-5.4 Pro top most math evaluations, with Claude Opus 4.8 and Gemini 3.1 Pro close behind. DeepSeek V4 Pro and Qwen's 235B thinking model get remarkably close at a fraction of the cost, which makes them the default choice for high-volume math workloads.",
			},
			{
				question: "Do I need a reasoning model for math?",
				answer:
					"For anything beyond arithmetic and simple algebra, yes. Reasoning models work through problems step by step before answering and are far more reliable on competition-style and multi-step problems. Most models here let you cap the thinking budget so you control cost per problem.",
			},
			{
				question: "Can LLMs be trusted for calculations?",
				answer:
					"Not blindly. Models still make arithmetic slips inside otherwise-correct reasoning, so for production use pair the model with tool calling — let it call a calculator or run code — and use the LLM for setting up and interpreting the math rather than raw number crunching.",
			},
			{
				question: "How much do reasoning tokens cost?",
				answer:
					"Providers that bill reasoning as output charge for those tokens as well as the visible reply. For example, 4,000 reasoning tokens and a 1,000-token answer at $2 per million output tokens cost $0.01 before input charges.",
			},
		],
	},
	"cyber-security": {
		metaTitle: "Best AI Models for Cyber Security, Ranked by Usage",
		metaDescription:
			"Compare models for defensive code review, log triage and security reporting by provider, context window, tool support and price.",
		heading: "Best Models for Cyber Security",
		subheading:
			"Compare context limits and prices for code review, log analysis and security reports.",
		intro: [
			"For code review, compare findings with issues your team has already confirmed. For log summaries, check whether the model preserves timestamps, distinguishes similar events and points back to the original records.",
			"Use redacted samples and check the provider’s data policy before sending private code or logs. A listing here does not guarantee that a provider will accept a particular request.",
		],
		faqs: [
			{
				question: "What is the best AI model for cyber security?",
				answer:
					"Use a representative set of authorized reviews. Measure missed issues, false positives and the time reviewers need to verify each finding. A larger context window can help with longer diffs but does not guarantee accurate results.",
			},
			{
				question: "Why might a provider decline a security review?",
				answer:
					"Providers set their own acceptable-use rules and may decline requests even when the work is authorized. Review those terms and your organization’s policies before submitting code.",
			},
			{
				question: "Does the gateway guarantee that a review will finish?",
				answer:
					"No. A request can end because of a provider policy, a context limit or an interruption. Check the response status and finish reason before treating a report as complete.",
			},
			{
				question: "How much does an AI security review cost?",
				answer:
					"Measure input and output separately. A review with 25,000 input tokens at $5 per million costs $0.125 for the input. Add the cost of generated output, including billable reasoning where applicable.",
			},
		],
	},
	"reverse-engineering": {
		metaTitle: "Best LLMs for Reverse Engineering, Ranked by Usage",
		metaDescription:
			"Compare language models for authorized software analysis and maintenance by context window, tool support and provider price.",
		heading: "Best Models for Reverse Engineering",
		subheading:
			"Compare models for understanding existing software, documenting behavior and planning migrations.",
		intro: [
			"When maintaining software you own, a model can help summarize unfamiliar code or turn existing test results into documentation. Compare its explanations against the source, tests and published interfaces.",
			"The provider’s policies and your authorization govern what you can submit. A model listing does not imply access to external tools or guarantee a complete response.",
		],
		faqs: [
			{
				question: "What is the best AI model for reverse engineering?",
				answer:
					"Compare explanations of the same small, documented component. Check whether each model distinguishes observed behavior from assumptions and preserves the details you need to maintain compatibility.",
			},
			{
				question: "Can a provider decline a request?",
				answer:
					"Yes. A provider can restrict a task under its acceptable-use policy. Check the applicable terms and permissions before sharing software or related data.",
			},
			{
				question: "Does a model listing include developer tools?",
				answer:
					"No. The directory describes model capabilities. Your application supplies any tools, permissions and runtime environment, and remains responsible for validating results.",
			},
			{
				question: "Is AI-assisted reverse engineering legal?",
				answer:
					"That depends on the software, your rights, the purpose of the analysis and local law. Use software you own or have permission to analyze. Obtain legal advice when the scope of that permission is unclear.",
			},
		],
	},
	healthcare: {
		metaTitle: "Best AI Models for Healthcare and Life Sciences",
		metaDescription:
			"Compare LLMs for healthcare work — clinical note summaries, medical coding, patient messaging, literature review and biology research. Prices, context windows, and each provider's data policy, on one API key.",
		heading: "Best Models for Healthcare",
		subheading:
			"Models for clinical documentation, medical coding, patient communication, and biomedical research — compared by price, context window, and where the data goes",
		intro: [
			"Healthcare puts three demands on a language model. It has to reason carefully over long, messy input such as a discharge summary, a year of visit notes, or forty papers on one drug target. It has to be cheap enough to run on every encounter, not only the hard ones. And the provider serving it has to be one your organization is allowed to send data to. This page lists models for the first two and links to the provider facts you need for the third.",
			"The list has three groups: frontier models for reasoning over records and literature, small fast models for high-volume summarising and coding suggestions, and open-weight models for teams that need to run inference in their own environment. Google's MedGemma 2, released on December 3, 2026, is built on Gemma 4 and published as open weights for self-deployment; it is not offered as a hosted API here, while the general-purpose Gemma 4 models it builds on are. Each provider page shows that provider's data policy: training on API data, prompt logging, retention, and the certifications it holds or declares, including HIPAA where a provider states it.",
			"A model on this list is not a medical device and its output is not medical advice. Keep a clinician in the loop, and do not send protected health information to any provider, or through any gateway, without the agreements your organization requires.",
		],
		faqs: [
			{
				question: "What is the best AI model for healthcare?",
				answer:
					"It depends on the task. Summarising a long record or reviewing literature rewards the strongest reasoning model with a large context window. Drafting patient messages, suggesting billing codes or structuring notes at volume is better served by a small, fast model that costs a fraction per token. Teams that cannot send data to a third party pick an open-weight model they can host themselves. The list above shows live prices and context sizes for each.",
			},
			{
				question: "Are these models HIPAA compliant?",
				answer:
					"HIPAA applies to how an organization and its vendors handle protected health information, not to a model. What matters is whether the provider serving the model supports HIPAA workloads and will sign a business associate agreement with you. Provider pages on LLM Gateway show a HIPAA entry when a provider has declared it, next to SOC 2, ISO 27001 and GDPR. LLM Gateway itself holds a SOC 2 Type II report and does not by itself make an application HIPAA compliant; contact us before sending protected health information.",
			},
			{
				question: "Is MedGemma 2 available through LLM Gateway?",
				answer:
					"No. Google released MedGemma 2 on December 3, 2026 as open weights built on Gemma 4, for developers to run locally or deploy to their own endpoint. It is not offered as a hosted, pay-per-token API, so there is nothing for the gateway to route to. The Gemma 4 models are available, and on the Enterprise plan you can connect your own OpenAI-compatible MedGemma deployment as a custom provider.",
			},
			{
				question: "Can I keep patient data inside my own infrastructure?",
				answer:
					"Only when the model runs there too. The gateway core is open source under AGPLv3 and can be self-hosted, but a request still goes to whichever provider serves the model. On the Enterprise plan a custom provider can point at an OpenAI-compatible model you run yourself. On the hosted service the gateway stores request metadata by default, not prompts or completions; full payload retention is an Enterprise setting, and Responses API state is kept for 30 days unless a request sends store: false. Enterprise guardrails can redact personal data before a request reaches a provider.",
			},
		],
	},
	"long-context": {
		metaTitle: "Long Context LLMs — Models With 200K+ Token Windows",
		metaDescription:
			"Compare models with at least one provider offering 200K or more tokens of context. Check provider limits and input prices for long documents.",
		heading: "Long Context Models",
		subheading:
			"Compare provider context windows of 200K tokens or more for long documents and codebases.",
		intro: [
			"A model appears here if at least one provider offers a context window of 200,000 tokens or more. Another provider serving the same model may have a smaller limit. Leave room for the reply, tool definitions and any conversation history you send.",
			"Advertised size isn't everything: retrieval quality can degrade well before the window is full, and long prompts get expensive fast. Cached input pricing — shown in the list — matters more than the headline price when you re-send large contexts on every request.",
		],
		faqs: [
			{
				question: "Which LLM has the largest context window?",
				answer:
					"Some Grok 4.20 routes support 2 million tokens. GPT-5.4, Claude Sonnet 5 and DeepSeek V4 Pro have routes with at least a million. Check the context size for the specific provider you plan to use.",
			},
			{
				question: "How many words fit in a 200K context window?",
				answer:
					"Roughly 150,000 English words — about 600 pages. A million-token window fits around 750,000 words: several full-length books, or a mid-sized codebase.",
			},
			{
				question: "Do models actually use the full window well?",
				answer:
					"Not uniformly. Most models recall the start and end of a prompt better than the middle, and effective context is often smaller than the advertised maximum. For critical retrieval over huge inputs, test with your own data and consider chunking plus retrieval instead of one giant prompt.",
			},
			{
				question: "How do I keep long-context costs down?",
				answer:
					"Use cached input pricing: providers charge a fraction of the normal rate for re-sent, unchanged prefixes, which is exactly the shape of chatting over a large document or codebase. Structure prompts so the big static context comes first and only the question changes.",
			},
		],
	},
	cheapest: {
		metaTitle: "Cheapest LLM APIs — Compare Low-Cost AI Models",
		metaDescription:
			"Compare low-cost chat models and free options. Check input, output and cached token prices for each provider.",
		heading: "Cheapest Models",
		subheading:
			"Compare free models and providers with low input and output rates for classification, extraction and chat.",
		intro: [
			`This list includes free models and text models with at least one provider charging no more than $${CHEAPEST_MAX_INPUT_PRICE_PER_M.toFixed(2)} per million input tokens and $${CHEAPEST_MAX_OUTPUT_PRICE_PER_M.toFixed(2)} per million output tokens. Other providers for the same model can charge more.`,
			"For extraction, most of your tokens may be in the prompt. For drafting, the output price can matter more. Estimate both with a sample request before choosing a model.",
		],
		faqs: [
			{
				question: "What is the cheapest LLM API?",
				answer:
					"Compare the input and output columns for the provider you intend to use. The lowest input rate is not always the cheapest option for long replies or requests with billable reasoning.",
			},
			{
				question: "Are cheap models good enough for production?",
				answer:
					"For classification, extraction, routing, summarization, and simple chat — usually yes. Small models fail mostly on multi-step reasoning and niche knowledge. A common pattern is a cheap model as the default with automatic escalation to a frontier model when confidence is low.",
			},
			{
				question: "How else can I cut LLM costs?",
				answer:
					"Cache responses for repeated requests, use cached input pricing for long shared prefixes, batch offline work, and set per-project spending limits. Routing through a gateway also lets you switch to whichever provider currently offers the lowest price for the same model with zero code changes.",
			},
			{
				question: "Are there free models?",
				answer:
					"Some models have free routes. Check for the free label and the applicable rate limits. A zero in just one price column does not mean the whole request is free.",
			},
		],
	},
	"open-source": {
		metaTitle: "Best Open Source LLMs, Ranked by Real Usage",
		metaDescription:
			"Compare hosted open-weight models by provider and token price. Check each release’s license before downloading or self-hosting its weights.",
		heading: "Open Source Models",
		subheading:
			"Compare hosted open-weight models by provider, context window and price.",
		intro: [
			"An open-weight release lets you download the weights under its license. That does not necessarily include training data, training code or unrestricted commercial rights. Check the exact release, not just the model family.",
			"Using a hosted provider lets you evaluate a model before committing to your own hardware. The provider’s pricing and data policies still apply.",
		],
		faqs: [
			{
				question: "What is the best open source LLM?",
				answer:
					"Try the same workload with models of different sizes. Compare quality and latency, then check whether the license and memory requirements fit your deployment.",
			},
			{
				question: "What does 'open source' mean for LLMs?",
				answer:
					"Usually 'open weight': the trained weights are downloadable, but licenses vary — some are Apache 2.0 or MIT, others (like the Llama license) carry usage restrictions, and training data is rarely published. Check the license of a specific model before building on it.",
			},
			{
				question: "Should I self-host or use an API?",
				answer:
					"Compare the cost of running and maintaining enough hardware for peak demand with the cost of your actual API traffic. Include idle time, redundancy and any data residency requirements.",
			},
			{
				question: "Are open models cheaper than proprietary ones?",
				answer:
					"Not necessarily. Hosted prices depend on the provider and model. Compare input and output rates and how many tokens each model uses for the same task.",
			},
		],
	},
	premium: {
		metaTitle: "Premium AI Models — High-Cost Frontier LLMs",
		metaDescription:
			"See how public provider prices determine which models count toward the DevPass weekly premium allowance.",
		heading: "Premium Models",
		subheading:
			"Models that meet the premium price threshold after public discounts. DevPass eligibility is separate.",
		intro: [
			`A model is premium when at least one provider charges $${HIGH_COST_INPUT_PRICE * 1e6} or more per million input tokens or $${HIGH_COST_OUTPUT_PRICE * 1e6} or more per million output tokens after public discounts.`,
			"The weekly premium allowance applies to eligible DevPass coding models. It is not extra credit. Pay-as-you-go requests are not subject to that weekly allowance.",
		],
		faqs: [
			{
				question: "What makes a model premium?",
				answer:
					"The gateway checks provider prices after public discounts. A promotion changes a model to standard only if every provider falls below both thresholds. Organization-specific discounts do not change the classification.",
			},
			{
				question: "Do premium models cost extra on LLM Gateway?",
				answer:
					"There is no surcharge for the premium label. You pay the rates for the model and provider you use. Funding fees are separate.",
			},
			{
				question: "How do premium models work on DevPass plans?",
				answer: `The weekly premium cap is ${Math.round(DEV_PLAN_PREMIUM_WEEKLY_PERCENT.lite * 100)}% of monthly credits on Lite, ${Math.round(DEV_PLAN_PREMIUM_WEEKLY_PERCENT.pro * 100)}% on Pro and ${Math.round(DEV_PLAN_PREMIUM_WEEKLY_PERCENT.max * 100)}% on Max. Renewal starts a new seven-day window. After expiry, the next request billed to the plan can restart it, even on a standard model. After a Reset Pass, only premium usage charged to the plan restarts it. All models share the daily limit and monthly allowance.`,
			},
			{
				question: "How do I check whether a specific model is premium?",
				answer:
					"Look for the gem in the models directory. On DevPass, use the Pricing Tier filter to see which coding models count toward the weekly cap.",
			},
		],
	},
	eu: {
		metaTitle: "EU-Hosted LLMs: Models With EU Inference Regions",
		metaDescription:
			"Every LLM with a provider deployment in an EU region, computed live from the LLM Gateway catalogue. Compare pricing and pin requests to an EU region through one API.",
		heading: "EU-hosted LLMs",
		subheading:
			"Models with at least one provider deployment that runs inference in an EU region",
		intro: [
			"Data-residency requirements often come down to one question: where does the model actually run? This page lists every model that has at least one provider deployment in an EU region. It is computed from the live catalogue, so a model appears as soon as a provider adds an EU region and disappears when that deployment is retired.",
			"A deployment counts as EU only when the provider places inference in an EU member-state region. UK and Swiss regions are not counted, and a deployment without a declared region is never treated as EU. Each model page shows where every one of its deployments runs.",
		],
		faqs: [
			{
				question: "What counts as an EU-hosted model?",
				answer:
					"A model is listed when at least one of its active provider deployments runs inference in an EU region, such as a cloud provider's Frankfurt, Ireland, Paris or Stockholm region, or an EU-only cross-region profile. UK and Swiss regions are not counted as EU, and deployments without a declared region never are.",
			},
			{
				question: "Does every request to these models run in the EU?",
				answer:
					"No. A model listed here has an EU deployment, but default routing chooses among all of its providers and regions. To keep a request on an EU deployment, pin the provider and region in the model ID (provider/model:region) and send X-No-Fallback: true so the gateway never falls back to another region. That holds for managed, region-bound deployments. With your own Alibaba key, the workspace must also use a verified region-bound (not Global) deployment scope: X-No-Fallback stops gateway fallback but cannot limit where the provider runs inference within your workspace.",
			},
			{
				question: "Is an EU-hosted model enough for GDPR?",
				answer:
					"Where inference runs is one part of data protection, not all of it. Request handling, logging and billing involve LLM Gateway itself, so review our privacy policy and sub-processors list alongside your own obligations.",
			},
			{
				question: "How is this list kept up to date?",
				answer:
					"It is derived from each provider's region configuration in the LLM Gateway catalogue every time the page renders. There is no hand-picked list of models: each provider region is classified once, with the provider's own documentation as evidence.",
			},
		],
	},
} satisfies Record<string, ModelCategoryContent>;

export type ModelCategorySlug = keyof typeof modelCategoryContent;
