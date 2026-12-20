import { OpenAPIHono } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { createLogEntry } from "@/chat/tools/create-log-entry.js";
import { extractContent } from "@/chat/tools/extract-content.js";
import { extractReasoning } from "@/chat/tools/extract-reasoning.js";
import {
	bufferedSseData,
	sseFrameData,
	createSseLineNormalizer,
} from "@/chat/tools/extract-sse-event-data.js";
import { extractTokenUsage } from "@/chat/tools/extract-token-usage.js";
import { extractToolCalls } from "@/chat/tools/extract-tool-calls.js";
import { parseTrailingUpstreamError } from "@/chat/tools/parse-trailing-upstream-error.js";
import { getAvailableCredits } from "@/chat/tools/resolve-provider-context.js";
import { transformStreamingToOpenai } from "@/chat/tools/transform-streaming-to-openai.js";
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
} from "@/lib/cached-queries.js";
import { raceClientAbort } from "@/lib/client-abort.js";
import {
	assertProviderCompliant,
	getEffectiveRetentionLevel,
	isZeroDataRetentionEnabled,
} from "@/lib/compliance.js";
import {
	assertEuResidentCandidate,
	isEuGatewayMode,
	modelNotAvailableInRegionError,
} from "@/lib/eu-mode.js";
import { extractApiToken } from "@/lib/extract-api-token.js";
import { fetchProvider } from "@/lib/fetch-provider.js";
import { throwIamException, validateRequestModelAccess } from "@/lib/iam.js";
import { calculateDataStorageCost, insertLog } from "@/lib/logs.js";
import { formatUsedModelForDisplay } from "@/lib/model-response-id.js";
import { assertOrganizationUsable } from "@/lib/organization-access.js";
import { streamSSE } from "@/lib/pending-work.js";
import { checkProviderRateLimit } from "@/lib/provider-rate-limit.js";
import { assertSpendLimit } from "@/lib/spend-limit.js";

