import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";

import { resolvePlatformCredential } from "@/chat/tools/resolve-platform-credential.js";
import { buildByokKeyFilter } from "@/chat/tools/resolve-provider-context.js";
import { getApiKeyFingerprint } from "@/lib/api-key-fingerprint.js";
import {
	assertApiKeyWithinUsageLimits,
	assertMemberProjectAccess,
	assertMemberWithinBudget,
	assertProjectWithinBudget,
} from "@/lib/api-key-usage-limits.js";
import {
	findApiKeyByToken,
	findOrganizationById,
	findProjectById,
	findProviderKey,
	type GatewayApiKey,
} from "@/lib/cached-queries.js";
import {
	assertProviderCompliant,
	getActiveCompliancePolicy,
	isModelIdCompliant,
} from "@/lib/compliance.js";
import { getLicensedOrganizationEnvVariant } from "@/lib/enterprise.js";
import { CodedHTTPException } from "@/lib/error-response.js";
import { throwIamException, validateRequestModelAccess } from "@/lib/iam.js";
import { getOrganizationBlockReason } from "@/lib/organization-access.js";
import { forwardedSafetyIdentifier } from "@/lib/safety-identifier.js";
import {
	assertKeyCreatorVerified,
	type UnverifiedWarning,
} from "@/lib/unverified-account.js";

import {
	createUpstreamClientRequestId,
	readProviderKey,
} from "@llmgateway/actions";
import { providerKeyAllowsModel } from "@llmgateway/db";
import { getRequestedModelAlias } from "@llmgateway/models";

import {
	findRealtimeMapping,
	findTranscriptionSessionMapping,
	listRealtimeTranscriptionMappings,
	type RealtimeMappingMatch,
} from "./catalog.js";
import { alibabaKeyServesLive } from "./connect-upstream.js";
import { RealtimeConnectError } from "./errors.js";

import type { InferSelectModel, tables } from "@llmgateway/db";
import type { EnvVarVariant, Provider } from "@llmgateway/models";

type Organization = InferSelectModel<typeof tables.organization>;
type Project = InferSelectModel<typeof tables.project>;
type ProviderKey = InferSelectModel<typeof tables.providerKey>;

/**
 * What the session does: "realtime" is a speech-to-speech session on a
 * `realtime` mapping; "transcription" is a transcription-only session
 * (`intent=transcription`) whose sole model is a `realtimeTranscription`
 * mapping; "live" is an OpenAI Live session (`/v1/live/sessions`) on a
 * `realtimeProtocol: "live"` mapping.
 */
export type RealtimeSessionType = "realtime" | "transcription" | "live";

export interface RealtimePreflightInput {
	token: string | undefined;
	requestedModel: string | undefined;
	/**
	 * `intent` query parameter of the connection. "transcription" restricts
	 * model resolution to transcription mappings; unset lets a transcription
	 * model still open a transcription session, so `?model=gpt-live-transcribe`
	 * works without the extra parameter.
	 */
	intent?: string;
	/** The connection targets `/v1/live/sessions`: resolve Live mappings only. */
	live?: boolean;
	clientIp?: string;
	/** The caller's end-user identifier, only logged as params.safety_identifier. */
	clientSafetyIdentifier?: string;
	/** Secret minting checks availability without selecting an upstream account. */
	advanceRoundRobin?: boolean;
}

