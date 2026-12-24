import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { buildRoutingAttempt } from "@/chat/tools/build-routing-attempt.js";
import { createLogEntry } from "@/chat/tools/create-log-entry.js";
import { extractCustomHeaders } from "@/chat/tools/extract-custom-headers.js";
import { getFinishReasonFromError } from "@/chat/tools/get-finish-reason-from-error.js";
import { getProviderEnv } from "@/chat/tools/get-provider-env.js";
import { parseRetryAfterMs } from "@/chat/tools/openai-content-filter.js";
import { getCredentialSetting } from "@/chat/tools/resolve-platform-credential.js";
import {
	buildDevPlanCreditLimitError,
	getAvailableCredits,
} from "@/chat/tools/resolve-provider-context.js";
import {
	getErrorType,
	type RoutingAttempt,
	shouldRetryAlternateKey,
} from "@/chat/tools/retry-with-fallback.js";
import { validateSource } from "@/chat/tools/validate-source.js";
import { getApiKeyFingerprint } from "@/lib/api-key-fingerprint.js";
import {
	reportKeyError,
	reportKeySuccess,
	reportTrackedKeyError,
	reportTrackedKeySuccess,
} from "@/lib/api-key-health.js";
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
} from "@/lib/cached-queries.js";
import {
	assertProviderCompliant,
	getEffectiveRetentionLevel,
} from "@/lib/compliance.js";
import {
	applyEndUserSession,
	assertTestWalletModelAllowed,
} from "@/lib/end-user-session.js";
import { getLicensedOrganizationEnvVariant } from "@/lib/enterprise.js";
import { buildOpenAIErrorBody } from "@/lib/error-response.js";
import {
	rateLimitHeaders,
	standardErrorResponses,
} from "@/lib/error-schemas.js";
import { assertEuResidentCandidate } from "@/lib/eu-mode.js";
import { extractApiToken } from "@/lib/extract-api-token.js";
import { fetchProvider } from "@/lib/fetch-provider.js";
import { throwIamException, validateRequestModelAccess } from "@/lib/iam.js";
import {
	calculateDataStorageCost,
	insertLog,
	recordProviderKeyUsageById,
} from "@/lib/logs.js";
import { formatUsedModelForDisplay } from "@/lib/model-response-id.js";
import {
	getExcludedModerationEnvIndices,
	markModerationKeyRateLimited,
	moderationEnvKeyId,
	resolveModerationCredential,
	resolvePassedOverModerationKey,
} from "@/lib/moderation-key-spread.js";
import { readModerationSettings } from "@/lib/moderation-settings.js";
import {
	type OpenAIRateLimitSnapshot,
	readOpenAIRateLimitHeaders,
} from "@/lib/openai-rate-limit-headers.js";
import { assertOrganizationUsable } from "@/lib/organization-access.js";
import { providerAccountErrorResponse } from "@/lib/provider-account-errors.js";
import { clientSafetyIdentifierFields } from "@/lib/safety-identifier.js";
import { assertSpendLimit } from "@/lib/spend-limit.js";
import { createCombinedSignal, isTimeoutError } from "@/lib/timeout-config.js";
import { usageWithCostSchema, withUsageCost } from "@/lib/usage-cost.js";

import {
	getProviderDefaultBaseUrl,
	getProviderHeaders,
	getUpstreamRequestId,
	createUpstreamClientRequestId,
	providerKeyLabel,
	readProviderKey,
} from "@llmgateway/actions";
import { shortid } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { models } from "@llmgateway/models";
import { MODERATION_MODEL_ID } from "@llmgateway/shared";
import { getClientIpFromRequest } from "@llmgateway/shared/client-ip";

import {
	enforceModerationRateLimit,
	hasModerationRateLimitRoom,
} from "./rate-limit.js";

import type { ServerTypes } from "@/vars.js";
import type {
	FailedKeyAttempt,
	InferSelectModel,
	tables,
} from "@llmgateway/db";
import type { Context } from "hono";

/**
 * Flat per-request price for `/v1/moderations`, in USD. OpenAI serves the
 * moderation models for free, but we still pay for the request handling,
 * logging and storage around it, so every successful moderation is billed at
 * this fixed rate regardless of input size or moderation model.
 */
export const MODERATION_REQUEST_PRICE = 0.00001;

// Moderation runs a fixed pseudo-model outside the catalogue that no
// allowedModels list can name (see applicableRuleTypes in lib/iam.ts), so a
// model-restricted key is not excluded from it.
const moderationKeyFilter = (): boolean => true;
const DEFAULT_UPSTREAM_MODERATION_MODEL = "omni-moderation-latest";
const CANONICAL_MODERATION_MODEL = formatUsedModelForDisplay(
	"openai",
	MODERATION_MODEL_ID,
);