import {
	AIRSIDE_INFERENCE_LOG_SOURCE,
	calculateCosts,
	openAirsideInference,
	redactToken,
	getProviderApiTransport,
	reportedWebSearchCount,
	signAirsideInferenceResponse,
	extractAssistantText,
	billedServerToolUseCount,
	isEuResidentUpstreamRequest,
	airsideProofWindow,
	providerVerificationCredentialFingerprint,
} from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import {
	db,
	shortid,
	and,
	eq,
	isNull,
	tables,
	gte,
	lt,
	sql,
	providerKeyAllowsModel,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { REQUEST_API_FORMATS } from "@llmgateway/models";
import {
	estimateTokensFromText,
	estimateTokensFromTextLength,
} from "@llmgateway/shared";
import { getClientIpFromRequest } from "@llmgateway/shared/client-ip";
import { assertSafeProviderUrl } from "@llmgateway/shared/url-safety-node";

import type { AnthropicToolSearchState } from "@/chat/tools/transform-streaming-to-openai.js";
import type { ServerTypes } from "@/vars.js";
import type { GoogleThoughtSignatureState } from "@llmgateway/actions";
import type {
	ModelDefinition,
	Provider,
	ProviderModelMapping,
} from "@llmgateway/models";
import type { Context } from "hono";

const price = z
	.string()
	.regex(/^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/)
	.refine((value) => Number.isFinite(Number(value)));
const peakRatesSchema = z.object({
	inputPrice: price,
	outputPrice: price,
	cachedInputPrice: price.optional(),
});
const tierPeakSchema = z.object({
	peak: peakRatesSchema,
	offPeak: peakRatesSchema,
});
const payloadSchema = z.object({
	runId: z.string().min(1).max(200),
	providerKeyId: z.string().min(1).optional(),
	proofMappingId: z.string().min(1).optional(),
	target: z
		.object({
			providerId: z.string().min(1),
			credentialFingerprint: z.string().optional(),
			modelName: z.string().min(1),
			externalId: z.string().min(1),
			// Catalogue mappings include Claude on Bedrock's Messages API.
			apiFormat: z.enum(REQUEST_API_FORMATS).optional(),
			region: z.string().nullable().optional(),
			decisions: z.boolean().optional(),
			streaming: z.boolean(),
			reasoning: z.boolean(),
		})
		.passthrough(),
	pricing: z.object({
		inputPrice: price,
		outputPrice: price,
		cachedInputPrice: price.optional(),
		requestPrice: price.optional(),
		inputAudioPrice: price.optional(),
		cachedInputAudioPrice: price.optional(),
		imageInputPrice: price.optional(),
		cachedImageInputPrice: price.optional(),
		imageInputTokensByResolution: z
			.record(z.string(), z.number().int().nonnegative())
			.optional(),
		cacheReadInputPrice: price.optional(),
		cacheWriteInputPrice: price.optional(),
		cacheWriteInputPrice1h: price.optional(),
		webSearchPrice: price.optional(),
		peakPricing: tierPeakSchema
			.extend({
				hoursUtc: z.array(
					z.tuple([z.number().min(0).max(24), z.number().min(0).max(24)]),
				),
				offPeakDaysUtc: z.array(z.number().int().min(0).max(6)).optional(),
			})
			.optional(),
		pricingTiers: z
			.array(
				z.object({
					name: z.string(),
					upToTokens: z.number().nonnegative(),
					inputPrice: price,
					outputPrice: price,
					cachedInputPrice: price.optional(),
					cacheReadInputPrice: price.optional(),
					cacheWriteInputPrice: price.optional(),
					cacheWriteInputPrice1h: price.optional(),
					peakPricing: tierPeakSchema.optional(),
				}),
			)
			.optional(),
	}),
	responseFormat: z
		.enum(["openai-chat-completions", "airside-proof-token-ids"])
		.optional(),
	endpoint: z.string().url(),
	headers: z.record(z.string(), z.string()),
	body: z.string(),
});

function safeCount(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: null;
}
function tokenCount(value: unknown) {
	return Array.isArray(value) &&
		value.length > 0 &&
		value.every((id) => safeCount(id) !== null && id <= 0xffffffff)
		? value.length
		: null;
}

/** Native bodies stay unchanged; only accounting reads the response frames. */
export function airsideInferenceUsage(
	text: string,
	provider: Provider,
	contentType: string,
	probePromptTokens: number | null = null,
) {
	let input: number | null = null;
	let output: number | null = null;
	let cached: number | null = null;
	let audioInputTokens: number | null = null;
	let cachedAudioInputTokens: number | null = null;
	let imageInputTokens: number | null = null;
	let reasoningTokens: number | null = null;
	let cacheWrite: number | null = null;
	let cacheWrite1h: number | null = null;
	let searches = 0;
	let providerError =
		contentType.includes("text/event-stream") &&
		/^event:\s*(?:error|response\.failed)\s*$/m.test(text);
	let searchEvents = 0;
	let billedSearches: number | null = null;
	let completionCharacters = 0;
	let contentText = "";
	let reasoningText = "";
	const frames = contentType.includes("text/event-stream")
		? bufferedSseData(text)
		: [text];

	for (const frame of frames) {
		let data: unknown;
		try {
			data = JSON.parse(frame);
		} catch {
			continue;
		}
		if (!data || typeof data !== "object") {
			continue;
		}
		const object = data as Record<string, unknown>;
		providerError ||=
			object.type === "response.failed" ||
			parseTrailingUpstreamError(frame) !== null;
		const usage = extractTokenUsage(object, provider);

		const parts = completionTextParts(
			object,
			provider,
			contentType.includes("text/event-stream"),
		);
		contentText += parts.content;
		reasoningText += parts.reasoning;
		completionCharacters += parts.content.length + parts.reasoning.length;
		const nativeUsage = objectRecord(
			object.usage ?? objectRecord(object.response ?? object.message).usage,
		);
		input =
			safeCount(usage.promptTokens) ??
			safeCount(nativeUsage.input_tokens) ??
			input;
		output =
			safeCount(usage.completionTokens) ??
			safeCount(nativeUsage.output_tokens) ??
			output;
		if (probePromptTokens !== null && !providerError) {
			input ??= probePromptTokens;
			if (Array.isArray(object.choices) && object.choices.length === 1) {
				output ??= tokenCount(objectRecord(object.choices[0]).token_ids);
			}
		}
		cached = safeCount(usage.cachedTokens) ?? cached;
		const details = objectRecord(
			nativeUsage.prompt_tokens_details ?? nativeUsage.input_tokens_details,
		);
		audioInputTokens =
			safeCount(usage.audioInputTokens) ??
			safeCount(details.audio_tokens) ??
			audioInputTokens;
		cachedAudioInputTokens =
			safeCount(usage.cachedAudioInputTokens) ??
			safeCount(objectRecord(details.cached_tokens_details).audio_tokens) ??
			cachedAudioInputTokens;
		imageInputTokens =
			safeCount(usage.imageInputTokens) ??
			safeCount(details.image_tokens) ??
			imageInputTokens;
		reasoningTokens = safeCount(usage.reasoningTokens) ?? reasoningTokens;
		cacheWrite = safeCount(usage.cacheCreationTokens) ?? cacheWrite;
		cacheWrite1h = safeCount(usage.cacheCreation1hTokens) ?? cacheWrite1h;
		const search = nativeSearchUsage(object);
		billedSearches = search.billed ?? billedSearches;
		searches = Math.max(searches, safeCount(search.reported) ?? 0);
		searchEvents += search.events;
	}
	return {
		input,
		output,
		cached,
		audioInputTokens,
		cachedAudioInputTokens,
		imageInputTokens,
		reasoningTokens,
		cacheWrite,
		cacheWrite1h,
		searches,
		searchEvents,
		billedSearches,
		completionCharacters,
		contentText,
		reasoningText,
		providerError,
	};
}

function redactUpstream(
	text: string,
	endpoint: string,
	headers: Record<string, string>,
): string {
	const secrets = Object.entries(headers)
		.filter(([name]) => /authorization|api[-_]?key|token/i.test(name))
		.flatMap(([, value]) => [value, value.replace(/^Bearer\s+/i, "")]);
	for (const [name, value] of new URL(endpoint).searchParams) {
		if (/key|token|secret/i.test(name)) {
			secrets.push(value);
		}
	}
	return secrets
		.flatMap((secret) => [
			secret,
			JSON.stringify(secret).slice(1, -1),
			encodeURIComponent(secret),
		])
		.reduce((result, secret) => redactToken(result, secret), text);
}

async function readBoundedResponse(
	response: Response,
	signal: AbortSignal,
	controller: AbortController,
): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) {
		return "";
	}
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		for (;;) {
			const { value, done } = await raceClientAbort(
				reader.read(),
				signal,
				controller,
			);
			if (done) {
				return Buffer.concat(chunks).toString("utf8");
			}
			bytes += value.byteLength;
			if (bytes > 32 * 1024 * 1024) {
				throw new AirsideInferenceInfrastructureFailure();
			}
			chunks.push(value);
		}
	} finally {
		await reader.cancel();
	}
}