export interface RealtimePreflightResult {
	apiKey: GatewayApiKey;
	/** Shared by every later check of the session, so it is warned about once. */
	unverifiedWarning: UnverifiedWarning;
	project: Project;
	organization: Organization;
	sessionType: RealtimeSessionType;
	/**
	 * The session's mapping: the realtime mapping, or for a transcription
	 * session the ASR mapping every transcription event is billed against.
	 */
	match: RealtimeMappingMatch;
	providerKey: ProviderKey | undefined;
	/**
	 * Platform-managed credential serving this credits-mode session, when one
	 * is configured: the database-backed replacement for the provider's `LLM_*`
	 * env vars. Distinct from `providerKey`, which is always the organization's
	 * own BYOK key — a managed credential still bills as `credits`.
	 */
	managedKey: ProviderKey | undefined;
	/**
	 * Provider-key id to attribute upstream health failures to, following the
	 * credential actually sent: the BYOK key or the managed credential.
	 */
	trackedKeyHealthId: string | undefined;
	upstreamToken: string;
	usedApiKeyHash: string;
	envVarName: string | undefined;
	configIndex: number;
	/** Env-var variant the organization maps to, for env-backed settings reads. */
	envVariant: EnvVarVariant | undefined;
	usedMode: "api-keys" | "credits";
	/**
	 * Canonical ids of the input-audio transcription models this API key's IAM
	 * rules allow on the session's provider. Input transcription is billable
	 * work on a separate model, so it has to clear the same per-key IAM rules
	 * (allowed models, price ceilings, IP ranges) as the realtime model itself.
	 */
	allowedTranscriptionModelIds: string[];
	/**
	 * Originating client IP of the connection, retained so per-generation gates
	 * can re-evaluate IP-scoped IAM rules.
	 */
	clientIp: string | undefined;
	/** The caller's end-user identifier, logged on every row of the session. */
	clientSafetyIdentifier: string | undefined;
	/**
	 * Stable, privacy-preserving identifier forwarded upstream via the
	 * OpenAI-Safety-Identifier header; undefined when the managed credential
	 * turns forwarding off.
	 */
	safetyIdentifier: string | undefined;
	/**
	 * Gateway-generated id sent in the provider's client request id header on
	 * the upstream handshake and logged on every row of the session; null when
	 * the provider takes none.
	 */
	upstreamClientRequestId?: string | null;
}

/**
 * Realtime bills regular PAYG credits only, never dev- or chat-plan pools.
 */
export function getRealtimeCreditBalance(
	organization: Pick<Organization, "credits">,
): Decimal {
	return new Decimal(organization.credits ?? "0");
}

function toConnectError(error: unknown): RealtimeConnectError {
	if (error instanceof RealtimeConnectError) {
		return error;
	}
	if (error instanceof HTTPException) {
		return new RealtimeConnectError(
			error.status,
			error instanceof CodedHTTPException ? error.code : "request_rejected",
			error.message,
			{ cause: error.cause },
		);
	}
	throw error;
}

/**
 * Validate the LLMGateway credential, project, organization, model and
 * upstream credential before completing a realtime WebSocket upgrade. Throws
 * RealtimeConnectError with an HTTP status so the upgrade handler can reject
 * the socket with a proper HTTP response instead of opening the session.
 */
export async function runRealtimePreflight(
	input: RealtimePreflightInput,
): Promise<RealtimePreflightResult> {
	try {
		return await runRealtimePreflightInner(input);
	} catch (error) {
		throw toConnectError(error);
	}
}

