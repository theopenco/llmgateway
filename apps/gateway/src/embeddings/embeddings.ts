import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";

import { buildRoutingAttempt } from "@/chat/tools/build-routing-attempt.js";
import { isContentFilterClassifierCompliant } from "@/chat/tools/content-filter-classifier.js";
import { createLogEntry } from "@/chat/tools/create-log-entry.js";
import { extractCustomHeaders } from "@/chat/tools/extract-custom-headers.js";
import { getFinishReasonFromError } from "@/chat/tools/get-finish-reason-from-error.js";
import {
	getAzureCredentialBaseUrl,
	getAzureUpstreamModel,
	getCredentialSetting,
	resolvePlatformCredential,
} from "@/chat/tools/resolve-platform-credential.js";
import {
	buildByokKeyFilter,
	getAvailableCredits,
} from "@/chat/tools/resolve-provider-context.js";
import {
	getErrorType,
	isRetryableErrorType,
	shouldRetryAlternateKey,
} from "@/chat/tools/retry-with-fallback.js";
import {
	getContentFilterLogResponse,
	startTieredContentFilter,
	type TieredContentFilterOutcome,
} from "@/chat/tools/run-tiered-content-filter.js";
import {
	getContentFilterBlockMessage,
	resolveTieredContentFilterPlan,
} from "@/chat/tools/tiered-content-filter.js";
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
	getContentFilterSettings,
} from "@/lib/cached-queries.js";
import {
	assertProviderCompliant,
	getActiveCompliancePolicy,
	getEffectiveRetentionLevel,
} from "@/lib/compliance.js";
import { decodeBase64 } from "@/lib/decode-base64.js";
import {
	applyEndUserSession,
	assertTestWalletModelAllowed,
} from "@/lib/end-user-session.js";
import { getLicensedOrganizationEnvVariant } from "@/lib/enterprise.js";
import {
	rateLimitHeaders,
	standardErrorResponses,
} from "@/lib/error-schemas.js";
import { assertEuResidentCandidate } from "@/lib/eu-mode.js";
import { extractApiToken } from "@/lib/extract-api-token.js";
import { createFailedKeyTracker } from "@/lib/failed-key-tracker.js";
import { fetchBufferedProvider } from "@/lib/fetch-provider.js";
import { throwIamException, validateRequestModelAccess } from "@/lib/iam.js";
import {
	calculateDataStorageCost,
	insertLog as _insertLog,
} from "@/lib/logs.js";
import { formatUsedModelForDisplay } from "@/lib/model-response-id.js";
import { assertOrganizationUsable } from "@/lib/organization-access.js";
import { trackPendingWork } from "@/lib/pending-work.js";
import { providerAccountErrorResponse } from "@/lib/provider-account-errors.js";
import { reportBlockedSafetyIdentifier } from "@/lib/report-blocked-safety-identifier.js";
import { resolveModelDeployment } from "@/lib/resolve-model-deployment.js";
import { hasBlockedSafetyIdentifierError } from "@/lib/safety-identifier-errors.js";
import { forwardedSafetyIdentifier } from "@/lib/safety-identifier.js";
import { assertSpendLimit } from "@/lib/spend-limit.js";
import {
	clientFacingUpstreamFailureMessage,
	redactedProviderErrorText,
	shouldRedactProviderError,
} from "@/lib/stealth-provider-errors.js";
import { isTimeoutError } from "@/lib/timeout-config.js";
import { usageCostSchema, withUsageCost } from "@/lib/usage-cost.js";

import {
	getGoogleVertexPublisherModelPath,
	getOpenAiV1Prefix,
	getProviderDefaultBaseUrl,
	getProviderHeaders,
	getUpstreamRequestId,
	createUpstreamClientRequestId,
	managedCredentialOptions,
	providerKeyLabel,
	readProviderKey,
	trimTrailingSlashes,
} from "@llmgateway/actions";
import { shortid } from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";
import {
	getProviderDefinition,
	models as modelDefinitions,
	resolveVertexTokenType,
	type VertexTokenType,
} from "@llmgateway/models";
import { getClientIpFromRequest } from "@llmgateway/shared/client-ip";

import type { RoutingAttempt } from "@/chat/tools/retry-with-fallback.js";
import type { openAIErrorSchema } from "@/lib/error-schemas.js";
import type { ServerTypes } from "@/vars.js";
import type { RoutingMetadata } from "@llmgateway/actions";
import type { InferSelectModel, tables } from "@llmgateway/db";
import type { ModelDefinition, ProviderModelMapping } from "@llmgateway/models";
import type { ContentFilterClassifier } from "@llmgateway/shared";
import type { RoutingCredentialSource } from "@llmgateway/shared/routing-telemetry";
import type { Context } from "hono";

const embeddingInputSchema = z
	.union([
		z.string(),
		z.array(z.string()),
		z.array(z.number().int()),
		z.array(z.array(z.number().int())),
	])
	.openapi({
		description:
			"Input text to embed. A single string, an array of strings, an array of token IDs, or an array of token-ID arrays. Cannot exceed the model's max input tokens (8192 for OpenAI text-embedding-3 and ada-002).",
		example: "The food was delicious and the waiter was friendly.",
	});

const embeddingRequestSchema = z.object({
	input: embeddingInputSchema,
	model: z.string().openapi({
		description: "ID of the embedding model to use.",
		example: "text-embedding-3-small",
	}),
	encoding_format: z.enum(["float", "base64"]).optional().openapi({
		description:
			"Format of the returned embeddings. `float` returns plain arrays, `base64` returns a packed base64 string.",
		example: "float",
	}),
	dimensions: z.number().int().positive().optional().openapi({
		description:
			"Number of dimensions for the output embeddings. Only supported by models that allow shortening output (e.g. `text-embedding-3-*`, `gemini-embedding-*`, `qwen3-embedding-8b`, `titan-embed-text-v2`).",
		example: 1536,
	}),
	input_type: z.enum(["query", "document"]).optional().openapi({
		description:
			"Whether the inputs are search queries or documents to index. Used by models that embed the two differently (Perplexity `pplx-embed-v2-*`, default `document`); ignored by other models.",
		example: "document",
	}),
	user: z.string().optional().openapi({
		description:
			"Opaque end-user identifier stored in log params.safety_identifier (up to 128 characters). Credits requests use LLM Gateway's fixed per-organization identifier upstream; BYOK requests omit it.",
	}),
});

const embeddingObjectSchema = z
	.object({
		object: z.literal("embedding"),
		embedding: z.union([z.array(z.number()), z.string()]),
		index: z.number().int(),
	})
	.passthrough();

const embeddingUsageSchema = z
	.object({
		prompt_tokens: z.number().int(),
		total_tokens: z.number().int(),
		...usageCostSchema,
	})
	.passthrough();

const embeddingResponseSchema = z
	.object({
		object: z.literal("list").optional(),
		data: z.array(embeddingObjectSchema).optional(),
		model: z.string().optional(),
		usage: embeddingUsageSchema.optional(),
	})
	.passthrough()
	.openapi({
		description: "OpenAI-compatible embeddings response payload.",
	});