const UPSTREAM_TIMEOUT_MS = 300_000;
const MAX_LOGGED_ERROR_CHARS = 10_000;

function errorText(error: unknown): string {
	if (!(error instanceof Error)) {
		return String(error);
	}
	const cause = error.cause instanceof Error ? `: ${error.cause.message}` : "";
	return `${error.message || error.constructor.name}${cause}`;
}

const MAX_LOGGED_OUTPUT_CHARS = 8_000;

/** Caps a logged probe output so a high max-output run stays small. */
function capLoggedOutput(text: string): string {
	return text.length > MAX_LOGGED_OUTPUT_CHARS
		? text.slice(0, MAX_LOGGED_OUTPUT_CHARS)
		: text;
}

/** Names the provider endpoint as the failing side, not the gateway. */
function upstreamFailureBody(signal: AbortSignal): string {
	const timedOut =
		signal.reason instanceof Error && signal.reason.name === "TimeoutError";
	return JSON.stringify({
		error: {
			message: timedOut
				? `The provider endpoint did not respond within ${UPSTREAM_TIMEOUT_MS / 1000} seconds.`
				: "The request to the provider endpoint failed.",
		},
	});
}

export const airsideInference = new OpenAPIHono<ServerTypes>();

export async function dispatchProofAttempt(
	{
		proofMappingId,
		providerKeyId,
		runId,
		headers,
		target,
	}: Pick<
		z.infer<typeof payloadSchema>,
		"proofMappingId" | "providerKeyId" | "runId" | "headers" | "target"
	>,
	signal: AbortSignal,
	start: () => Promise<Response>,
): Promise<{ response: Response; recorded: boolean } | null> {
	const rawIndex = headers["x-llmgateway-proof-index"];
	const index = Number(rawIndex);
	const { startsAt, endsAt, size } = airsideProofWindow(Date.now());
	if (
		!proofMappingId ||
		!providerKeyId ||
		!target.credentialFingerprint ||
		!Number.isInteger(index) ||
		String(index) !== rawIndex ||
		index < 0 ||
		index >= size
	) {
		return null;
	}
	const {
		providerInferenceProof: proof,
		providerDraftModel: listing,
		providerClaim: carrier,
		providerKey: key,
		modelProviderMapping: mapping,
	} = tables;
	const closed = new Error("Probe window closed");
	let pending: Promise<Response> | undefined;
	let recorded = true;
	try {
		await db.transaction(async (tx) => {
			const [current] = await tx
				.select({
					key,
					draftModelId: listing.id,
					baseUrl: carrier.customBaseUrl,
					deactivatedAt: mapping.deactivatedAt,
				})
				.from(listing)
				.innerJoin(
					mapping,
					and(
						eq(mapping.id, proofMappingId),
						eq(mapping.providerId, listing.providerId),
						eq(mapping.modelId, listing.modelName),
						eq(mapping.externalId, listing.externalId),
					),
				)
				.innerJoin(
					carrier,
					and(
						eq(carrier.providerCompanyId, listing.providerCompanyId),
						eq(carrier.providerId, listing.providerId),
					),
				)
				.innerJoin(key, eq(key.id, carrier.providerKeyId))
				.where(
					and(
						eq(listing.status, "active"),
						isNull(listing.pausedAt),
						eq(listing.providerId, target.providerId),
						eq(listing.modelName, target.modelName),
						eq(listing.externalId, target.externalId),
						eq(mapping.source, "airside"),
						eq(mapping.status, "active"),
						isNull(mapping.region),
						eq(carrier.status, "active"),
						eq(key.id, providerKeyId),
						eq(key.provider, target.providerId),
						eq(key.status, "active"),
						eq(key.managed, true),
						isNull(key.organizationId),
					),
				)
				.for("share");
			if (
				!current ||
				!providerKeyAllowsModel(current.key.allowedModels, target.modelName) ||
				providerVerificationCredentialFingerprint(
					current.key,
					current.baseUrl,
				) !== target.credentialFingerprint
			) {
				return;
			}
			const [claim] = await tx
				.update(proof)
				.set({ probeCount: index + 1 })
				.where(
					and(
						eq(proof.draftModelId, current.draftModelId),
						eq(proof.id, runId),
						eq(proof.status, "pending"),
						eq(proof.probeCount, index),
						gte(proof.createdAt, new Date(startsAt)),
						lt(proof.createdAt, new Date(endsAt)),
					),
				)
				.returning({ id: proof.id });

			if (!claim) {
				return;
			}
			const at = Date.now();
			if (
				signal.aborted ||
				at < startsAt ||
				at >= endsAt ||
				(current.deactivatedAt && at >= current.deactivatedAt.getTime())
			) {
				throw closed;
			}
			// Start the attempt before committing the counter, but never hold the row lock waiting for the provider.
			pending = start();
			void pending.catch(() => undefined);
		});
	} catch (error) {
		if (error === closed) {
			return null;
		}
		if (!pending) {
			throw error;
		}
		try {
			const [entry] = await db
				.update(proof)
				.set({ probeCount: sql`greatest(${proof.probeCount}, ${index + 1})` })
				.where(eq(proof.id, runId))
				.returning({ id: proof.id });
			recorded = !!entry;
		} catch (recoveryError) {
			recorded = false;
			logger.error(
				"Airside probe count recovery failed",
				recoveryError instanceof Error
					? recoveryError
					: new Error("Database failure"),
				{ runId, index },
			);
		}
	}
	return pending ? { response: await pending, recorded } : null;
}
async function handleAirsideInference(c: Context<ServerTypes>) {
	const startedAt = Date.now();
	const token = extractApiToken(c);
	const apiKey = await findApiKeyByToken(token);
	if (!apiKey || apiKey.status !== "active") {
		throw new HTTPException(401, { message: "Invalid gateway API key" });
	}
	const project = await findProjectById(apiKey.projectId);
	if (!project || project.status === "deleted") {
		throw new HTTPException(403, { message: "Project is unavailable" });
	}
	await assertMemberProjectAccess(apiKey, project.organizationId);
	await assertMemberWithinBudget(apiKey.createdBy, project.organizationId);
	assertApiKeyWithinUsageLimits(apiKey);
	await assertProjectWithinBudget(project, apiKey);
	const organization = await findOrganizationById(project.organizationId);
	if (!organization) {
		throw new HTTPException(403, { message: "Organization is unavailable" });
	}
	assertOrganizationUsable(organization);
	// Operator traffic cannot borrow customer wallets or subscription allowances.
	if (
		apiKey.endUserSession ||
		apiKey.endCustomerWalletId ||
		organization.kind !== "default" ||
		organization.devPlan !== "none" ||
		organization.chatPlan !== "none"
	) {
		throw new HTTPException(403, {
			message: "Internal inference requires an operator project key",
		});
	}
	let opened: ReturnType<typeof openAirsideInference>;
	try {
		opened = openAirsideInference(await c.req.json(), token);
	} catch {
		throw new HTTPException(403, {
			message: "Invalid internal inference envelope",
		});
	}
	const parsed = payloadSchema.safeParse(opened.payload);
	if (!parsed.success) {
		throw new HTTPException(400, {
			message: "Invalid internal inference payload",
		});
	}
	const payload = parsed.data;
	const { target } = payload;
	const mapping: ProviderModelMapping = {
		...payload.pricing,
		providerId: target.providerId as Provider,
		externalId: target.externalId,
		region: target.region ?? undefined,
		streaming: target.streaming,
	};
	assertEuResidentCandidate(target.modelName, mapping);
	// Checked before the nonce is reserved, so a refusal never consumes it. The
	// body is forwarded as is, so its Bedrock model (profile prefix) counts too.
	if (
		isEuGatewayMode() &&
		!isEuResidentUpstreamRequest(payload.endpoint, payload.body)
	) {
		throw modelNotAvailableInRegionError(target.modelName);
	}
	const model: ModelDefinition = {
		id: target.modelName,
		family: "custom",
		providers: [mapping],
	};
	const iam = await validateRequestModelAccess({
		apiKey,
		organizationId: project.organizationId,
		providerAccessRestriction: organization.providerAccessRestriction,
		requestedModel: target.modelName,
		requestedProvider: target.providerId,
		activeModelInfo: model,
		clientIp: getClientIpFromRequest(c),
	});
	if (!iam.allowed) {
		throwIamException(iam.reason ?? "Model access denied");
	}
	await assertProviderCompliant(
		organization,
		target.providerId,
		{
			organizationId: project.organizationId,
			modelId: target.modelName,
			apiKeyId: apiKey.id,
			externalId: target.externalId,
		},
		apiKey,
	);
	await assertSpendLimit(c, organization, false);
	if (getAvailableCredits(organization).totalAvailableCredits <= 0) {
		throw new HTTPException(402, { message: "Insufficient operator credits" });
	}
	if (payload.providerKeyId) {
		const key = await db.query.providerKey.findFirst({
			where: { id: payload.providerKeyId },
		});
		if (
			!key ||
			!key.managed ||
			key.organizationId ||
			key.provider !== target.providerId ||
			key.status === "deleted" ||
			key.status === "pending_deletion"
		) {
			throw new HTTPException(403, {
				message: "Invalid internal inference provider key",
			});
		}
	}
	const rateLimit = await checkProviderRateLimit(
		project.organizationId,
		target.providerId,
		target.modelName,
	);
	if (!rateLimit.allowed) {
		throw new HTTPException(429, { message: "Provider rate limit exceeded" });
	}
	// Fail closed on replay-store failure; a captured request cannot trigger another paid attempt.
	const reserved = await redisClient.set(
		`airside-inference:${opened.envelope.keyHash}:${opened.envelope.nonce}`,
		"1",
		"PX",
		Math.max(1, opened.envelope.expiresAt - Date.now()),
		"NX",
	);
	if (reserved !== "OK") {
		throw new HTTPException(409, {
			message: "Internal inference was already submitted",
		});
	}
	const retentionLevel = getEffectiveRetentionLevel(organization, apiKey);
	// These are synthetic operator probes (verifications, benchmarks), so their
	// output is kept, capped, even when the operator org retains nothing, to
	// debug failed checks. The request body (images, long prompts) never is.
	const keepOutput = !isZeroDataRetentionEnabled(organization, apiKey);
	const requestId = shortid();
	const base = {
		...createLogEntry({
			requestId,
			project,
			apiKey,
			usedProviderKeyId: payload.providerKeyId,
			usedModel: formatUsedModelForDisplay(
				target.providerId,
				target.modelName,
				undefined,
				target.region ?? undefined,
			),
			usedModelMapping: target.externalId,
			usedProvider: target.providerId,
			requestedModel: target.modelName,
			requestedProvider: target.providerId,
			messages: [],
			apiOrigin: target.decisions ? "decisions" : "chat-completions",
			customHeaders: { "x-airside-run-id": payload.runId },
			debugMode: false,
		}),
		// Set after createLogEntry: client source normalization drops this value.
		source: AIRSIDE_INFERENCE_LOG_SOURCE,
	};
	const controller = new AbortController();
	const signal = AbortSignal.any([
		...(payload.proofMappingId ? [] : [c.req.raw.signal]),
		AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
		controller.signal,
	]);
	// Stop an unsent probe at the slot boundary. Once headers arrive, drain usage under the normal upstream timeout.
	const dispatchSignal = payload.proofMappingId
		? AbortSignal.any([
				signal,
				c.req.raw.signal,
				AbortSignal.timeout(
					Math.max(0, airsideProofWindow(startedAt).endsAt - Date.now()),
				),
			])
		: signal;
	const usageProvider = getProviderApiTransport(
		target.providerId as Provider,
		opened.payload.target.apiFormat,
	);
	let usage = airsideInferenceUsage("", usageProvider, "application/json");
	let status = 502;
	let responseSize = 0;
	let firstTokenAt: number | null = null;
	let attempted = false;
	let completed = false;
	const nativeInput = nativeInputAccounting(payload.body);
	let isProbe = false;
	let probeRecorded = false;
	let failed = false;
	// The provider's own error, redacted, so the log shows why a probe failed.
	let upstreamError: string | null = null;
	function noteUpstreamError(text: string) {
		upstreamError ??= redactUpstream(
			text,
			payload.endpoint,
			payload.headers,
		).slice(0, MAX_LOGGED_ERROR_CHARS);
	}
	async function recordResult() {
		const ok = status >= 200 && status < 300;
		const input =
			usage.input ??
			(ok && !usage.providerError
				? estimateTokensFromText(requestTextForEstimate(payload.body))
				: 0);
		const output =
			usage.output ??
			(ok && completed && !usage.providerError
				? estimateTokensFromTextLength(usage.completionCharacters)
				: 0);
		const costs = await calculateCosts(
			target.modelName,
			target.providerId,
			target.region ?? null,
			input,
			output,
			usage.cached,
			undefined,
			usage.reasoningTokens,
			0,
			undefined,
			nativeInput.imageCount,
			usage.billedSearches ?? Math.max(usage.searches, usage.searchEvents),
			project!.organizationId,
			undefined,
			usage.imageInputTokens,
			null,
			{
				customPricing: mapping,
				cacheWriteTokens: usage.cacheWrite,
				cacheWrite1hTokens: usage.cacheWrite1h,
				audioInputTokens: usage.audioInputTokens,
				cachedAudioInputTokens: usage.cachedAudioInputTokens,
				explicitCacheUsed: nativeInput.explicitCacheUsed,
				allowOutputEstimate: false,
				rejectionWithoutUsage:
					(usage.providerError || !ok) &&
					usage.input === null &&
					usage.output === null,
			},
		);
		await insertLog(
			{
				...base,
				id: requestId,
				duration: Date.now() - startedAt,
				timeToFirstToken:
					firstTokenAt === null ? null : firstTokenAt - startedAt,
				timeToFirstReasoningToken: null,
				responseSize,
				messages: null,
				content:
					keepOutput && usage.contentText
						? capLoggedOutput(usage.contentText)
						: null,
				reasoningContent:
					keepOutput && usage.reasoningText
						? capLoggedOutput(usage.reasoningText)
						: null,
				finishReason: ok && !failed ? "stop" : "upstream_error",
				promptTokens: input.toString(),
				completionTokens:
					usage.output === null && (!completed || usage.providerError)
						? null
						: output.toString(),
				totalTokens: (input + output).toString(),
				reasoningTokens: usage.reasoningTokens?.toString() ?? null,
				audioInputTokens: usage.audioInputTokens?.toString() ?? null,
				audioInputCost: costs.audioInputCost,
				imageInputTokens:
					usage.imageInputTokens?.toString() ??
					costs.imageInputTokens?.toString() ??
					null,
				imageInputCost: costs.imageInputCost,
				cachedTokens: usage.cached?.toString() ?? null,
				hasError: !ok || failed,
				streamed: streaming,
				canceled: !completed && signal.aborted,
				errorDetails:
					ok && !failed
						? null
						: {
								statusCode: status,
								statusText: "Upstream error",
								responseText:
									upstreamError || "Internal inference upstream failed",
							},
				inputCost: costs.inputCost,
				outputCost: costs.outputCost,
				cachedInputCost: costs.cachedInputCost,
				cacheWriteInputCost: costs.cacheWriteInputCost,
				requestCost: costs.requestCost,
				webSearchCost: costs.webSearchCost,
				cost: costs.totalCost,
				estimatedCost:
					ok &&
					!usage.providerError &&
					(usage.input === null || (completed && usage.output === null)),
				discount: costs.discount ?? null,
				pricingTier: costs.pricingTier ?? null,
				dataStorageCost: calculateDataStorageCost(
					input,
					usage.cached,
					output,
					null,
					retentionLevel,
				),
				cached: false,
				toolResults: null,
			},
			{ retentionLevel: keepOutput ? "retain" : retentionLevel },
		);
	}
	let response: Response;
	let streaming = false;
	try {
		await raceClientAbort(
			assertSafeProviderUrl(payload.endpoint),
			dispatchSignal,
			controller,
		);
		dispatchSignal.throwIfAborted();
		const headers = new Headers(payload.headers);

		for (const name of [
			"host",
			"connection",
			"content-length",
			"transfer-encoding",
			"cookie",
			"forwarded",
			"x-forwarded-for",
		]) {
			headers.delete(name);
		}
		const send = () => {
			attempted = true;
			return raceClientAbort(
				fetchProvider(
					payload.endpoint,
					{
						method: "POST",
						headers,
						body: payload.body,
						redirect: "error",
						signal,
					},
					payload.endpoint,
				),
				dispatchSignal,
				controller,
			);
		};
		isProbe = headers.get("x-llmgateway-prove") === "1";
		if (
			isProbe ||
			payload.proofMappingId ||
			payload.responseFormat === "airside-proof-token-ids"
		) {
			const valid =
				isProbe &&
				payload.responseFormat === "airside-proof-token-ids" &&
				/^[a-f0-9]{64}$/.test(headers.get("x-llmgateway-proof-seed") ?? "");
			const result = valid
				? await dispatchProofAttempt(payload, dispatchSignal, send)
				: null;
			if (!result) {
				return Response.json(
					{ error: { message: "Inactive proof target" } },
					{ status: 409 },
				);
			}
			response = result.response;
			probeRecorded = result.recorded;
		} else {
			response = await send();
		}

		status = response.status;
	} catch (error) {
		status = signal.aborted ? 504 : 502;
		failed = true;
		noteUpstreamError(errorText(error));
		await recordResult();
		return new Response(upstreamFailureBody(signal), {
			status,
			headers: attempted
				? {
						"content-type": "application/json",
						"x-request-id": requestId,
						"x-airside-inference": signAirsideInferenceResponse(
							opened.envelope,
							status,
						),
					}
				: { "content-type": "application/json" },
		});
	}
	const contentType =
		response.headers.get("content-type") ?? "application/json";
	streaming = response.ok && contentType.includes("text/event-stream");
	c.header("x-request-id", requestId);
	c.header(
		"x-airside-inference",
		signAirsideInferenceResponse(opened.envelope, status),
	);
	if (!streaming) {
		let infrastructureFailure = false;
		let text = JSON.stringify({
			error: { message: "Internal inference upstream failed" },
		});
		try {
			text = redactUpstream(
				await readBoundedResponse(response, signal, controller),
				payload.endpoint,
				payload.headers,
			);
			usage = airsideInferenceUsage(
				text,
				usageProvider,
				contentType,
				isProbe && response.ok ? nativeInput.promptTokens : null,
			);
			failed ||= usage.providerError;
			if (!response.ok || usage.providerError) {
				noteUpstreamError(text);
			}
			completed = true;
			responseSize = Buffer.byteLength(text);
		} catch (error) {
			failed = true;
			noteUpstreamError(errorText(error));
			infrastructureFailure =
				error instanceof AirsideInferenceInfrastructureFailure;
			status = infrastructureFailure ? 503 : signal.aborted ? 504 : 502;
			if (infrastructureFailure) {
				c.header("x-airside-inference", undefined);
			} else {
				text = upstreamFailureBody(signal);
			}
		}
		await recordResult();
		const proof =
			response.ok && !failed && isProbe && probeRecorded
				? Array.from(response.headers).find(
						([name, id]) =>
							/^x-[a-z0-9-]+-proof-id$/.test(name) &&
							/^[A-Za-z0-9_-]{1,128}$/.test(id),
					)?.[1]
				: undefined;
		return new Response(text, {
			status,
			headers: {
				"content-type": contentType,
				"x-request-id": requestId,
				...(proof ? { "x-llmgateway-proof-id": proof } : {}),
				...(!infrastructureFailure
					? {
							"x-airside-inference": signAirsideInferenceResponse(
								opened.envelope,
								status,
							),
						}
					: {}),
			},
		});
	}
	return streamSSE(c, async (stream) => {
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		const normalize = createSseLineNormalizer();
		let buffer = "";
		const toolIndices = new Set<number>();
		const toolSearchState: AnthropicToolSearchState = new Map();
		const toolCallIndices = new Set<number>();
		const googleToolCallIndices = new Map<number, number>();
		const googleThoughtSignatureState = new Map<
			number,
			GoogleThoughtSignatureState
		>();
		const anthropicThinkingText = new Map<number, string>();
		stream.onAbort(() => controller.abort());
		async function emit(frame: string) {
			const safe = redactUpstream(frame, payload.endpoint, payload.headers);
			const next = airsideInferenceUsage(
				safe,
				usageProvider,
				"text/event-stream",
			);
			usage = {
				input: next.input ?? usage.input,
				output: next.output ?? usage.output,
				cached: next.cached ?? usage.cached,
				audioInputTokens: next.audioInputTokens ?? usage.audioInputTokens,
				cachedAudioInputTokens:
					next.cachedAudioInputTokens ?? usage.cachedAudioInputTokens,
				imageInputTokens: next.imageInputTokens ?? usage.imageInputTokens,
				reasoningTokens: next.reasoningTokens ?? usage.reasoningTokens,
				cacheWrite: next.cacheWrite ?? usage.cacheWrite,
				cacheWrite1h: next.cacheWrite1h ?? usage.cacheWrite1h,
				searches: Math.max(next.searches, usage.searches),
				searchEvents: usage.searchEvents + next.searchEvents,
				billedSearches: next.billedSearches ?? usage.billedSearches,
				completionCharacters:
					usage.completionCharacters + next.completionCharacters,
				contentText: capLoggedOutput(usage.contentText + next.contentText),
				reasoningText: capLoggedOutput(
					usage.reasoningText + next.reasoningText,
				),
				providerError: usage.providerError || next.providerError,
			};
			failed ||= next.providerError;
			if (next.providerError) {
				noteUpstreamError(safe);
			}
			if (next.completionCharacters) {
				firstTokenAt ??= Date.now();
			}
			if (payload.responseFormat !== "openai-chat-completions") {
				await stream.write(`${safe}\n\n`);
				return;
			}
			if (next.providerError) {
				await stream.writeSSE({
					event: "error",
					data: JSON.stringify({
						error: {
							type: "provider_error",
							message: "Provider inference failed",
						},
					}),
				});
				return;
			}
			const data = sseFrameData(safe);
			if (!data || data === "[DONE]") {
				return;
			}
			let parsed: unknown;
			let transformed: unknown;
			try {
				parsed = JSON.parse(data);
				if (!parsed || typeof parsed !== "object") {
					throw new AirsideInferenceInfrastructureFailure();
				}
				transformed = transformStreamingToOpenai(
					usageProvider,
					target.modelName,
					parsed,
					[],
					toolIndices,
					target.reasoning,
					toolSearchState,
					toolCallIndices,
					{
						cacheThoughtSignatures: false,
						googleToolCallIndices,
						googleThoughtSignatureState,
						anthropicThinkingText,
					},
				);
			} catch {
				throw new AirsideInferenceInfrastructureFailure();
			}
			if (transformed) {
				await stream.writeSSE({ data: JSON.stringify(transformed) });
			}
		}
		try {
			for (;;) {
				const { value, done } = await raceClientAbort(
					reader.read(),
					signal,
					controller,
				);
				if (done) {
					buffer += decoder.decode();
					if (buffer.trim()) {
						await emit(buffer);
					}
					completed = true;
					break;
				}
				responseSize += value.byteLength;
				buffer += normalize(decoder.decode(value, { stream: true }));

				let boundary = buffer.indexOf("\n\n");
				while (boundary !== -1) {
					const frame = buffer.slice(0, boundary);
					if (Buffer.byteLength(frame) > 1024 * 1024) {
						throw new AirsideInferenceInfrastructureFailure();
					}
					buffer = buffer.slice(boundary + 2);
					await emit(frame);
					boundary = buffer.indexOf("\n\n");
				}
				if (Buffer.byteLength(buffer) > 1024 * 1024) {
					throw new AirsideInferenceInfrastructureFailure();
				}
			}
			if (payload.responseFormat === "openai-chat-completions") {
				await stream.writeSSE({ data: "[DONE]" });
			}
		} catch (error) {
			failed = true;
			noteUpstreamError(errorText(error));
			if (
				!signal.aborted &&
				error instanceof AirsideInferenceInfrastructureFailure
			) {
				await stream.write(
					`event: airside-infrastructure-error\ndata: ${signAirsideInferenceResponse(opened.envelope, 0)}\n\n`,
				);
			} else if (!signal.aborted) {
				await stream.writeSSE({
					event: "error",
					data: JSON.stringify({
						error: { message: "Internal inference stream failed" },
					}),
				});
			}
		} finally {
			try {
				await reader.cancel();
			} finally {
				await recordResult();
			}
		}
	});
}

