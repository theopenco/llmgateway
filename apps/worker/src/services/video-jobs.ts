import { createHmac } from "node:crypto";

import { Decimal } from "decimal.js";

import { getStopSignal, isStopRequested } from "@/shutdown.js";

import {
	adjustOrgSpend,
	finishWalletVideo,
	managedCredentialOptions,
	readProviderKey,
	resolvePinnedVideoEnvCredential,
	videoCredentialBinding,
	matchesVideoCredential,
	videoEnvSources,
	storedVideoEnvSources,
	recordVideoJobSpend,
} from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import {
	and,
	asc,
	db,
	eq,
	findManagedProviderKeyById,
	type GatewayContentFilterEvaluation,
	gatewayContentFilterEvaluationSchema,
	type InferSelectModel,
	inArray,
	isNull,
	type LogInsertData,
	lte,
	or,
	shortid,
	fitLogColumns,
	stripRetentionSensitiveLogFields,
	tables,
	UnifiedFinishReason,
	isNotNull,
	sql,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	type EnvVarVariant,
	getProviderEnvConfig,
	getProviderEnvValue,
	getProviderEnvVar,
	getVariantEnvVarName,
	isStealthProvider,
	models,
	type Provider,
	type ProviderId,
	type ProviderModelMapping,
	resolveVertexTokenType,
	type VertexTokenType,
	type ModelDefinition,
	getOrganizationEnvVariant,
} from "@llmgateway/models";
import {
	buildGatewayVideoLogContentUrl,
	buildVideoUsage,
	getVideoProxyRedisKey,
	isCappedOrg,
	isContentFilterErrorText,
	isProviderUrlGuardEnabled,
	isSpendCapEnabled,
	toStorableRow,
	VIDEO_PROXY_REDIS_TTL_SECONDS,
	VIDEO_WALLET_DEBIT_PENDING_KEY,
} from "@llmgateway/shared";
import { getLicensedOrganizationEnvVariant } from "@llmgateway/shared/enterprise-license";
import {
	createSignedGcsReadUrl,
	getVideoStorageExpiryDate,
	parseGcsUri,
} from "@llmgateway/shared/gcs";
import {
	cutResponseBody,
	limitResponseBody,
} from "@llmgateway/shared/limit-response";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";
import { buildSignedGatewayVideoLogContentUrl } from "@llmgateway/shared/video-access";
import {
	isMinimaxV2VideoModel,
	getGoogleAiStudioVideoFileName,
	parseGoogleAiStudioFileName,
	estimateVideoInputDurationSeconds,
	videoPerSecondPriceKeys,
} from "@llmgateway/shared/video-generation-config";
import { getVideoOutputTokenPrice } from "@llmgateway/shared/video-token-pricing";

import { readMp4DurationSeconds } from "./mp4-duration.js";
import {
	PLATFORM_VIDEO_JOB_ERROR,
	platformVideoJobError,
	videoLogCustomerText,
} from "./video-job-errors.js";

const VIDEO_JOB_MAX_BILLING_DEFERRALS = 12;

class VideoBillingPendingError extends Error {}

const UPSTREAM_FETCH_TIMEOUT_MS = 30_000;
const WEBHOOK_DELIVERY_TIMEOUT_MS = 30_000;
const WEBHOOK_DELIVERY_CLAIM_TTL_MS = WEBHOOK_DELIVERY_TIMEOUT_MS * 2;
const WEBHOOK_DELIVERY_BATCH_SIZE = 25;
// A failed video job is reported by an upstream status poll that itself
// returned 200, so there is no real upstream status code to surface. 502 is a
// stand-in that matches the status this path has always stamped on the log
// row's errorDetails — do not "fix" it to the poll's actual status.
const VIDEO_JOB_PUBLIC_ERROR_STATUS_CODE = 502;
const VIDEO_JOB_PUBLIC_ERROR_STATUS_TEXT = "Bad Gateway";
const VIDEO_JOB_PUBLIC_ERROR_TEXT = `Upstream provider error (${VIDEO_JOB_PUBLIC_ERROR_STATUS_CODE} ${VIDEO_JOB_PUBLIC_ERROR_STATUS_TEXT})`;

// A finished job can hold its video, as base64.
const MAX_TENANT_RESPONSE_BYTES = 128 * 1024 * 1024;
// Room for the characters kept of a webhook response, at four bytes each.
const MAX_WEBHOOK_RESPONSE_CHARS = 4000;
const MAX_WEBHOOK_RESPONSE_BYTES = 4 * MAX_WEBHOOK_RESPONSE_CHARS;

/**
 * `tenantControlled` marks a URL a customer can point anywhere (BYOK base URL,
 * webhook target): it then gets the SSRF guard — https, public addresses
 * checked at connect time, no redirects — and a bounded body: a larger one
 * fails, or keeps only its first `keptBytes` if given.
 */
async function fetchWithSignals(
	url: string,
	init: RequestInit,
	timeoutMs: number,
	tenantControlled = false,
	keptBytes?: number,
): Promise<Response> {
	const stopSignal = getStopSignal();
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const requestInit = {
		...init,
		signal: AbortSignal.any([stopSignal, timeoutSignal]),
	};
	if (!tenantControlled) {
		return await fetch(url, requestInit);
	}
	const response = isProviderUrlGuardEnabled()
		? await fetchSafeUserUrl(url, requestInit)
		: await fetch(url, requestInit);
	return keptBytes
		? cutResponseBody(response, keptBytes)
		: limitResponseBody(response, MAX_TENANT_RESPONSE_BYTES);
}

function isShutdownAbort(error: unknown): boolean {
	if (!isStopRequested()) {
		return false;
	}
	if (error instanceof Error && error.name === "AbortError") {
		return true;
	}
	if (
		error instanceof Error &&
		error.cause instanceof Error &&
		error.cause.name === "AbortError"
	) {
		return true;
	}
	return false;
}

const MAX_WEBHOOK_ATTEMPTS = 8;
const WEBHOOK_BASE_DELAY_MS = 30_000;
const WEBHOOK_MAX_DELAY_MS = 60 * 60 * 1000;
const VIDEO_JOB_TIMEOUT_SECONDS =
	Number(process.env.VIDEO_JOB_TIMEOUT_SECONDS) || 60 * 60;
const VIDEO_JOB_TIMEOUT_MS = VIDEO_JOB_TIMEOUT_SECONDS * 1000;
const VIDEO_JOB_POLL_CLAIM_TTL_MS = 30_000;
const VIDEO_JOB_ERROR_BASE_DELAY_MS = 10_000;
const VIDEO_JOB_ERROR_MAX_DELAY_MS = 5 * 60 * 1000;
const VIDEO_JOB_MAX_POLL_ERROR_COUNT = 5;
const VIDEO_JOB_UPSTREAM_ERROR_TEXT_LIMIT = 4000;
const VIDEO_RESOLUTION_4K = "4k";
const VIDEO_RESOLUTION_HD = "hd";
const VIDEO_RESOLUTION_1080P = "1080p";
const VIDEO_RESOLUTION_720P = "720p";
const VIDEO_RESOLUTION_480P = "480p";
const VIDEO_RESOLUTION_360P = "360p";
// Gemini Files API files, generated outputs included, are deleted after 48h.
const GOOGLE_AI_STUDIO_FILE_TTL_MS = 48 * 60 * 60 * 1000;
const VIDEO_RESOLUTION_768P = "768p";
const VIDEO_DEFAULT_RESOLUTION = "default";
const ACTIVE_VIDEO_STATUSES = ["queued", "in_progress"] as const;
const TERMINAL_VIDEO_STATUS_VALUES: Array<VideoJobRecord["status"]> = [
	"completed",
	"failed",
	"canceled",
	"expired",
];
const TERMINAL_VIDEO_STATUSES = new Set<string>(TERMINAL_VIDEO_STATUS_VALUES);

const REQUESTED_VIDEO_RESOLUTIONS = [
	"360p",
	"480p",
	"540p",
	"720p",
	"768p",
	"1080p",
	"hd",
	"2k",
	"4k",
] as const;

type RequestedVideoResolution = (typeof REQUESTED_VIDEO_RESOLUTIONS)[number];

function isRequestedVideoResolution(
	value: unknown,
): value is RequestedVideoResolution {
	return (
		typeof value === "string" &&
		(REQUESTED_VIDEO_RESOLUTIONS as readonly string[]).includes(value)
	);
}

type VideoJobRecord = InferSelectModel<typeof tables.videoJob>;
type WebhookDeliveryRecord = InferSelectModel<typeof tables.webhookDeliveryLog>;
interface ResolvedVideoProviderContext {
	baseUrl: string;
	/** The base URL came from the customer's own provider key. */
	tenantControlled: boolean;
	token: string;
	vertexTokenType?: VertexTokenType;
}

function isGoogleVertexVideoProvider(providerId: string): boolean {
	return providerId === "google-vertex";
}

function getDeterministicHash(seed: string): number {
	let hash = 5381;

	for (const char of seed) {
		hash = (hash * 33) ^ char.charCodeAt(0);
	}

	return Math.abs(hash >>> 0);
}

function selectLoadBalancedItem<T>(
	items: T[],
	selectionKey?: string,
): T | undefined {
	if (items.length === 0) {
		return undefined;
	}

	if (items.length === 1 || !selectionKey) {
		return items[0];
	}

	return items[getDeterministicHash(selectionKey) % items.length];
}

function getDefaultVideoProviderBaseUrl(providerId: Provider): string | null {
	switch (providerId) {
		case "fal-ai":
			return "https://queue.fal.run";
		case "openai":
			return "https://api.openai.com";
		case "xai":
			return "https://api.x.ai";
		case "atlascloud":
			return "https://api.atlascloud.ai";
		case "bytedance":
			return "https://ark.ap-southeast.bytepluses.com/api/v3";
		case "google-vertex":
			return "https://aiplatform.googleapis.com";
		case "google-ai-studio":
			return "https://generativelanguage.googleapis.com";
		case "minimax":
			return "https://api.minimax.io";
		case "alibaba":
			return "https://dashscope-intl.aliyuncs.com";
		case "meta":
			return "https://api.meta.ai";
		default:
			return null;
	}
}

async function findActiveProviderKey(
	organizationId: string,
	providerId: string,
	selectionKey?: string,
	filter?: (key: InferSelectModel<typeof tables.providerKey>) => boolean,
): Promise<InferSelectModel<typeof tables.providerKey> | undefined> {
	const providerKeys = await db
		.select()
		.from(tables.providerKey)
		.where(
			and(
				eq(tables.providerKey.status, "active"),
				eq(tables.providerKey.organizationId, organizationId),
				eq(tables.providerKey.provider, providerId),
			),
		)
		// Same ordering as the gateway's provider-key queries, so a key the
		// organization dragged to the top ranks first here too.
		.orderBy(
			asc(tables.providerKey.sortOrder),
			asc(tables.providerKey.createdAt),
			asc(tables.providerKey.id),
		);

	const filtered = filter ? providerKeys.filter(filter) : providerKeys;
	return selectLoadBalancedItem(filtered, selectionKey);
}

function getVideoProviderKeyFilter(
	providerId: Provider,
): ((key: InferSelectModel<typeof tables.providerKey>) => boolean) | undefined {
	if (!isGoogleVertexVideoProvider(providerId)) {
		return undefined;
	}
	const allowedBaseUrls = new Set<string>();
	const defaultBaseUrl = getDefaultVideoProviderBaseUrl(providerId);
	if (defaultBaseUrl) {
		allowedBaseUrls.add(defaultBaseUrl);
	}
	const envBaseUrl = getProviderEnvValue(providerId, "baseUrl");
	if (envBaseUrl) {
		allowedBaseUrls.add(envBaseUrl);
	}
	return (key) => !key.baseUrl || allowedBaseUrls.has(key.baseUrl);
}

function resolveProviderEnvToken(
	providerId: Provider,
	configIndex: number | null,
	variant?: EnvVarVariant,
): string {
	const envVarName =
		getVariantEnvVarName(providerId, variant) ?? getProviderEnvVar(providerId);
	if (!envVarName) {
		throw new Error(`No environment variable set for provider: ${providerId}`);
	}

	const envValue = process.env[envVarName];
	if (!envValue) {
		throw new Error(
			`No API key set in environment for provider: ${providerId}`,
		);
	}

	const envConfig = getProviderEnvConfig(providerId);
	if (envConfig?.required) {
		for (const [key, requiredEnvVarName] of Object.entries(
			envConfig.required,
		)) {
			if (key === "apiKey" || !requiredEnvVarName) {
				continue;
			}

			if (!process.env[requiredEnvVarName]) {
				throw new Error(
					`${requiredEnvVarName} environment variable is required for ${providerId} provider`,
				);
			}
		}
	}

	const values = envValue
		.split(",")
		.map((value) => value.trim())
		.filter((value) => value.length > 0);

	if (values.length === 0) {
		throw new Error(`Environment variable ${envVarName} is empty`);
	}

	const resolvedIndex = configIndex ?? 0;
	return resolvedIndex >= values.length
		? values[values.length - 1]
		: values[resolvedIndex];
}