function normalizeEmbeddingInputToMessages(input: unknown) {
	const previewItem = (item: unknown) => {
		if (typeof item === "string") {
			return item;
		}
		if (Array.isArray(item)) {
			return `[token ids: length=${item.length}]`;
		}
		return JSON.stringify(item ?? null);
	};

	if (Array.isArray(input)) {
		if (input.every((item) => typeof item === "number")) {
			return [
				{
					role: "user" as const,
					content: `[token ids: length=${input.length}]`,
				},
			];
		}

		return input.map((item) => ({
			role: "user" as const,
			content: previewItem(item),
		}));
	}

	return [
		{
			role: "user" as const,
			content: previewItem(input),
		},
	];
}

/** The text inputs to moderate; token-ID inputs carry no readable text. */
function getEmbeddingModerationMessages(input: unknown) {
	const items = Array.isArray(input) ? input : [input];
	return items
		.filter((item): item is string => typeof item === "string" && item !== "")
		.map((content) => ({ role: "user" as const, content }));
}

function getResponseContent(responseJson: unknown): string | null {
	if (responseJson === null || responseJson === undefined) {
		return null;
	}

	if (typeof responseJson !== "object") {
		return JSON.stringify(responseJson);
	}

	const value = responseJson as Record<string, unknown>;
	const summary: Record<string, unknown> = {};
	if ("object" in value) {
		summary.object = value.object;
	}
	if ("model" in value) {
		summary.model = value.model;
	}
	if ("usage" in value) {
		summary.usage = value.usage;
	}
	if (Array.isArray(value.data)) {
		summary.data_count = value.data.length;
		const first = value.data[0];
		if (first && typeof first === "object") {
			const firstEmbedding = (first as Record<string, unknown>).embedding;
			if (Array.isArray(firstEmbedding)) {
				summary.embedding_dimensions = firstEmbedding.length;
			} else if (typeof firstEmbedding === "string") {
				summary.embedding_dimensions = "base64";
			}
		}
	}
	return JSON.stringify(summary);
}

/** Output sizes of Titan Text Embeddings V2 on Bedrock (default 1024). */
const TITAN_EMBEDDING_DIMENSIONS = [256, 512, 1024];

/** Decodes a base64 string of signed int8 values (one per dimension). */
function decodeInt8Base64(value: unknown): number[] | null {
	if (typeof value !== "string") {
		return null;
	}
	const bytes = decodeBase64(value);
	if (!bytes || bytes.length === 0) {
		return null;
	}
	return Array.from(bytes, (_, i) => bytes.readInt8(i));
}

function packFloat32Base64(values: number[]): string {
	const buffer = new ArrayBuffer(values.length * 4);
	const view = new DataView(buffer);
	for (let i = 0; i < values.length; i++) {
		view.setFloat32(i * 4, values[i], true);
	}
	return Buffer.from(buffer).toString("base64");
}

function findEmbeddingMapping(modelId: string): {
	mapping: ProviderModelMapping;
	modelDef: ModelDefinition;
	modelDefId: string;
	explicitProvider: boolean;
} | null {
	// Split an optional "<provider>/<model>" prefix. When present, only
	// mappings on that provider are considered — this lets callers pick
	// e.g. google-vertex/gemini-embedding-001 explicitly when the same
	// model id also exists on google-ai-studio.
	let requestedProvider: string | undefined;
	let modelKey = modelId;
	const slashIdx = modelId.indexOf("/");
	if (slashIdx > 0) {
		requestedProvider = modelId.slice(0, slashIdx);
		modelKey = modelId.slice(slashIdx + 1);
	}
	for (const model of modelDefinitions) {
		for (const mapping of model.providers) {
			const candidate = mapping as ProviderModelMapping;
			if (!candidate.embeddings) {
				continue;
			}
			if (requestedProvider && candidate.providerId !== requestedProvider) {
				continue;
			}
			const deployment = resolveModelDeployment(model, candidate, modelKey);
			if (deployment) {
				return {
					mapping: deployment,
					modelDef: model,
					modelDefId: model.id,
					explicitProvider: requestedProvider !== undefined,
				};
			}
		}
	}
	return null;
}

function validVector(
	value: unknown,
	dimensions?: number,
	allowBase64 = false,
): boolean {
	if (allowBase64 && typeof value === "string") {
		const bytes = decodeBase64(value);
		if (
			!bytes ||
			bytes.length % 4 !== 0 ||
			(dimensions !== undefined && bytes.length !== dimensions * 4)
		) {
			return false;
		}
		for (let i = 0; i < bytes.length; i += 4) {
			if (!Number.isFinite(bytes.readFloatLE(i))) {
				return false;
			}
		}
		return true;
	}
	return (
		Array.isArray(value) &&
		value.length > 0 &&
		(dimensions === undefined || value.length === dimensions) &&
		value.every(Number.isFinite)
	);
}

async function assertCreditsAvailableForEmbedding(
	c: Pick<Context, "header">,
	organization: InferSelectModel<typeof tables.organization>,
	modelDef: ModelDefinition,
	insufficientCreditsMessage: string,
	devPlanCreditLimitMessage: (renewalDate: string) => string,
	walletFunded = false,
) {
	// Per-org daily/monthly USD spend caps, checked even when the org has
	// credits (a funded org can still hit its cap). Free models are exempt; the
	// kind/enterprise/enabled gates live inside the helper, which also sets
	// Retry-After and the X-RateLimit-* reset headers on the 429. Wallet-funded
	// end-user sessions bill the wallet, not org credits — their inference is
	// exempt from the org cap (the credit checks below still gate the wallet's
	// mirrored balance).
	if (!walletFunded) {
		await assertSpendLimit(c, organization, modelDef.free ?? false);
	}

	const {
		devPlanCreditsRemaining,
		chatPlanCreditsRemaining,
		totalAvailableCredits,
	} = getAvailableCredits(organization);

	if (totalAvailableCredits > 0 || modelDef.free) {
		return;
	}

	if (organization.devPlan !== "none" && devPlanCreditsRemaining <= 0) {
		const renewalDate = organization.devPlanExpiresAt
			? new Date(organization.devPlanExpiresAt).toLocaleDateString()
			: "your next billing date";
		throw new HTTPException(402, {
			message: devPlanCreditLimitMessage(renewalDate),
		});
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

export const embeddings = new OpenAPIHono<ServerTypes>();

const createEmbeddings = createRoute({
	operationId: "v1_embeddings",
	summary: "Embeddings",
	description:
		"Generate vector embeddings for one or more inputs using an OpenAI-compatible embeddings model.",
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
					schema: embeddingRequestSchema,
				},
			},
		},
	},
	responses: {
		200: {
			headers: rateLimitHeaders,
			content: {
				"application/json": {
					schema: embeddingResponseSchema,
				},
			},
			description: "Embeddings response.",
		},
		...standardErrorResponses(),
	},
});