airsideInference.post(
	"/internal/airside/inference",
	bodyLimit({ maxSize: 32 * 1024 * 1024 }),
	handleAirsideInference,
);
function objectRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}
function toolArguments(calls: unknown): string {
	if (!Array.isArray(calls)) {
		return "";
	}
	return calls
		.map((call: unknown) => {
			const value = objectRecord(objectRecord(call).function).arguments;
			return typeof value === "string" ? value : "";
		})
		.join("");
}
function requestTextForEstimate(body: string): string {
	const data = objectRecord(JSON.parse(body));
	const parts: string[] = [];
	for (const messages of [
		data.messages,
		data.contents,
		Array.isArray(data.input) ? data.input : undefined,
	]) {
		if (!Array.isArray(messages)) {
			continue;
		}
		for (const message of messages) {
			const item = objectRecord(message);
			parts.push(
				extractAssistantText({ content: item.content ?? item.parts }),
				typeof item.output === "string" ? item.output : "",
			);
		}
	}
	for (const value of [
		data.system,
		data.instructions,
		typeof data.input === "string" ? data.input : undefined,
		objectRecord(data.systemInstruction).parts,
	]) {
		parts.push(extractAssistantText({ content: value }));
	}
	return parts.join("");
}
/** Visible output (text and tool arguments) and reasoning of one response frame. */
function completionTextParts(
	data: Record<string, unknown>,
	provider: Provider,
	streaming: boolean,
): { content: string; reasoning: string } {
	if (streaming) {
		const delta =
			typeof data.type === "string" && typeof data.delta === "string"
				? data.delta
				: "";
		const calls: unknown = extractToolCalls(data, provider);
		return {
			content:
				extractContent(data, provider) +
				(typeof data.type === "string" &&
				/^response\.(?:output_text|function_call_arguments)\.delta$/.test(
					data.type,
				)
					? delta
					: "") +
				toolArguments(calls),
			reasoning:
				extractReasoning(data, provider) +
				(typeof data.type === "string" &&
				/^response\.(?:reasoning_text|reasoning_summary_text)\.delta$/.test(
					data.type,
				)
					? delta
					: ""),
		};
	}
	if (Array.isArray(data.choices)) {
		const parts = data.choices.map((choice: unknown) => {
			const message = objectRecord(objectRecord(choice).message);
			const reasoning = message.reasoning_content ?? message.reasoning;
			return {
				content:
					extractAssistantText({ choices: [choice] }) +
					toolArguments(message.tool_calls),
				reasoning: typeof reasoning === "string" ? reasoning : "",
			};
		});
		return {
			content: parts.map((part) => part.content).join(""),
			reasoning: parts.map((part) => part.reasoning).join(""),
		};
	}
	const items = (
		Array.isArray(data.output)
			? data.output
			: Array.isArray(data.content)
				? data.content
				: []
	).map((value: unknown) => objectRecord(value));
	return {
		content:
			extractAssistantText(data) +
			items
				.map(
					(item) =>
						(typeof item.arguments === "string" ? item.arguments : "") +
						(item.type === "tool_use" && item.input
							? JSON.stringify(item.input)
							: ""),
				)
				.join(""),
		reasoning: items
			.map((item) => (typeof item.thinking === "string" ? item.thinking : ""))
			.join(""),
	};
}
function nativeSearchUsage(data: Record<string, unknown>) {
	const response = objectRecord(data.response ?? data.message ?? data);
	const billed = safeCount(billedServerToolUseCount(response.usage));
	const items = Array.isArray(response.output)
		? response.output
		: Array.isArray(response.content)
			? response.content
			: [];
	let reported = Math.max(
		reportedWebSearchCount(data),
		reportedWebSearchCount(response),
		items.filter((item: unknown) => {
			const value = objectRecord(item);
			return (
				value.type === "web_search_call" ||
				(value.type === "web_search_tool_result" &&
					Array.isArray(value.content))
			);
		}).length,
	);
	const candidates = Array.isArray(data.candidates) ? data.candidates : [];
	for (const candidate of candidates) {
		const grounding = objectRecord(objectRecord(candidate).groundingMetadata);
		reported = Math.max(
			reported,
			Array.isArray(grounding.webSearchQueries)
				? grounding.webSearchQueries.length
				: Array.isArray(grounding.groundingChunks) &&
					  grounding.groundingChunks.length > 0
					? 1
					: 0,
		);
	}
	const block = objectRecord(data.content_block);
	const events =
		data.type === "response.web_search_call.completed" ||
		(data.type === "content_block_start" &&
			block.type === "web_search_tool_result" &&
			Array.isArray(block.content))
			? 1
			: 0;
	return { billed, reported, events };
}
class AirsideInferenceInfrastructureFailure extends Error {}
function nativeInputAccounting(body: string) {
	const root = objectRecord(JSON.parse(body));
	const pending: unknown[] = [
		root.messages,
		root.contents,
		root.input,
		root.system,
		root.systemInstruction,
	];
	let imageCount = 0;
	let explicitCacheUsed =
		typeof root.cachedContent === "string" && root.cachedContent.length > 0;
	while (pending.length) {
		const value = pending.pop();
		if (Array.isArray(value)) {
			for (const item of value) {
				pending.push(item);
			}
			continue;
		}
		const part = objectRecord(value);
		if (part.cache_control !== undefined || part.cachePoint !== undefined) {
			explicitCacheUsed = true;
		}
		const imageUrl =
			typeof part.image_url === "string" ||
			typeof objectRecord(part.image_url).url === "string";
		const inline = objectRecord(part.inlineData);
		if (
			((part.type === "image_url" || part.type === "input_image") &&
				(imageUrl || typeof part.file_id === "string")) ||
			(part.type === "image" && part.source !== undefined) ||
			(typeof inline.mimeType === "string" &&
				inline.mimeType.startsWith("image/") &&
				typeof inline.data === "string")
		) {
			imageCount++;
		}
		for (const child of Object.values(part)) {
			pending.push(child);
		}
	}
	return {
		imageCount,
		explicitCacheUsed,
		promptTokens: tokenCount(root.prompt),
	};
}
