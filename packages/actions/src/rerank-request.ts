import type { ProviderId } from "@llmgateway/models";

export interface RerankInput {
	query: string;
	documents: string[];
	top_n?: number;
}

/** Upstream URL and body of a rerank call, in the shape each provider takes. */
export function buildRerankRequest(
	provider: ProviderId,
	baseUrl: string,
	externalId: string,
	{ query, documents, top_n }: RerankInput,
): { url: string; body: Record<string, unknown> } {
	const topN = top_n !== undefined ? { top_n } : {};
	if (provider === "deepinfra") {
		// DeepInfra rerank uses the inference endpoint
		// (https://api.deepinfra.com/v1/inference/{externalId}), which is a
		// sibling of the OpenAI-compatible surface the base URL points at
		// (https://api.deepinfra.com/v1/openai). Drop that suffix so the path
		// doesn't double up to /v1/openai/v1/inference and 404.
		const inferenceBaseUrl = baseUrl.replace(/\/v1\/openai\/?$/, "");
		return {
			url: `${inferenceBaseUrl}/v1/inference/${externalId}`,
			body: { queries: [query], documents },
		};
	}
	if (provider === "aws-bedrock") {
		// Bedrock InvokeModel takes only query, documents and top_n; any other
		// key is a 400.
		return {
			url: `${baseUrl}/model/${externalId}/invoke`,
			body: { query, documents, ...topN },
		};
	}
	// Generic provider: assume a Cohere-compatible rerank endpoint
	return {
		url: `${baseUrl}/v1/rerank`,
		body: { model: externalId, query, documents, ...topN },
	};
}

/**
 * Whether a rerank answer scores every one of `documentCount` documents once.
 * DeepInfra answers with bare `scores`, the others with Cohere-style `results`.
 */
export function isCompleteRanking(
	provider: ProviderId,
	answer: unknown,
	documentCount: number,
): boolean {
	const { scores, results } = (answer ?? {}) as {
		scores?: unknown;
		results?: unknown;
	};
	if (provider === "deepinfra") {
		return (
			Array.isArray(scores) &&
			scores.length === documentCount &&
			scores.every(Number.isFinite)
		);
	}
	if (!Array.isArray(results) || results.length !== documentCount) {
		return false;
	}
	const indexes = new Set<unknown>();
	for (const result of results) {
		if (!Number.isFinite(result?.relevance_score)) {
			return false;
		}
		indexes.add(result.index);
	}
	return Array.from({ length: documentCount }, (_, index) => index).every(
		(index) => indexes.has(index),
	);
}
