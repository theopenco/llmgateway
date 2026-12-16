import { logger } from "@llmgateway/logger";

// OpenAI blocks a safety identifier after a high-confidence policy violation
// and answers every later request carrying it with an "identifier blocked"
// error. LLM Gateway sends one identifier per organization, so the block
// covers the whole organization and is deterministic: no key, region or
// provider can serve the request, and trying another would evade the block.
const BLOCKED_CODES = new Set([
	"identifier_blocked",
	"safety_identifier_blocked",
]);
const BLOCKED_MESSAGE_PATTERNS = [
	/(?:^|[^a-z])identifier[\s_]+blocked(?![a-z])/i,
	/\bsafety[\s_]+identifier\b[^.\n]{0,80}?\b(?:is|was|has been)\s+blocked\b/i,
];
// Only short messages are matched, so a 4xx that echoes request content (a
// prompt saying "identifier blocked") is not mistaken for a block.
const MAX_MESSAGE_LENGTH = 200;

export const SAFETY_IDENTIFIER_BLOCKED_CODE = "safety_identifier_blocked";

export const SAFETY_IDENTIFIER_BLOCKED_MESSAGE =
	"The upstream provider has blocked this organization's safety identifier after a usage policy violation. LLM Gateway does not retry these requests with other keys or providers. Email contact@llmgateway.io if you believe this is a mistake.";

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/**
 * The error objects of a provider error body: the root (bare shapes and
 * Responses stream events), `error`, and a failed response's `error`.
 */
function errorObjects(errorText: string): Record<string, unknown>[] | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(errorText);
	} catch {
		return null;
	}
	const root = asRecord(parsed);
	return [
		root,
		asRecord(root?.error),
		asRecord(asRecord(root?.response)?.error),
	].filter((value) => value !== undefined);
}

function isBlockedMessage(message: unknown): boolean {
	return (
		typeof message === "string" &&
		message.length <= MAX_MESSAGE_LENGTH &&
		BLOCKED_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))
	);
}

export function hasBlockedSafetyIdentifierError(errorText?: string): boolean {
	if (!errorText) {
		return false;
	}

	const objects = errorObjects(errorText);
	if (!objects) {
		return isBlockedMessage(errorText.trim());
	}
	return objects.some(
		(error) =>
			[error.code, error.type].some(
				(value) =>
					typeof value === "string" && BLOCKED_CODES.has(value.toLowerCase()),
			) ||
			// A validation error can echo the rejected value in its message.
			(error.code !== "invalid_value" && isBlockedMessage(error.message)),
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
