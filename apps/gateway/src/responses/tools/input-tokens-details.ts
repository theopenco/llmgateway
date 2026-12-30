/**
 * The Responses API's `usage.input_tokens_details`, built from a chat
 * completion's `usage.prompt_tokens_details` (or a stored response's own
 * `input_tokens_details`, which has the same keys). Besides `cached_tokens` it
 * carries what the chat usage reports of the prompt's cache writes
 * (`cache_write_tokens`, and `cache_creation` split by TTL) and of its audio
 * (`audio_tokens`), each a subset of `input_tokens` like `cached_tokens`, so a
 * client can price a Responses or compaction reply from its counts exactly as
 * it would the chat reply. Fields chat did not report are left out.
 */
export interface ResponsesInputTokensDetails {
	cached_tokens: number;
	cache_write_tokens?: number;
	cache_creation?: {
		ephemeral_5m_input_tokens: number;
		ephemeral_1h_input_tokens: number;
	};
	audio_tokens?: number;
}

function positive(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: 0;
}

export function toResponsesInputTokensDetails(
	promptTokensDetails: unknown,
): ResponsesInputTokensDetails {
	const details =
		promptTokensDetails && typeof promptTokensDetails === "object"
			? (promptTokensDetails as Record<string, unknown>)
			: {};
	// `cache_write_tokens` is the canonical name; `cache_creation_tokens` the
	// older one chat still emits beside it, read only when the canonical one is
	// absent (as applyExtendedUsageFields resolves them).
	const cacheWrites = positive(
		details.cache_write_tokens ?? details.cache_creation_tokens,
	);
	const creation =
		details.cache_creation && typeof details.cache_creation === "object"
			? (details.cache_creation as Record<string, unknown>)
			: null;
	const audio = positive(details.audio_tokens);
	return {
		cached_tokens: positive(details.cached_tokens),
		...(cacheWrites > 0 && { cache_write_tokens: cacheWrites }),
		...(cacheWrites > 0 &&
			creation && {
				cache_creation: {
					ephemeral_5m_input_tokens: positive(
						creation.ephemeral_5m_input_tokens,
					),
					ephemeral_1h_input_tokens: positive(
						creation.ephemeral_1h_input_tokens,
					),
				},
			}),
		...(audio > 0 && { audio_tokens: audio }),
	};
}
