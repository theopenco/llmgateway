/** Our limit at OpenAI as a 429 reported it. Internal: never sent to a client. */
export interface OpenAIRateLimitSnapshot {
	limitRequests?: string;
	remainingRequests?: string;
	resetRequests?: string;
	limitTokens?: string;
	remainingTokens?: string;
	resetTokens?: string;
	limitProjectTokens?: string;
	remainingProjectTokens?: string;
	resetProjectTokens?: string;
}

/** https://developers.openai.com/api/docs/guides/rate-limits#rate-limits-in-headers */
const HEADERS: Record<keyof OpenAIRateLimitSnapshot, string> = {
	limitRequests: "x-ratelimit-limit-requests",
	remainingRequests: "x-ratelimit-remaining-requests",
	resetRequests: "x-ratelimit-reset-requests",
	limitTokens: "x-ratelimit-limit-tokens",
	remainingTokens: "x-ratelimit-remaining-tokens",
	resetTokens: "x-ratelimit-reset-tokens",
	limitProjectTokens: "x-ratelimit-limit-project-tokens",
	remainingProjectTokens: "x-ratelimit-remaining-project-tokens",
	resetProjectTokens: "x-ratelimit-reset-project-tokens",
};

const MAX_VALUE_LENGTH = 32;

/** The rate-limit headers present on a response, or undefined without any. */
export function readOpenAIRateLimitHeaders(
	headers: Headers,
): OpenAIRateLimitSnapshot | undefined {
	const entries = Object.entries(HEADERS).flatMap(([field, header]) => {
		const value = headers.get(header)?.trim();
		return value ? [[field, value.slice(0, MAX_VALUE_LENGTH)]] : [];
	});
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
