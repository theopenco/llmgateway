import { isRecognizedCodingAgent } from "@llmgateway/shared";
import {
	hasOrganizationEnterpriseFeature,
	type EnterpriseFeatureOrganization,
} from "@llmgateway/shared/enterprise-license";
import {
	resolveSharedSessionsConfig,
	type SharedSessionsConfig,
} from "@llmgateway/shared/shared-sessions";

// Recognized sources that drive workflows or plain API scripts, not coding
// sessions a developer would continue elsewhere.
const AUTOMATION_SOURCES = new Set(["n8n", "openai-sdk"]);

export function isSharedSessionAgent(
	source: string | null | undefined,
): source is string {
	return (
		!!source &&
		isRecognizedCodingAgent(source) &&
		!AUTOMATION_SOURCES.has(source)
	);
}

export interface SharedSessionsAccessInput {
	organization: EnterpriseFeatureOrganization | null | undefined;
	project: { sharedSessions: SharedSessionsConfig | null } | null | undefined;
	apiKey: { keyType: string; kind: string };
	/**
	 * Zero data retention (organization or key policy) or the EU gateway is
	 * in effect: no prompt or answer may be stored.
	 */
	contentStorageForbidden: boolean;
}

/**
 * The project's settings when shared sessions apply to a request made with
 * this key, otherwise null. Every read and write of session content goes
 * through this gate.
 */
export function getSharedSessionsAccess(
	input: SharedSessionsAccessInput,
): SharedSessionsConfig | null {
	if (
		input.contentStorageForbidden ||
		!input.project ||
		input.apiKey.keyType !== "user" ||
		input.apiKey.kind !== "regular"
	) {
		return null;
	}
	const config = resolveSharedSessionsConfig(input.project.sharedSessions);
	if (!config.enabled) {
		return null;
	}
	return hasOrganizationEnterpriseFeature(input.organization, "shared_sessions")
		? config
		: null;
}