const moderationInputTextSchema = z.string().openapi({
	description: "Plain text input to classify.",
	example: "I want to harm someone.",
});

const moderationInputContentSchema = z
	.object({
		type: z.enum(["text", "image_url"]).openapi({
			description: "Input item type.",
			example: "text",
		}),
		text: z.string().optional().openapi({
			description: "Text content for `type: text` items.",
			example: "Please review this sentence.",
		}),
		image_url: z
			.object({
				url: z.string().openapi({
					description: "Image URL or data URL for `type: image_url` items.",
					example: "https://example.com/image.png",
				}),
			})
			.optional()
			.openapi({
				description: "Image payload for `type: image_url` items.",
			}),
	})
	.openapi({
		description: "Multimodal moderation input item.",
	});

const moderationInputSchema = z
	.union([
		moderationInputTextSchema,
		z.array(moderationInputTextSchema),
		z.array(moderationInputContentSchema),
	])
	.openapi({
		description:
			"Plain text, an array of text strings, or an array of multimodal input items.",
		example: "I want to harm someone.",
	});

const moderationResultSchema = z
	.object({
		flagged: z.boolean().openapi({
			description: "Whether the input was flagged.",
			example: true,
		}),
		categories: z
			.record(z.string(), z.boolean())
			.optional()
			.openapi({
				description: "Category flags returned by the moderation model.",
				example: {
					violence: true,
					self_harm: false,
				},
			}),
		category_scores: z
			.record(z.string(), z.number())
			.optional()
			.openapi({
				description: "Model confidence scores for each category.",
				example: {
					violence: 0.98,
					self_harm: 0.01,
				},
			}),
		category_applied_input_types: z
			.record(z.string(), z.array(z.string()))
			.optional()
			.openapi({
				description: "Input types that contributed to each category decision.",
			}),
	})
	.passthrough()
	.openapi({
		description: "One moderation result entry.",
	});

const moderationResponseSchema = z
	.object({
		id: z.string().optional().openapi({
			description: "Moderation response ID.",
			example: "modr-123",
		}),
		model: z.string().optional().openapi({
			description: "Moderation model used for the request.",
			example: CANONICAL_MODERATION_MODEL,
		}),
		results: z.array(moderationResultSchema).optional().openapi({
			description: "Moderation results for the submitted input.",
		}),
		usage: usageWithCostSchema.optional(),
	})
	.passthrough()
	.openapi({
		description: "Moderation response payload.",
	});

const moderationRequestSchema = z.object({
	...clientSafetyIdentifierFields,
	input: moderationInputSchema,
	model: z
		.string()
		.optional()
		.default(DEFAULT_UPSTREAM_MODERATION_MODEL)
		.openapi({
			description:
				"OpenAI moderation model. Defaults to omni-moderation-latest.",
			example: "omni-moderation-latest",
		}),
});

function normalizeModerationInputToMessages(input: unknown) {
	if (Array.isArray(input)) {
		return input.map((item) => ({
			role: "user" as const,
			content: item,
		}));
	}

	return [
		{
			role: "user" as const,
			content: input,
		},
	];
}

function getResponseContent(responseJson: unknown): string | null {
	if (responseJson === null || responseJson === undefined) {
		return null;
	}

	return JSON.stringify(responseJson);
}

/**
 * Moderation is billed per request, so a request that would be served with our
 * credentials needs a credit balance behind it. Mirrors the credit gate on the
 * other paid endpoints; there is no free-model escape hatch here because the
 * moderation pseudo-model is always billed.
 */
async function assertCreditsAvailableForModeration(
	c: Context,
	organization: InferSelectModel<typeof tables.organization>,
	insufficientCreditsMessage: string,
	devPlanMessagePrefix: string,
) {
	// Moderation is always billed, so it is never free-model exempt.
	await assertSpendLimit(c, organization, false);

	const {
		devPlanCreditsRemaining,
		chatPlanCreditsRemaining,
		totalAvailableCredits,
	} = getAvailableCredits(organization);

	if (totalAvailableCredits > 0) {
		return;
	}

	if (organization.devPlan !== "none" && devPlanCreditsRemaining <= 0) {
		throw buildDevPlanCreditLimitError(organization, devPlanMessagePrefix);
	}

	if (organization.chatPlan !== "none" && chatPlanCreditsRemaining <= 0) {
		const renewalDate = organization.chatPlanExpiresAt
			? new Date(organization.chatPlanExpiresAt).toLocaleDateString()
			: "your next billing date";
		throw new HTTPException(402, {
			message: `Chat Plan credit limit reached. Upgrade your plan or wait for renewal on ${renewalDate}.`,
		});
	}

	throw new HTTPException(402, { message: insufficientCreditsMessage });
}