async function runRealtimePreflightInner(
	input: RealtimePreflightInput,
): Promise<RealtimePreflightResult> {
	if (!input.token) {
		throw new RealtimeConnectError(
			401,
			"missing_api_key",
			"Unauthorized: No API key provided. Expected 'Authorization: Bearer your-api-token' header.",
		);
	}
	if (
		input.intent !== undefined &&
		(input.live || input.intent !== "transcription")
	) {
		throw new RealtimeConnectError(
			400,
			"invalid_intent",
			`Unsupported 'intent' query parameter: ${input.intent}. Omit it for a realtime session or use intent=transcription.`,
		);
	}
	const transcriptionIntent = input.intent === "transcription";
	if (!input.requestedModel) {
		throw new RealtimeConnectError(
			400,
			"missing_model",
			input.live
				? "Missing required 'model' query parameter, e.g. /v1/live/sessions?model=gpt-live-1.2. The gateway pins the model at connection time."
				: transcriptionIntent
					? "Missing required 'model' query parameter, e.g. /v1/realtime?intent=transcription&model=gpt-live-transcribe. The gateway pins the transcription model at connection time."
					: "Missing required 'model' query parameter, e.g. /v1/realtime?model=gpt-realtime.",
		);
	}

	// Authenticate before model resolution so unauthenticated callers get a
	// 401 instead of catalogue-dependent errors.
	const apiKey = await findApiKeyByToken(input.token);
	if (!apiKey) {
		throw new RealtimeConnectError(
			401,
			"invalid_api_key",
			"Unauthorized: Invalid LLMGateway API token. The token could not be found. Go to the LLMGateway 'API Keys' page to generate a new token.",
		);
	}
	if (apiKey.status !== "active") {
		throw new RealtimeConnectError(
			401,
			"inactive_api_key",
			"Unauthorized: This LLMGateway API token is not active (it may be disabled or deleted).",
		);
	}
	const unverifiedWarning: UnverifiedWarning = { logged: false };
	await assertKeyCreatorVerified(
		input.token,
		"/v1/realtime",
		unverifiedWarning,
	);

	let sessionType: RealtimeSessionType = input.live ? "live" : "realtime";
	let match = transcriptionIntent
		? null
		: findRealtimeMapping(
				input.requestedModel,
				undefined,
				input.live ? "live" : undefined,
			);
	if (!match && !input.live) {
		match = findTranscriptionSessionMapping(input.requestedModel);
		if (match) {
			sessionType = "transcription";
		}
	}
	if (
		!match &&
		!input.live &&
		findRealtimeMapping(input.requestedModel, undefined, "live")
	) {
		throw new RealtimeConnectError(
			400,
			"model_not_found",
			`${input.requestedModel} speaks the OpenAI Live protocol. Connect to /v1/live/sessions?model=${encodeURIComponent(input.requestedModel)} instead.`,
		);
	}
	if (!match) {
		throw new RealtimeConnectError(
			400,
			"model_not_found",
			input.live
				? `Live model not found: ${input.requestedModel}`
				: transcriptionIntent
					? `Realtime transcription model not found: ${input.requestedModel}`
					: `Realtime model not found: ${input.requestedModel}`,
		);
	}
	// Transcription sessions speak the OpenAI realtime protocol end to end
	// (ElevenLabs its own); the Gemini session implementation has no
	// transcription-only mode.
	if (
		sessionType === "transcription" &&
		match.mapping.providerId === "google-ai-studio"
	) {
		throw new RealtimeConnectError(
			400,
			"model_not_found",
			`Realtime transcription model not found: ${input.requestedModel}`,
		);
	}
	// Provider-scoped kill switch. Enforced here so it covers both client-secret
	// minting and the WebSocket upgrade with the same normal 503, instead of a
	// mint succeeding and the upgrade failing opaquely.
	if (
		match.mapping.providerId === "google-ai-studio" &&
		process.env.REALTIME_GEMINI_DISABLED === "true"
	) {
		throw new RealtimeConnectError(
			503,
			"realtime_gemini_disabled",
			"Gemini realtime sessions are temporarily unavailable.",
		);
	}

	// End-user session tokens (LLM SDK) and platform keys are deferred for
	// realtime: their wallet-substitution billing path is not wired up here.
	if (apiKey.keyType !== "user" || apiKey.endUserSession) {
		throw new RealtimeConnectError(
			403,
			"unsupported_key_type",
			"Realtime sessions currently require a regular developer API key. End-user session tokens and platform keys are not supported yet.",
		);
	}

	const project = await findProjectById(apiKey.projectId);
	if (!project) {
		throw new RealtimeConnectError(
			500,
			"project_not_found",
			"Could not find project",
		);
	}
	if (project.status === "deleted") {
		throw new RealtimeConnectError(
			410,
			"project_archived",
			"Project has been archived and is no longer accessible",
		);
	}

	await assertMemberProjectAccess(apiKey, project.organizationId);
	await assertMemberWithinBudget(apiKey.createdBy, project.organizationId);
	assertApiKeyWithinUsageLimits(apiKey);
	await assertProjectWithinBudget(project, apiKey);

	const organization = await findOrganizationById(project.organizationId);
	if (!organization) {
		throw new RealtimeConnectError(
			500,
			"organization_not_found",
			"Could not find organization",
		);
	}
	const organizationBlocked = getOrganizationBlockReason(organization);
	if (organizationBlocked) {
		throw new RealtimeConnectError(
			organizationBlocked.status,
			organizationBlocked.status === 403
				? "organization_high_risk"
				: "organization_disabled",
			organizationBlocked.message,
		);
	}
	// Dev-plan and chat-plan credit pools are deferred: realtime v1 bills
	// regular PAYG credits or BYOK keys only.
	if (organization.kind !== "default") {
		throw new RealtimeConnectError(
			403,
			"unsupported_plan",
			"Realtime sessions are not available for coding or chat plan organizations. Use a regular pay-as-you-go organization.",
		);
	}

	const providerId = match.mapping.providerId;

	const iamValidation = await validateRequestModelAccess({
		apiKey,
		organizationId: project.organizationId,
		providerAccessRestriction: organization.providerAccessRestriction,
		requestedModel: match.modelId,
		requestedProvider: providerId,
		requestedModelAlias: getRequestedModelAlias(
			input.requestedModel,
			match.modelId,
		),
		activeModelInfo: match.modelDef,
		clientIp: input.clientIp,
	});
	if (!iamValidation.allowed) {
		try {
			throwIamException(iamValidation.reason ?? "Model access denied");
		} catch (error) {
			throw toConnectError(error);
		}
		// Defense in depth: never fall through to credential resolution if
		// throwIamException ever stops throwing.
		throw new RealtimeConnectError(
			403,
			"model_access_denied",
			iamValidation.reason ?? "Model access denied",
		);
	}

	await assertProviderCompliant(
		organization,
		providerId,
		{
			organizationId: project.organizationId,
			modelId: match.modelId,
			apiKeyId: apiKey.id,
			model: input.requestedModel,
		},
		apiKey,
	);

	// ASR is separately billable. Every candidate must pass IAM and both model
	// policies; its provider already passed compliance above.
	const compliancePolicy = getActiveCompliancePolicy(organization, apiKey);
	const allowedTranscriptionModelIds: string[] =
		sessionType === "transcription" ? [match.modelId] : [];
	for (const candidate of sessionType !== "realtime"
		? []
		: listRealtimeTranscriptionMappings(providerId)) {
		const validation = await validateRequestModelAccess({
			apiKey,
			organizationId: project.organizationId,
			providerAccessRestriction: organization.providerAccessRestriction,
			requestedModel: candidate.modelId,
			requestedProvider: providerId,
			activeModelInfo: candidate.modelDef,
			clientIp: input.clientIp,
		});
		if (
			validation.allowed &&
			(!compliancePolicy ||
				isModelIdCompliant(candidate.modelId, compliancePolicy))
		) {
			allowedTranscriptionModelIds.push(candidate.modelId);
		}
	}

	// --- Upstream credential resolution (mirrors the embeddings path) ---
	let providerKey: ProviderKey | undefined;
	let managedKey: ProviderKey | undefined;
	let upstreamToken: string | undefined;
	let configIndex = 0;
	let envVarName: string | undefined;
	const envVariant = getLicensedOrganizationEnvVariant(organization);
	const byokKeyFilter = buildByokKeyFilter(
		match.modelId,
		providerId === "alibaba" ? alibabaKeyServesLive : undefined,
	);

	const resolveCredits = async () => {
		const platformCredential = await resolvePlatformCredential(
			providerId as Provider,
			{
				selectionScope: match.modelId,
				model: match.modelId,
				variant: envVariant,
				organizationId: project.organizationId,
				region: undefined,
				requiresServiceTier: false,
				advanceRoundRobin: input.advanceRoundRobin,
				// Qwen-Audio-Live has no host without a workspace.
				filter:
					providerId === "alibaba"
						? (key) => Boolean(key.config?.workspaceId)
						: undefined,
			},
		);
		managedKey = platformCredential.managedKey;
		upstreamToken = platformCredential.token;
		configIndex = platformCredential.configIndex;
		envVarName = platformCredential.envVarName;
	};

	const assertCredits = () => {
		if (getRealtimeCreditBalance(organization).lte(0)) {
			throw new RealtimeConnectError(
				402,
				"insufficient_credits",
				`Organization ${organization.id} has insufficient credits`,
			);
		}
	};

	if (project.mode === "api-keys") {
		providerKey = await findProviderKey(
			project.organizationId,
			providerId,
			match.modelId,
			undefined,
			byokKeyFilter,
		);
		if (!providerKey) {
			throw new RealtimeConnectError(
				400,
				"no_provider_key",
				providerId === "alibaba"
					? "Qwen-Audio-Live sessions need an Alibaba provider key for the Singapore region with its workspace ID. Please add one in your settings or add credits and switch to credits or hybrid mode."
					: `No API key set for provider: ${providerId}. Please add a provider key in your settings or add credits and switch to credits or hybrid mode.`,
			);
		}
		upstreamToken = readProviderKey(providerKey);
	} else if (project.mode === "credits") {
		assertCredits();
		await resolveCredits();
	} else if (project.mode === "hybrid") {
		providerKey = await findProviderKey(
			project.organizationId,
			providerId,
			match.modelId,
			undefined,
			byokKeyFilter,
		);
		if (providerKey) {
			upstreamToken = readProviderKey(providerKey);
		} else {
			assertCredits();
			await resolveCredits();
		}
	} else {
		throw new RealtimeConnectError(
			400,
			"invalid_project_mode",
			`Invalid project mode: ${project.mode}`,
		);
	}

	// Only the official provider endpoint is supported for realtime v1: a BYOK
	// custom base URL (proxy) would silently bypass the metering-critical event
	// contract this service depends on. An Azure base URL is the alternative to
	// a resource name for addressing the customer's own Azure endpoint, so it is
	// allowed there.
	if (providerKey?.baseUrl && match.mapping.providerId !== "azure") {
		throw new RealtimeConnectError(
			400,
			"custom_base_url_unsupported",
			"Realtime sessions do not support provider keys with a custom base URL. Remove the base URL override or use credits mode.",
		);
	}

	if (!upstreamToken) {
		throw new RealtimeConnectError(500, "no_token", "No token");
	}

	return {
		apiKey,
		unverifiedWarning,
		project,
		organization,
		sessionType,
		match,
		providerKey,
		managedKey,
		trackedKeyHealthId: providerKey?.id ?? managedKey?.id,
		upstreamToken,
		usedApiKeyHash: getApiKeyFingerprint(upstreamToken),
		envVarName,
		configIndex,
		envVariant,
		// Only an organization-owned BYOK key means the org pays the provider
		// directly. A platform-managed credential still bills as credits.
		usedMode: providerKey ? "api-keys" : "credits",
		// The session pins transcription on the same upstream credential, so only
		// models that credential may serve are offered.
		allowedTranscriptionModelIds: allowedTranscriptionModelIds.filter((id) =>
			providerKeyAllowsModel((providerKey ?? managedKey)?.allowedModels, id),
		),
		clientIp: input.clientIp,
		clientSafetyIdentifier: input.clientSafetyIdentifier,
		safetyIdentifier: forwardedSafetyIdentifier(
			managedKey,
			organization.safetyIdentifier,
		),
		upstreamClientRequestId: createUpstreamClientRequestId(
			match.mapping.providerId as Provider,
		),
	};
}
