export const EU_ENDPOINT_HOST = "eu.llmgateway.io";
export const EU_ENDPOINT_BASE_URL = `https://${EU_ENDPOINT_HOST}/v1`;
export const EU_ENDPOINT_DOCS_URL =
	"https://docs.llmgateway.io/features/eu-endpoint";

/** Approved wording; never shorten it to "no data leaves the EU". */
export const EU_ENDPOINT_CLAIM =
	"On eu.llmgateway.io, prompts and responses are processed in the EU and models run in EU regions; billing metadata (timestamps, token counts, cost, model, provider, ids, status) is stored in the US.";

/**
 * Mentions of eu.llmgateway.io stay hidden until the endpoint is live. Region
 * labels and the EU filter describe providers' regions and are not gated.
 */
export function isEuEndpointEnabled(): boolean {
	return process.env.NEXT_PUBLIC_EU_ENDPOINT === "true";
}