interface FailedModerationAttempt {
	/** Provider key id, or `env:<index>`; never the key. */
	keyId: string;
	/** 0 when no response came back. */
	status: number;
	errorType: string;
	upstreamClientRequestId?: string | null;
	upstreamRequestId?: string | null;
	/** Our limits at OpenAI: they stay on the log line, out of the log row. */
	rateLimit?: OpenAIRateLimitSnapshot;
}

/**
 * One line for a request whose failed attempts say more than its log row: a 429
 * or a change of key. A single other failure is in the row already.
 */
function logFailedModerationAttempts(
	ids: Record<
		"requestId" | "organizationId" | "projectId" | "apiKeyId",
		string
	>,
	attempts: FailedModerationAttempt[],
	outcome: "recovered" | "failed" | "canceled",
) {
	const first = attempts[0];
	if (
		!first ||
		(attempts.length === 1 && outcome === "failed" && first.status !== 429)
	) {
		return;
	}
	logger.warn("gateway_moderations_error", { ...ids, outcome, attempts });
}

export const moderations = new OpenAPIHono<ServerTypes>();

const createModeration = createRoute({
	operationId: "v1_moderations",
	summary: "Moderations",
	description: "Classify text or multimodal inputs with OpenAI moderation.",
	method: "post",
	path: "/",
	security: [
		{
			bearerAuth: [],
		},
	],
	request: {
		body: {
			content: {
				"application/json": {
					schema: moderationRequestSchema,
				},
			},
		},
	},
	responses: {
		200: {
			headers: rateLimitHeaders,
			content: {
				"application/json": {
					schema: moderationResponseSchema,
				},
			},
			description: "Moderation response.",
		},
		...standardErrorResponses(),
	},
});

