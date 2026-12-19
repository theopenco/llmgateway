import {
	Activity,
	BarChart3,
	Cloud,
	FolderKanban,
	KeyRound,
	Layers,
	LineChart,
	MapPin,
	Plug,
	PieChart,
	ScrollText,
	Shield,
	type LucideIcon,
} from "lucide-react";

import { MARKETING_STATS } from "@llmgateway/shared/marketing";

import {
	EU_ENDPOINT_BASE_URL,
	EU_ENDPOINT_CLAIM,
	EU_ENDPOINT_HOST,
	isEuEndpointEnabled,
} from "./eu-endpoint";
import { docFeatures } from "./feature-catalog";

import type { FeatureVisual } from "./feature-visuals";

export type FeatureCategory =
	"routing" | "models" | "observability" | "security" | "build";

export const featureCategories: Array<{
	id: FeatureCategory;
	label: string;
	tagline: string;
	accent: string;
}> = [
	{
		id: "routing",
		label: "Routing & reliability",
		tagline: "One API, the right provider, every time.",
		accent: "oklch(0.685 0.169 237.323)",
	},
	{
		id: "models",
		label: "Models & modalities",
		tagline: "Text, images, video, audio, search and more.",
		accent: "oklch(0.606 0.25 292.717)",
	},
	{
		id: "observability",
		label: "Observability & cost",
		tagline: "See every request, token and dollar.",
		accent: "oklch(0.696 0.17 162.48)",
	},
	{
		id: "security",
		label: "Security & governance",
		tagline: "Control who calls what, and where data goes.",
		accent: "oklch(0.585 0.233 277.117)",
	},
	{
		id: "build",
		label: "Build & monetize",
		tagline: "Ship prompts, skills and payments faster.",
		accent: "oklch(0.769 0.188 70.08)",
	},
];

export interface FeatureDefinition {
	id: string;
	slug: string;
	title: string;
	subtitle: string;
	description: string;
	longDescription: string;
	icon: LucideIcon;
	category: FeatureCategory;
	visual: FeatureVisual;
	docsPath?: string;
	// A page on this site that is the feature itself, linked instead of docs.
	cta?: { label: string; href: string };
	enterprise?: boolean;
	developerSnippet?: boolean;
	benefits: Array<{
		title: string;
		description: string;
	}>;
	useCases: Array<{
		title: string;
		description: string;
	}>;
	codeExample?: {
		title: string;
		language: string;
		code: string;
	};
	demoComponent?:
		| "multi-provider"
		| "performance-monitoring"
		| "api-key"
		| "cost-analytics"
		| "model-breakdown"
		| "errors-monitoring"
		| "activity-logs"
		| "audit-logs"
		| "guardrails";
}

const euDataResidencyFeature: FeatureDefinition = {
	id: "eu-data-residency",
	slug: "eu-data-residency",
	title: "EU Data Residency",
	subtitle: "EU-hosted LLMs behind one API",
	description:
		"Send requests to eu.llmgateway.io to keep prompts and responses in the EU and run models only in EU regions.",
	longDescription: `${EU_ENDPOINT_CLAIM} Requests on the EU endpoint route only to deployments in EU regions and never fall back to another region; a model without an EU deployment returns an error instead. Prompts and responses are never written to request logs there.`,
	icon: MapPin,
	category: "security",
	cta: { label: "See the EU endpoint", href: "/eu" },
	visual: {
		kind: "flow",
		source: "Your app",
		hub: EU_ENDPOINT_HOST,
		targets: [
			{ label: "Frankfurt region", status: "active", note: "EU" },
			{ label: "Paris region", status: "active", note: "EU" },
			{ label: "US region", status: "blocked", note: "never used" },
		],
		caption: "Only EU deployments are eligible",
	},
	benefits: [
		{
			title: "Two-line switch",
			description: `Point your OpenAI-compatible SDK at ${EU_ENDPOINT_BASE_URL}; keys and model ids stay the same.`,
		},
		{
			title: "EU regions only",
			description:
				"Requests are routed only to provider deployments in EU regions, with no fallback outside them.",
		},
		{
			title: "No content in request logs",
			description:
				"Prompts and responses are never written to request logs on the EU endpoint, whatever the organization's retention setting.",
		},
		{
			title: "Honest data flow",
			description:
				"Billing metadata such as token counts and cost is stored in the US; the EU page lists exactly what goes where.",
		},
	],
	useCases: [
		{
			title: "EU customer data",
			description: "Keep prompts with personal data in EU regions",
		},
		{
			title: "Procurement reviews",
			description: "Answer data-residency questions with a documented flow",
		},
		{
			title: "Regulated workloads",
			description: "Combine EU inference with content-free request logs",
		},
	],
};