async function resolveVideoProviderContext(
	job: VideoJobRecord,
): Promise<ResolvedVideoProviderContext> {
	const providerId = job.usedProvider as Provider;
	const defaultBaseUrl = getDefaultVideoProviderBaseUrl(providerId);
	const binding = videoCredentialBinding(job);

	if (job.usedMode === "api-keys") {
		let providerKey: InferSelectModel<typeof tables.providerKey> | undefined;
		if (providerId === "fal-ai" || binding) {
			if (!job.providerKeyId) {
				throw new Error(
					`The creating ${providerId} credential is missing from this job`,
				);
			}
			providerKey = await db.query.providerKey.findFirst({
				where: {
					id: { eq: job.providerKeyId },
					managed: { eq: false },
					organizationId: { eq: job.organizationId },
					provider: { eq: job.usedProvider },
					status: { in: ["active", "pending_deletion"] },
				},
			});
		} else {
			// Prefer the key that created the job: creation may have rotated
			// past a rejected key that is still active.
			const keyFilter = getVideoProviderKeyFilter(providerId);
			const creatingKey = job.providerKeyId
				? await findActiveProviderKey(
						job.organizationId,
						job.usedProvider,
						job.requestId,
						(key) => key.id === job.providerKeyId && (keyFilter?.(key) ?? true),
					)
				: undefined;
			providerKey =
				creatingKey ??
				(await findActiveProviderKey(
					job.organizationId,
					job.usedProvider,
					job.requestId,
					keyFilter,
				));
		}
		if (!providerKey) {
			throw new Error(`No API key set for provider: ${job.usedProvider}`);
		}

		// A BYOK key is self-contained: the deployment's env base URL never
		// applies to an org's own key (mirrors the gateway's skipEnvVars).
		const baseUrl = providerKey.baseUrl ?? defaultBaseUrl;
		if (!baseUrl) {
			throw new Error(`No base URL set for provider: ${job.usedProvider}`);
		}

		const token = readProviderKey(providerKey);
		if (
			binding &&
			!matchesVideoCredential(
				binding.pin,
				providerId,
				baseUrl,
				token,
				providerKey.id,
			)
		) {
			throw new Error("The credential that created this video is unavailable");
		}
		return {
			baseUrl,
			tenantControlled: Boolean(providerKey.baseUrl),
			token,
			vertexTokenType: isGoogleVertexVideoProvider(providerId)
				? resolveVertexTokenType(
						"google-vertex",
						providerKey.options ?? undefined,
						undefined,
						true,
					)
				: undefined,
		};
	}

	// Polls must use the same credential as job creation: some providers scope
	// job visibility to the creating API key. A managed credential is pinned by
	// id on the job, so it is re-read directly rather than re-selected.
	if (job.managedProviderKeyId) {
		const managedKey = await findManagedProviderKeyById(
			job.managedProviderKeyId,
		);
		if (!managedKey) {
			throw new Error(
				`The managed credential that created this ${providerId} job no longer exists`,
			);
		}
		const baseUrl = managedKey.config?.baseUrl ?? defaultBaseUrl;
		if (!baseUrl) {
			throw new Error(`No base URL set for provider: ${job.usedProvider}`);
		}
		const token = readProviderKey(managedKey);
		if (
			binding &&
			(managedKey.provider !== providerId ||
				!matchesVideoCredential(
					binding.pin,
					providerId,
					baseUrl,
					token,
					managedKey.id,
				))
		) {
			throw new Error("The credential that created this video is unavailable");
		}
		return {
			baseUrl,
			tenantControlled: false,
			token,
			vertexTokenType: isGoogleVertexVideoProvider(providerId)
				? resolveVertexTokenType(
						"google-vertex",
						managedCredentialOptions(managedKey),
						undefined,
						true,
					)
				: undefined,
		};
	}

	const savedSources = storedVideoEnvSources(job);
	const organizationVariant = binding
		? getLicensedOrganizationEnvVariant
		: getOrganizationEnvVariant;
	const sources =
		savedSources ??
		videoEnvSources(
			providerId,
			organizationVariant(
				await db.query.organization.findFirst({
					where: { id: { eq: job.organizationId } },
				}),
			),
		);

	if (binding) {
		const pinned = resolvePinnedVideoEnvCredential(
			providerId,
			sources,
			defaultBaseUrl,
			binding.pin,
		);
		if (!pinned) {
			throw new Error("The credential that created this video is unavailable");
		}
		return {
			token: pinned.token,
			baseUrl: pinned.baseUrl,
			tenantControlled: false,
		};
	}
	const token = resolveProviderEnvToken(
		providerId,
		job.providerConfigIndex,
		sources.apiKey,
	);
	const baseUrl =
		getProviderEnvValue(
			providerId,
			"baseUrl",
			job.providerConfigIndex ?? undefined,
			undefined,
			sources.baseUrl,
		) ?? defaultBaseUrl;
	if (!baseUrl) {
		throw new Error(`No base URL set for provider: ${job.usedProvider}`);
	}

	return {
		baseUrl,
		tenantControlled: false,
		token,
		vertexTokenType: isGoogleVertexVideoProvider(providerId)
			? resolveVertexTokenType(
					"google-vertex",
					undefined,
					job.providerConfigIndex ?? undefined,
					false,
					sources.tokenType,
				)
			: undefined,
	};
}

function getVideoProviderHeaders(
	job: VideoJobRecord,
	providerContext: ResolvedVideoProviderContext,
): Record<string, string> {
	if (isGoogleVertexVideoProvider(job.usedProvider)) {
		// Vertex API keys go in the `?key=` query param; OAuth2 access tokens
		// must be sent as a Bearer header instead.
		return providerContext.vertexTokenType === "oauth"
			? { Authorization: `Bearer ${providerContext.token}` }
			: {};
	}

	if (isGoogleAiStudioVideoProvider(job.usedProvider)) {
		return { "x-goog-api-key": providerContext.token };
	}

	return {
		Authorization: `${job.usedProvider === "fal-ai" ? "Key" : "Bearer"} ${providerContext.token}`,
	};
}

function joinUrl(baseUrl: string, path: string): string {
	const normalizedBaseUrl = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
	const normalizedPath = path.startsWith("/") ? path.slice(1) : path;
	return new URL(normalizedPath, normalizedBaseUrl).toString();
}

function appendQueryParam(url: string, key: string, value: string): string {
	const resolvedUrl = new URL(url);
	resolvedUrl.searchParams.set(key, value);
	return resolvedUrl.toString();
}

function normalizeVideoStatus(value: unknown): VideoJobRecord["status"] {
	if (typeof value !== "string") {
		return "queued";
	}

	switch (value.toLowerCase()) {
		case "queued":
		case "pending":
		case "submitted":
		case "waiting":
		case "queuing":
		case "in_queue":
			return "queued";
		case "in_progress":
		case "in-progress":
		case "processing":
		case "running":
		case "generating":
			return "in_progress";
		case "completed":
		case "done":
		case "success":
		case "succeeded":
			return "completed";
		case "failed":
		case "error":
			return "failed";
		case "canceled":
		case "cancelled":
			return "canceled";
		case "expired":
			return "expired";
		default:
			return "queued";
	}
}

function parseTimestamp(value: unknown): Date | null {
	if (value instanceof Date) {
		return value;
	}

	if (typeof value === "number" && Number.isFinite(value)) {
		return new Date(value > 1_000_000_000_000 ? value : value * 1000);
	}

	if (typeof value === "string" && value.length > 0) {
		const numeric = Number(value);
		if (!Number.isNaN(numeric)) {
			return new Date(numeric > 1_000_000_000_000 ? numeric : numeric * 1000);
		}

		const parsed = new Date(value);
		if (!Number.isNaN(parsed.getTime())) {
			return parsed;
		}
	}

	return null;
}

function extractProgress(body: Record<string, unknown>): number {
	const candidates = [
		body.progress,
		body.progress_percent,
		body.progressPercentage,
		body.data && typeof body.data === "object"
			? (body.data as Record<string, unknown>).progress
			: undefined,
	];

	for (const candidate of candidates) {
		if (typeof candidate === "number" && Number.isFinite(candidate)) {
			return Math.max(0, Math.min(100, Math.round(candidate)));
		}
		if (typeof candidate === "string" && candidate.length > 0) {
			const parsed = Number(candidate);
			if (!Number.isNaN(parsed)) {
				return Math.max(0, Math.min(100, Math.round(parsed)));
			}
		}
	}

	return 0;
}

function extractContentUrl(body: Record<string, unknown>): string | null {
	const candidates = [
		body.url,
		body.video_url,
		body.output_url,
		body.video,
		body.content,
		body.output,
	];

	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.startsWith("http")) {
			return candidate;
		}

		if (Array.isArray(candidate)) {
			for (const item of candidate) {
				if (typeof item === "string" && item.startsWith("http")) {
					return item;
				}
				if (
					item &&
					typeof item === "object" &&
					"url" in item &&
					typeof item.url === "string"
				) {
					return item.url;
				}
			}
		}

		if (candidate && typeof candidate === "object") {
			const obj = candidate as Record<string, unknown>;
			if (typeof obj.url === "string") {
				return obj.url;
			}
		}
	}

	return null;
}

function extractStorageUri(body: Record<string, unknown>): string | null {
	const candidates = [
		body.gcsUri,
		body.storage_uri,
		body.storageUri,
		body.output_gcs_uri,
	];

	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.startsWith("gs://")) {
			return candidate;
		}
	}

	const response =
		body.response && typeof body.response === "object"
			? (body.response as Record<string, unknown>)
			: null;
	const videos =
		response && Array.isArray(response.videos) ? response.videos : null;
	const firstVideo =
		videos && videos[0] && typeof videos[0] === "object"
			? (videos[0] as Record<string, unknown>)
			: null;

	return firstVideo && typeof firstVideo.gcsUri === "string"
		? firstVideo.gcsUri
		: null;
}

function extractError(body: Record<string, unknown>): VideoJobRecord["error"] {
	const candidate =
		body.error && typeof body.error === "object"
			? (body.error as Record<string, unknown>)
			: undefined;

	if (!candidate) {
		return null;
	}

	return {
		code: typeof candidate.code === "string" ? candidate.code : undefined,
		message:
			typeof candidate.message === "string"
				? candidate.message
				: "Video generation failed",
		details: candidate,
	};
}

type VideoJobFailureCause = "provider" | "poll_error_limit" | "timeout";

/**
 * The error the customer reads from the API and in callbacks. The provider's
 * own answer stays in `upstreamStatusResponse` and on the log row.
 */
function clientFacingVideoJobError(
	job: VideoJobRecord,
	status: VideoJobRecord["status"],
	upstream: Record<string, unknown>,
	cause: VideoJobFailureCause,
): VideoJobRecord["error"] {
	const error = extractError(upstream);
	if (!error) {
		return error;
	}
	if (isStealthProvider(job.usedProvider as ProviderId)) {
		return {
			message: VIDEO_JOB_PUBLIC_ERROR_TEXT,
		};
	}
	if (job.usedMode === "api-keys" || cause === "timeout") {
		return error;
	}
	if (cause === "poll_error_limit") {
		return PLATFORM_VIDEO_JOB_ERROR;
	}
	// Some providers send an error object with every status: nothing failed yet.
	if (status === "completed" || !TERMINAL_VIDEO_STATUSES.has(status)) {
		return null;
	}
	return platformVideoJobError(error, job.usedProvider, upstream);
}

function toUnixTimestamp(value: Date | null): number | null {
	return value ? Math.floor(value.getTime() / 1000) : null;
}

function hasVideoJobTimedOut(job: VideoJobRecord, now: Date): boolean {
	return now.getTime() - job.createdAt.getTime() >= VIDEO_JOB_TIMEOUT_MS;
}

function getVideoJobPollErrorCount(job: VideoJobRecord): number {
	const upstreamStatus =
		job.upstreamStatusResponse &&
		typeof job.upstreamStatusResponse === "object" &&
		!Array.isArray(job.upstreamStatusResponse)
			? (job.upstreamStatusResponse as Record<string, unknown>)
			: null;
	const value = upstreamStatus?.llmgateway_poll_error_count;

	if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
		return Math.floor(value);
	}

	if (typeof value === "string" && value.length > 0) {
		const parsed = Number(value);
		if (!Number.isNaN(parsed) && parsed >= 0) {
			return Math.floor(parsed);
		}
	}

	return 0;
}

function calculateNextVideoPollErrorDelayMs(errorCount: number): number {
	const multiplier = Math.pow(2, Math.max(0, errorCount - 1));
	return Math.min(
		VIDEO_JOB_ERROR_MAX_DELAY_MS,
		VIDEO_JOB_ERROR_BASE_DELAY_MS * multiplier,
	);
}

function buildVideoJobTimeoutResponse(
	job: VideoJobRecord,
	now: Date,
	upstreamStatus?: Record<string, unknown>,
): Record<string, unknown> {
	return addRequestedVideoMetadata(job, {
		...(upstreamStatus ?? {}),
		status: "failed",
		progress: 100,
		completed_at: now.toISOString(),
		error: {
			code: "timeout",
			message: `Video generation timed out after ${VIDEO_JOB_TIMEOUT_SECONDS} seconds without reaching a terminal state`,
			details: {
				reason: "video_job_timeout",
				timeout_seconds: VIDEO_JOB_TIMEOUT_SECONDS,
				last_upstream_status:
					upstreamStatus && typeof upstreamStatus.status === "string"
						? upstreamStatus.status
						: null,
			},
		},
		llmgateway_timed_out: true,
	});
}

async function getExternalVideoContentUrl(
	job: VideoJobRecord,
): Promise<string | null> {
	if (job.storageUri) {
		try {
			return await createSignedGcsReadUrl(job.storageUri);
		} catch (error) {
			logger.error(
				"Failed to create signed URL for video job",
				error instanceof Error ? error : new Error(String(error)),
				{
					videoJobId: job.id,
					storageUri: job.storageUri,
				},
			);
		}
	}

	return job.contentUrl;
}

