import { logger } from "@llmgateway/logger";

// OpenAI blocks a safety identifier after a high-confidence policy violation
// and answers every later request carrying it with an "identifier blocked"
// error. LLM Gateway sends one identifier per organization, so the block
// covers the whole organization and is deterministic: no key, region or
// provider can serve the request, and trying another would evade the block.
const BLOCKED_SAFETY_IDENTIFIER_PATTERNS = [
	// Message text and the `identifier_blocked` / `safety_identifier_blocked` codes.
	/(?:^|[^a-z])identifier[\s_]+blocked(?![a-z])/i,
	/\bsafety[\s_]+identifier\b[^.\n]{0,80}?\b(?:is|was|has been)\s+blocked\b/i,
];

export const SAFETY_IDENTIFIER_BLOCKED_CODE = "safety_identifier_blocked";

export const SAFETY_IDENTIFIER_BLOCKED_MESSAGE =
	"The upstream provider has blocked this organization's safety identifier after a usage policy violation. LLM Gateway does not retry these requests with other keys or providers. Email contact@llmgateway.io if you believe this is a mistake.";

export function hasBlockedSafetyIdentifierError(errorText?: string): boolean {
	if (!errorText) {
		return false;
	}

	return BLOCKED_SAFETY_IDENTIFIER_PATTERNS.some((pattern) =>
		pattern.test(errorText),
	);
}

export interface BlockedSafetyIdentifierContext {
	organizationId: string;
	projectId: string;
	apiKeyId: string;
	requestId: string;
	usedProvider: string;
	usedModel: string;
}

/** Surfaces the block for human review; the request itself is already failed. */
export function reportBlockedSafetyIdentifier(
	context: BlockedSafetyIdentifierContext,
): void {
	logger.warn("Upstream provider blocked the organization safety identifier", {
		...context,
	});
}

export function blockedSafetyIdentifierErrorBody(context: {
	requestedProvider?: string;
	usedProvider: string;
	requestedModel?: string;
	usedInternalModel?: string;
}) {
	return {
		error: {
			message: SAFETY_IDENTIFIER_BLOCKED_MESSAGE,
			type: "invalid_request_error",
			param: null,
			code: SAFETY_IDENTIFIER_BLOCKED_CODE,
			requestedProvider: context.requestedProvider,
			usedProvider: context.usedProvider,
			requestedModel: context.requestedModel,
			usedInternalModel: context.usedInternalModel,
		},
	};
}