export const features: FeatureDefinition[] = [
	{
		id: "unified-api",
		slug: "unified-api-interface",
		title: "Unified API Interface",
		subtitle: "One API for all LLM providers",
		description: `Keep your OpenAI-compatible SDK and connect to ${MARKETING_STATS.models} models across ${MARKETING_STATS.providers} providers with one base URL and key.`,
		longDescription:
			"LLM Gateway provides a unified API interface that's fully compatible with the OpenAI API format. This means you can easily migrate from OpenAI to any other provider without changing your code. Simply update the base URL and API key, and you're ready to go.",
		icon: Plug,
		category: "routing",
		visual: {
			kind: "flow",
			source: "OpenAI SDK",
			hub: "LLM Gateway",
			targets: [
				{ label: "OpenAI", status: "active" },
				{ label: "Anthropic", status: "active" },
				{ label: "Google", status: "active" },
				{ label: "Mistral", status: "active" },
			],
			caption: "Change the base URL, keep your code",
		},
		benefits: [
			{
				title: "Zero Code Changes",
				description:
					"Switch between providers without modifying your application code",
			},
			{
				title: "Standard Format",
				description:
					"Use the familiar OpenAI SDK and API format across all providers",
			},
			{
				title: "Fast Migration",
				description:
					"Migrate from OpenAI to other providers in minutes, not days",
			},
			{
				title: "Future-Proof",
				description:
					"Add new providers as they become available without code changes",
			},
		],
		useCases: [
			{
				title: "Multi-Provider Applications",
				description:
					"Build applications that can use different providers for different use cases",
			},
			{
				title: "Cost Optimization",
				description: "Switch to cheaper providers for less critical workloads",
			},
			{
				title: "Risk Mitigation",
				description: "Avoid vendor lock-in by using a provider-agnostic API",
			},
		],
		developerSnippet: true,
	},
	{
		id: "multi-provider",
		slug: "multi-provider-support",
		title: "Multi-Provider Support",
		subtitle: `Access ${MARKETING_STATS.providers} LLM providers through one gateway`,
		description: "Connect to various LLM providers through a single gateway.",
		longDescription: `LLM Gateway connects you to ${MARKETING_STATS.providers} providers without a separate integration for each one. Check the directory for current model availability and prices.`,
		icon: Layers,
		category: "routing",
		visual: {
			kind: "flow",
			source: "Your app",
			hub: "LLM Gateway",
			targets: [
				{ label: "OpenAI", status: "active" },
				{ label: "Anthropic", status: "active" },
				{ label: "Google", status: "active" },
				{ label: "AWS Bedrock", status: "active" },
				{ label: "Azure", status: "active" },
			],
			caption: `${MARKETING_STATS.providers} providers behind one key`,
		},
		demoComponent: "multi-provider",
		benefits: [
			{
				title: `${MARKETING_STATS.providers} Providers`,
				description:
					"OpenAI, Anthropic, Google, Together AI, Groq, xAI, and more",
			},
			{
				title: `${MARKETING_STATS.models} Models`,
				description: "Access to the latest and greatest AI models",
			},
			{
				title: "Automatic Routing",
				description:
					"Intelligent routing to the best provider for your request",
			},
			{
				title: "Fallback Support",
				description: "Automatic fallback to alternative providers if one fails",
			},
		],
		useCases: [
			{
				title: "Model Comparison",
				description:
					"Test different models to find the best one for your use case",
			},
			{
				title: "Load Balancing",
				description: "Distribute requests across multiple providers",
			},
			{
				title: "High Availability",
				description: "Ensure uptime with automatic failover",
			},
		],
	},
	{
		id: "performance-monitoring",
		slug: "performance-monitoring",
		title: "Performance Monitoring",
		subtitle: "Track and optimize your LLM usage",
		description:
			"Compare different models' performance and cost-effectiveness.",
		longDescription:
			"Get detailed insights into your LLM usage with comprehensive performance monitoring. Track latency, throughput, error rates, and costs across all your requests. Compare different models and providers to optimize for performance and cost.",
		icon: Activity,
		category: "observability",
		visual: {
			kind: "ranking",
			title: "Time to first token · p50",
			items: [
				{ label: "Provider A", value: 0.32, display: "310 ms" },
				{ label: "Provider B", value: 0.55, display: "540 ms" },
				{ label: "Provider C", value: 0.9, display: "880 ms", tone: "warn" },
			],
		},
		demoComponent: "performance-monitoring",
		benefits: [
			{
				title: "Real-Time Metrics",
				description:
					"Monitor latency, throughput, and error rates in real-time",
			},
			{
				title: "Historical Data",
				description: "Analyze trends and patterns over time",
			},
			{
				title: "Model Comparison",
				description:
					"Compare performance across different models and providers",
			},
			{
				title: "Cost Analysis",
				description:
					"Track spending and identify cost optimization opportunities",
			},
		],
		useCases: [
			{
				title: "Performance Optimization",
				description: "Identify bottlenecks and optimize for speed",
			},
			{
				title: "Cost Management",
				description: "Monitor spending and control costs",
			},
			{
				title: "Quality Assurance",
				description: "Track error rates and ensure reliability",
			},
		],
	},
	{
		id: "secure-key-management",
		slug: "secure-key-management",
		title: "Secure Key Management",
		subtitle: "Centralized API key management",
		description:
			"Manage every API key in your organization from one page, with spend caps, IAM rules, expiry and bulk actions.",
		longDescription:
			"See every key across every project in one table, with usage for the last 24 hours to 90 days and when each key was last used. Unused keys are flagged after 30 and 90 days, low-use keys get a suggested spend cap, and you can deactivate, reactivate or delete many keys at once.",
		icon: KeyRound,
		category: "security",
		docsPath: "/features/api-keys",
		visual: {
			kind: "feed",
			title: "Project · API keys",
			items: [
				{ title: "production", meta: "used 2m ago", tone: "ok" },
				{ title: "staging", meta: "suggest $25 / week", tone: "info" },
				{ title: "ci-evals", meta: "unused 34d", tone: "warn" },
				{ title: "old-intern-key", meta: "unused 97d", tone: "error" },
			],
		},
		demoComponent: "api-key",
		benefits: [
			{
				title: "Organization view",
				description:
					"Every key across every project in one table, filterable by project",
			},
			{
				title: "Granular Access Control",
				description:
					"IAM rules for models, providers, pricing and IP ranges per key",
			},
			{
				title: "Spend caps & expiry",
				description:
					"All-time and recurring limits, TTLs, and one-click cap suggestions",
			},
			{
				title: "Bulk actions",
				description:
					"Deactivate, reactivate or delete many keys, with unused-key warnings",
			},
		],
		useCases: [
			{
				title: "Team Collaboration",
				description: "Share access to LLM providers across your team",
			},
			{
				title: "Cost Control",
				description: "Set budgets and limits for different projects or teams",
			},
			{
				title: "Security Compliance",
				description:
					"Meet security requirements with centralized key management",
			},
		],
	},
	{
		id: "self-hosted",
		slug: "self-hosted-or-cloud",
		title: "Self-Hosted or Cloud",
		subtitle: "Deploy anywhere",
		description: "Deploy on your own infrastructure or use our hosted version.",
		longDescription:
			"LLM Gateway offers flexible deployment options. Use our hosted cloud version for instant setup, or deploy on your own infrastructure for complete control. Both options provide the same features and performance.",
		icon: Cloud,
		category: "routing",
		visual: {
			kind: "tree",
			root: "LLM Gateway",
			branches: [
				{
					label: "Cloud",
					badge: "managed",
					children: ["api.llmgateway.io", "zero ops"],
				},
				{
					label: "Self-hosted",
					badge: "open source",
					children: ["Docker", "your infra", "your keys"],
				},
			],
		},
		benefits: [
			{
				title: "Cloud Hosted",
				description:
					"Get started in minutes with our fully managed cloud service",
			},
			{
				title: "Self-Hosted",
				description: "Deploy on your infrastructure for complete control",
			},
			{
				title: "Docker Support",
				description: "Easy deployment with Docker and Docker Compose",
			},
			{
				title: "Open Source",
				description:
					"Core features available under AGPLv3 license for transparency",
			},
		],
		useCases: [
			{
				title: "Data Privacy",
				description:
					"Keep sensitive data on your own infrastructure with self-hosting",
			},
			{
				title: "Compliance",
				description: "Meet regulatory requirements with on-premise deployment",
			},
			{
				title: "Fast Setup",
				description: "Get started quickly with our cloud-hosted option",
			},
		],
	},
	{
		id: "cost-analytics",
		slug: "cost-aware-analytics",
		title: "Cost-Aware Analytics",
		subtitle: "Understand your LLM spending",
		description:
			"See requests, tokens, total spend, and average cost per 1K tokens across 7 or 30 days.",
		longDescription:
			"Get complete visibility into your LLM costs with detailed analytics. Track requests, tokens, and spending over time. See cost per 1K tokens, compare providers, and identify cost optimization opportunities.",
		icon: LineChart,
		category: "observability",
		visual: {
			kind: "ranking",
			title: "Spend by model · 30 days",
			items: [
				{ label: "claude-sonnet", value: 0.86, display: "$412" },
				{ label: "gpt-5", value: 0.61, display: "$291" },
				{ label: "gemini-3-flash", value: 0.22, display: "$104" },
				{ label: "embeddings", value: 0.06, display: "$28", tone: "muted" },
			],
		},
		demoComponent: "cost-analytics",
		benefits: [
			{
				title: "Detailed Cost Tracking",
				description: "Track spending down to the individual request level",
			},
			{
				title: "Token Usage",
				description: "Monitor input and output token usage across all requests",
			},
			{
				title: "Cost per 1K Tokens",
				description: "Understand the real cost of your LLM usage",
			},
			{
				title: "Time-Based Analysis",
				description: "View costs over 7 days, 30 days, or custom periods",
			},
		],
		useCases: [
			{
				title: "Budget Management",
				description: "Track spending against budgets and forecasts",
			},
			{
				title: "Cost Allocation",
				description: "Allocate costs to different projects or departments",
			},
			{
				title: "Provider Comparison",
				description: "Compare costs across different providers and models",
			},
		],
	},
	{
		id: "model-breakdown",
		slug: "per-model-provider-breakdown",
		title: "Per-Model/Provider Breakdown",
		subtitle: "Granular usage insights",
		description:
			"Break down usage and spend by provider and model so you can quickly spot expensive outliers.",
		longDescription:
			"See exactly where your money is going with per-model and per-provider breakdowns. Identify which models and providers are most expensive, and optimize your usage accordingly.",
		icon: PieChart,
		category: "observability",
		visual: {
			kind: "ranking",
			title: "Requests by provider",
			items: [
				{ label: "Anthropic", value: 0.78, display: "48%" },
				{ label: "OpenAI", value: 0.52, display: "32%" },
				{ label: "Google", value: 0.24, display: "15%" },
				{ label: "Others", value: 0.08, display: "5%", tone: "muted" },
			],
		},
		demoComponent: "model-breakdown",
		benefits: [
			{
				title: "Model-Level Analytics",
				description: "Track usage and costs for each individual model",
			},
			{
				title: "Provider Comparison",
				description: "Compare costs and performance across providers",
			},
			{
				title: "Outlier Detection",
				description: "Quickly identify expensive requests or unusual patterns",
			},
			{
				title: "Optimization Insights",
				description: "Get recommendations for cost optimization",
			},
		],
		useCases: [
			{
				title: "Cost Optimization",
				description:
					"Identify and switch from expensive models to cheaper ones",
			},
			{
				title: "Performance Analysis",
				description: "Compare model performance for your specific use case",
			},
			{
				title: "Budget Planning",
				description: "Forecast future costs based on historical usage",
			},
		],
	},
	{
		id: "error-monitoring",
		slug: "errors-reliability-monitoring",
		title: "Errors & Reliability Monitoring",
		subtitle: "Ensure high availability",
		description:
			"Monitor error rate, cache hit rate, and reliability trends directly from the dashboard.",
		longDescription:
			"Keep your LLM applications running smoothly with comprehensive error and reliability monitoring. Track error rates, see similar errors grouped together instead of hundreds of near-duplicate rows, and spot issues before they reach your users.",
		icon: BarChart3,
		category: "observability",
		visual: {
			kind: "feed",
			title: "Reliability · last hour",
			items: [
				{ title: "Error rate 0.4%", meta: "−0.2%", tone: "ok" },
				{ title: "Cache hit rate 31%", meta: "+6%", tone: "info" },
				{ title: "429s from one provider", meta: "rerouted", tone: "warn" },
				{ title: "Upstream timeout", meta: "retried", tone: "error" },
			],
		},
		demoComponent: "errors-monitoring",
		benefits: [
			{
				title: "Error Rate Tracking",
				description: "Monitor error rates across all providers and models",
			},
			{
				title: "Grouped Errors",
				description: "Similar errors collapse into one row with a count",
			},
			{
				title: "Reliability Metrics",
				description: "Monitor uptime and availability of your LLM services",
			},
			{
				title: "Alerting",
				description:
					"Get notified when error rates exceed acceptable thresholds",
			},
		],
		useCases: [
			{
				title: "Proactive Monitoring",
				description: "Catch issues before they affect your users",
			},
			{
				title: "SLA Compliance",
				description: "Track and ensure you meet your SLA commitments",
			},
			{
				title: "Incident Response",
				description: "Quickly identify and resolve issues",
			},
		],
	},
	{
		id: "usage-explorer",
		slug: "project-level-usage-explorer",
		title: "Project-Level Usage Explorer",
		subtitle: "Deep-dive into your usage",
		description:
			"See every project's traffic, spend and errors on one page, then drill into each one's requests, models, cache and costs.",
		longDescription:
			"The Projects page shows each project as a card with its traffic, spend, error rate and last activity, finds idle and never-used projects, and edits or archives several in one step. Open a project for every request, model usage, errors and costs, with usage charts grouped by day, week or month.",
		icon: FolderKanban,
		category: "observability",
		docsPath: "/learn/projects",
		visual: {
			kind: "ranking",
			title: "Projects · requests this week",
			items: [
				{ label: "support-bot", value: 0.9, display: "182k" },
				{ label: "search", value: 0.57, display: "114k" },
				{ label: "internal-tools", value: 0.31, display: "62k" },
			],
		},
		demoComponent: "activity-logs",
		benefits: [
			{
				title: "All Projects at a Glance",
				description:
					"Traffic, spend, error rate and last activity for every project on one page",
			},
			{
				title: "Request-Level Details",
				description: "View every request with full context and metadata",
			},
			{
				title: "Day, Week or Month",
				description:
					"Group usage charts by the grain that fits your date range",
			},
			{
				title: "Bulk Edits",
				description:
					"Change settings on several projects, or archive them, in one step",
			},
		],
		useCases: [
			{
				title: "Multi-Project Management",
				description: "Manage multiple projects from a single dashboard",
			},
			{
				title: "Client Billing",
				description: "Track usage per client for accurate invoicing",
			},
			{
				title: "Usage Optimization",
				description: "Optimize usage for each project individually",
			},
		],
	},
	{
		id: "audit-logs",
		slug: "audit-logs",
		title: "Enterprise Audit Logs",
		subtitle: "Complete visibility into every action",
		description:
			"Track who did what, when, and maintain compliance with comprehensive audit trails.",
		longDescription:
			"Enterprise Audit Logs provide complete visibility into every action taken within your organization. Track user activity, configuration changes, API key management, and more. Maintain compliance requirements with immutable, time-stamped records that can be filtered and exported.",
		icon: ScrollText,
		category: "security",
		docsPath: "/features/audit-logs",
		visual: {
			kind: "feed",
			title: "Audit log",
			items: [
				{ title: "API key created", meta: "admin · 2m", tone: "info" },
				{ title: "Member role changed", meta: "owner · 14m", tone: "warn" },
				{ title: "Provider key rotated", meta: "admin · 1h", tone: "ok" },
				{ title: "Project archived", meta: "owner · 3h", tone: "error" },
			],
		},
		benefits: [
			{
				title: "Complete Activity History",
				description:
					"Track every action across your organization including logins, configuration changes, and API operations",
			},
			{
				title: "Compliance Ready",
				description:
					"Meet SOC 2, HIPAA, and other regulatory requirements with detailed audit trails",
			},
			{
				title: "User Attribution",
				description:
					"See exactly who made each change with timestamps and user details",
			},
			{
				title: "Searchable & Filterable",
				description:
					"Filter logs by user, action type, resource, or time range to find exactly what you need",
			},
		],
		useCases: [
			{
				title: "Security Investigations",
				description:
					"Quickly trace suspicious activity and identify potential security incidents",
			},
			{
				title: "Regulatory Compliance",
				description:
					"Demonstrate compliance with detailed records of all system access and changes",
			},
			{
				title: "Operational Visibility",
				description:
					"Understand how your team uses the platform and identify optimization opportunities",
			},
		],
	},
	{
		id: "guardrails",
		slug: "guardrails",
		title: "LLM Guardrails",
		subtitle: "Protect your AI applications",
		description:
			"Prevent prompt injection, detect PII, and block malicious requests with intelligent guardrails.",
		longDescription:
			"LLM Guardrails provide comprehensive protection for your AI applications. Automatically detect and block prompt injection attacks, jailbreak attempts, and sensitive data leakage. Configure custom rules for blocked terms, topic restrictions, and file handling to ensure your LLM usage stays safe and compliant.",
		icon: Shield,
		category: "security",
		docsPath: "/features/guardrails",
		enterprise: true,
		visual: {
			kind: "feed",
			title: "Guardrails · incoming prompts",
			items: [
				{ title: "Email address redacted", meta: "PII", tone: "warn" },
				{
					title: '"Ignore previous instructions"',
					meta: "blocked",
					tone: "error",
				},
				{ title: "API secret detected", meta: "blocked", tone: "error" },
				{ title: "Clean request passed", meta: "allowed", tone: "ok" },
			],
		},
		benefits: [
			{
				title: "Prompt Injection Protection",
				description:
					"Detect and block attempts to manipulate your AI through malicious prompts",
			},
			{
				title: "PII Detection & Redaction",
				description:
					"Automatically detect and redact sensitive personal information before it reaches the LLM",
			},
			{
				title: "Secrets Detection",
				description:
					"Prevent API keys, passwords, and other secrets from being exposed in prompts",
			},
			{
				title: "Custom Rules Engine",
				description:
					"Create custom rules for blocked terms, regex patterns, and topic restrictions",
			},
		],
		useCases: [
			{
				title: "Data Privacy Compliance",
				description:
					"Ensure GDPR and CCPA compliance by preventing PII from being sent to external LLMs",
			},
			{
				title: "Security Hardening",
				description:
					"Protect against jailbreak attempts and prompt injection attacks",
			},
			{
				title: "Content Moderation",
				description:
					"Block inappropriate content and enforce topic boundaries for your AI applications",
			},
		],
	},
	...docFeatures,
	...(isEuEndpointEnabled() ? [euDataResidencyFeature] : []),
];

export function getFeatureBySlug(slug: string): FeatureDefinition | undefined {
	return features.find((f) => f.slug === slug);
}

export function getFeatureCategory(id: FeatureCategory) {
	return featureCategories.find((category) => category.id === id)!;
}

export function getRelatedFeatures(
	feature: FeatureDefinition,
	count = 3,
): FeatureDefinition[] {
	const sameCategory = features.filter(
		(f) => f.category === feature.category && f.slug !== feature.slug,
	);
	const start = sameCategory.length
		? features.indexOf(feature) % sameCategory.length
		: 0;
	return [...sameCategory.slice(start), ...sameCategory.slice(0, start)].slice(
		0,
		count,
	);
}