embeddings.openapi(createEmbeddings, async (c): Promise<any> => {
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

	const validationResult = embeddingRequestSchema.safeParse(rawBody);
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

	const {
		input,
		model: requestedModel,
		encoding_format,
		dimensions,
		input_type,
	} = validationResult.data;

	// Authenticate before model resolution so unauthenticated callers get a
	// 401 instead of catalogue-dependent errors.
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

	const match = findEmbeddingMapping(requestedModel);
	if (!match) {
		return c.json(
			{
				error: {
					message: `Embedding model not found: ${requestedModel}`,
					type: "invalid_request_error",
					param: "model",
					code: "model_not_found",
				},
			},
			400,
		);
	}

	const { mapping, modelDef, modelDefId, explicitProvider } = match;
	assertEuResidentCandidate(requestedModel, mapping);
	const upstreamModel = mapping.externalId;
	const providerId = mapping.providerId;
	const responseModel = formatUsedModelForDisplay(
		providerId,
		modelDefId,
		undefined,
		mapping.region,
	);

	const isTokenIdInput = (() => {
		if (!Array.isArray(input)) {
			return false;
		}
		if (input.every((item) => typeof item === "number")) {
			return true;
		}
		return input.some(
			(item) => Array.isArray(item) && item.every((n) => typeof n === "number"),
		);
	})();

	if (
		isTokenIdInput &&
		(providerId === "google-ai-studio" ||
			providerId === "google-vertex" ||
			providerId === "perplexity" ||
			providerId === "aws-bedrock")
	) {
		return c.json(
			{
				error: {
					message: `Provider ${providerId} does not support token-ID inputs for embeddings. Pass a string or array of strings instead.`,
					type: "invalid_request_error",
					param: "input",
					code: "unsupported_input",
				},
			},
			400,
		);
	}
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
	const normalizedMessages = normalizeEmbeddingInputToMessages(input);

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
	// of the developer's org credits (the log's endCustomerWalletId redirects the
	// worker's debit). For normal keys this is a no-op.
	const { project, organization, wallet } = await applyEndUserSession(
		c,
		apiKey,
		baseProject,
		baseOrganization,
	);

	// Sandbox wallets can only spend on free models (none for embeddings today),
	// so this rejects paid embedding requests from test-mode end-user sessions.
	assertTestWalletModelAllowed(wallet, modelDef);

	if (organization.kind === "devpass" && organization.devPlan !== "none") {
		throw new HTTPException(403, {
			message:
				"Embeddings are not available for coding plans. Coding plans only include text-based inference.",
		});
	}

	const retentionLevel = getEffectiveRetentionLevel(organization, apiKey);

	const iamValidation = await validateRequestModelAccess({
		apiKey,
		organizationId: project.organizationId,
		providerAccessRestriction: organization.providerAccessRestriction,
		requestedModel: modelDefId,
		requestedProvider: providerId,
		activeModelInfo: modelDef,
		clientIp: getClientIpFromRequest(c),
	});
	if (!iamValidation.allowed) {
		throwIamException(iamValidation.reason ?? "Model access denied");
	}

	// Enterprise provider compliance policy: embeddings resolve to a single
	// provider, so block the request before any data is sent if that provider
	// doesn't meet the org's required certifications/data policies.
	await assertProviderCompliant(
		organization,
		providerId,
		{
			organizationId: project.organizationId,
			modelId: modelDefId,
			apiKeyId: apiKey.id,
			model: requestedModel,
		},
		apiKey,
	);

	const finalLogId = shortid();
	const failedKeys = createFailedKeyTracker();

	// Routing metadata mirrors the chat path so the activity log UI can render
	// the selected provider, key fingerprint, and per-key request attempts.
	// Embeddings resolve to a single provider/model mapping, so there is no
	// cross-provider scoring — only the key-rotation retries are tracked.
	const selectionReason = explicitProvider
		? "direct-provider-specified"
		: "single-provider-available";
	const routingAttempts: RoutingAttempt[] = [];
	const buildEmbeddingRoutingMetadata = (
		usedApiKeyHash: string | undefined,
		usedCredentialSource: RoutingCredentialSource,
		usedProviderKey: { id?: string; label?: string },
	): RoutingMetadata => ({
		availableProviders: [providerId],
		selectedProvider: providerId,
		selectionReason,
		...(usedApiKeyHash
			? {
					usedApiKeyHash,
					usedCredentialSource,
					usedProviderKeyId: usedProviderKey.id,
					usedProviderKeyLabel: usedProviderKey.label,
				}
			: {}),
		providerScores: [],
		...(routingAttempts.length > 0 ? { routing: routingAttempts } : {}),
	});

	// Snapshot narrowed fields so the resolveAttempt closure keeps them non-null.
	const retryProject = {
		mode: project.mode,
		organizationId: project.organizationId,
	};
	const retryOrganization = organization;
	const safetyIdentifier = organization.safetyIdentifier;

	// Which env-var variant (`__ENTERPRISE` / `__PLANS` overrides) applies to
	// this org's env-credential reads. Undefined = base vars only.
	const envVariant = getLicensedOrganizationEnvVariant(retryOrganization);

	const isGoogleAiStudio = providerId === "google-ai-studio";
	const isGoogleVertex = providerId === "google-vertex";
	const isDeepInfra = providerId === "deepinfra";
	const isPerplexity = providerId === "perplexity";
	const isBedrock = providerId === "aws-bedrock";
	const regionBaseUrl = mapping.region
		? getProviderDefinition(providerId)?.regionConfig?.endpointMap[
				mapping.region
			]
		: undefined;
	const googleInputs: string[] =
		isGoogleAiStudio || isGoogleVertex
			? Array.isArray(input)
				? (input as string[])
				: [input as string]
			: [];

	interface EmbeddingAttempt {
		providerKey: InferSelectModel<typeof tables.providerKey> | undefined;
		/** Platform-managed credential when one served this attempt. */
		managedKey: InferSelectModel<typeof tables.providerKey> | undefined;
		usedToken: string;
		configIndex: number;
		envVarName: string | undefined;
		upstreamUrl: string;
		tenantBaseUrl: string | null;
		requestBody: Record<string, unknown>;
		vertexTokenType?: VertexTokenType;
	}

	type ResolveResult =
		| { kind: "ok"; attempt: EmbeddingAttempt }
		| {
				kind: "json_error";
				status: 400 | 500;
				body: z.infer<typeof openAIErrorSchema>;
		  };

	// Resolves the token, upstream URL, and request body for one attempt,
	// excluding keys already tried via `failedKeys` so retries rotate. Credit /
	// no-key failures throw HTTPException; provider-shape errors (Vertex project
	// id, batch_not_supported) return as `json_error` for direct `c.json`.
	async function resolveAttempt(): Promise<ResolveResult> {
		let providerKey: InferSelectModel<typeof tables.providerKey> | undefined;
		let managedKey: InferSelectModel<typeof tables.providerKey> | undefined;
		let usedToken: string | undefined;
		let configIndex = 0;
		let envVarName: string | undefined;

		const excludedProviderKeyIds = failedKeys.providerKeyIdsFor(
			providerId,
			undefined,
		);
		const excludedEnvKeyIndices = failedKeys.envKeyIndicesFor(
			providerId,
			undefined,
		);

		if (retryProject.mode === "api-keys") {
			providerKey = await findProviderKey(
				retryProject.organizationId,
				providerId,
				upstreamModel,
				excludedProviderKeyIds,
				buildByokKeyFilter(modelDefId),
			);
			if (!providerKey) {
				throw new HTTPException(400, {
					message: `No API key set for provider: ${providerId}. Please add a provider key in your settings or add credits and switch to credits or hybrid mode.`,
				});
			}
			usedToken = readProviderKey(providerKey);
		} else if (retryProject.mode === "credits") {
			await assertCreditsAvailableForEmbedding(
				c,
				retryOrganization,
				modelDef,
				`Organization ${retryOrganization.id} has insufficient credits`,
				(renewalDate) =>
					`Dev Plan credit limit reached. Upgrade your plan or wait for renewal on ${renewalDate}.`,
				Boolean(wallet),
			);

			const platformCredential = await resolvePlatformCredential(providerId, {
				selectionScope: upstreamModel,
				model: modelDefId,
				variant: envVariant,
				organizationId: project.organizationId,
				region: undefined,
				requiresServiceTier: false,
				excludedEnvIndices: excludedEnvKeyIndices,
				excludedProviderKeyIds,
			});
			managedKey = platformCredential.managedKey;
			usedToken = platformCredential.token;
			configIndex = platformCredential.configIndex;
			envVarName = platformCredential.envVarName;
		} else if (retryProject.mode === "hybrid") {
			providerKey = await findProviderKey(
				retryProject.organizationId,
				providerId,
				upstreamModel,
				excludedProviderKeyIds,
				buildByokKeyFilter(modelDefId),
			);
			if (providerKey) {
				usedToken = readProviderKey(providerKey);
			} else {
				await assertCreditsAvailableForEmbedding(
					c,
					retryOrganization,
					modelDef,
					"No API key set for provider and organization has insufficient credits",
					(renewalDate) =>
						`No API key set for provider. Dev Plan credit limit reached. Upgrade your plan or wait for renewal on ${renewalDate}.`,
					Boolean(wallet),
				);

				const platformCredential = await resolvePlatformCredential(providerId, {
					selectionScope: upstreamModel,
					model: modelDefId,
					variant: envVariant,
					organizationId: project.organizationId,
					region: undefined,
					requiresServiceTier: false,
					excludedEnvIndices: excludedEnvKeyIndices,
					excludedProviderKeyIds,
				});
				managedKey = platformCredential.managedKey;
				usedToken = platformCredential.token;
				configIndex = platformCredential.configIndex;
				envVarName = platformCredential.envVarName;
			}
		} else {
			throw new HTTPException(400, {
				message: `Invalid project mode: ${retryProject.mode}`,
			});
		}

		if (retentionLevel === "retain") {
			const { totalAvailableCredits } = getAvailableCredits(retryOrganization);

			if (totalAvailableCredits <= 0) {
				throw new HTTPException(402, {
					message:
						"Organization has insufficient credits for data retention. Data retention requires credits for storage costs ($0.01 per 1M tokens). Please add credits or disable data retention in organization settings.",
				});
			}
		}

		if (!usedToken) {
			throw new HTTPException(500, {
				message: "No token",
			});
		}

		const credential = { providerKey, managedKey };
		const resolvedBaseUrl = trimTrailingSlashes(
			providerId === "azure"
				? getAzureCredentialBaseUrl(credential, {
						configIndex,
						variant: envVariant,
					})
				: (providerKey?.baseUrl ??
						getCredentialSetting(providerId, "baseUrl", credential, {
							configIndex,
							variant: envVariant,
						}) ??
						regionBaseUrl ??
						getProviderDefaultBaseUrl(providerId)),
		);
		if (!resolvedBaseUrl) {
			throw new HTTPException(500, {
				message: `No base URL set for provider: ${providerId}`,
			});
		}

		let upstreamUrl: string;
		let requestBody: Record<string, unknown>;
		let vertexTokenType: VertexTokenType | undefined;

		if (isGoogleAiStudio) {
			const endpoint =
				googleInputs.length > 1 ? "batchEmbedContents" : "embedContent";
			upstreamUrl = `${resolvedBaseUrl}/v1beta/models/${upstreamModel}:${endpoint}?key=${encodeURIComponent(usedToken)}`;
			const buildSingleRequest = (text: string) => {
				const single: Record<string, unknown> = {
					content: { parts: [{ text }] },
				};
				if (dimensions !== undefined) {
					single.outputDimensionality = dimensions;
				}
				return single;
			};

			if (endpoint === "batchEmbedContents") {
				requestBody = {
					requests: googleInputs.map((text) => ({
						model: `models/${upstreamModel}`,
						...buildSingleRequest(text),
					})),
				};
			} else {
				requestBody = buildSingleRequest(googleInputs[0]);
			}
		} else if (isGoogleVertex) {
			// All exposed google-vertex embedding models go through PredictionService's
			// :predict endpoint. API keys can use the projectless publisher-model
			// resource, while OAuth credentials still require an explicit project.
			// The text-embedding-* family natively batches up to 250
			// inputs per request; gemini-embedding-001 is the one model that only
			// accepts a single input per call, so we reject batches for it upfront
			// rather than fanning out silently (which would hide cost/quota/latency).
			const singleInputOnlyModels = new Set(["gemini-embedding-001"]);
			if (singleInputOnlyModels.has(upstreamModel) && googleInputs.length > 1) {
				return {
					kind: "json_error",
					status: 400,
					body: {
						error: {
							message: `Model ${upstreamModel} accepts only one input per request on google-vertex. Pass a single string instead of an array, loop client-side, or use the same model via the google-ai-studio provider which supports native batching via batchEmbedContents.`,
							type: "invalid_request_error",
							param: "input",
							code: "batch_not_supported",
						},
					},
				};
			}
			const vertexProjectId =
				providerKey?.options?.google_vertex_project_id ??
				getCredentialSetting("google-vertex", "project", credential, {
					configIndex,
					variant: envVariant,
				});
			vertexTokenType = resolveVertexTokenType(
				"google-vertex",
				providerKey
					? (providerKey.options ?? undefined)
					: managedCredentialOptions(managedKey),
				configIndex,
				providerKey !== undefined || managedKey !== undefined,
				envVariant,
			);
			if (!vertexProjectId && vertexTokenType === "oauth") {
				return {
					kind: "json_error",
					status: 500,
					body: {
						error: {
							message:
								"Google Vertex requires a project ID. Set LLM_GOOGLE_CLOUD_PROJECT or configure google_vertex_project_id on the provider key.",
							type: "invalid_request_error",
							param: null,
							code: "missing_project_id",
						},
					},
				};
			}
			const vertexRegion =
				getCredentialSetting("google-vertex", "region", credential, {
					configIndex,
					defaultValue: "global",
					variant: envVariant,
				}) ?? "global";

			const vertexAuthQuery =
				vertexTokenType === "oauth"
					? ""
					: `?key=${encodeURIComponent(usedToken)}`;
			upstreamUrl = `${resolvedBaseUrl}${getGoogleVertexPublisherModelPath(upstreamModel, vertexProjectId, vertexRegion)}:predict${vertexAuthQuery}`;
			requestBody = {
				instances: googleInputs.map((text) => ({ content: text })),
			};
			if (dimensions !== undefined) {
				requestBody.parameters = { outputDimensionality: dimensions };
			}
		} else if (isDeepInfra) {
			// DeepInfra's base URL is https://api.deepinfra.com/v1/openai so the
			// embeddings path is /embeddings (not /v1/embeddings, which would
			// double up to /v1/openai/v1/embeddings and 404).
			upstreamUrl = `${resolvedBaseUrl}/embeddings`;
			requestBody = {
				input,
				model: upstreamModel,
			};
			if (encoding_format !== undefined) {
				requestBody.encoding_format = encoding_format;
			}
			if (dimensions !== undefined) {
				requestBody.dimensions = dimensions;
			}
		} else if (isBedrock) {
			// Titan embeds one text per InvokeModel call. As on Vertex, batches are
			// rejected rather than silently fanned out.
			const texts = Array.isArray(input) ? input : [input];
			if (texts.length !== 1) {
				return {
					kind: "json_error",
					status: 400,
					body: {
						error: {
							message: `Model ${modelDefId} accepts only one input per request. Pass a single string and send one request per text.`,
							type: "invalid_request_error",
							param: "input",
							code: "batch_not_supported",
						},
					},
				};
			}
			if (
				dimensions !== undefined &&
				!TITAN_EMBEDDING_DIMENSIONS.includes(dimensions)
			) {
				return {
					kind: "json_error",
					status: 400,
					body: {
						error: {
							message: `Model ${modelDefId} supports dimensions ${TITAN_EMBEDDING_DIMENSIONS.join(", ")}.`,
							type: "invalid_request_error",
							param: "dimensions",
							code: "unsupported_dimensions",
						},
					},
				};
			}
			upstreamUrl = `${resolvedBaseUrl}/model/${upstreamModel}/invoke`;
			requestBody = {
				inputText: texts[0],
				...(dimensions !== undefined ? { dimensions } : {}),
			};
		} else if (isPerplexity) {
			// Perplexity v2 embeddings require input_type and return only base64
			// int8 (or binary); the response is decoded back to OpenAI's shape.
			upstreamUrl = `${resolvedBaseUrl}/v1/embeddings`;
			requestBody = {
				input,
				model: upstreamModel,
				input_type: input_type ?? "document",
				encoding_format: "base64_int8",
			};
			if (dimensions !== undefined) {
				requestBody.dimensions = dimensions;
			}
		} else {
			upstreamUrl = `${resolvedBaseUrl}${getOpenAiV1Prefix(providerId)}/embeddings`;
			requestBody = {
				input,
				model:
					providerId === "azure"
						? getAzureUpstreamModel(credential, upstreamModel)
						: upstreamModel,
			};
			if (encoding_format !== undefined) {
				requestBody.encoding_format = encoding_format;
			}
			if (dimensions !== undefined) {
				requestBody.dimensions = dimensions;
			}
			const forwarded = providerKey
				? undefined
				: forwardedSafetyIdentifier(managedKey, safetyIdentifier);
			if (
				forwarded !== undefined &&
				(providerId === "openai" || providerId === "azure")
			) {
				requestBody.user = forwarded;
			}
		}

		return {
			kind: "ok",
			attempt: {
				providerKey,
				managedKey,
				usedToken,
				configIndex,
				envVarName,
				upstreamUrl,
				tenantBaseUrl: providerKey?.baseUrl ?? null,
				requestBody,
				vertexTokenType,
			},
		};
	}

	// Marks the failed key and resolves the next attempt, or null when no eligible
	// alternate key remains. Mirrors chat's tryResolveAlternateKeyForCurrentProvider:
	// resolution failures (no key / json_error) collapse to null so the original
	// upstream error stays the terminal response.
	async function resolveNextAttempt(
		failedAttempt: EmbeddingAttempt,
	): Promise<EmbeddingAttempt | null> {
		failedKeys.remember(providerId, undefined, {
			envVarName: failedAttempt.envVarName,
			configIndex: failedAttempt.configIndex,
			providerKeyId:
				failedAttempt.providerKey?.id ?? failedAttempt.managedKey?.id,
		});
		try {
			const next = await resolveAttempt();
			if (next.kind !== "ok") {
				return null;
			}
			// Selector may hand back the same credential (single key, health collapse).
			if (
				next.attempt.usedToken === failedAttempt.usedToken &&
				next.attempt.envVarName === failedAttempt.envVarName &&
				next.attempt.configIndex === failedAttempt.configIndex &&
				next.attempt.providerKey?.id === failedAttempt.providerKey?.id
			) {
				return null;
			}
			return next.attempt;
		} catch {
			return null;
		}
	}

	const initialResult = await resolveAttempt();
	if (initialResult.kind === "json_error") {
		return c.json(initialResult.body, initialResult.status);
	}
	let attempt: EmbeddingAttempt = initialResult.attempt;

	const describeAttempt = (
		current: EmbeddingAttempt,
		upstreamClientRequestId?: string | null,
	) => {
		const usedApiKeyHash = getApiKeyFingerprint(current.usedToken);
		// BYOK only when the organization's own key served the attempt; a
		// platform-managed credential is LLM Gateway's key and bills as credits.
		const credentialSource: RoutingCredentialSource = current.providerKey
			? "byok"
			: "platform";
		// Named only for the organization's own key; providerKeyLabel()
		// refuses to describe a platform-managed credential.
		const providerKeyId = current.providerKey?.id;
		const keyLabel = providerKeyLabel(current.providerKey);
		return {
			usedApiKeyHash,
			credentialSource,
			providerKeyId,
			keyLabel,
			usedProviderKey: { id: providerKeyId, label: keyLabel },
			baseLogEntry: createLogEntry({
				requestId,
				project,
				apiKey,
				// BYOK only: a managed credential is the platform's own key and its
				// traffic must still bill as credits.
				organizationProviderKeyId: current.providerKey?.id,
				usedProviderKeyId: current.providerKey?.id ?? current.managedKey?.id,
				usedModel: `${providerId}/${modelDefId}`,
				usedModelMapping: upstreamModel,
				usedProvider: providerId,
				requestedModel,
				requestedProvider: providerId,
				messages: normalizedMessages,
				source,
				apiOrigin: "embeddings",
				customHeaders,
				debugMode,
				userAgent,
				rawRequest: rawBody,
				upstreamRequest: current.requestBody,
				upstreamClientRequestId,
			}),
		};
	};

	// Tiered gateway content filter on the text inputs, keyed on the provider
	// the request is routed to; same semantics as chat completions.
	let tieredContentFilter: TieredContentFilterOutcome = null;
	let pendingTieredContentFilter: Promise<TieredContentFilterOutcome> | null =
		null;
	const moderationMessages = getEmbeddingModerationMessages(input);
	const contentFilterSettings = await getContentFilterSettings();
	const tieredContentFilterPlan =
		contentFilterSettings.moderateEmbeddings && moderationMessages.length > 0
			? await resolveTieredContentFilterPlan(
					organization,
					providerId,
					contentFilterSettings,
				)
			: null;
	if (tieredContentFilterPlan) {
		// Prompts never reach a classifier's provider when the org's compliance
		// policy excludes it.
		const compliancePolicy = getActiveCompliancePolicy(organization, apiKey);
		const classifierAllowed = (classifier: ContentFilterClassifier) =>
			isContentFilterClassifierCompliant(classifier, compliancePolicy);
		const started = await startTieredContentFilter({
			plan: tieredContentFilterPlan,
			messages: moderationMessages,
			context: {
				requestId,
				organizationId: project.organizationId,
				projectId: project.id,
				apiKeyId: apiKey.id,
			},
			signal: c.req.raw.signal,
			imagesAllowed: classifierAllowed("openai"),
			classifierAllowed,
			origin: {
				endpoint: "embeddings",
				model: modelDefId,
				zeroDataRetention: compliancePolicy?.zeroDataRetention === true,
			},
		});
		tieredContentFilter = started.outcome;
		pendingTieredContentFilter = started.pending;
	}

	const publishLog = (
		tiered: TieredContentFilterOutcome,
		logData: Parameters<typeof _insertLog>[0],
		options: Parameters<typeof _insertLog>[1],
	) => {
		const evaluation = tiered?.evaluation ?? null;
		return _insertLog(
			{
				...logData,
				internalContentFilter:
					evaluation?.violation === true ? true : logData.internalContentFilter,
				gatewayContentFilterResponse:
					logData.gatewayContentFilterResponse ??
					getContentFilterLogResponse(tiered?.results ?? []),
				gatewayContentFilterEvaluation:
					logData.gatewayContentFilterEvaluation ?? evaluation,
			},
			options,
		);
	};
	const insertLog = async (
		logData: Parameters<typeof _insertLog>[0],
		options: Parameters<typeof _insertLog>[1],
	): Promise<void> => {
		if (!pendingTieredContentFilter) {
			await publishLog(tieredContentFilter, logData, options);
			return;
		}
		// Never hold the response for a background evaluation: publish the row
		// once it settles.
		void trackPendingWork(
			pendingTieredContentFilter
				.then((tiered) => publishLog(tiered, logData, options))
				.catch((error: unknown) => {
					logger.error("Failed to insert log after content filter", {
						requestId,
						error: toError(error),
					});
				}),
		);
	};

	if (tieredContentFilter?.evaluation.action === "blocked") {
		const blockMessage = getContentFilterBlockMessage(
			tieredContentFilterPlan,
			tieredContentFilter.evaluation.matchedGroups,
		);
		const blocked = describeAttempt(attempt);
		try {
			await insertLog(
				{
					...blocked.baseLogEntry,
					id: finalLogId,
					routingMetadata: buildEmbeddingRoutingMetadata(
						blocked.usedApiKeyHash,
						blocked.credentialSource,
						blocked.usedProviderKey,
					),
					duration: Date.now() - startedAt,
					timeToFirstToken: null,
					timeToFirstReasoningToken: null,
					responseSize: blockMessage.length,
					content: null,
					reasoningContent: null,
					finishReason: "llmgateway_content_filter",
					unifiedFinishReason: "content_filter",
					internalContentFilter: true,
					promptTokens: null,
					completionTokens: null,
					totalTokens: null,
					reasoningTokens: null,
					cachedTokens: null,
					hasError: false,
					streamed: false,
					canceled: false,
					errorDetails: {
						statusCode: 403,
						statusText: "Forbidden",
						responseText: blockMessage,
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
					dataStorageCost: "0",
					cached: false,
					toolResults: null,
				},
				{ retentionLevel },
			);
		} catch (error) {
			logger.error("Failed to log gateway content filter block", {
				requestId,
				error: toError(error),
			});
		}
		throw new HTTPException(403, { message: blockMessage });
	}

	const controller = new AbortController();
	const onAbort = () => {
		controller.abort();
	};
	// The client may have hung up while an enforced check was awaited.
	if (c.req.raw.signal.aborted) {
		controller.abort();
	}
	c.req.raw.signal.addEventListener("abort", onAbort);

	try {
		while (true) {
			const attemptLogId = shortid();
			const upstreamClientRequestId = createUpstreamClientRequestId(providerId);
			const {
				usedApiKeyHash,
				credentialSource,
				providerKeyId,
				keyLabel,
				usedProviderKey,
				baseLogEntry,
			} = describeAttempt(attempt, upstreamClientRequestId);

			const result = await fetchBufferedProvider(
				attempt.upstreamUrl,
				{
					method: "POST",
					// SSRF: never follow redirects on an authenticated provider request. A
					// tenant-supplied baseUrl could 3xx to an internal host at request
					// time, and a redirect would also leak the upstream token.
					redirect: "error",
					headers: {
						"Content-Type": "application/json",
						...getProviderHeaders(providerId, attempt.usedToken, {
							requestId,
							tokenType: attempt.vertexTokenType,
							clientRequestId: upstreamClientRequestId,
						}),
					},
					body: JSON.stringify(attempt.requestBody),
				},
				attempt.tenantBaseUrl,
				controller,
				(body) => {
					if (isGoogleAiStudio) {
						const embeddings = Array.isArray(body.embeddings)
							? body.embeddings
							: [body.embedding];
						return (
							embeddings.length === googleInputs.length &&
							embeddings.every((item) => validVector(item?.values, dimensions))
						);
					}
					if (isGoogleVertex) {
						return (
							Array.isArray(body.predictions) &&
							body.predictions.length === googleInputs.length &&
							body.predictions.every((item) =>
								validVector(item?.embeddings?.values, dimensions),
							)
						);
					}
					if (isBedrock) {
						return validVector(body.embedding, dimensions);
					}
					const expected =
						Array.isArray(input) && typeof input[0] !== "number"
							? input.length
							: 1;
					if (isPerplexity) {
						return (
							Array.isArray(body.data) &&
							body.data.length === expected &&
							body.data.every((item) => {
								const values = decodeInt8Base64(item?.embedding);
								return (
									values !== null &&
									(dimensions === undefined || values.length === dimensions)
								);
							})
						);
					}
					return (
						expected > 0 &&
						Array.isArray(body.data) &&
						body.data.length === expected &&
						body.data.every((item) =>
							validVector(item?.embedding, dimensions, true),
						)
					);
				},
			);
			const { duration } = result;
			if (result.error !== null) {
				const { error: fetchError, canceled: isCanceled } = result;
				const isTimeout = isTimeoutError(fetchError);
				if (!isCanceled) {
					if (attempt.envVarName !== undefined) {
						reportKeyError(
							attempt.envVarName,
							attempt.configIndex,
							0,
							undefined,
							upstreamModel,
						);
					}
					const trackedKeyHealthId =
						attempt.providerKey?.id ?? attempt.managedKey?.id;
					if (trackedKeyHealthId) {
						reportTrackedKeyError(
							trackedKeyHealthId,
							0,
							undefined,
							upstreamModel,
						);
					}
				}

				const networkErrorType = isTimeout
					? "upstream_timeout"
					: "network_error";
				const nextAttempt =
					!isCanceled && isRetryableErrorType(networkErrorType)
						? await resolveNextAttempt(attempt)
						: null;
				const willRetry = nextAttempt !== null;

				if (!isCanceled) {
					routingAttempts.push(
						buildRoutingAttempt(
							providerId,
							modelDefId,
							0,
							networkErrorType,
							false,
							{
								apiKeyHash: usedApiKeyHash,
								credentialSource,
								providerKeyId,
								providerKeyLabel: keyLabel,
								logId: willRetry ? attemptLogId : finalLogId,
							},
						),
					);
				}

				await insertLog(
					{
						...baseLogEntry,
						id: willRetry ? attemptLogId : finalLogId,
						routingMetadata: buildEmbeddingRoutingMetadata(
							usedApiKeyHash,
							credentialSource,
							usedProviderKey,
						),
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
									statusText: fetchError.name,
									responseText: fetchError.message,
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
						retried: willRetry,
						retriedByLogId: willRetry ? finalLogId : null,
					},
					{ retentionLevel },
				);

				if (willRetry && nextAttempt) {
					attempt = nextAttempt;
					continue;
				}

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
							message: clientFacingUpstreamFailureMessage(
								providerId,
								isTimeout
									? "Upstream provider timeout"
									: "Failed to connect to provider",
								fetchError.message,
							),
							type: isTimeout ? "upstream_timeout" : "upstream_error",
							param: null,
							code: isTimeout ? "timeout" : "fetch_failed",
						},
					},
					isTimeout ? 504 : 502,
				);
			}

			const { response: upstreamResponse, json: upstreamJson } = result;
			const upstreamText = result.text;
			const responseSize = upstreamText.length;

			const upstreamRequestId = getUpstreamRequestId(
				providerId,
				upstreamResponse.headers,
			);

			if (!upstreamResponse.ok) {
				const status = upstreamResponse.status;
				if (attempt.envVarName !== undefined) {
					reportKeyError(
						attempt.envVarName,
						attempt.configIndex,
						status,
						upstreamText,
						upstreamModel,
					);
				}
				const trackedKeyHealthId =
					attempt.providerKey?.id ?? attempt.managedKey?.id;
				if (trackedKeyHealthId) {
					reportTrackedKeyError(
						trackedKeyHealthId,
						status,
						upstreamText,
						upstreamModel,
					);
				}

				const finishReason = getFinishReasonFromError(status, upstreamText);
				if (hasBlockedSafetyIdentifierError(upstreamText)) {
					reportBlockedSafetyIdentifier({
						organizationId: project.organizationId,
						projectId: project.id,
						apiKeyId: apiKey.id,
						requestId,
						usedProvider: providerId,
						usedModel: upstreamModel,
						sentSafetyIdentifier:
							!attempt.providerKey &&
							forwardedSafetyIdentifier(
								attempt.managedKey,
								safetyIdentifier,
							) !== undefined,
					});
				}
				const nextAttempt = shouldRetryAlternateKey(
					finishReason,
					status,
					upstreamText,
				)
					? await resolveNextAttempt(attempt)
					: null;
				const willRetry = nextAttempt !== null;

				routingAttempts.push(
					buildRoutingAttempt(
						providerId,
						modelDefId,
						status,
						getErrorType(status),
						false,
						{
							apiKeyHash: usedApiKeyHash,
							credentialSource,
							providerKeyId,
							providerKeyLabel: keyLabel,
							logId: willRetry ? attemptLogId : finalLogId,
						},
					),
				);

				await insertLog(
					{
						...baseLogEntry,
						id: willRetry ? attemptLogId : finalLogId,
						upstreamRequestId,
						routingMetadata: buildEmbeddingRoutingMetadata(
							usedApiKeyHash,
							credentialSource,
							usedProviderKey,
						),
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
							statusCode: status,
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
						retried: willRetry,
						retriedByLogId: willRetry ? finalLogId : null,
					},
					{ retentionLevel },
				);

				if (willRetry && nextAttempt) {
					attempt = nextAttempt;
					continue;
				}

				const accountError = providerAccountErrorResponse({
					provider: providerId,
					status,
					statusText: upstreamResponse.statusText,
					responseText: upstreamText,
					upstreamHeaders: upstreamResponse.headers,
					finishReason,
					credentialSource,
				});
				if (accountError) {
					return c.json(
						accountError.body,
						accountError.status,
						accountError.headers,
					);
				}

				// Stealth providers: never pass the raw upstream error body through
				// to the client — only the upstream status code may be surfaced.
				if (shouldRedactProviderError(providerId)) {
					return c.json(
						{
							error: {
								message: redactedProviderErrorText(status),
								type: "upstream_error",
								param: null,
								code: "upstream_error",
							},
						} satisfies z.infer<typeof openAIErrorSchema>,
						status as 400 | 401 | 403 | 404 | 410 | 429 | 500 | 502 | 503 | 504,
					);
				}

				const normalizedUpstreamError: z.infer<typeof openAIErrorSchema> = {
					error: {
						message:
							typeof upstreamJson === "string"
								? upstreamJson
								: (upstreamResponse.statusText ?? "Upstream error"),
						type: "upstream_error",
						param: null,
						code: "upstream_error",
					},
				};

				// A provider's 409 or 429 is our failure: callers would read it as LLM
				// Gateway's own rate limit. A blocked safety identifier stays a client
				// error.
				if (
					(status === 409 || status === 429) &&
					!hasBlockedSafetyIdentifierError(upstreamText)
				) {
					return c.json(
						{
							error: {
								message:
									"The provider is rate limited or at capacity. Try again shortly.",
								type: "upstream_error",
								param: null,
								code: "upstream_error",
							},
						} satisfies z.infer<typeof openAIErrorSchema>,
						502,
					);
				}

				return c.json(
					upstreamJson && typeof upstreamJson === "object"
						? upstreamJson
						: normalizedUpstreamError,
					status as 400 | 401 | 403 | 404 | 410 | 429 | 500 | 502 | 503 | 504,
				);
			}

			if (attempt.envVarName !== undefined) {
				reportKeySuccess(
					attempt.envVarName,
					attempt.configIndex,
					upstreamModel,
				);
			}
			const trackedKeyHealthId =
				attempt.providerKey?.id ?? attempt.managedKey?.id;
			if (trackedKeyHealthId) {
				reportTrackedKeySuccess(trackedKeyHealthId, upstreamModel);
			}

			let normalizedResponse = upstreamJson as Record<string, unknown>;
			let promptTokens: number | null = null;
			let totalTokens: number | null = null;
			let estimatedUsage = false;

			if (isGoogleAiStudio) {
				const upstream =
					upstreamJson && typeof upstreamJson === "object"
						? (upstreamJson as Record<string, unknown>)
						: {};
				const rawEmbeddings: Array<Record<string, unknown>> = (() => {
					if (Array.isArray(upstream.embeddings)) {
						return upstream.embeddings as Array<Record<string, unknown>>;
					}
					if (upstream.embedding && typeof upstream.embedding === "object") {
						return [upstream.embedding as Record<string, unknown>];
					}
					return [];
				})();
				const wantsBase64 = encoding_format === "base64";
				const data = rawEmbeddings.map((item, index) => {
					const values = Array.isArray(item.values)
						? (item.values as number[])
						: [];
					return {
						object: "embedding" as const,
						index,
						embedding: wantsBase64 ? packFloat32Base64(values) : values,
					};
				});
				const upstreamUsage =
					upstream.usageMetadata && typeof upstream.usageMetadata === "object"
						? (upstream.usageMetadata as Record<string, unknown>)
						: undefined;
				const upstreamPromptTokens =
					typeof upstreamUsage?.promptTokenCount === "number"
						? upstreamUsage.promptTokenCount
						: null;
				const estimatedTokens = googleInputs.reduce(
					(sum, text) => sum + Math.max(1, Math.ceil(text.length / 4)),
					0,
				);
				if (upstreamPromptTokens !== null) {
					promptTokens = upstreamPromptTokens;
				} else {
					promptTokens = estimatedTokens;
					estimatedUsage = true;
				}
				totalTokens = promptTokens;
				normalizedResponse = {
					object: "list",
					data,
					model: responseModel,
					usage: {
						prompt_tokens: promptTokens,
						total_tokens: totalTokens,
					},
				};
			} else if (isGoogleVertex) {
				const upstream =
					upstreamJson && typeof upstreamJson === "object"
						? (upstreamJson as Record<string, unknown>)
						: {};
				// Vertex :predict response: { predictions: [{embeddings: {values, statistics: {token_count}}}, ...] }
				// One prediction per instance. text-embedding-* models return multiple
				// when batched; gemini-embedding-001 always returns one.
				const predictions = Array.isArray(upstream.predictions)
					? (upstream.predictions as Array<Record<string, unknown>>)
					: [];
				const wantsBase64 = encoding_format === "base64";
				let upstreamTokenSum = 0;
				let anyTokenStatMissing = false;
				const data = predictions.map((prediction, index) => {
					const embeddingsObj =
						prediction.embeddings && typeof prediction.embeddings === "object"
							? (prediction.embeddings as Record<string, unknown>)
							: {};
					const values = Array.isArray(embeddingsObj.values)
						? (embeddingsObj.values as number[])
						: [];
					const stats =
						embeddingsObj.statistics &&
						typeof embeddingsObj.statistics === "object"
							? (embeddingsObj.statistics as Record<string, unknown>)
							: undefined;
					if (typeof stats?.token_count === "number") {
						upstreamTokenSum += stats.token_count;
					} else {
						anyTokenStatMissing = true;
					}
					return {
						object: "embedding" as const,
						index,
						embedding: wantsBase64 ? packFloat32Base64(values) : values,
					};
				});
				if (predictions.length === 0 || anyTokenStatMissing) {
					promptTokens = googleInputs.reduce(
						(sum, text) => sum + Math.max(1, Math.ceil(text.length / 4)),
						0,
					);
					estimatedUsage = true;
				} else {
					promptTokens = upstreamTokenSum;
				}
				totalTokens = promptTokens;
				normalizedResponse = {
					object: "list",
					data,
					model: responseModel,
					usage: {
						prompt_tokens: promptTokens,
						total_tokens: totalTokens,
					},
				};
			} else if (isBedrock) {
				const upstream = upstreamJson as {
					embedding: number[];
					inputTextTokenCount?: unknown;
				};
				if (typeof upstream.inputTextTokenCount === "number") {
					promptTokens = upstream.inputTextTokenCount;
				} else {
					promptTokens = normalizedMessages.reduce(
						(sum, message) =>
							sum + Math.max(1, Math.ceil(message.content.length / 4)),
						0,
					);
					estimatedUsage = true;
				}
				totalTokens = promptTokens;
				normalizedResponse = {
					object: "list",
					data: [
						{
							object: "embedding" as const,
							index: 0,
							embedding:
								encoding_format === "base64"
									? packFloat32Base64(upstream.embedding)
									: upstream.embedding,
						},
					],
					model: responseModel,
					usage: {
						prompt_tokens: promptTokens,
						total_tokens: totalTokens,
					},
				};
			} else if (isPerplexity) {
				const upstream =
					upstreamJson && typeof upstreamJson === "object"
						? (upstreamJson as Record<string, unknown>)
						: {};
				const items = Array.isArray(upstream.data)
					? (upstream.data as Array<Record<string, unknown>>)
					: [];
				const wantsBase64 = encoding_format === "base64";
				const data = items.map((item, index) => {
					const values = decodeInt8Base64(item.embedding) ?? [];
					return {
						object: "embedding" as const,
						index: typeof item.index === "number" ? item.index : index,
						embedding: wantsBase64 ? packFloat32Base64(values) : values,
					};
				});
				const usage =
					upstream.usage && typeof upstream.usage === "object"
						? (upstream.usage as Record<string, unknown>)
						: undefined;
				if (typeof usage?.prompt_tokens === "number") {
					promptTokens = usage.prompt_tokens;
				} else {
					promptTokens = normalizedMessages.reduce(
						(sum, message) =>
							sum + Math.max(1, Math.ceil(message.content.length / 4)),
						0,
					);
					estimatedUsage = true;
				}
				totalTokens = promptTokens;
				normalizedResponse = {
					object: "list",
					data,
					model: responseModel,
					usage: {
						prompt_tokens: promptTokens,
						total_tokens: totalTokens,
					},
				};
			} else {
				const usage =
					upstreamJson &&
					typeof upstreamJson === "object" &&
					"usage" in (upstreamJson as Record<string, unknown>)
						? ((upstreamJson as Record<string, unknown>).usage as
								Record<string, unknown> | undefined)
						: undefined;
				const promptTokensRaw = usage?.prompt_tokens;
				const totalTokensRaw = usage?.total_tokens;
				promptTokens =
					typeof promptTokensRaw === "number" ? promptTokensRaw : null;
				totalTokens =
					typeof totalTokensRaw === "number" ? totalTokensRaw : promptTokens;
				if (promptTokens === null) {
					logger.warn("Embeddings response missing usage.prompt_tokens", {
						requestId,
						provider: providerId,
						model: upstreamModel,
					});
				}
			}

			normalizedResponse.model = responseModel;

			const inputCostDec = new Decimal(mapping.inputPrice ?? "0").mul(
				promptTokens ?? 0,
			);
			const requestCostDec = new Decimal(mapping.requestPrice ?? "0");
			const inputCost = inputCostDec.toNumber();
			const requestCost = requestCostDec.toNumber();
			const cost = inputCostDec.plus(requestCostDec).toNumber();

			routingAttempts.push(
				buildRoutingAttempt(
					providerId,
					modelDefId,
					upstreamResponse.status,
					"none",
					true,
					{
						apiKeyHash: usedApiKeyHash,
						credentialSource,
						providerKeyId,
						providerKeyLabel: keyLabel,
						logId: finalLogId,
					},
				),
			);

			await insertLog(
				{
					...baseLogEntry,
					id: finalLogId,
					upstreamRequestId,
					routingMetadata: buildEmbeddingRoutingMetadata(
						usedApiKeyHash,
						credentialSource,
						usedProviderKey,
					),
					duration,
					timeToFirstToken: null,
					timeToFirstReasoningToken: null,
					responseSize,
					content: getResponseContent(normalizedResponse),
					reasoningContent: null,
					finishReason: "stop",
					promptTokens: promptTokens !== null ? promptTokens.toString() : null,
					completionTokens: null,
					totalTokens: totalTokens !== null ? totalTokens.toString() : null,
					reasoningTokens: null,
					cachedTokens: null,
					hasError: false,
					streamed: false,
					canceled: false,
					errorDetails: null,
					inputCost,
					outputCost: 0,
					cachedInputCost: 0,
					requestCost,
					webSearchCost: 0,
					imageInputTokens: null,
					imageOutputTokens: null,
					imageInputCost: null,
					imageOutputCost: null,
					cost,
					estimatedCost: estimatedUsage,
					discount: null,
					pricingTier: null,
					dataStorageCost: calculateDataStorageCost(
						promptTokens,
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
				withUsageCost(normalizedResponse, cost, {
					input_cost: inputCost,
					request_cost: requestCost,
				}),
			);
		}
	} finally {
		c.req.raw.signal.removeEventListener("abort", onAbort);
	}
});
