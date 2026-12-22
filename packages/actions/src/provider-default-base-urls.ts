import type { ProviderId } from "@llmgateway/models";

/**
 * Static fallback URLs when no key or env override is configured. Providers
 * absent from this map derive endpoints from env vars, key options, or regions.
 */
const PROVIDER_DEFAULT_BASE_URLS: Partial<Record<ProviderId, string>> = {
	openai: "https://api.openai.com",
	anthropic: "https://api.anthropic.com",
	"google-ai-studio": "https://generativelanguage.googleapis.com",
	"google-vertex": "https://aiplatform.googleapis.com",
	"inference.net": "https://api.inference.net",
	"together-ai": "https://api.together.ai",
	mistral: "https://api.mistral.ai",
	xai: "https://api.x.ai",
	elevenlabs: "https://api.elevenlabs.io",
	groq: "https://api.groq.com/openai",
	cerebras: "https://api.cerebras.ai",
	deepseek: "https://api.deepseek.com",
	perplexity: "https://api.perplexity.ai",
	novita: "https://api.novita.ai/v3/openai",
	runpod: "https://api.runpod.ai",
	moonshot: "https://api.moonshot.ai",
	meta: "https://api.meta.ai",
	"meta-contributor": "https://api.meta.ai",
	nebius: "https://api.tokenfactory.nebius.com",
	zai: "https://api.z.ai",
	bytedance: "https://ark.ap-southeast.bytepluses.com/api/v3",
	minimax: "https://api.minimax.io",
	sakana: "https://api.sakana.ai",
	xiaomi: "https://api.xiaomimimo.com",
	canopywave: "https://inference.canopywave.io",
	deepinfra: "https://api.deepinfra.com/v1/openai",
	fireworks: "https://api.fireworks.ai/inference",
	baidu: "https://api.baiduqianfan.ai",
	atria: "https://api.atria-asi.ai",
	hetzner: "https://inference.hetzner.com",
	"prime-intellect": "https://api.pinference.ai/api",
	quiver: "https://api.quiver.ai",
	cohere: "https://api.cohere.com",
	tencent: "https://tokenhub-intl.tencentcloudmaas.com",
	typesafe: "https://api.typesafe.ai",
	"fal-ai": "https://queue.fal.run",
	atlascloud: "https://api.atlascloud.ai",
};

export function getProviderDefaultBaseUrl(
	provider: ProviderId,
): string | undefined {
	return PROVIDER_DEFAULT_BASE_URLS[provider];
}