async function cacheVideoProxySourceUrl(
	logId: string,
	sourceUrl: string,
): Promise<void> {
	try {
		await redisClient.set(
			getVideoProxyRedisKey(logId),
			sourceUrl,
			"EX",
			VIDEO_PROXY_REDIS_TTL_SECONDS,
		);
	} catch (error) {
		logger.warn("Failed to cache video proxy source URL", {
			logId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

function getInlineGoogleVertexVideo(
	job: VideoJobRecord,
): { bytesBase64Encoded: string; mimeType: string } | null {
	for (const candidate of getVideoMetadataCandidates(job)) {
		const response =
			typeof candidate.response === "object" && candidate.response
				? (candidate.response as Record<string, unknown>)
				: null;
		const videos =
			response && Array.isArray(response.videos) ? response.videos : null;
		const firstVideo =
			videos && videos[0] && typeof videos[0] === "object"
				? (videos[0] as Record<string, unknown>)
				: null;

		if (
			firstVideo &&
			typeof firstVideo.bytesBase64Encoded === "string" &&
			firstVideo.bytesBase64Encoded.length > 0
		) {
			return {
				bytesBase64Encoded: firstVideo.bytesBase64Encoded,
				mimeType:
					typeof firstVideo.mimeType === "string" &&
					firstVideo.mimeType.length > 0
						? firstVideo.mimeType
						: "video/mp4",
			};
		}
	}

	return null;
}

async function getPublicVideoContentUrl(
	job: VideoJobRecord,
	logId?: string | null,
): Promise<string | null> {
	if (job.status !== "completed") {
		return null;
	}

	const resolvedLogId = logId ?? job.logId;
	if (
		resolvedLogId &&
		(job.contentUrl ||
			job.storageUri ||
			getGoogleAiStudioVideoFileName([job.upstreamStatusResponse]) ||
			getInlineGoogleVertexVideo(job))
	) {
		try {
			return buildSignedGatewayVideoLogContentUrl(resolvedLogId);
		} catch (error) {
			logger.warn("Falling back to direct video content URL", {
				videoJobId: job.id,
				logId: resolvedLogId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	return await getExternalVideoContentUrl(job);
}

async function serializeVideoJob(job: VideoJobRecord, logId?: string | null) {
	const contentUrl = await getPublicVideoContentUrl(job, logId);

	return {
		id: job.id,
		object: "video" as const,
		model: getFormattedUsedVideoModel(job),
		status: job.status,
		progress:
			job.status === "completed"
				? 100
				: Math.max(0, Math.min(100, job.progress)),
		created_at: Math.floor(job.createdAt.getTime() / 1000),
		completed_at: toUnixTimestamp(job.completedAt),
		expires_at: toUnixTimestamp(job.expiresAt),
		error: job.error ?? null,
		content: contentUrl
			? [
					{
						type: "video" as const,
						url: contentUrl,
						mime_type: job.contentType ?? null,
					},
				]
			: undefined,
		usage: buildVideoUsage(job),
	};
}

function getVideoMetadataCandidates(
	job: VideoJobRecord,
): Array<Record<string, unknown>> {
	return [job.upstreamStatusResponse, job.upstreamCreateResponse].filter(
		(candidate): candidate is Record<string, unknown> =>
			Boolean(candidate) && typeof candidate === "object",
	);
}

function readNestedValue(
	body: Record<string, unknown>,
	key: string,
): unknown | undefined {
	if (key in body) {
		return body[key];
	}

	if (body.data && typeof body.data === "object") {
		const data = body.data as Record<string, unknown>;
		if (key in data) {
			return data[key];
		}
	}

	return undefined;
}

function getStoredVideoDebugPayload(
	job: VideoJobRecord,
	key: "llmgateway_raw_request" | "llmgateway_upstream_request",
): unknown | null {
	for (const candidate of getVideoMetadataCandidates(job)) {
		if (!(key in candidate)) {
			continue;
		}

		return candidate[key] ?? null;
	}

	return null;
}

// The client's end-user identifier, stamped by the gateway at submission.
function getStoredSafetyIdentifier(job: VideoJobRecord): string | undefined {
	for (const candidate of getVideoMetadataCandidates(job)) {
		const value = candidate.llmgateway_safety_identifier;
		if (typeof value === "string" && value.length > 0) {
			return value;
		}
	}
	return undefined;
}

// Stamped by the gateway at submission when the tiered content filter sampled
// the request; surfaces on the log row so violations aggregate per org.
function getStoredContentFilterEvaluation(
	job: VideoJobRecord,
): GatewayContentFilterEvaluation | null {
	for (const candidate of getVideoMetadataCandidates(job)) {
		const value = candidate.llmgateway_content_filter_evaluation;
		const parsed = gatewayContentFilterEvaluationSchema.safeParse(value);
		if (parsed.success) {
			return parsed.data;
		}
	}
	return null;
}

function getFormattedRequestedVideoModel(job: VideoJobRecord): string {
	return job.requestedProvider
		? `${job.requestedProvider}/${job.model}`
		: job.model;
}

function getFormattedUsedVideoModel(job: VideoJobRecord): string {
	return `${job.usedProvider}/${job.model}`;
}

function getRequestedVideoSize(job: VideoJobRecord): string | null {
	for (const candidate of getVideoMetadataCandidates(job)) {
		const requestedSize = readNestedValue(
			candidate,
			"llmgateway_requested_size",
		);
		if (typeof requestedSize === "string" && requestedSize.length > 0) {
			return requestedSize;
		}
	}

	for (const candidate of getVideoMetadataCandidates(job)) {
		const value = readNestedValue(candidate, "size");
		if (typeof value === "string" && value.length > 0) {
			return value;
		}
	}

	return null;
}

function getRequestedVideoMetadata(job: VideoJobRecord): {
	size: string;
	width: number;
	height: number;
	resolution: RequestedVideoResolution;
} | null {
	const size = getRequestedVideoSize(job);
	if (!size) {
		return null;
	}

	const match = size.match(/^(\d+)x(\d+)$/);
	if (!match) {
		return null;
	}

	const width = Number(match[1]);
	const height = Number(match[2]);
	if (!Number.isFinite(width) || !Number.isFinite(height)) {
		return null;
	}

	let requestedResolution: RequestedVideoResolution | null = null;
	for (const candidate of getVideoMetadataCandidates(job)) {
		const value = readNestedValue(candidate, "llmgateway_requested_resolution");
		if (isRequestedVideoResolution(value)) {
			requestedResolution = value;
			break;
		}
	}
	if (!requestedResolution) {
		for (const candidate of getVideoMetadataCandidates(job)) {
			const value = readNestedValue(candidate, "resolution");
			if (isRequestedVideoResolution(value)) {
				requestedResolution = value;
				break;
			}
		}
	}

	const largestDimension = Math.max(width, height);
	const resolution =
		requestedResolution ??
		(largestDimension >= 3840
			? "4k"
			: largestDimension >= 2560
				? "2k"
				: largestDimension >= 1920
					? "1080p"
					: largestDimension >= 1792
						? "hd"
						: largestDimension >= 720
							? "720p"
							: largestDimension > 640
								? "480p"
								: "360p");

	return {
		size,
		width,
		height,
		resolution,
	};
}

function getRequestedVideoDurationSeconds(job: VideoJobRecord): number | null {
	for (const candidate of getVideoMetadataCandidates(job)) {
		for (const key of [
			"llmgateway_requested_duration_seconds",
			"duration",
			"duration_seconds",
			"durationSeconds",
			"seconds",
		]) {
			const value = readNestedValue(candidate, key);
			if (typeof value === "number" && Number.isFinite(value) && value > 0) {
				return value;
			}

			if (typeof value === "string" && value.length > 0) {
				const parsed = Number(value);
				if (!Number.isNaN(parsed) && parsed > 0) {
					return parsed;
				}
			}
		}
	}

	return null;
}

/**
 * A `seconds: -1` job whose provider reported no duration falls back to the
 * model's maximum, which is what its reservation covered.
 */
function getAutoVideoDurationFallbackSeconds(
	job: VideoJobRecord,
): number | null {
	const requested =
		job.upstreamCreateResponse && typeof job.upstreamCreateResponse === "object"
			? (job.upstreamCreateResponse as Record<string, unknown>)
					.llmgateway_requested_duration_seconds
			: undefined;
	if (requested !== -1) {
		return null;
	}
	return (
		(models as readonly ModelDefinition[]).find((item) => item.id === job.model)
			?.maxVideoDurationSeconds ?? null
	);
}

function addRequestedVideoMetadata(
	job: VideoJobRecord,
	body: Record<string, unknown>,
): Record<string, unknown> {
	const requestedMetadata = getRequestedVideoMetadata(job);
	if (!requestedMetadata) {
		return body;
	}

	return {
		...body,
		size:
			typeof body.size === "string" && body.size.length > 0
				? body.size
				: requestedMetadata.size,
		width:
			typeof body.width === "number" && Number.isFinite(body.width)
				? body.width
				: requestedMetadata.width,
		height:
			typeof body.height === "number" && Number.isFinite(body.height)
				? body.height
				: requestedMetadata.height,
		resolution:
			typeof body.resolution === "string" && body.resolution.length > 0
				? body.resolution
				: requestedMetadata.resolution,
		duration:
			typeof body.duration === "number" && Number.isFinite(body.duration)
				? body.duration
				: (getRequestedVideoDurationSeconds(job) ??
					getAutoVideoDurationFallbackSeconds(job) ??
					8),
	};
}

async function fetchJsonResponse(
	url: string,
	init: RequestInit,
	tenantControlled: boolean,
): Promise<{
	body: Record<string, unknown>;
	response: Response;
	responseText: string;
}> {
	const response = await fetchWithSignals(
		url,
		init,
		UPSTREAM_FETCH_TIMEOUT_MS,
		tenantControlled,
	);
	const responseText = await response.text();

	let body: Record<string, unknown> = {};
	if (responseText.length > 0) {
		try {
			body = JSON.parse(responseText) as Record<string, unknown>;
		} catch {
			body = {
				message: responseText,
			};
		}
	}

	return { body, response, responseText };
}

function getGoogleVertexOperationMetadata(job: VideoJobRecord): {
	projectId: string;
	region: string;
	modelName: string;
} | null {
	for (const candidate of getVideoMetadataCandidates(job)) {
		const projectId = readNestedValue(candidate, "google_vertex_project_id");
		const region = readNestedValue(candidate, "google_vertex_region");
		const modelName = readNestedValue(candidate, "google_vertex_model_name");

		if (
			typeof projectId === "string" &&
			projectId.length > 0 &&
			typeof region === "string" &&
			region.length > 0 &&
			typeof modelName === "string" &&
			modelName.length > 0
		) {
			return {
				projectId,
				region,
				modelName,
			};
		}
	}

	return null;
}

function normalizeGoogleVertexOperation(
	job: VideoJobRecord,
	body: Record<string, unknown>,
): Record<string, unknown> {
	const response =
		body.response && typeof body.response === "object"
			? (body.response as Record<string, unknown>)
			: {};
	const videos = Array.isArray(response.videos) ? response.videos : [];
	const firstVideo =
		videos[0] && typeof videos[0] === "object"
			? (videos[0] as Record<string, unknown>)
			: null;
	const gcsUri =
		firstVideo && typeof firstVideo.gcsUri === "string"
			? firstVideo.gcsUri
			: null;
	const mimeType =
		firstVideo && typeof firstVideo.mimeType === "string"
			? firstVideo.mimeType
			: "video/mp4";
	const status =
		body.done === true
			? body.error && typeof body.error === "object"
				? "failed"
				: "completed"
			: "in_progress";
	const error =
		status === "failed"
			? {
					message:
						body.error &&
						typeof body.error === "object" &&
						"message" in body.error &&
						typeof body.error.message === "string"
							? body.error.message
							: "Google Vertex video generation failed",
					code:
						body.error &&
						typeof body.error === "object" &&
						"code" in body.error &&
						typeof body.error.code === "number"
							? String(body.error.code)
							: undefined,
					details: body.error ?? body,
				}
			: null;

	return addRequestedVideoMetadata(job, {
		...body,
		status,
		progress: status === "completed" || status === "failed" ? 100 : 50,
		url: gcsUri,
		output_url: gcsUri,
		storage_uri: gcsUri,
		mime_type: mimeType,
		error,
	});
}

async function fetchGoogleVertexStatus(
	job: VideoJobRecord,
	providerContext: ResolvedVideoProviderContext,
): Promise<Record<string, unknown>> {
	const operationMetadata = getGoogleVertexOperationMetadata(job);
	if (!operationMetadata) {
		throw new Error("Missing Google Vertex operation metadata");
	}

	const url = joinUrl(
		providerContext.baseUrl,
		`/v1/projects/${operationMetadata.projectId}/locations/${operationMetadata.region}/publishers/google/models/${operationMetadata.modelName}:fetchPredictOperation`,
	);
	// OAuth tokens are sent via the Bearer header (getVideoProviderHeaders);
	// only API keys go in the `?key=` query param.
	const authenticatedUrl =
		providerContext.vertexTokenType === "oauth"
			? url
			: appendQueryParam(url, "key", providerContext.token);
	const { body, response } = await fetchJsonResponse(
		authenticatedUrl,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...getVideoProviderHeaders(job, providerContext),
			},
			body: JSON.stringify({
				operationName: job.upstreamId,
			}),
		},
		providerContext.tenantControlled,
	);

	if (!response.ok) {
		throw new Error(
			body.error &&
				typeof body.error === "object" &&
				"message" in body.error &&
				typeof body.error.message === "string"
				? body.error.message
				: `Google Vertex status request failed with status ${response.status}`,
		);
	}

	return normalizeGoogleVertexOperation(job, body);
}

function extractVideoDurationSeconds(job: VideoJobRecord): number | null {
	if (getVideoMapping(job)?.videoDurationFollowsAudio) {
		const status = job.upstreamStatusResponse;
		const measured =
			status && typeof status === "object" && !Array.isArray(status)
				? (status as Record<string, unknown>).llmgateway_output_duration_seconds
				: undefined;
		if (
			typeof measured === "number" &&
			Number.isFinite(measured) &&
			measured > 0
		) {
			return measured;
		}
	}

	return getRequestedVideoDurationSeconds(job);
}

function is4kVideo(job: VideoJobRecord): boolean {
	for (const candidate of getVideoMetadataCandidates(job)) {
		for (const key of ["resolution", "size", "quality"]) {
			const value = readNestedValue(candidate, key);
			if (
				typeof value === "string" &&
				(value.toLowerCase().includes("4k") ||
					value.toLowerCase().includes("2160"))
			) {
				return true;
			}
		}

		for (const key of ["height", "width"]) {
			const value = readNestedValue(candidate, key);
			if (typeof value === "number" && value >= 3840) {
				return true;
			}
			if (typeof value === "string") {
				const parsed = Number(value);
				if (!Number.isNaN(parsed) && parsed >= 3840) {
					return true;
				}
			}
		}
	}

	return false;
}

function videoHasReferenceVideoInput(job: VideoJobRecord): boolean {
	const createResponse = job.upstreamCreateResponse as Record<
		string,
		unknown
	> | null;
	const count = createResponse?.llmgateway_reference_video_count;
	return typeof count === "number" && count > 0;
}

function videoIncludesAudio(job: VideoJobRecord): boolean | null {
	for (const candidate of getVideoMetadataCandidates(job)) {
		for (const key of [
			"google_vertex_generate_audio",
			"generate_audio",
			"generateAudio",
			"audio",
			"audio_enabled",
		]) {
			const value = readNestedValue(candidate, key);
			if (typeof value === "boolean") {
				return value;
			}
			if (typeof value === "string") {
				const normalized = value.toLowerCase();
				if (normalized === "true") {
					return true;
				}
				if (normalized === "false") {
					return false;
				}
			}
		}
	}

	return null;
}

function inferVideoIncludesAudioFromPricing(
	pricing: Record<string, string>,
): boolean | null {
	const pricingKeys = Object.keys(pricing);
	const hasAudioPricing = pricingKeys.some((key) => key.endsWith("_audio"));
	const hasVideoPricing = pricingKeys.some((key) => key.endsWith("_video"));
	const hasGenericPricing = pricingKeys.some(
		(key) => !key.endsWith("_audio") && !key.endsWith("_video"),
	);

	if (hasAudioPricing && hasVideoPricing && !hasGenericPricing) {
		return true;
	}

	return null;
}

function getVideoMapping(
	job: VideoJobRecord,
): ProviderModelMapping | undefined {
	const model = models.find((item) => item.id === job.model);
	return model?.providers.find(
		(provider) => provider.providerId === job.usedProvider,
	) as ProviderModelMapping | undefined;
}

function getVideoPricing(job: VideoJobRecord): Record<string, string> | null {
	return getVideoMapping(job)?.perSecondPrice ?? null;
}

function getVideoRequestPrice(job: VideoJobRecord): number | null {
	const mapping = getVideoMapping(job);
	if (mapping?.requestPrice === undefined) {
		return null;
	}
	const n = Number(mapping.requestPrice);
	return Number.isFinite(n) ? n : null;
}

function getVideoImageInputPrice(job: VideoJobRecord): number | null {
	const mapping = getVideoMapping(job);
	if (mapping?.imageInputPrice === undefined) {
		return null;
	}
	const n = Number(mapping.imageInputPrice);
	return Number.isFinite(n) ? n : null;
}

function getVideoInputImageCount(job: VideoJobRecord): number {
	for (const candidate of getVideoMetadataCandidates(job)) {
		const value = readNestedValue(candidate, "llmgateway_input_image_count");
		if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
			return value;
		}

		if (typeof value === "string" && value.length > 0) {
			const parsed = Number(value);
			if (Number.isInteger(parsed) && parsed >= 0) {
				return parsed;
			}
		}
	}

	return 0;
}

// Spend-cap estimate the gateway reserved at submission (stamped on the job
// as llmgateway_reserved_spend_usd); finalization reconciles it against the
// actual billed cost. Jobs created before the stamp existed read as 0, so
// they reconcile to the full billed cost — the pre-reservation behavior.
function getVideoReservedSpendUsd(job: VideoJobRecord): number {
	for (const candidate of getVideoMetadataCandidates(job)) {
		const value = readNestedValue(candidate, "llmgateway_reserved_spend_usd");
		if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
			return value;
		}
		if (typeof value === "string" && value.length > 0) {
			const parsed = Number(value);
			if (Number.isFinite(parsed) && parsed >= 0) {
				return parsed;
			}
		}
	}
	return 0;
}

function getVideoImageInputCost(job: VideoJobRecord): number {
	const pricePerImage = getVideoImageInputPrice(job);
	if (pricePerImage === null) {
		return 0;
	}

	return Number((getVideoInputImageCount(job) * pricePerImage).toFixed(6));
}

function getVideoOutputCost(job: VideoJobRecord): number {
	// Token-billed video output (e.g. an edit, whose length follows the source
	// rather than the requested duration) is billed exactly as reported.
	const videoOutputPrice = getVideoMapping(job)?.videoOutputPrice;
	if (isBytedanceVideoProvider(job.usedProvider)) {
		return getByteDanceVideoBilling(job).outputCost;
	}
	const usage = getUpstreamVideoUsage(job);
	const videoOutputTokens = usage ? getVideoOutputTokens(usage) : 0;
	if (typeof videoOutputPrice === "string" && videoOutputTokens > 0) {
		return new Decimal(videoOutputTokens)
			.mul(videoOutputPrice)
			.toDecimalPlaces(6)
			.toNumber();
	}

	const pricing = getVideoPricing(job);
	if (!pricing) {
		return getVideoRequestPrice(job) ?? 0;
	}
	return getVideoPerSecondOutputCost(job, pricing) ?? 0;
}

/**
 * Requested duration × the mapping's per-second list price for the job's
 * resolution and audio setting; null (with a warning) when either is unknown.
 */
function getVideoPerSecondOutputCost(
	job: VideoJobRecord,
	pricing: Record<string, string>,
	trustedIncludesAudio: boolean | null = null,
	inputVideoSeconds = 0,
): number | null {
	const durationSeconds = extractVideoDurationSeconds(job);
	if (durationSeconds === null) {
		logger.warn("Could not determine video duration for billing", {
			videoId: job.id,
			model: job.model,
			upstreamId: job.upstreamId,
		});
		return null;
	}

	const requestedResolution =
		getRequestedVideoMetadata(job)?.resolution ?? null;
	const resolutionKey = is4kVideo(job)
		? VIDEO_RESOLUTION_4K
		: requestedResolution === VIDEO_RESOLUTION_HD
			? VIDEO_RESOLUTION_HD
			: requestedResolution === VIDEO_RESOLUTION_1080P
				? VIDEO_RESOLUTION_1080P
				: requestedResolution === VIDEO_RESOLUTION_768P
					? VIDEO_RESOLUTION_768P
					: requestedResolution === VIDEO_RESOLUTION_720P
						? VIDEO_RESOLUTION_720P
						: requestedResolution === VIDEO_RESOLUTION_480P
							? VIDEO_RESOLUTION_480P
							: requestedResolution === VIDEO_RESOLUTION_360P
								? VIDEO_RESOLUTION_360P
								: VIDEO_DEFAULT_RESOLUTION;
	const resolutionCandidates = [
		requestedResolution,
		resolutionKey,
		VIDEO_DEFAULT_RESOLUTION,
	].filter(
		(candidate, index, array): candidate is string =>
			typeof candidate === "string" && array.indexOf(candidate) === index,
	);
	const includesAudio =
		trustedIncludesAudio ??
		videoIncludesAudio(job) ??
		inferVideoIncludesAudioFromPricing(pricing);
	const pricePerSecondStr = videoPerSecondPriceKeys(
		resolutionCandidates,
		includesAudio,
		videoHasReferenceVideoInput(job),
	)
		.map((key) => pricing[key])
		.find((value): value is string => value !== undefined);
	const pricePerSecond =
		pricePerSecondStr !== undefined ? Number(pricePerSecondStr) : undefined;
	if (pricePerSecond === undefined || !Number.isFinite(pricePerSecond)) {
		logger.warn("Could not determine per-second video price", {
			videoId: job.id,
			model: job.model,
			upstreamId: job.upstreamId,
			resolutionKey,
			includesAudio,
		});
		return null;
	}

	return new Decimal(durationSeconds)
		.plus(inputVideoSeconds)
		.mul(pricePerSecond)
		.toDecimalPlaces(6)
		.toNumber();
}

function calculateNextWebhookRetryAt(attempt: number): Date {
	const multiplier = Math.pow(2, Math.max(0, attempt - 1));
	const delay = Math.min(
		WEBHOOK_MAX_DELAY_MS,
		WEBHOOK_BASE_DELAY_MS * multiplier,
	);
	return new Date(Date.now() + delay);
}

function createWebhookSignature(
	eventId: string,
	timestamp: string,
	payload: string,
	secret: string,
): string {
	const signedContent = `${eventId}.${timestamp}.${payload}`;
	const signature = createHmac("sha256", secret)
		.update(signedContent)
		.digest("base64");
	return `v1,${signature}`;
}

async function finalizeVideoJob(job: VideoJobRecord): Promise<void> {
	if (hasQuarantinedVideoBilling(job)) {
		return;
	}
	let currentJob = job;
	if (
		!job.resultLoggedAt &&
		job.status === "completed" &&
		isBytedanceVideoProvider(job.usedProvider)
	) {
		try {
			getVideoOutputCost(job);
		} catch (error) {
			if (!(error instanceof VideoBillingPendingError)) {
				throw error;
			}
			await deferVideoJobBilling(job, getVideoStatusResponse(job), error);
			return;
		}
	}

	if (!currentJob.resultLoggedAt) {
		const now = new Date();
		const logId = shortid();
		let organizationIsCapped = false;
		const claimedJob = await db.transaction(async (tx) => {
			const jobToLog = await tx
				.update(tables.videoJob)
				.set({
					resultLoggedAt: now,
				})
				.where(
					and(
						matchVideoJobSnapshot(currentJob),
						videoBillingNotQuarantined(),
						inArray(tables.videoJob.status, TERMINAL_VIDEO_STATUS_VALUES),
						isNull(tables.videoJob.resultLoggedAt),
					),
				)
				.returning()
				.then((rows) => rows[0] ?? null);

			if (!jobToLog) {
				return null;
			}

			const organization = await tx
				.select()
				.from(tables.organization)
				.where(eq(tables.organization.id, jobToLog.organizationId))
				.limit(1)
				.then((rows) => rows[0]);
			organizationIsCapped = !!organization && isCappedOrg(organization);
			const videoOutputCost =
				jobToLog.status === "completed" ? getVideoOutputCost(jobToLog) : 0;
			const imageInputCost =
				jobToLog.status === "completed" ? getVideoImageInputCost(jobToLog) : 0;
			const tokenCosts =
				jobToLog.status === "completed" ? getVideoTokenCosts(jobToLog) : null;
			const totalCost = getVideoBilledCost(jobToLog);
			const estimatedCost =
				jobToLog.status === "completed" &&
				isBytedanceVideoProvider(jobToLog.usedProvider) &&
				getByteDanceVideoBilling(jobToLog).estimated;
			const costFields = {
				cost: totalCost,
				videoOutputCost,
				imageInputCost,
			};
			const responsePayload = await serializeVideoJob(
				{ ...jobToLog, ...costFields },
				logId,
			);
			const responseSize = JSON.stringify(responsePayload).length;

			const rawVideoError =
				jobToLog.upstreamStatusResponse &&
				typeof jobToLog.upstreamStatusResponse === "object" &&
				!Array.isArray(jobToLog.upstreamStatusResponse)
					? extractError(
							jobToLog.upstreamStatusResponse as Record<string, unknown>,
						)
					: jobToLog.error;
			const redactStealthProviderError = isStealthProvider(
				jobToLog.usedProvider as ProviderId,
			);
			const rawErrorDetails = rawVideoError
				? {
						statusCode: VIDEO_JOB_PUBLIC_ERROR_STATUS_CODE,
						statusText: jobToLog.status,
						responseText: rawVideoError.message,
					}
				: null;
			const publicErrorDetails =
				redactStealthProviderError && rawErrorDetails
					? {
							statusCode: VIDEO_JOB_PUBLIC_ERROR_STATUS_CODE,
							statusText: VIDEO_JOB_PUBLIC_ERROR_STATUS_TEXT,
							responseText: VIDEO_JOB_PUBLIC_ERROR_TEXT,
						}
					: rawErrorDetails;

			const isContentFilterFailure =
				jobToLog.status === "failed" &&
				isContentFilterErrorText(
					[rawVideoError?.code, rawVideoError?.message]
						.filter(Boolean)
						.join(" "),
				);
			const failureFinishReason = isContentFilterFailure
				? "content_filter"
				: "upstream_error";
			const failureUnifiedFinishReason = isContentFilterFailure
				? UnifiedFinishReason.CONTENT_FILTER
				: UnifiedFinishReason.UPSTREAM_ERROR;
			const contentFilterEvaluation =
				getStoredContentFilterEvaluation(jobToLog);
			const safetyIdentifier = getStoredSafetyIdentifier(jobToLog);

			const logValues: LogInsertData = {
				id: logId,
				requestId: jobToLog.requestId,
				apiOrigin: "videos",
				organizationId: jobToLog.organizationId,
				projectId: jobToLog.projectId,
				apiKeyId: jobToLog.apiKeyId,
				// Spend attribution: the BYOK key or managed credential that created
				// the job. BYOK polls may re-select a different key mid-job;
				// attributing to the creator is acceptable for approximate limits.
				providerKeyId: jobToLog.providerKeyId ?? jobToLog.managedProviderKeyId,
				endUserSessionId: jobToLog.endUserSessionId,
				endCustomerWalletId: jobToLog.endCustomerWalletId,
				duration: Math.max(0, Date.now() - jobToLog.createdAt.getTime()),
				requestedModel: getFormattedRequestedVideoModel(jobToLog),
				requestedProvider: jobToLog.requestedProvider,
				usedModel: getFormattedUsedVideoModel(jobToLog),
				usedModelMapping: jobToLog.usedModel,
				usedProvider: jobToLog.usedProvider,
				providerMarginPercent: jobToLog.providerMarginPercent,
				providerDiscountPercent: jobToLog.providerDiscountPercent,
				responseSize,
				content:
					jobToLog.status === "completed" && responsePayload.content?.[0]?.url
						? buildGatewayVideoLogContentUrl(logId)
						: null,
				finishReason:
					jobToLog.status === "completed" ? "completed" : failureFinishReason,
				unifiedFinishReason:
					jobToLog.status === "completed"
						? UnifiedFinishReason.COMPLETED
						: failureUnifiedFinishReason,
				hasError: jobToLog.status !== "completed",
				errorDetails:
					publicErrorDetails &&
					jobToLog.status !== "completed" &&
					jobToLog.usedMode !== "api-keys"
						? {
								...publicErrorDetails,
								customerText: videoLogCustomerText(
									publicErrorDetails.responseText,
									jobToLog.error,
								),
							}
						: publicErrorDetails,
				internalErrorDetails: redactStealthProviderError
					? rawErrorDetails
					: undefined,
				internalContentFilter: contentFilterEvaluation?.violation
					? true
					: undefined,
				gatewayContentFilterEvaluation: contentFilterEvaluation,
				cost: totalCost,
				requestCost: 0,
				imageInputCost,
				videoOutputCost,
				...(tokenCosts
					? {
							promptTokens: String(tokenCosts.promptTokens),
							completionTokens: String(tokenCosts.completionTokens),
							reasoningTokens: String(tokenCosts.reasoningTokens),
							inputCost: tokenCosts.inputCost,
							outputCost: tokenCosts.outputCost,
						}
					: {}),
				estimatedCost,
				messages: [
					{
						role: "user",
						content: jobToLog.prompt,
					},
				],
				mode: jobToLog.mode,
				usedMode: jobToLog.usedMode,
				params:
					safetyIdentifier !== undefined
						? { safety_identifier: safetyIdentifier }
						: null,
				routingMetadata: jobToLog.routingMetadata ?? null,
				rawRequest: getStoredVideoDebugPayload(
					jobToLog,
					"llmgateway_raw_request",
				),
				rawResponse: responsePayload,
				upstreamRequest: getStoredVideoDebugPayload(
					jobToLog,
					"llmgateway_upstream_request",
				),
				upstreamResponse: redactStealthProviderError
					? null
					: withoutInlineVideoBytes(jobToLog.upstreamStatusResponse),
				processedAt: null,
				dataStorageCost: "0",
			};

			// Strip request/response payload fields for orgs that don't retain data,
			// keeping the video log consistent with every other endpoint's policy.
			await tx
				.insert(tables.log)
				.values(
					fitLogColumns(
						organization?.retentionLevel === "retain"
							? logValues
							: stripRetentionSensitiveLogFields(logValues),
					),
				);

			// The wallet is debited when the log is billed; until then the gateway
			// counts this amount against its balance.
			const holdsWallet =
				jobToLog.usedMode === "credits" &&
				!!jobToLog.endCustomerWalletId &&
				totalCost > 0;
			await tx
				.update(tables.videoJob)
				.set({
					logId,
					...costFields,
					...(holdsWallet
						? {
								upstreamCreateResponse: sql`coalesce(${tables.videoJob.upstreamCreateResponse}, '{}'::jsonb) || ${JSON.stringify({ [VIDEO_WALLET_DEBIT_PENDING_KEY]: totalCost })}::jsonb`,
							}
						: {}),
				})
				.where(eq(tables.videoJob.id, jobToLog.id));

			return { ...jobToLog, logId, ...costFields };
		});

		if (!claimedJob) {
			return;
		}
		if (claimedJob.contentUrl) {
			await cacheVideoProxySourceUrl(logId, claimedJob.contentUrl);
		}
		if (claimedJob) {
			currentJob = claimedJob;
			// What a wallet still owes stays held until its log is billed.
			if (
				claimedJob.endCustomerWalletId &&
				organizationIsCapped &&
				isSpendCapEnabled()
			) {
				await finishWalletVideo(
					{
						walletId: claimedJob.endCustomerWalletId,
						organizationId: claimedJob.organizationId,
					},
					claimedJob.id,
					getVideoBilledCost(claimedJob),
				);
			}
			// Video jobs finalize here, never through the gateway's insertLog
			// chokepoint. The gateway already advanced the spend-cap counters by
			// its submission-time estimate, so settle the difference to the
			// actual credits-billed cost: completed jobs add (or refund) the
			// delta, failed jobs refund the whole estimate. BYOK jobs cost the org
			// nothing, and what a wallet cannot cover is not counted in the
			// spend caps; mirror organizationBilledCost.
			if (
				claimedJob.usedMode === "credits" &&
				!claimedJob.endCustomerWalletId
			) {
				const billedVideoCost = getVideoBilledCost(claimedJob);
				const metadata = claimedJob.upstreamCreateResponse as Record<
					string,
					unknown
				> | null;
				if (
					metadata?.llmgateway_video_spend_tracking === true &&
					typeof metadata.llmgateway_reserved_spend_usd === "number"
				) {
					await recordVideoJobSpend(
						claimedJob,
						metadata.llmgateway_reserved_spend_usd,
						billedVideoCost,
					);
				} else {
					const reservedSpendUsd = getVideoReservedSpendUsd(claimedJob);
					await adjustOrgSpend(
						claimedJob.organizationId,
						Number((billedVideoCost - reservedSpendUsd).toFixed(6)),
					);
				}
			}
		}
	}

	if (
		currentJob.resultLoggedAt &&
		TERMINAL_VIDEO_STATUSES.has(currentJob.status) &&
		currentJob.callbackUrl &&
		currentJob.callbackSecret &&
		currentJob.callbackStatus === "pending" &&
		!currentJob.callbackEventId
	) {
		const eventId = `evt_${currentJob.id}`;
		const eventType =
			currentJob.status === "completed" ? "video.completed" : "video.failed";

		await db.transaction(async (tx) => {
			const callbackClaim = await tx
				.update(tables.videoJob)
				.set({
					callbackEventId: eventId,
					callbackEventType: eventType,
				})
				.where(
					and(
						eq(tables.videoJob.id, currentJob.id),
						eq(tables.videoJob.status, currentJob.status),
						inArray(tables.videoJob.status, TERMINAL_VIDEO_STATUS_VALUES),
						isNotNull(tables.videoJob.resultLoggedAt),
						videoBillingNotQuarantined(),
						eq(tables.videoJob.callbackStatus, "pending"),
						isNull(tables.videoJob.callbackEventId),
					),
				)
				.returning({ id: tables.videoJob.id })
				.then((rows) => rows[0] ?? null);

			if (!callbackClaim) {
				return;
			}

			await tx.insert(tables.webhookDeliveryLog).values({
				videoJobId: currentJob.id,
				eventId,
				eventType,
				targetUrl: currentJob.callbackUrl!,
				attempt: 1,
				status: "pending",
				nextRetryAt: new Date(),
			});
		});
	}
}

function isBytedanceVideoProvider(providerId: string): boolean {
	return providerId === "bytedance";
}

function isMinimaxVideoProvider(providerId: string): boolean {
	return providerId === "minimax";
}

function isAlibabaVideoProvider(providerId: string): boolean {
	return providerId === "alibaba";
}

function isAtlasCloudVideoProvider(providerId: string): boolean {
	return providerId === "atlascloud";
}

async function readRemoteMp4DurationSeconds(
	url: string,
	tenantControlled: boolean,
): Promise<number> {
	return await readMp4DurationSeconds(async (start, length) => {
		const response = await fetchWithSignals(
			url,
			{ headers: { Range: `bytes=${start}-${start + length - 1}` } },
			UPSTREAM_FETCH_TIMEOUT_MS,
			tenantControlled,
		);
		if (response.status !== 206) {
			await response.body?.cancel();
			throw new Error(
				`Video duration probe expected a 206 range response, got ${response.status}`,
			);
		}
		return Buffer.from(await response.arrayBuffer());
	});
}

async function fetchAtlasCloudStatus(
	job: VideoJobRecord,
	providerContext: ResolvedVideoProviderContext,
): Promise<Record<string, unknown>> {
	const url = joinUrl(
		providerContext.baseUrl,
		`/api/v1/model/prediction/${job.upstreamId}`,
	);
	const { body, response } = await fetchJsonResponse(
		url,
		{
			method: "GET",
			headers: getVideoProviderHeaders(job, providerContext),
		},
		providerContext.tenantControlled,
	);

	if (!response.ok) {
		throw new Error(
			typeof body.error === "object" &&
				body.error &&
				"message" in body.error &&
				typeof body.error.message === "string"
				? body.error.message
				: `AtlasCloud status request failed with status ${response.status}`,
		);
	}

	const data =
		body.data && typeof body.data === "object"
			? (body.data as Record<string, unknown>)
			: body;
	const status = normalizeVideoStatus(data.status);
	const outputs = Array.isArray(data.outputs) ? data.outputs : [];
	const outputUrl =
		outputs
			.map((output) =>
				typeof output === "string"
					? output
					: output &&
						  typeof output === "object" &&
						  "url" in output &&
						  typeof output.url === "string"
						? output.url
						: null,
			)
			.find((url) => url !== null) ?? null;

	// The output follows the input audio, so bill its measured length.
	let outputDurationSeconds: number | null = null;
	if (
		status === "completed" &&
		outputUrl &&
		getVideoMapping(job)?.videoDurationFollowsAudio
	) {
		try {
			outputDurationSeconds = await readRemoteMp4DurationSeconds(
				outputUrl,
				providerContext.tenantControlled,
			);
		} catch (error) {
			// Failing the poll would eventually fail a finished, paid-for video;
			// bill the requested seconds instead.
			logger.error("Could not measure video output duration for billing", {
				videoJobId: job.id,
				upstreamId: job.upstreamId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	return addRequestedVideoMetadata(job, {
		...body,
		...(outputDurationSeconds !== null
			? {
					duration: outputDurationSeconds,
					llmgateway_output_duration_seconds: outputDurationSeconds,
				}
			: {}),
		status,
		progress:
			status === "completed"
				? 100
				: status === "failed"
					? 100
					: status === "in_progress"
						? 50
						: 0,
		url: outputUrl,
		output_url: outputUrl,
		outputs,
		mime_type: outputUrl ? "video/mp4" : undefined,
		error:
			status === "failed"
				? {
						message:
							typeof data.error === "string"
								? data.error
								: data.error &&
									  typeof data.error === "object" &&
									  "message" in data.error &&
									  typeof data.error.message === "string"
									? data.error.message
									: "AtlasCloud video generation failed",
						details: body,
					}
				: null,
		atlascloud_raw_response: body,
	});
}

async function fetchAlibabaStatus(
	job: VideoJobRecord,
	providerContext: ResolvedVideoProviderContext,
): Promise<Record<string, unknown>> {
	const url = joinUrl(
		providerContext.baseUrl,
		`/api/v1/tasks/${job.upstreamId}`,
	);
	const { body, response } = await fetchJsonResponse(
		url,
		{
			method: "GET",
			headers: getVideoProviderHeaders(job, providerContext),
		},
		providerContext.tenantControlled,
	);

	if (!response.ok) {
		throw new Error(
			typeof body.message === "string"
				? body.message
				: `Alibaba status request failed with status ${response.status}`,
		);
	}

	const output =
		body.output && typeof body.output === "object"
			? (body.output as Record<string, unknown>)
			: {};
	const rawStatus =
		typeof output.task_status === "string" ? output.task_status : "PENDING";
	const status = normalizeVideoStatus(rawStatus);
	const videoUrl =
		typeof output.video_url === "string" ? output.video_url : null;

	return addRequestedVideoMetadata(job, {
		...body,
		status,
		progress:
			status === "completed"
				? 100
				: status === "failed"
					? 100
					: status === "in_progress"
						? 50
						: 0,
		url: videoUrl,
		video_url: videoUrl,
		output_url: videoUrl,
		mime_type: videoUrl ? "video/mp4" : undefined,
		error:
			status === "failed"
				? {
						message:
							typeof output.message === "string"
								? output.message
								: typeof body.message === "string"
									? body.message
									: "Alibaba video generation failed",
						code:
							typeof output.code === "string"
								? output.code
								: typeof body.code === "string"
									? body.code
									: undefined,
						details: body,
					}
				: null,
		alibaba_raw_response: body,
	});
}

async function fetchMinimaxV2Status(
	job: VideoJobRecord,
	providerContext: ResolvedVideoProviderContext,
): Promise<Record<string, unknown>> {
	const url = joinUrl(
		providerContext.baseUrl,
		`/v2/query/video_generation/${job.upstreamId}`,
	);
	const { body, response } = await fetchJsonResponse(
		url,
		{
			method: "GET",
			headers: getVideoProviderHeaders(job, providerContext),
		},
		providerContext.tenantControlled,
	);

	if (!response.ok) {
		throw new Error(
			typeof body.error === "object" &&
				body.error &&
				"message" in body.error &&
				typeof body.error.message === "string"
				? body.error.message
				: `MiniMax status request failed with status ${response.status}`,
		);
	}

	const task =
		body.task && typeof body.task === "object"
			? (body.task as Record<string, unknown>)
			: {};
	const normalizedStatus = normalizeVideoStatus(task.status);
	const content =
		task.content && typeof task.content === "object"
			? (task.content as Record<string, unknown>)
			: null;
	const videoUrl =
		normalizedStatus === "completed" && typeof content?.url === "string"
			? content.url
			: null;

	return addRequestedVideoMetadata(job, {
		...body,
		status: normalizedStatus,
		progress:
			normalizedStatus === "in_progress"
				? 50
				: normalizedStatus === "queued"
					? 0
					: 100,
		url: videoUrl,
		mime_type: videoUrl ? "video/mp4" : undefined,
		error:
			normalizedStatus === "failed"
				? (extractError(task) ?? {
						message: "MiniMax video generation failed",
					})
				: null,
	});
}

async function fetchMinimaxStatus(
	job: VideoJobRecord,
	providerContext: ResolvedVideoProviderContext,
): Promise<Record<string, unknown>> {
	const externalId = getVideoMapping(job)?.externalId;
	if (externalId && isMinimaxV2VideoModel(externalId)) {
		return await fetchMinimaxV2Status(job, providerContext);
	}

	const url = joinUrl(
		providerContext.baseUrl,
		`/v1/query/video_generation?task_id=${job.upstreamId}`,
	);
	const { body, response } = await fetchJsonResponse(
		url,
		{
			method: "GET",
			headers: getVideoProviderHeaders(job, providerContext),
		},
		providerContext.tenantControlled,
	);

	if (!response.ok) {
		throw new Error(
			typeof body.error === "object" &&
				body.error &&
				"message" in body.error &&
				typeof body.error.message === "string"
				? body.error.message
				: `MiniMax status request failed with status ${response.status}`,
		);
	}

	const rawStatus =
		typeof body.status === "string" ? body.status : "Processing";
	const normalizedStatus =
		rawStatus === "Success"
			? "completed"
			: rawStatus === "Fail" || rawStatus === "Failed"
				? "failed"
				: "in_progress";
	const fileId =
		typeof body.file_id === "string"
			? body.file_id
			: typeof body.file_id === "number"
				? String(body.file_id)
				: null;

	return addRequestedVideoMetadata(job, {
		...body,
		status: normalizedStatus,
		progress:
			normalizedStatus === "completed"
				? 100
				: normalizedStatus === "failed"
					? 100
					: rawStatus === "Processing"
						? 50
						: 0,
		file_id: fileId,
		error:
			normalizedStatus === "failed"
				? {
						message:
							typeof body.base_resp === "object" &&
							body.base_resp &&
							"status_msg" in (body.base_resp as Record<string, unknown>)
								? String((body.base_resp as Record<string, unknown>).status_msg)
								: "MiniMax video generation failed",
					}
				: null,
	});
}

async function fetchBytedanceStatus(
	job: VideoJobRecord,
	providerContext: ResolvedVideoProviderContext,
): Promise<Record<string, unknown>> {
	const url = joinUrl(
		providerContext.baseUrl,
		`/contents/generations/tasks/${job.upstreamId}`,
	);
	const { body, response } = await fetchJsonResponse(
		url,
		{
			method: "GET",
			headers: getVideoProviderHeaders(job, providerContext),
		},
		providerContext.tenantControlled,
	);

	if (!response.ok) {
		throw new Error(
			typeof body.error === "object" &&
				body.error &&
				"message" in body.error &&
				typeof body.error.message === "string"
				? body.error.message
				: `ByteDance status request failed with status ${response.status}`,
		);
	}

	const data =
		body.data && typeof body.data === "object"
			? (body.data as Record<string, unknown>)
			: body;

	const rawStatus = typeof data.status === "string" ? data.status : "queued";
	const content =
		data.content && typeof data.content === "object"
			? (data.content as Record<string, unknown>)
			: null;
	const videoUrl =
		content && typeof content.video_url === "string" ? content.video_url : null;

	return addRequestedVideoMetadata(job, {
		...body,
		status: rawStatus,
		resolution: data.resolution,
		// A wrapped `data.duration` must win over the requested-duration
		// default, which a `seconds: -1` job cannot supply.
		duration: data.duration,
		progress:
			rawStatus === "succeeded" || rawStatus === "completed"
				? 100
				: rawStatus === "failed"
					? 100
					: rawStatus === "running"
						? 50
						: 0,
		url: videoUrl,
		video_url: videoUrl,
		output_url: videoUrl,
		mime_type: videoUrl ? "video/mp4" : undefined,
		error:
			rawStatus === "failed"
				? (extractError(data) ?? {
						message: "ByteDance video generation failed",
					})
				: null,
		bytedance_raw_response: body,
	});
}

async function fetchFalStatus(
	job: VideoJobRecord,
	providerContext: ResolvedVideoProviderContext,
): Promise<Record<string, unknown>> {
	const externalId = getVideoMapping(job)?.externalId;
	if (!externalId) {
		throw new Error("Missing fal video model mapping");
	}
	// fal queue URLs use owner/app, never the submission's endpoint subpath.
	// Derive from our catalogue and pinned credential, not provider-issued URLs:
	// even BYOK responses cannot redirect the Authorization header elsewhere.
	const appPath = externalId
		.split("/")
		.slice(0, 2)
		.map(encodeURIComponent)
		.join("/");
	const resultUrl = joinUrl(
		providerContext.baseUrl,
		`/${appPath}/requests/${encodeURIComponent(job.upstreamId)}`,
	);
	const init = {
		method: "GET",
		headers: getVideoProviderHeaders(job, providerContext),
	};
	const { body: queue, response } = await fetchJsonResponse(
		`${resultUrl}/status`,
		init,
		providerContext.tenantControlled,
	);
	if (!response.ok) {
		throw new Error(
			`fal queue status request failed with status ${response.status}`,
		);
	}
	const status = normalizeVideoStatus(queue.status);
	if (status !== "completed") {
		return addRequestedVideoMetadata(job, { ...queue, status });
	}

	const { body: result, response: resultResponse } = await fetchJsonResponse(
		resultUrl,
		init,
		providerContext.tenantControlled,
	);
	if (!resultResponse.ok) {
		// COMPLETED only means a result exists. Validation and generation errors
		// surface here. Transient/auth failures back off without resubmission.
		if (resultResponse.status !== 400 && resultResponse.status !== 422) {
			throw new Error(
				`fal queue result request failed with status ${resultResponse.status}`,
			);
		}
		const firstDetail = Array.isArray(result.detail)
			? (result.detail[0] as { msg?: unknown } | undefined)
			: undefined;
		const message =
			typeof result.detail === "string"
				? result.detail
				: typeof firstDetail?.msg === "string"
					? firstDetail.msg
					: typeof result.error === "string"
						? result.error
						: "fal video generation failed";
		return addRequestedVideoMetadata(job, {
			status: /cancelled|canceled/i.test(message) ? "canceled" : "failed",
			progress: 100,
			error: { message, details: result },
			fal_queue_response: queue,
		});
	}
	if (result.error || !extractContentUrl(result)) {
		return addRequestedVideoMetadata(job, {
			status: "failed",
			progress: 100,
			error: {
				message:
					typeof result.error === "string"
						? result.error
						: "fal result did not include a video",
				details: result,
			},
			fal_queue_response: queue,
		});
	}
	const video =
		result.video && typeof result.video === "object"
			? (result.video as Record<string, unknown>)
			: null;
	return addRequestedVideoMetadata(job, {
		...result,
		status: "completed",
		progress: 100,
		mime_type:
			typeof video?.content_type === "string"
				? video.content_type
				: "video/mp4",
		fal_queue_response: queue,
	});
}

async function fetchUpstreamStatus(
	job: VideoJobRecord,
): Promise<Record<string, unknown>> {
	const providerContext = await resolveVideoProviderContext(job);

	if (job.usedProvider === "fal-ai") {
		return await fetchFalStatus(job, providerContext);
	}

	if (isGoogleVertexVideoProvider(job.usedProvider)) {
		return await fetchGoogleVertexStatus(job, providerContext);
	}

	if (isGoogleAiStudioVideoProvider(job.usedProvider)) {
		return await fetchGoogleAiStudioStatus(job, providerContext);
	}

	if (isBytedanceVideoProvider(job.usedProvider)) {
		return await fetchBytedanceStatus(job, providerContext);
	}

	if (isMinimaxVideoProvider(job.usedProvider)) {
		return await fetchMinimaxStatus(job, providerContext);
	}

	if (isAlibabaVideoProvider(job.usedProvider)) {
		return await fetchAlibabaStatus(job, providerContext);
	}

	if (isAtlasCloudVideoProvider(job.usedProvider)) {
		return await fetchAtlasCloudStatus(job, providerContext);
	}

	return await fetchGenericVideoStatus(job, providerContext);
}

async function fetchGenericVideoStatus(
	job: VideoJobRecord,
	providerContext: ResolvedVideoProviderContext,
): Promise<Record<string, unknown>> {
	const url = joinUrl(providerContext.baseUrl, `/v1/videos/${job.upstreamId}`);
	const { body, response, responseText } = await fetchJsonResponse(
		url,
		{
			method: "GET",
			headers: getVideoProviderHeaders(job, providerContext),
		},
		providerContext.tenantControlled,
	);

	if (!response.ok) {
		const upstreamContents = responseText
			.trim()
			.slice(0, VIDEO_JOB_UPSTREAM_ERROR_TEXT_LIMIT);
		if (isContentFilterErrorText(upstreamContents)) {
			return addRequestedVideoMetadata(job, {
				...body,
				status: "failed",
				progress: 100,
				error: {
					code: typeof body.code === "string" ? body.code : undefined,
					message:
						typeof body.error === "string"
							? body.error
							: "Video generation rejected by content moderation",
					details: body,
				},
			});
		}
		throw new Error(
			`Upstream status request failed with status ${response.status}${
				upstreamContents ? `: ${upstreamContents}` : ""
			}`,
		);
	}

	return body;
}

async function fetchUpstreamContentMetadata(
	job: VideoJobRecord,
): Promise<Record<string, unknown> | null> {
	if (
		job.usedProvider === "xai" ||
		isBytedanceVideoProvider(job.usedProvider) ||
		job.usedProvider === "fal-ai" ||
		isGoogleVertexVideoProvider(job.usedProvider) ||
		isGoogleAiStudioVideoProvider(job.usedProvider) ||
		isMinimaxVideoProvider(job.usedProvider) ||
		isAlibabaVideoProvider(job.usedProvider) ||
		isAtlasCloudVideoProvider(job.usedProvider)
	) {
		return null;
	}

	const providerContext = await resolveVideoProviderContext(job);
	const url = joinUrl(
		providerContext.baseUrl,
		`/v1/videos/${job.upstreamId}/content`,
	);
	const response = await fetchWithSignals(
		url,
		{
			method: "GET",
			headers: {
				Authorization: `Bearer ${providerContext.token}`,
				Accept: "application/json",
			},
			redirect: "manual",
		},
		UPSTREAM_FETCH_TIMEOUT_MS,
		providerContext.tenantControlled,
	);
	const contentType = response.headers.get("Content-Type") ?? "";
	if (!contentType.toLowerCase().includes("application/json")) {
		await response.body?.cancel();
		return null;
	}
	const text = await response.text();

	if (!response.ok || text.length === 0) {
		return null;
	}

	try {
		const body = JSON.parse(text) as unknown;
		return body && typeof body === "object"
			? (body as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function logVideoJobBookkeepingError(
	message: string,
	error: unknown,
	job: VideoJobRecord,
): void {
	logger.error(
		message,
		error instanceof Error ? error : new Error(String(error)),
		{
			videoJobId: job.id,
			upstreamId: job.upstreamId,
		},
	);
}

/**
 * Loads one whole job if it still matches. Jobs are listed by id only, because
 * each can hold a large prompt, request and provider response.
 */
async function loadVideoJob(
	id: string,
	condition: ReturnType<typeof and>,
): Promise<VideoJobRecord | undefined> {
	try {
		const [job] = await db
			.select()
			.from(tables.videoJob)
			.where(and(eq(tables.videoJob.id, id), condition))
			.limit(1);
		return job;
	} catch (error) {
		logger.error(
			"Error loading video job",
			error instanceof Error ? error : new Error(String(error)),
			{ videoJobId: id },
		);
		return undefined;
	}
}

function activeVideoJob() {
	return inArray(tables.videoJob.status, [...ACTIVE_VIDEO_STATUSES]);
}

async function claimDueVideoJobsForPolling(
	now: Date,
	claimedUntil: Date,
): Promise<string[]> {
	return await db.transaction(async (tx) => {
		const jobsToPoll = await tx
			.select({ id: tables.videoJob.id })
			.from(tables.videoJob)
			.where(and(activeVideoJob(), lte(tables.videoJob.nextPollAt, now)))
			.limit(25)
			.for("update", { skipLocked: true });

		if (jobsToPoll.length === 0) {
			return [];
		}

		const ids = jobsToPoll.map((job) => job.id);
		await tx
			.update(tables.videoJob)
			.set({ nextPollAt: claimedUntil })
			.where(inArray(tables.videoJob.id, ids));

		return ids;
	});
}

export async function processPendingVideoJobs(): Promise<void> {
	const now = new Date();
	const claimedUntil = new Date(now.getTime() + VIDEO_JOB_POLL_CLAIM_TTL_MS);
	const jobsToPoll = await claimDueVideoJobsForPolling(now, claimedUntil);

	for (const id of jobsToPoll) {
		if (isStopRequested()) {
			break;
		}
		const job = await loadVideoJob(
			id,
			and(activeVideoJob(), eq(tables.videoJob.nextPollAt, claimedUntil)),
		);
		if (!job) {
			continue;
		}
		// Upstream status failures are expected; they back off and fail the job.
		let isUpstreamPollFailure = true;
		let billingStatus = getVideoStatusResponse(job);
		try {
			const upstreamStatus = toStorableRow(await fetchUpstreamStatus(job));
			isUpstreamPollFailure = false;
			let enrichedUpstreamStatus = upstreamStatus;
			let status = normalizeVideoStatus(enrichedUpstreamStatus.status);
			let progress = extractProgress(enrichedUpstreamStatus);
			let contentMetadata: Record<string, unknown> | null = null;
			if (status === "completed") {
				try {
					contentMetadata = await fetchUpstreamContentMetadata(job);
				} catch (error) {
					logger.warn("Could not fetch upstream video content metadata", {
						videoJobId: job.id,
						upstreamId: job.upstreamId,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			enrichedUpstreamStatus = contentMetadata
				? { ...enrichedUpstreamStatus, ...toStorableRow(contentMetadata) }
				: enrichedUpstreamStatus;
			status = normalizeVideoStatus(enrichedUpstreamStatus.status);
			progress = extractProgress(enrichedUpstreamStatus);
			if (hasPendingVideoBilling(job) && status !== "completed") {
				throw new VideoBillingPendingError(
					"Awaiting usage for an already completed ByteDance video",
				);
			}
			if (
				status === "completed" &&
				isBytedanceVideoProvider(job.usedProvider)
			) {
				billingStatus = enrichedUpstreamStatus;
				getVideoOutputCost({ ...job, upstreamStatusResponse: billingStatus });
			}
			const isTimedOut =
				!TERMINAL_VIDEO_STATUSES.has(status) && hasVideoJobTimedOut(job, now);
			if (isTimedOut) {
				enrichedUpstreamStatus = buildVideoJobTimeoutResponse(
					job,
					now,
					enrichedUpstreamStatus,
				);
				status = "failed";
				progress = 100;
			}
			const isTerminal = TERMINAL_VIDEO_STATUSES.has(status);
			const completedAt =
				parseTimestamp(enrichedUpstreamStatus.completed_at) ??
				(isTerminal ? new Date() : job.completedAt);
			const storageUri =
				extractStorageUri(enrichedUpstreamStatus) ?? job.storageUri;
			const parsedStorageUri = parseGcsUri(storageUri);

			const updatedJob = await db
				.update(tables.videoJob)
				.set({
					status,
					progress,
					error: clientFacingVideoJobError(
						job,
						status,
						enrichedUpstreamStatus,
						isTimedOut ? "timeout" : "provider",
					),
					contentUrl:
						extractContentUrl(enrichedUpstreamStatus) ?? job.contentUrl,
					storageProvider:
						parsedStorageUri || job.storageProvider === "gcs"
							? "gcs"
							: job.storageProvider,
					storageBucket: parsedStorageUri?.bucket ?? job.storageBucket,
					storageObjectPath:
						parsedStorageUri?.objectPath ?? job.storageObjectPath,
					storageUri,
					storageExpiresAt:
						parsedStorageUri && !job.storageExpiresAt
							? getVideoStorageExpiryDate()
							: job.storageExpiresAt,
					contentType:
						typeof enrichedUpstreamStatus.mime_type === "string"
							? enrichedUpstreamStatus.mime_type
							: job.contentType,
					completedAt,
					expiresAt:
						parseTimestamp(enrichedUpstreamStatus.expires_at) ?? job.expiresAt,
					lastPolledAt: now,
					nextPollAt: isTerminal ? now : new Date(Date.now() + 5_000),
					pollAttemptCount: job.pollAttemptCount + 1,
					upstreamStatusResponse: {
						...enrichedUpstreamStatus,
						llmgateway_billing_pending: false,
						llmgateway_billing_quarantined: false,
						llmgateway_poll_error_count: 0,
						llmgateway_last_poll_error: null,
					},
				})
				.where(
					and(
						matchVideoJobSnapshot(job),
						isNull(tables.videoJob.resultLoggedAt),
						videoBillingNotQuarantined(),
					),
				)
				.returning()
				.then((rows) => rows[0]);

			if (!updatedJob) {
				continue;
			}
			if (TERMINAL_VIDEO_STATUSES.has(updatedJob.status)) {
				try {
					await finalizeVideoJob(updatedJob);
				} catch (error) {
					logger.error(
						"Error finalizing video job",
						error instanceof Error ? error : new Error(String(error)),
						{
							videoJobId: updatedJob.id,
							upstreamId: updatedJob.upstreamId,
						},
					);
				}
			}
		} catch (error) {
			if (isShutdownAbort(error)) {
				logger.info("Skipping video job poll bookkeeping due to shutdown", {
					videoJobId: job.id,
					upstreamId: job.upstreamId,
				});
				break;
			}

			if (
				error instanceof VideoBillingPendingError ||
				hasPendingVideoBilling(job)
			) {
				try {
					await deferVideoJobBilling(
						job,
						billingStatus,
						error instanceof Error ? error : new Error(String(error)),
					);
				} catch (deferError) {
					logVideoJobBookkeepingError(
						"Error deferring video job billing",
						deferError,
						job,
					);
				}
				continue;
			}
			const message = error instanceof Error ? error.message : String(error);
			const nextErrorCount = getVideoJobPollErrorCount(job) + 1;
			if (isUpstreamPollFailure) {
				logger.warn("Video job upstream status poll failed", {
					videoJobId: job.id,
					upstreamId: job.upstreamId,
					provider: job.usedProvider,
					errorCount: nextErrorCount,
					error: message,
				});
			} else {
				logger.error(
					"Error polling video job",
					error instanceof Error ? error : new Error(message),
					{
						videoJobId: job.id,
						upstreamId: job.upstreamId,
					},
				);
			}

			const currentStatusResponse =
				job.upstreamStatusResponse &&
				typeof job.upstreamStatusResponse === "object" &&
				!Array.isArray(job.upstreamStatusResponse)
					? (job.upstreamStatusResponse as Record<string, unknown>)
					: {};

			if (
				hasVideoJobTimedOut(job, now) ||
				nextErrorCount >= VIDEO_JOB_MAX_POLL_ERROR_COUNT
			) {
				const isTimedOut = hasVideoJobTimedOut(job, now);
				const failedResponse = isTimedOut
					? buildVideoJobTimeoutResponse(job, now, currentStatusResponse)
					: addRequestedVideoMetadata(job, {
							...currentStatusResponse,
							status: "failed",
							progress: 100,
							completed_at: now.toISOString(),
							error: {
								code: "poll_error",
								message: `Video generation failed after ${nextErrorCount} consecutive polling errors: ${message}`,
								details: {
									reason: "poll_error_limit",
									error_count: nextErrorCount,
									last_error: message,
								},
							},
							llmgateway_poll_error_count: nextErrorCount,
							llmgateway_last_poll_error: message,
						});
				try {
					const updatedJob = await db
						.update(tables.videoJob)
						.set({
							status: "failed",
							progress: 100,
							error: clientFacingVideoJobError(
								job,
								"failed",
								failedResponse,
								isTimedOut ? "timeout" : "poll_error_limit",
							),
							completedAt: now,
							lastPolledAt: now,
							nextPollAt: now,
							pollAttemptCount: job.pollAttemptCount + 1,
							upstreamStatusResponse: failedResponse,
						})
						.where(
							and(
								matchVideoJobSnapshot(job),
								isNull(tables.videoJob.resultLoggedAt),
								videoBillingNotQuarantined(),
							),
						)
						.returning()
						.then((rows) => rows[0]);

					if (updatedJob) {
						await finalizeVideoJob(updatedJob);
					}
				} catch (failError) {
					logVideoJobBookkeepingError(
						"Error failing video job after poll errors",
						failError,
						job,
					);
				}
				continue;
			}

			try {
				await db
					.update(tables.videoJob)
					.set({
						lastPolledAt: now,
						nextPollAt: new Date(
							Date.now() + calculateNextVideoPollErrorDelayMs(nextErrorCount),
						),
						pollAttemptCount: job.pollAttemptCount + 1,
						upstreamStatusResponse: {
							...currentStatusResponse,
							llmgateway_poll_error_count: nextErrorCount,
							llmgateway_last_poll_error: message,
						},
					})
					.where(
						and(
							matchVideoJobSnapshot(job),
							isNull(tables.videoJob.resultLoggedAt),
							videoBillingNotQuarantined(),
						),
					);
			} catch (backoffError) {
				logVideoJobBookkeepingError(
					"Error recording video job poll backoff",
					backoffError,
					job,
				);
			}
		}
	}

	const awaitsFinalization = and(
		inArray(tables.videoJob.status, TERMINAL_VIDEO_STATUS_VALUES),
		videoBillingNotQuarantined(),
		or(
			isNull(tables.videoJob.resultLoggedAt),
			and(
				eq(tables.videoJob.callbackStatus, "pending"),
				isNull(tables.videoJob.callbackEventId),
			),
		),
	);
	const terminalJobsToFinalize = await db
		.select({ id: tables.videoJob.id })
		.from(tables.videoJob)
		.where(awaitsFinalization)
		.limit(25);

	for (const { id } of terminalJobsToFinalize) {
		if (isStopRequested()) {
			break;
		}
		const job = await loadVideoJob(id, awaitsFinalization);
		if (!job) {
			continue;
		}
		try {
			await finalizeVideoJob(job);
		} catch (error) {
			logger.error(
				"Error finalizing terminal video job",
				error instanceof Error ? error : new Error(String(error)),
				{
					videoJobId: job.id,
					upstreamId: job.upstreamId,
				},
			);
		}
	}
}

function pendingWebhookDelivery(deliveryId: string) {
	return and(
		eq(tables.webhookDeliveryLog.id, deliveryId),
		eq(tables.webhookDeliveryLog.status, "pending"),
	);
}

async function markVideoCallbackFailed(videoJobId: string): Promise<void> {
	const pendingOrRetrying = await db
		.select({ id: tables.webhookDeliveryLog.id })
		.from(tables.webhookDeliveryLog)
		.where(
			and(
				eq(tables.webhookDeliveryLog.videoJobId, videoJobId),
				inArray(tables.webhookDeliveryLog.status, ["pending", "retrying"]),
			),
		)
		.limit(1);

	if (pendingOrRetrying.length === 0) {
		await db
			.update(tables.videoJob)
			.set({
				callbackStatus: "failed",
			})
			.where(eq(tables.videoJob.id, videoJobId));
	}
}

async function deliverWebhook(
	delivery: WebhookDeliveryRecord,
	job: VideoJobRecord,
): Promise<void> {
	const timestamp = Math.floor(Date.now() / 1000).toString();
	const payload = JSON.stringify({
		object: "event",
		id: delivery.eventId,
		type: delivery.eventType,
		created_at: Math.floor(Date.now() / 1000),
		data: await serializeVideoJob(job),
	});

	const headers = {
		"Content-Type": "application/json",
		"webhook-id": delivery.eventId,
		"webhook-timestamp": timestamp,
		"webhook-signature": createWebhookSignature(
			delivery.eventId,
			timestamp,
			payload,
			job.callbackSecret!,
		),
	};

	const startedAt = new Date();

	try {
		const response = await fetchWithSignals(
			delivery.targetUrl,
			{
				method: "POST",
				headers,
				body: payload,
				redirect: "manual",
			},
			WEBHOOK_DELIVERY_TIMEOUT_MS,
			true,
			MAX_WEBHOOK_RESPONSE_BYTES,
		);
		const responseText = (await response.text())
			.replaceAll("\0", "")
			.slice(0, MAX_WEBHOOK_RESPONSE_CHARS);

		if (response.ok) {
			await db.transaction(async (tx) => {
				await tx
					.update(tables.webhookDeliveryLog)
					.set({
						status: "delivered",
						lastTriedAt: startedAt,
						deliveredAt: new Date(),
						requestHeaders: headers,
						requestBody: JSON.parse(payload) as Record<string, unknown>,
						responseStatus: response.status,
						responseBody: responseText,
						error: null,
					})
					.where(pendingWebhookDelivery(delivery.id));

				await tx
					.update(tables.videoJob)
					.set({
						callbackStatus: "delivered",
						callbackDeliveredAt: new Date(),
					})
					.where(eq(tables.videoJob.id, job.id));
			});

			return;
		}

		if (delivery.attempt >= MAX_WEBHOOK_ATTEMPTS) {
			await db
				.update(tables.webhookDeliveryLog)
				.set({
					status: "failed",
					lastTriedAt: startedAt,
					requestHeaders: headers,
					requestBody: JSON.parse(payload) as Record<string, unknown>,
					responseStatus: response.status,
					responseBody: responseText,
					error: `Unexpected webhook response status ${response.status}`,
				})
				.where(pendingWebhookDelivery(delivery.id));

			await markVideoCallbackFailed(job.id);
			return;
		}

		await db.transaction(async (tx) => {
			const claimed = await tx
				.update(tables.webhookDeliveryLog)
				.set({
					status: "retrying",
					lastTriedAt: startedAt,
					requestHeaders: headers,
					requestBody: JSON.parse(payload) as Record<string, unknown>,
					responseStatus: response.status,
					responseBody: responseText,
					error: `Unexpected webhook response status ${response.status}`,
				})
				.where(pendingWebhookDelivery(delivery.id))
				.returning({ id: tables.webhookDeliveryLog.id });
			if (claimed.length === 0) {
				return;
			}

			await tx.insert(tables.webhookDeliveryLog).values({
				videoJobId: job.id,
				eventId: delivery.eventId,
				eventType: delivery.eventType,
				targetUrl: delivery.targetUrl,
				attempt: delivery.attempt + 1,
				status: "pending",
				nextRetryAt: calculateNextWebhookRetryAt(delivery.attempt),
			});
		});
	} catch (error) {
		if (isShutdownAbort(error)) {
			logger.info(
				"Skipping webhook delivery bookkeeping due to shutdown; will retry on next worker run",
				{
					videoJobId: job.id,
					deliveryId: delivery.id,
				},
			);
			return;
		}

		const message =
			error instanceof Error ? error.message : "Unknown webhook delivery error";

		if (delivery.attempt >= MAX_WEBHOOK_ATTEMPTS) {
			await db
				.update(tables.webhookDeliveryLog)
				.set({
					status: "failed",
					lastTriedAt: startedAt,
					requestHeaders: headers,
					requestBody: JSON.parse(payload) as Record<string, unknown>,
					error: message,
				})
				.where(pendingWebhookDelivery(delivery.id));

			await markVideoCallbackFailed(job.id);
			return;
		}

		await db.transaction(async (tx) => {
			const claimed = await tx
				.update(tables.webhookDeliveryLog)
				.set({
					status: "retrying",
					lastTriedAt: startedAt,
					requestHeaders: headers,
					requestBody: JSON.parse(payload) as Record<string, unknown>,
					error: message,
				})
				.where(pendingWebhookDelivery(delivery.id))
				.returning({ id: tables.webhookDeliveryLog.id });
			if (claimed.length === 0) {
				return;
			}

			await tx.insert(tables.webhookDeliveryLog).values({
				videoJobId: job.id,
				eventId: delivery.eventId,
				eventType: delivery.eventType,
				targetUrl: delivery.targetUrl,
				attempt: delivery.attempt + 1,
				status: "pending",
				nextRetryAt: calculateNextWebhookRetryAt(delivery.attempt),
			});
		});
	}
}

async function claimNextDueWebhookDelivery(): Promise<
	WebhookDeliveryRecord | undefined
> {
	return await db.transaction(async (tx) => {
		const now = new Date();
		const [delivery] = await tx
			.select()
			.from(tables.webhookDeliveryLog)
			.where(
				and(
					eq(tables.webhookDeliveryLog.status, "pending"),
					lte(tables.webhookDeliveryLog.nextRetryAt, now),
				),
			)
			.limit(1)
			.for("update", { skipLocked: true });

		if (!delivery) {
			return undefined;
		}

		const claimedUntil = new Date(
			now.getTime() + WEBHOOK_DELIVERY_CLAIM_TTL_MS,
		);
		await tx
			.update(tables.webhookDeliveryLog)
			.set({ nextRetryAt: claimedUntil })
			.where(eq(tables.webhookDeliveryLog.id, delivery.id));

		return { ...delivery, nextRetryAt: claimedUntil };
	});
}

export async function processPendingWebhookDeliveries(): Promise<void> {
	for (let i = 0; i < WEBHOOK_DELIVERY_BATCH_SIZE; i++) {
		if (isStopRequested()) {
			break;
		}
		const delivery = await claimNextDueWebhookDelivery();
		if (!delivery) {
			break;
		}
		const job = await db
			.select()
			.from(tables.videoJob)
			.where(eq(tables.videoJob.id, delivery.videoJobId))
			.limit(1)
			.then((rows) => rows[0]);

		if (!job || !job.callbackUrl || !job.callbackSecret) {
			await db
				.update(tables.webhookDeliveryLog)
				.set({
					status: "failed",
					lastTriedAt: new Date(),
					error: "Video job or callback configuration no longer exists",
				})
				.where(pendingWebhookDelivery(delivery.id));
			if (job) {
				await markVideoCallbackFailed(job.id);
			}
			continue;
		}

		await deliverWebhook(delivery, job);
	}
}
function getByteDanceVideoTokenPricingOptions(job: VideoJobRecord) {
	const createResponse = job.upstreamCreateResponse as Record<
		string,
		unknown
	> | null;
	const storedRequest = createResponse?.llmgateway_upstream_request;
	const request =
		storedRequest &&
		typeof storedRequest === "object" &&
		!Array.isArray(storedRequest)
			? (storedRequest as Record<string, unknown>)
			: null;
	const storedPricing = createResponse?.llmgateway_video_token_pricing;
	const pricing =
		storedPricing &&
		typeof storedPricing === "object" &&
		!Array.isArray(storedPricing)
			? (storedPricing as Record<string, unknown>)
			: null;
	if (
		typeof pricing?.hasVideoInput !== "boolean" &&
		!Array.isArray(request?.content)
	) {
		throw new VideoBillingPendingError(
			"ByteDance video billing input metadata is missing",
		);
	}
	const status = getVideoStatusResponse(job);
	const rawStatus = status?.bytedance_raw_response;
	const actualStatus =
		rawStatus && typeof rawStatus === "object" && !Array.isArray(rawStatus)
			? (rawStatus as Record<string, unknown>)
			: status;
	const returnedResolution = actualStatus
		? readNestedValue(actualStatus, "resolution")
		: undefined;
	const persistedResolution = pricing?.resolution ?? request?.resolution;
	return {
		resolution:
			typeof returnedResolution === "string" && returnedResolution.length > 0
				? returnedResolution
				: typeof persistedResolution === "string" &&
					  persistedResolution.length > 0
					? persistedResolution
					: getRequestedVideoMetadata({ ...job, upstreamStatusResponse: null })
							?.resolution,
		includeAudio:
			typeof pricing?.includeAudio === "boolean"
				? pricing.includeAudio
				: typeof request?.generate_audio === "boolean"
					? request.generate_audio
					: true,
		hasVideoInput:
			typeof pricing?.hasVideoInput === "boolean"
				? pricing.hasVideoInput
				: Array.isArray(request?.content) &&
					request.content.some(
						(entry: unknown) =>
							entry !== null &&
							typeof entry === "object" &&
							"type" in entry &&
							entry.type === "video_url",
					),
	};
}

function getByteDanceVideoCompletionTokens(job: VideoJobRecord): number {
	const tokens = getUpstreamVideoUsage(job)?.completion_tokens;
	if (
		typeof tokens !== "number" ||
		!Number.isSafeInteger(tokens) ||
		tokens <= 0
	) {
		throw new VideoBillingPendingError(
			"ByteDance video completion_tokens are missing or invalid",
		);
	}
	return tokens;
}

interface ByteDanceVideoBilling {
	outputCost: number;
	completionTokens: number | null;
	estimated: boolean;
}

/**
 * Exact cost from the reported `completion_tokens`. Once billing deferrals are
 * exhausted (`llmgateway_billing_fallback`), a job whose usage or pricing
 * context is still unusable bills the per-second list price for its requested
 * duration, plus the reserved input-video seconds when it had reference videos,
 * so a delivered video is never left unbilled or billed below its usage.
 */
function getByteDanceVideoBilling(job: VideoJobRecord): ByteDanceVideoBilling {
	try {
		const completionTokens = getByteDanceVideoCompletionTokens(job);
		const tokenPrice = getVideoOutputTokenPrice(
			getVideoMapping(job)?.videoOutputPrice,
			getByteDanceVideoTokenPricingOptions(job),
		);
		if (tokenPrice === undefined) {
			throw new VideoBillingPendingError(
				"ByteDance video token price is unavailable",
			);
		}
		return {
			outputCost: new Decimal(completionTokens)
				.mul(tokenPrice)
				.toDecimalPlaces(6)
				.toNumber(),
			completionTokens,
			estimated: false,
		};
	} catch (error) {
		if (
			!(error instanceof VideoBillingPendingError) ||
			!hasVideoBillingFallback(job)
		) {
			throw error;
		}
		const pricing = getVideoPricing(job);
		const outputCost = pricing
			? getVideoPerSecondOutputCost(
					job,
					pricing,
					getByteDanceRequestedAudio(job),
					getByteDanceInputVideoSecondsUpperBound(job),
				)
			: null;
		if (outputCost === null || outputCost <= 0) {
			throw new Error(
				`ByteDance video list-price fallback is unavailable: ${error.message}`,
			);
		}
		return { outputCost, completionTokens: null, estimated: true };
	}
}

function hasVideoBillingFallback(job: VideoJobRecord): boolean {
	return getVideoStatusResponse(job)?.llmgateway_billing_fallback === true;
}

/**
 * The audio setting persisted at submit time, read independently of the token
 * pricing context so the list-price fallback charges the requested tier.
 */
function getByteDanceRequestedAudio(job: VideoJobRecord): boolean | null {
	const createResponse = job.upstreamCreateResponse;
	if (
		!createResponse ||
		typeof createResponse !== "object" ||
		Array.isArray(createResponse)
	) {
		return null;
	}
	const record = createResponse as Record<string, unknown>;
	for (const key of [
		"llmgateway_video_token_pricing",
		"llmgateway_upstream_request",
	] as const) {
		const value = record[key];
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			continue;
		}
		const nested = value as Record<string, unknown>;
		const audio =
			key === "llmgateway_video_token_pricing"
				? nested.includeAudio
				: nested.generate_audio;
		if (typeof audio === "boolean") {
			return audio;
		}
	}
	return null;
}

/**
 * Input-video seconds the list-price fallback adds for a request with
 * reference videos: the maximum the gateway reserved at submission, since the
 * provider bills their duration on top of the output's and the actual length
 * is unknown without usage. Read only from gateway-written metadata.
 */
function getByteDanceInputVideoSecondsUpperBound(job: VideoJobRecord): number {
	const createResponse = job.upstreamCreateResponse;
	const record =
		createResponse &&
		typeof createResponse === "object" &&
		!Array.isArray(createResponse)
			? (createResponse as Record<string, unknown>)
			: null;
	const pricing = record?.llmgateway_video_token_pricing;
	const request = record?.llmgateway_upstream_request;
	const content =
		request && typeof request === "object" && !Array.isArray(request)
			? (request as Record<string, unknown>).content
			: undefined;
	const hasVideoInput =
		videoHasReferenceVideoInput(job) ||
		(!!pricing &&
			typeof pricing === "object" &&
			(pricing as Record<string, unknown>).hasVideoInput === true) ||
		(Array.isArray(content) &&
			content.some(
				(entry: unknown) =>
					entry !== null &&
					typeof entry === "object" &&
					"type" in entry &&
					entry.type === "video_url",
			));
	const model = (models as readonly ModelDefinition[]).find(
		(item) => item.id === job.model,
	);
	const mapping = getVideoMapping(job);
	if (!model || !mapping) {
		return 0;
	}
	return estimateVideoInputDurationSeconds(
		mapping,
		hasVideoInput,
		model.maxVideoDurationSeconds,
	);
}

function hasPendingVideoBilling(job: VideoJobRecord): boolean {
	return (
		isBytedanceVideoProvider(job.usedProvider) &&
		getVideoStatusResponse(job)?.llmgateway_billing_pending === true
	);
}

async function deferVideoJobBilling(
	job: VideoJobRecord,
	status: Record<string, unknown> | null,
	error: Error,
): Promise<void> {
	const previousCount =
		getVideoStatusResponse(job)?.llmgateway_billing_retry_count;
	const retryCount =
		typeof previousCount === "number" &&
		Number.isSafeInteger(previousCount) &&
		previousCount >= 0
			? previousCount + 1
			: 1;
	// Out of retries: complete the job and let finalization bill it from the
	// list-price fallback (see getByteDanceVideoBilling).
	const fallback = retryCount >= VIDEO_JOB_MAX_BILLING_DEFERRALS;
	const now = new Date();
	const deferred = await db
		.update(tables.videoJob)
		.set({
			status: fallback ? "completed" : "in_progress",
			progress: fallback ? 100 : job.progress,
			completedAt: fallback
				? (parseTimestamp(status?.completed_at) ?? job.completedAt ?? now)
				: null,
			contentUrl: status
				? (extractContentUrl(status) ?? job.contentUrl)
				: job.contentUrl,
			contentType:
				typeof status?.mime_type === "string"
					? status.mime_type
					: job.contentType,
			expiresAt: parseTimestamp(status?.expires_at) ?? job.expiresAt,
			cost: null,
			videoOutputCost: null,
			lastPolledAt: now,
			nextPollAt: fallback
				? now
				: new Date(
						now.getTime() + calculateNextVideoPollErrorDelayMs(retryCount),
					),
			pollAttemptCount: job.pollAttemptCount + 1,
			upstreamStatusResponse: {
				...status,
				llmgateway_billing_pending: !fallback,
				llmgateway_billing_fallback: fallback,
				llmgateway_billing_retry_count: retryCount,
				llmgateway_last_billing_error: error.message,
			},
		})
		.where(
			and(
				matchVideoJobSnapshot(job),
				isNull(tables.videoJob.resultLoggedAt),
				videoBillingNotQuarantined(),
			),
		)
		.returning({ id: tables.videoJob.id });
	if (deferred.length === 0) {
		return;
	}
	const context = {
		videoJobId: job.id,
		upstreamId: job.upstreamId,
		retryCount,
		error: error.message,
	};
	if (fallback) {
		// Billed by the terminal-job sweep at the end of this poll tick.
		logger.warn(
			"Billing completed video from list price; upstream usage unavailable",
			context,
		);
	} else {
		logger.warn(
			"Deferring completed video billing; retrying upstream usage",
			context,
		);
	}
}
function getVideoStatusResponse(
	job: VideoJobRecord,
): Record<string, unknown> | null {
	const status = job.upstreamStatusResponse;
	return status && typeof status === "object" && !Array.isArray(status)
		? (status as Record<string, unknown>)
		: null;
}
function matchVideoJobSnapshot(job: VideoJobRecord) {
	return and(
		eq(tables.videoJob.id, job.id),
		eq(tables.videoJob.status, job.status),
		eq(tables.videoJob.pollAttemptCount, job.pollAttemptCount),
		job.lastPolledAt
			? eq(tables.videoJob.lastPolledAt, job.lastPolledAt)
			: isNull(tables.videoJob.lastPolledAt),
	);
}
/**
 * Legacy hold from before the list-price fallback: a quarantined job stays
 * unbilled until released by setting `llmgateway_billing_fallback` and
 * clearing `llmgateway_billing_quarantined`.
 */
function videoBillingNotQuarantined() {
	return sql<boolean>`(${tables.videoJob.upstreamStatusResponse}->>'llmgateway_billing_quarantined') IS DISTINCT FROM 'true'`;
}

function hasQuarantinedVideoBilling(job: VideoJobRecord): boolean {
	return getVideoStatusResponse(job)?.llmgateway_billing_quarantined === true;
}

function isGoogleAiStudioVideoProvider(providerId: string): boolean {
	return providerId === "google-ai-studio";
}
function getGoogleAiStudioVideoOutput(
	body: Record<string, unknown>,
): { uri: string | null; data: string | null; mimeType: string } | null {
	const steps = Array.isArray(body.steps) ? body.steps : [];
	for (const step of steps) {
		if (!step || typeof step !== "object") {
			continue;
		}
		const { type, content } = step as Record<string, unknown>;
		if (type !== "model_output" || !Array.isArray(content)) {
			continue;
		}
		for (const part of content) {
			if (!part || typeof part !== "object") {
				continue;
			}
			const video = part as Record<string, unknown>;
			if (video.type !== "video") {
				continue;
			}
			const uri =
				typeof video.uri === "string" && video.uri.length > 0
					? video.uri
					: null;
			const data =
				typeof video.data === "string" && video.data.length > 0
					? video.data
					: null;
			if (uri || data) {
				return {
					uri,
					data,
					mimeType:
						typeof video.mime_type === "string" && video.mime_type.length > 0
							? video.mime_type
							: "video/mp4",
				};
			}
		}
	}
	return null;
}
/**
 * Normalizes a Gemini Interactions API video interaction. The interaction's
 * `steps` (thought signatures, output file) are dropped: the output is kept as
 * its Files API name, or as inline bytes when the API returned no URI.
 */
function normalizeGoogleAiStudioInteraction(
	job: VideoJobRecord,
	body: Record<string, unknown>,
): Record<string, unknown> {
	const rawStatus =
		typeof body.status === "string" ? body.status.toLowerCase() : "";
	const output = getGoogleAiStudioVideoOutput(body);
	const fileName = output?.uri ? parseGoogleAiStudioFileName(output.uri) : null;
	const inlineData = fileName ? null : (output?.data ?? null);
	const hasVideo = Boolean(fileName || inlineData);
	const status: VideoJobRecord["status"] =
		rawStatus === "completed"
			? hasVideo
				? "completed"
				: "failed"
			: rawStatus === "failed" || rawStatus === "incomplete"
				? "failed"
				: rawStatus === "cancelled" || rawStatus === "canceled"
					? "canceled"
					: "in_progress";
	const firstError = Array.isArray(body.errors) ? body.errors[0] : body.error;
	const upstreamError =
		firstError && typeof firstError === "object"
			? (firstError as Record<string, unknown>)
			: null;
	const error =
		status === "failed" || status === "canceled"
			? {
					message:
						typeof upstreamError?.message === "string"
							? upstreamError.message
							: rawStatus === "completed"
								? "Google AI Studio returned no video output"
								: `Google AI Studio video generation ${rawStatus || "failed"}`,
					code:
						typeof upstreamError?.code === "string"
							? upstreamError.code
							: typeof upstreamError?.code === "number"
								? String(upstreamError.code)
								: undefined,
					details: upstreamError ?? { status: body.status },
				}
			: null;

	return addRequestedVideoMetadata(job, {
		id: body.id,
		model: body.model,
		created: body.created,
		updated: body.updated,
		usage: body.usage,
		upstream_status: body.status,
		status,
		progress: status === "in_progress" ? 50 : 100,
		mime_type: output?.mimeType ?? "video/mp4",
		...(fileName
			? {
					google_ai_studio_file_name: fileName,
					expires_at: new Date(
						(parseTimestamp(body.updated) ?? new Date()).getTime() +
							GOOGLE_AI_STUDIO_FILE_TTL_MS,
					).toISOString(),
				}
			: {}),
		...(inlineData
			? {
					response: {
						videos: [
							{
								bytesBase64Encoded: inlineData,
								mimeType: output?.mimeType ?? "video/mp4",
							},
						],
					},
				}
			: {}),
		error,
	});
}
async function fetchGoogleAiStudioStatus(
	job: VideoJobRecord,
	providerContext: ResolvedVideoProviderContext,
): Promise<Record<string, unknown>> {
	const url = joinUrl(
		providerContext.baseUrl,
		`/v1beta/interactions/${encodeURIComponent(job.upstreamId)}`,
	);
	const { body, response } = await fetchJsonResponse(
		url,
		{
			method: "GET",
			headers: getVideoProviderHeaders(job, providerContext),
		},
		providerContext.tenantControlled,
	);

	if (!response.ok) {
		throw new Error(
			body.error &&
				typeof body.error === "object" &&
				"message" in body.error &&
				typeof body.error.message === "string"
				? body.error.message
				: `Google AI Studio status request failed with status ${response.status}`,
		);
	}

	return normalizeGoogleAiStudioInteraction(job, body);
}
interface VideoTokenCosts {
	promptTokens: number;
	completionTokens: number;
	reasoningTokens: number;
	inputCost: number;
	outputCost: number;
}

function readTokenCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: 0;
}

/**
 * Text-token charges of a token-metered video model (Gemini Interactions API
 * usage): prompt tokens at `inputPrice`, thinking and non-video output tokens
 * at `outputPrice`. Video output itself is billed per second.
 */
function getVideoTokenCosts(job: VideoJobRecord): VideoTokenCosts | null {
	if (isBytedanceVideoProvider(job.usedProvider)) {
		const { completionTokens } = getByteDanceVideoBilling(job);
		return completionTokens === null
			? null
			: {
					promptTokens: 0,
					completionTokens,
					reasoningTokens: 0,
					inputCost: 0,
					outputCost: 0,
				};
	}
	const mapping = getVideoMapping(job);
	if (!mapping?.inputPrice && !mapping?.outputPrice) {
		return null;
	}
	const usage = getUpstreamVideoUsage(job);
	if (!usage) {
		return null;
	}

	const promptTokens = readTokenCount(usage.total_input_tokens);
	const completionTokens = Math.max(
		0,
		readTokenCount(usage.total_output_tokens) - getVideoOutputTokens(usage),
	);
	const reasoningTokens = readTokenCount(usage.total_thought_tokens);

	return {
		promptTokens,
		completionTokens,
		reasoningTokens,
		inputCost: new Decimal(promptTokens)
			.mul(mapping.inputPrice ?? 0)
			.toDecimalPlaces(6)
			.toNumber(),
		outputCost: new Decimal(completionTokens + reasoningTokens)
			.mul(mapping.outputPrice ?? 0)
			.toDecimalPlaces(6)
			.toNumber(),
	};
}
function getVideoBilledCost(job: VideoJobRecord): number {
	if (job.status !== "completed") {
		return 0;
	}
	const tokenCosts = getVideoTokenCosts(job);
	return new Decimal(getVideoOutputCost(job))
		.plus(getVideoImageInputCost(job))
		.plus(tokenCosts?.inputCost ?? 0)
		.plus(tokenCosts?.outputCost ?? 0)
		.toDecimalPlaces(6)
		.toNumber();
}
function getUpstreamVideoUsage(
	job: VideoJobRecord,
): Record<string, unknown> | null {
	const status = getVideoStatusResponse(job);
	const usage = status ? readNestedValue(status, "usage") : null;
	return usage && typeof usage === "object" && !Array.isArray(usage)
		? (usage as Record<string, unknown>)
		: null;
}
function getVideoOutputTokens(usage: Record<string, unknown>): number {
	return (
		Array.isArray(usage.output_tokens_by_modality)
			? usage.output_tokens_by_modality
			: []
	).reduce<number>((total, entry) => {
		if (!entry || typeof entry !== "object") {
			return total;
		}
		const { modality, tokens } = entry as Record<string, unknown>;
		return modality === "video" ? total + readTokenCount(tokens) : total;
	}, 0);
}
/**
 * The job's upstream status for the log row, without inline video bytes: the
 * job row keeps them for content retrieval, the log never needs them.
 */
function withoutInlineVideoBytes(status: unknown): unknown {
	if (!status || typeof status !== "object" || Array.isArray(status)) {
		return status;
	}
	const body = status as Record<string, unknown>;
	const response =
		body.response && typeof body.response === "object"
			? (body.response as Record<string, unknown>)
			: null;
	if (!response || !Array.isArray(response.videos)) {
		return status;
	}
	return {
		...body,
		response: {
			...response,
			videos: response.videos.map((video: unknown) => {
				if (!video || typeof video !== "object") {
					return video;
				}
				const { bytesBase64Encoded: _bytes, ...rest } = video as Record<
					string,
					unknown
				>;
				return rest;
			}),
		},
	};
}