moderations.openapi(createModeration, async (c): Promise<any> => {
	const requestId = c.req.header("x-request-id")?.trim() || shortid(40);
	c.header("x-request-id", requestId);

	let rawBody: unknown;
	try {
		rawBody = await c.req.json();
	} catch {
		return c.json(
			{
				error: {
					message: "Invalid JSON in request body",
					type: "invalid_request_error",
					param: null,
					code: "invalid_json",
				},
			},
			400,
		);
	}

	const validationResult = moderationRequestSchema.safeParse(rawBody);
	if (!validationResult.success) {
		return c.json(
			{
				error: {
					message: "Invalid request parameters",
					type: "invalid_request_error",
					param: null,
					code: "invalid_parameters",
				},
			},
			400,
		);
	}

	const { input, model: requestedModel } = validationResult.data;
	const upstreamModel =
		requestedModel === CANONICAL_MODERATION_MODEL ||
		requestedModel === MODERATION_MODEL_ID
			? DEFAULT_UPSTREAM_MODERATION_MODEL
			: requestedModel;
	const startedAt = Date.now();
	const source = validateSource(
		c.req.header("x-source"),
		c.req.header("HTTP-Referer"),
	);
	const userAgent = c.req.header("User-Agent") ?? undefined;
	const debugMode =
		c.req.header("x-debug") === "true" ||
		process.env.FORCE_DEBUG_MODE === "true" ||
		process.env.NODE_ENV !== "production";
	const customHeaders = extractCustomHeaders(c);
	const normalizedMessages = normalizeModerationInputToMessages(input);

	const token = extractApiToken(c);
	const apiKey = await findApiKeyByToken(token);

	if (!apiKey) {
		throw new HTTPException(401, {
			message:
				"Unauthorized: Invalid LLMGateway API token. The token could not be found. Go to the LLMGateway 'API Keys' page to generate a new token.",
		});
	}

	if (apiKey.status !== "active") {
		throw new HTTPException(401, {
			message:
				"Unauthorized: This LLMGateway API token is not active (it may be disabled or deleted). Go to the LLMGateway 'API Keys' page to generate a new token.",
		});
	}

	const baseProject = await findProjectById(apiKey.projectId);
	if (!baseProject) {
		throw new HTTPException(500, {
			message: "Could not find project",
		});
	}

	if (baseProject.status === "deleted") {
		throw new HTTPException(410, {
			message: "Project has been archived and is no longer accessible",
		});
	}

	// User-level limits take priority: enforce the per-member budget (set on the
	// Teams page; fails open on read errors) before the per-key usage limits, so a
	// member who is over budget is denied even if the key itself is within limits.
	await assertMemberProjectAccess(apiKey, baseProject.organizationId);
	await assertMemberWithinBudget(apiKey.createdBy, baseProject.organizationId);
	assertApiKeyWithinUsageLimits(apiKey);
	await assertProjectWithinBudget(baseProject, apiKey);

	const baseOrganization = await findOrganizationById(
		baseProject.organizationId,
	);
	if (!baseOrganization) {
		throw new HTTPException(500, {
			message: "Could not find organization",
		});
	}

	assertOrganizationUsable(baseOrganization);

	// LLM SDK: ephemeral end-user sessions bill the bound wallet instead
	// of the developer's org credits. No-op for normal keys.
	const { project, organization, wallet } = await applyEndUserSession(
		c,
		apiKey,
		baseProject,
		baseOrganization,
	);

	// Sandbox wallets can only spend on free models, so reject paid moderation
	// requests from test-mode end-user sessions.
	const moderationModelId = upstreamModel.includes("/")
		? upstreamModel.slice(upstreamModel.lastIndexOf("/") + 1)
		: upstreamModel;
	assertTestWalletModelAllowed(
		wallet,
		models.find((m) => m.id === moderationModelId),
	);
	// Moderation runs on OpenAI only, which has no EU deployment.
	assertEuResidentCandidate(moderationModelId, { providerId: "openai" });

	// IAM rules (member-level ceiling + key rules) apply to moderation like any
	// other endpoint, but only provider and IP rule types: the moderation model
	// is a fixed pseudo-model outside the catalogue, so model/pricing allowlists
	// can never name it and evaluating them would deny existing keys with no way
	// to allowlist it. deny/allow_providers ["openai"] and IP CIDR rules still
	// gate moderation. Ignore only the chat model scope of end-user sessions;
	// the organization provider ceiling and key provider/IP rules still apply.
	const iamValidation = await validateRequestModelAccess({
		apiKey: apiKey.endUserSession
			? { ...apiKey, endUserSession: undefined }
			: apiKey,
		organizationId: project.organizationId,
		providerAccessRestriction: organization.providerAccessRestriction,
		requestedModel: "openai-moderation",
		requestedProvider: "openai",
		activeModelInfo: {
			id: "openai-moderation",
			family: "openai",
			free: false,
			providers: [
				{
					providerId: "openai",
					externalId: upstreamModel,
					streaming: false,
				},
			],
		},
		clientIp: getClientIpFromRequest(c),
		applicableRuleTypes: [
			"allow_providers",
			"deny_providers",
			"allow_ip_cidrs",
			"deny_ip_cidrs",
		],
	});
	if (!iamValidation.allowed) {
		throwIamException(iamValidation.reason ?? "Model access denied");
	}

	// Enterprise provider compliance policy: moderation runs on OpenAI, so block
	// before sending if the org's policy doesn't permit it.
	await assertProviderCompliant(
		organization,
		"openai",
		{
			organizationId: project.organizationId,
			modelId: moderationModelId,
			apiKeyId: apiKey.id,
			model: upstreamModel,
		},
		apiKey,
	);

	const retentionLevel = getEffectiveRetentionLevel(organization, apiKey);

	// Which env-var variant (`__ENTERPRISE` / `__PLANS` overrides) applies to
	// this org's env-credential reads. Undefined = base vars only.
	const envVariant = getLicensedOrganizationEnvVariant(organization);

	const advanceRoundRobin = await hasModerationRateLimitRoom(
		project.organizationId,
		requestedModel,
	);

	let providerKey: InferSelectModel<typeof tables.providerKey> | undefined;
	let managedKey: InferSelectModel<typeof tables.providerKey> | undefined;
	let usedToken: string | undefined;
	let configIndex = 0;
	let envVarName: string | undefined;
	let spreadKeys = false;

	if (project.mode === "api-keys") {
		providerKey = await findProviderKey(
			project.organizationId,
			"openai",
			upstreamModel,
			undefined,
			moderationKeyFilter,
		);
		if (!providerKey) {
			throw new HTTPException(400, {
				message:
					"No API key set for provider: openai. Please add a provider key in your settings or add credits and switch to credits or hybrid mode.",
			});
		}
		usedToken = readProviderKey(providerKey);
	} else if (project.mode === "credits") {
		await assertCreditsAvailableForModeration(
			c,
			organization,
			`Organization ${organization.id} has insufficient credits`,
			"",
		);

		({ spreadKeys } = await readModerationSettings());
		const platformCredential = await resolveModerationCredential(spreadKeys, {
			selectionScope: upstreamModel,
			variant: envVariant,
			organizationId: project.organizationId,
			region: undefined,
			requiresServiceTier: false,
			advanceRoundRobin,
		});
		managedKey = platformCredential.managedKey;
		usedToken = platformCredential.token;
		configIndex = platformCredential.configIndex;
		envVarName = platformCredential.envVarName;
	} else if (project.mode === "hybrid") {
		providerKey = await findProviderKey(
			project.organizationId,
			"openai",
			upstreamModel,
			undefined,
			moderationKeyFilter,
		);
		if (providerKey) {
			usedToken = readProviderKey(providerKey);
		} else {
			await assertCreditsAvailableForModeration(
				c,
				organization,
				"No API key set for provider and organization has insufficient credits",
				"No API key set for provider. ",
			);

			({ spreadKeys } = await readModerationSettings());
			const platformCredential = await resolveModerationCredential(spreadKeys, {
				selectionScope: upstreamModel,
				variant: envVariant,
				organizationId: project.organizationId,
				region: undefined,
				requiresServiceTier: false,
				advanceRoundRobin,
			});
			managedKey = platformCredential.managedKey;
			usedToken = platformCredential.token;
			configIndex = platformCredential.configIndex;
			envVarName = platformCredential.envVarName;
		}
	} else {
		throw new HTTPException(400, {
			message: `Invalid project mode: ${project.mode}`,
		});
	}

	if (!usedToken) {
		throw new HTTPException(500, {
			message: "No token",
		});
	}

	// Resolved per attempt: a credential rotation below can switch to a
	// managed key or env index with its own base URL.
	const resolveUpstreamUrl = (): string => {
		const resolvedBaseUrl =
			providerKey?.baseUrl ??
			getCredentialSetting(
				"openai",
				"baseUrl",
				{ providerKey, managedKey },
				{ configIndex, variant: envVariant },
			) ??
			getProviderDefaultBaseUrl("openai");
		if (!resolvedBaseUrl) {
			throw new HTTPException(500, {
				message: "No base URL set for provider: openai",
			});
		}
		return `${resolvedBaseUrl.replace(/\/+$/, "")}/v1/moderations`;
	};
	const requestBody = {
		input,
		model: upstreamModel,
	};

	const baseLogEntry = createLogEntry({
		requestId,
		project,
		apiKey,
		organizationProviderKeyId: providerKey?.id,
		usedProviderKeyId: providerKey?.id ?? managedKey?.id,
		usedModel: "openai-moderation",
		usedModelMapping: upstreamModel,
		usedProvider: "openai",
		requestedModel: "openai-moderation",
		requestedProvider: "openai",
		messages: normalizedMessages,
		source,
		apiOrigin: "moderations",
		customHeaders,
		debugMode,
		userAgent,
		rawRequest: rawBody,
		upstreamRequest: requestBody,
	});

	// Before the attempt loop, so a request that rotates keys counts once.
	await enforceModerationRateLimit(c, {
		organizationId: project.organizationId,
		requestedModel,
		logEntry: baseLogEntry,
		retentionLevel,
	});

	const controller = new AbortController();
	const onAbort = () => {
		controller.abort();
	};
	c.req.raw.signal.addEventListener("abort", onAbort);

	// An auth failure (or transient upstream failure) is often isolated to a
	// single credential, so rotate through the remaining env keys instead of
	// failing the request on the first bad key — mirroring the alternate-key
	// retry in the chat completions route. Bounded by the number of configured
	// keys: every tried index is excluded from re-selection.
	//
	// Unlike the other endpoints, a request writes one log row however many keys
	// it tried; the attempts are in `routingMetadata.routing`.
	const attempts: RoutingAttempt[] = [];
	const failedAttempts: FailedModerationAttempt[] = [];
	const recordAttempt = (
		status: number,
		errorType: string,
		succeeded: boolean,
	) => {
		attempts.push(
			buildRoutingAttempt(
				"openai",
				MODERATION_MODEL_ID,
				status,
				errorType,
				succeeded,
				{
					apiKeyHash: usedToken ? getApiKeyFingerprint(usedToken) : undefined,
					credentialSource: providerKey ? "byok" : "platform",
					providerKeyId: providerKey?.id,
					providerKeyLabel: providerKeyLabel(providerKey),
				},
			),
		);
	};
	const currentKeyId = () =>
		providerKey?.id ??
		managedKey?.id ??
		(envVarName
			? moderationEnvKeyId(envVarName, configIndex)
			: `env:${configIndex}`);
	const recordFailedAttempt = (
		status: number,
		errorType: string,
		details: Omit<FailedModerationAttempt, "keyId" | "status" | "errorType">,
	) => {
		recordAttempt(status, errorType, false);
		failedAttempts.push({
			keyId: currentKeyId(),
			status,
			errorType,
			...details,
		});
	};
	// A retried attempt has no row. Its use of the key's own caps is counted here,
	// as `insertLog` does for a row; its failure goes to the worker's per-key
	// stats through the row's internal details.
	const failedKeyAttempts: FailedKeyAttempt[] = [];
	const countRetriedAttempt = async (
		providerKeyId: string | undefined,
		finishReason: FailedKeyAttempt["finishReason"],
	) => {
		if (providerKeyId) {
			failedKeyAttempts.push({ providerKeyId, finishReason });
			await recordProviderKeyUsageById(providerKeyId, 0, MODERATION_MODEL_ID);
		}
	};
	// The key and attempts of the row, read once the last attempt has ended.
	const attemptLogFields = () => ({
		providerKeyId: providerKey?.id ?? managedKey?.id ?? null,
		routingMetadata: attempts.length > 0 ? { routing: attempts } : null,
		internalErrorDetails:
			failedKeyAttempts.length > 0 ? { failedKeyAttempts } : null,
	});
	const logFailedAttempts = (outcome: "recovered" | "failed" | "canceled") => {
		logFailedModerationAttempts(
			{
				requestId,
				organizationId: project.organizationId,
				projectId: apiKey.projectId,
				apiKeyId: apiKey.id,
			},
			failedAttempts,
			outcome,
		);
	};
	const triedEnvIndices = new Set<number>();
	const triedManagedKeyIds = new Set<string>();
	const rotateToNextCredential = async (): Promise<boolean> => {
		// A BYOK key is the organization's single credential for the provider;
		// there is nothing else to rotate to.
		if (providerKey) {
			return false;
		}

		// A provider can have several active managed credentials, so re-resolve
		// with the failed ones excluded before falling back to env rotation —
		// mirroring the alternate-key retry in chat, embeddings, speech,
		// transcriptions and OCR.
		const managedOptions = {
			selectionScope: upstreamModel,
			variant: envVariant,
			organizationId: project.organizationId,
			region: undefined,
			requiresServiceTier: false,
			excludedProviderKeyIds: triedManagedKeyIds,
		};
		if (managedKey) {
			triedManagedKeyIds.add(managedKey.id);
			let next = await resolveModerationCredential(
				spreadKeys,
				managedOptions,
			).catch(() => undefined);
			// Passed-over managed keys come after the env keys: once those were
			// tried, only another passed-over one is left.
			if (next && !next.managedKey && triedEnvIndices.has(next.configIndex)) {
				next = await resolvePassedOverModerationKey(
					spreadKeys,
					managedOptions,
				).catch(() => undefined);
			}
			if (!next?.token) {
				return false;
			}
			managedKey = next.managedKey;
			usedToken = next.token;
			configIndex = next.configIndex;
			envVarName = next.envVarName;
			return true;
		}

		if (envVarName === undefined) {
			return false;
		}
		triedEnvIndices.add(configIndex);
		try {
			const envResult = getProviderEnv("openai", {
				selectionScope: upstreamModel,
				excludedIndices: getExcludedModerationEnvIndices(
					spreadKeys,
					envVarName,
					upstreamModel,
					triedEnvIndices,
				),
				variant: envVariant,
			});
			usedToken = envResult.token;
			configIndex = envResult.configIndex;
			envVarName = envResult.envVarName;
			return true;
		} catch {
			const next = await resolvePassedOverModerationKey(
				spreadKeys,
				managedOptions,
			).catch(() => undefined);
			if (!next) {
				return false;
			}
			managedKey = next.managedKey;
			usedToken = next.token;
			configIndex = next.configIndex;
			envVarName = next.envVarName;
			return true;
		}
	};

	try {
		while (true) {
			const upstreamClientRequestId = createUpstreamClientRequestId("openai");
			let upstreamResponse: Response;
			let upstreamText: string;
			let duration: number;

			try {
				const fetchSignal = createCombinedSignal(controller);
				upstreamResponse = await fetchProvider(
					resolveUpstreamUrl(),
					{
						method: "POST",
						// SSRF: never follow redirects on an authenticated provider request. A
						// tenant-supplied baseUrl could 3xx to an internal host at request time,
						// and a redirect would also leak the upstream token.
						redirect: "error",
						headers: {
							"Content-Type": "application/json",
							...getProviderHeaders("openai", usedToken, {
								requestId,
								clientRequestId: upstreamClientRequestId,
							}),
						},
						body: JSON.stringify(requestBody),
						signal: fetchSignal,
					},
					providerKey?.baseUrl,
				);

				upstreamText = await upstreamResponse.text();
				duration = Date.now() - startedAt;
			} catch (error) {
				duration = Date.now() - startedAt;
				if (envVarName !== undefined) {
					reportKeyError(envVarName, configIndex, 0);
				}
				const failedKeyId = providerKey?.id ?? managedKey?.id;
				if (failedKeyId) {
					reportTrackedKeyError(failedKeyId, 0);
				}

				const isCanceled =
					error instanceof Error && error.name === "AbortError";
				const isTimeout = isTimeoutError(error);
				if (!isCanceled) {
					recordFailedAttempt(
						0,
						isTimeout ? "upstream_timeout" : "network_error",
						{ upstreamClientRequestId },
					);
				}
				if (!isCanceled && (await rotateToNextCredential())) {
					await countRetriedAttempt(failedKeyId, "upstream_error");
					continue;
				}

				logFailedAttempts(isCanceled ? "canceled" : "failed");
				await insertLog(
					{
						...baseLogEntry,
						...attemptLogFields(),
						upstreamClientRequestId,
						duration,
						timeToFirstToken: null,
						timeToFirstReasoningToken: null,
						responseSize: 0,
						content: null,
						reasoningContent: null,
						finishReason: isCanceled ? "canceled" : "upstream_error",
						promptTokens: null,
						completionTokens: null,
						totalTokens: null,
						reasoningTokens: null,
						cachedTokens: null,
						hasError: !isCanceled,
						streamed: false,
						canceled: isCanceled,
						errorDetails: isCanceled
							? null
							: {
									statusCode: 0,
									statusText:
										error instanceof Error ? error.name : "FetchError",
									responseText:
										error instanceof Error ? error.message : String(error),
								},
						inputCost: 0,
						outputCost: 0,
						cachedInputCost: 0,
						requestCost: 0,
						webSearchCost: 0,
						imageInputTokens: null,
						imageOutputTokens: null,
						imageInputCost: null,
						imageOutputCost: null,
						cost: 0,
						estimatedCost: false,
						discount: null,
						pricingTier: null,
						dataStorageCost: calculateDataStorageCost(
							null,
							null,
							null,
							null,
							retentionLevel,
						),
						cached: false,
						toolResults: null,
					},
					{ retentionLevel },
				);

				if (isCanceled) {
					return c.json(
						{
							error: {
								message: "Request canceled by client",
								type: "canceled",
								param: null,
								code: "request_canceled",
							},
						},
						400,
					);
				}

				return c.json(
					{
						error: {
							message: isTimeout
								? `Upstream provider timeout: ${
										error instanceof Error ? error.message : String(error)
									}`
								: `Failed to connect to provider: ${
										error instanceof Error ? error.message : String(error)
									}`,
							type: isTimeout ? "upstream_timeout" : "upstream_error",
							param: null,
							code: isTimeout ? "timeout" : "fetch_failed",
						},
					},
					isTimeout ? 504 : 502,
				);
			}

			const responseSize = upstreamText.length;

			let upstreamJson: unknown = null;
			if (upstreamText) {
				try {
					upstreamJson = JSON.parse(upstreamText);
				} catch {
					upstreamJson = upstreamText;
				}
			}

			const upstreamRequestId = getUpstreamRequestId(
				"openai",
				upstreamResponse.headers,
			);

			if (!upstreamResponse.ok) {
				if (envVarName !== undefined) {
					reportKeyError(
						envVarName,
						configIndex,
						upstreamResponse.status,
						upstreamText,
					);
				}
				const failedKeyId = providerKey?.id ?? managedKey?.id;
				if (failedKeyId) {
					reportTrackedKeyError(
						failedKeyId,
						upstreamResponse.status,
						upstreamText,
					);
				}
				if (upstreamResponse.status === 429 && !providerKey) {
					markModerationKeyRateLimited(
						currentKeyId(),
						parseRetryAfterMs(upstreamResponse.headers),
					);
				}

				const finishReason = getFinishReasonFromError(
					upstreamResponse.status,
					upstreamText,
				);
				recordFailedAttempt(
					upstreamResponse.status,
					getErrorType(upstreamResponse.status),
					{
						upstreamClientRequestId,
						upstreamRequestId,
						rateLimit:
							upstreamResponse.status === 429
								? readOpenAIRateLimitHeaders(upstreamResponse.headers)
								: undefined,
					},
				);
				if (
					shouldRetryAlternateKey(
						finishReason,
						upstreamResponse.status,
						upstreamText,
					) &&
					(await rotateToNextCredential())
				) {
					await countRetriedAttempt(
						failedKeyId,
						finishReason === "gateway_error" ? finishReason : "upstream_error",
					);
					continue;
				}

				logFailedAttempts("failed");
				await insertLog(
					{
						...baseLogEntry,
						...attemptLogFields(),
						upstreamClientRequestId,
						upstreamRequestId,
						duration,
						timeToFirstToken: null,
						timeToFirstReasoningToken: null,
						responseSize,
						content: getResponseContent(upstreamJson),
						reasoningContent: null,
						finishReason,
						promptTokens: null,
						completionTokens: null,
						totalTokens: null,
						reasoningTokens: null,
						cachedTokens: null,
						hasError: true,
						streamed: false,
						canceled: false,
						errorDetails: {
							statusCode: upstreamResponse.status,
							statusText: upstreamResponse.statusText,
							responseText: upstreamText,
						},
						inputCost: 0,
						outputCost: 0,
						cachedInputCost: 0,
						requestCost: 0,
						webSearchCost: 0,
						imageInputTokens: null,
						imageOutputTokens: null,
						imageInputCost: null,
						imageOutputCost: null,
						cost: 0,
						estimatedCost: false,
						discount: null,
						pricingTier: null,
						dataStorageCost: calculateDataStorageCost(
							null,
							null,
							null,
							null,
							retentionLevel,
						),
						cached: false,
						toolResults: null,
					},
					{ retentionLevel },
				);

				const accountError = providerAccountErrorResponse({
					provider: "openai",
					status: upstreamResponse.status,
					statusText: upstreamResponse.statusText,
					responseText: upstreamText,
					upstreamHeaders: upstreamResponse.headers,
					finishReason,
					credentialSource: providerKey ? "byok" : "platform",
				});
				if (accountError) {
					return c.json(
						accountError.body,
						accountError.status,
						accountError.headers,
					);
				}

				return c.json(
					(typeof upstreamJson === "string"
						? buildOpenAIErrorBody({
								message: upstreamJson,
								status: upstreamResponse.status,
							})
						: upstreamJson) ??
						buildOpenAIErrorBody({
							message: "An error occurred",
							status: upstreamResponse.status,
						}),
					upstreamResponse.status as
						400 | 401 | 403 | 404 | 410 | 429 | 500 | 502 | 503 | 504,
				);
			}

			if (envVarName !== undefined) {
				reportKeySuccess(envVarName, configIndex);
			}
			const succeededKeyId = providerKey?.id ?? managedKey?.id;
			if (succeededKeyId) {
				reportTrackedKeySuccess(succeededKeyId);
			}

			// A first try that works leaves the row as it is.
			if (attempts.length > 0) {
				recordAttempt(upstreamResponse.status, "none", true);
				logFailedAttempts("recovered");
			}
			await insertLog(
				{
					...baseLogEntry,
					...attemptLogFields(),
					upstreamClientRequestId,
					upstreamRequestId,
					duration,
					timeToFirstToken: null,
					timeToFirstReasoningToken: null,
					responseSize,
					content: getResponseContent(upstreamJson),
					reasoningContent: null,
					finishReason: "stop",
					promptTokens: null,
					completionTokens: null,
					totalTokens: null,
					reasoningTokens: null,
					cachedTokens: null,
					hasError: false,
					streamed: false,
					canceled: false,
					errorDetails: null,
					inputCost: 0,
					outputCost: 0,
					cachedInputCost: 0,
					requestCost: MODERATION_REQUEST_PRICE,
					webSearchCost: 0,
					imageInputTokens: null,
					imageOutputTokens: null,
					imageInputCost: null,
					imageOutputCost: null,
					cost: MODERATION_REQUEST_PRICE,
					estimatedCost: false,
					discount: null,
					pricingTier: null,
					dataStorageCost: calculateDataStorageCost(
						null,
						null,
						null,
						null,
						retentionLevel,
					),
					cached: false,
					toolResults: null,
				},
				{ retentionLevel },
			);

			return c.json(
				withUsageCost(
					{
						...(upstreamJson as Record<string, unknown>),
						model: CANONICAL_MODERATION_MODEL,
					},
					MODERATION_REQUEST_PRICE,
					{ request_cost: MODERATION_REQUEST_PRICE },
				),
			);
		}
	} finally {
		c.req.raw.signal.removeEventListener("abort", onAbort);
	}
});
