export { hasBlockedSafetyIdentifierError } from "@llmgateway/shared/provider-errors";

export const SAFETY_IDENTIFIER_BLOCKED_CODE = "safety_identifier_blocked";

export const SAFETY_IDENTIFIER_BLOCKED_MESSAGE =
	"The upstream provider has blocked this organization's safety identifier after a usage policy violation. LLM Gateway does not retry these requests with other keys or providers. Email contact@llmgateway.io if you believe this is a mistake.";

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
