import type { Provider } from "@llmgateway/models";

/**
 * Map a provider-specific finish reason to an OpenAI-canonical value
 * (one of: "stop", "length", "tool_calls", "content_filter").
 *
 * Without this mapping, OpenAI-compatible clients (such as the Vercel AI
 * SDK) fall back to "other" when they receive raw provider values like
 * Google's "STOP" / "MAX_TOKENS" or Anthropic's "end_turn" / "tool_use".
 *
 * This function is idempotent: passing an already-canonical value returns
 * it unchanged, regardless of the provider.
 */
export function mapFinishReasonToOpenai(
	finishReason: string | null | undefined,
	usedProvider: Provider | string | null | undefined,
	hasToolCalls = false,
	promptBlockReason?: string,
): string {
	if (promptBlockReason) {
		return "content_filter";
	}

	// Anthropic-family safety-classifier refusals (`stop_reason: "refusal"` on
	// the direct API, Vertex, and Bedrock) have no OpenAI-canonical equivalent.
	// Surface them as "content_filter" so OpenAI-compatible clients don't fall
	// back to "other"/"stop" for a policy refusal.
	if (finishReason === "refusal") {
		return "content_filter";
	}

	// Anthropic models stop with `model_context_window_exceeded` when generation
	// hits the model's context window before `max_tokens`. Like `refusal`, it
	// surfaces across the direct API, Vertex, and Bedrock, so map it uniformly
	// to the OpenAI-canonical length limit.
	if (finishReason === "model_context_window_exceeded") {
		return "length";
	}

	// Claude models after 5.5 stop with `schema_enforcement_failed` when
	// structured output or a strict tool call never matched its schema. The
	// output is cut short or missing, so report it as incomplete: "stop" would
	// tell clients the JSON is safe to parse.
	if (finishReason === "schema_enforcement_failed") {
		return "length";
	}

	// Mistral stops with `model_length` and Z.ai (direct or through Novita) with
	// `sensitive`. The provider parsers already map them, but `chat.ts` keeps the
	// raw upstream reason for logging and passes it here for the final chunk
	// of a healed JSON stream, so map them here as well.
	if (finishReason === "model_length") {
		return "length";
	}

	if (finishReason === "sensitive") {
		return "content_filter";
	}

	switch (finishReason) {
		case "stop":
		case "length":
		case "tool_calls":
		case "content_filter":
			return finishReason;
	}

	switch (usedProvider) {
		case "google-ai-studio":
		case "google-vertex":
		case "quartz":
			if (!finishReason) {
				return hasToolCalls ? "tool_calls" : "stop";
			}
			switch (finishReason) {
				case "STOP":
					return hasToolCalls ? "tool_calls" : "stop";
				case "MAX_TOKENS":
					return "length";
				case "MALFORMED_FUNCTION_CALL":
				case "UNEXPECTED_TOOL_CALL":
					return "tool_calls";
				case "SAFETY":
				case "PROHIBITED_CONTENT":
				case "RECITATION":
				case "BLOCKLIST":
				case "SPII":
				case "LANGUAGE":
				case "IMAGE_SAFETY":
				case "IMAGE_PROHIBITED_CONTENT":
				case "IMAGE_RECITATION":
					return "content_filter";
				// NO_IMAGE means generation finished without emitting an image, and
				// OTHER/IMAGE_OTHER are Google's unspecified/forward-compatibility
				// buckets — none of them is a policy block, so reporting them as
				// content_filter blamed our filter for ordinary upstream outcomes.
				// The raw reason is still retained on the log row.
				case "NO_IMAGE":
				case "IMAGE_OTHER":
				case "OTHER":
					return "stop";
				default:
					return "stop";
			}
		case "anthropic":
		case "vertex-anthropic":
		case "azure-anthropic":
			if (!finishReason) {
				return hasToolCalls ? "tool_calls" : "stop";
			}
			switch (finishReason) {
				case "end_turn":
				case "stop_sequence":
					return "stop";
				case "max_tokens":
					return "length";
				case "tool_use":
					return "tool_calls";
				default:
					return "stop";
			}
		case "aws-bedrock":
			// Claude on Bedrock's Messages API returns Anthropic stop reasons;
			// Converse and OpenAI-compatible responses are already canonical.
			switch (finishReason) {
				case "end_turn":
				case "stop_sequence":
					return "stop";
				case "max_tokens":
					return "length";
				case "tool_use":
					return "tool_calls";
			}
			if (!finishReason) {
				return hasToolCalls ? "tool_calls" : "stop";
			}
			return finishReason;
		default:
			// OpenAI-format providers already emit canonical values
			// (the idempotency switch above handles the canonical cases)
			if (!finishReason) {
				return hasToolCalls ? "tool_calls" : "stop";
			}
			return finishReason;
	}
}

/**
 * Finish reason stored on a non-streaming log row. Clients get the canonical
 * value, but the log keeps Mistral's `model_length` and Z.ai/Novita's
 * `sensitive`, as streaming rows do, so exact finish-reason filters still
 * match. Every other value is stored as is.
 */
export function finishReasonForLog(
	finishReason: string | null,
	rawFinishReason: string | null | undefined,
): string | null {
	if (
		(rawFinishReason === "model_length" || rawFinishReason === "sensitive") &&
		finishReason === mapFinishReasonToOpenai(rawFinishReason, null)
	) {
		return rawFinishReason;
	}
	return finishReason;
}
