import { createHash } from "node:crypto";

import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";

import { isContentFilterClassifierCompliant } from "@/chat/tools/content-filter-classifier.js";
import { getFinishReasonFromError } from "@/chat/tools/get-finish-reason-from-error.js";
import { getProviderEnv } from "@/chat/tools/get-provider-env.js";
import { recordImageHashes } from "@/chat/tools/image-hash-store.js";
import { startImageSafetyScan } from "@/chat/tools/image-safety.js";
import { assertProviderKeysNotRateLimited } from "@/chat/tools/provider-key-rate-limit-error.js";
import {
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
	selectNextProvider,
	shouldRetryAlternateKey,
	shouldRetryRequest,
	type RoutingAttempt,
} from "@/chat/tools/retry-with-fallback.js";
import { startTieredContentFilter } from "@/chat/tools/run-tiered-content-filter.js";
import {
	getContentFilterEvaluationMessage,
	isContentFilterBlocked,
	resolveTieredContentFilterPlan,
	getContentFilterScoreThresholds,
	type TieredContentFilterPlan,
} from "@/chat/tools/tiered-content-filter.js";
import { recordVideoHashes } from "@/chat/tools/video-hash-store.js";
import {
	isVideoSafetyActive,
	startVideoSafetyScan,
} from "@/chat/tools/video-safety.js";
import { getAirsideRoutingSnapshot } from "@/lib/airside-routing-snapshot.js";
import {
	assertApiKeyWithinUsageLimits,
	assertMemberProjectAccess,
	assertMemberWithinBudget,
	assertProjectWithinBudget,
} from "@/lib/api-key-usage-limits.js";
import {
	findApiKeyByToken,
	findEffectiveDiscount,
	findRoutingScoreAdjustment,
	findOrganizationById,
	findProjectById,
	findProviderKey,
	getContentFilterSettings,
	hasManagedProviderCredential,
	type GatewayApiKey,
	listEligibleProviderKeys,
	listManagedProviderKeyCandidates,
} from "@/lib/cached-queries.js";
import {
	complianceBlockMessage,
	filterCompliantProviders,
	getActiveCompliancePolicy,
	getEffectiveRetentionLevel,
	isModelIdCompliant,
	isProviderIdCompliant,
	isZeroDataRetentionEnabled,
	logComplianceBlock,
	assertProviderCompliant,
} from "@/lib/compliance.js";
import {
	applyEndUserSession,
	assertTestWalletModelAllowed,
} from "@/lib/end-user-session.js";
import { getLicensedOrganizationEnvVariant } from "@/lib/enterprise.js";
import { rateLimitHeaders } from "@/lib/error-schemas.js";
import { standardErrorResponses } from "@/lib/error-schemas.js";
import { parseApiToken } from "@/lib/extract-api-token.js";
import { fetchProvider, fetchProviderIssuedUrl } from "@/lib/fetch-provider.js";
import { getAuthenticatedReadAccess } from "@/lib/gateway-read-access.js";
import { validateRequestModelAccess } from "@/lib/iam.js";
import { getLogErrorCategory } from "@/lib/log-error-category.js";
import {
	getUnifiedFinishReason,
	recordProviderKeyUsageById,
} from "@/lib/logs.js";
import { assertOrganizationUsable } from "@/lib/organization-access.js";
import { trackPendingWork } from "@/lib/pending-work.js";
import { providerAccountErrorResponse } from "@/lib/provider-account-errors.js";
import {
	getRateLimitedProviderKeys,
	ProviderKeyRateLimitError,
	prepareProviderKeyReservation,
} from "@/lib/provider-key-rate-limit.js";
import { getProviderMetricsForRouting } from "@/lib/provider-metrics-for-routing.js";
import { reportBlockedSafetyIdentifier } from "@/lib/report-blocked-safety-identifier.js";
import { markRequestLogged } from "@/lib/request-log-context.js";
import { getResolvedRoutingConfig } from "@/lib/routing-config-loader.js";
import { getNoFallbackRoutingMetadata } from "@/lib/routing-metadata.js";
import {
	hasBlockedSafetyIdentifierError,
	SAFETY_IDENTIFIER_BLOCKED_CODE,
	SAFETY_IDENTIFIER_BLOCKED_MESSAGE,
} from "@/lib/safety-identifier-errors.js";
import {
	clientSafetyIdentifierFields,
	forwardedSafetyIdentifier,
	getClientSafetyIdentifierParams,
} from "@/lib/safety-identifier.js";
import { assertSpendLimit, recordSpend } from "@/lib/spend-limit.js";
import { getWalletHeldUsd } from "@/lib/spend-reservation.js";
import {
	canonicalStatusText,
	clientFacingUpstreamErrorMessage,
	redactErrorDetails,
	shouldRedactProviderError,
} from "@/lib/stealth-provider-errors.js";
import {
	releaseVideoSubmission,
	reserveVideoSubmission,
	VIDEO_SUBMISSION_TTL_SECONDS,
} from "@/lib/video-submission-reservation.js";
import {
	isGeneratedVideoBlocked,
	screenGeneratedVideo,
} from "@/videos/output-safety.js";
import { upstreamUrlForLog } from "@/videos/upstream-url-for-log.js";
import {
	inlineVideoResponse,
	videoProxyResponse,
	videoRangeHeaders,
} from "@/videos/video-content.js";
import {
	getDefaultVideoAudio,
	getDefaultVideoSize,
} from "@/videos/video-request-defaults.js";

import {
	getCheapestFromAvailableProviders,
	getDiscountedProviderSelectionPrice,
	getProviderHeaders,
	managedCredentialOptions,
	processImageUrl,
	providerKeyLabel,
	readProviderKey,
	type RoutingMetadata,
	type VideoPricingContext,
	resolvePinnedVideoEnvCredential,
	videoCredentialPin,
	videoCredentialBinding,
	matchesVideoCredential,
	videoEnvSources,
	storedVideoEnvSources,
	finishWalletVideo,
	holdWalletVideo,
	markOrgRequestActivity,
	recordVideoJobSpend,
} from "@llmgateway/actions";
import { redisClient, swrWrap } from "@llmgateway/cache";
import {
	and,
	cdb,
	db,
	eq,
	findManagedProviderKeyById,
	fitLogColumns,
	getTableName,
	gt,
	isNull,
	sql,
	shortid,
	tables,
	UnifiedFinishReason,
	type GatewayContentFilterEvaluation,
	type InferSelectModel,
	type LogInsertData,
	or,
	providerKeyAllowsModel,
} from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";
import {
	type BaseMessage,
	type EnvVarVariant,
	getProviderEnvValue,
	getProviderEnvVar,
	isProviderMappingAllowedByRestriction,
	models,
	type ModelDefinition,
	type Provider,
	type ProviderModelMapping,
	resolveVertexTokenType,
	type VertexTokenType,
	getVariantEnvVarName,
} from "@llmgateway/models";
import {
	buildVideoUsage,
	type ContentFilterClassifier,
	GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
	getVideoProxyRedisKey,
	isCappedOrg,
	isContentFilterErrorText,
	isSpendCapEnabled,
	toStorableRow,
	VIDEO_PROXY_REDIS_TTL_SECONDS,
	VIDEO_WALLET_DEBIT_PENDING_KEY,
} from "@llmgateway/shared";
import { getClientIpFromRequest } from "@llmgateway/shared/client-ip";
import {
	buildVertexVideoOutputStorageUri,
	createSignedGcsReadUrl,
	getGoogleVertexVideoOutputBucket,
	getGoogleVertexVideoOutputPrefix,
	parseGcsUri,
} from "@llmgateway/shared/gcs";
import { readImageInfo } from "@llmgateway/shared/image-dimensions";
import { classifyMinimaxError } from "@llmgateway/shared/provider-errors";
import {
	assertSafeUserContentUrl,
	HostResolutionError,
	isTransientHostResolutionError,
} from "@llmgateway/shared/url-safety-node";
import {
	buildSignedGatewayVideoLogContentUrl,
	verifyVideoContentAccessToken,
	verifyVideoJobContentAccessToken,
} from "@llmgateway/shared/video-access";
import {
	estimateVideoCostUsd,
	isMinimaxV2VideoModel,
	getGoogleAiStudioVideoFileName,
	estimateVideoInputDurationSeconds,
	isKling45Preview,
	KLING_DRAFT_TTL_MS,
} from "@llmgateway/shared/video-generation-config";
import { clientFacingVideoJobError } from "@llmgateway/shared/video-job-errors";

import type { ProviderKeyRateLimitExemption } from "@/lib/provider-key-rate-limit.js";
import type { ServerTypes } from "@/vars.js";
import type { ResolvedRoutingConfig } from "@llmgateway/shared/routing-config";
import type { RoutingCredentialSource } from "@llmgateway/shared/routing-telemetry";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

function createProviderDiscountResolver(organizationId: string) {
	return async (
		provider: Pick<ProviderModelMapping, "providerId">,
		modelId: string,
	) =>
		(await findEffectiveDiscount(organizationId, provider.providerId, modelId))
			.discount;
}

function createProviderRoutingScoreMultiplierResolver() {
	return async (
		provider: Pick<ProviderModelMapping, "providerId">,
		modelId: string,
	) => await findRoutingScoreAdjustment(provider.providerId, modelId);
}

const TERMINAL_VIDEO_STATUSES = new Set([
	"completed",
	"failed",
	"canceled",
	"expired",
]);
const MIN_VIDEO_GENERATION_BALANCE = 1;
const SUPPORTED_VIDEO_SIZES = {
	"640x360": {
		size: "640x360",
		width: 640,
		height: 360,
		resolution: "360p",
		orientation: "landscape",
	},
	"360x640": {
		size: "360x640",
		width: 360,
		height: 640,
		resolution: "360p",
		orientation: "portrait",
	},
	"848x480": {
		size: "848x480",
		width: 848,
		height: 480,
		resolution: "480p",
		orientation: "landscape",
	},
	"854x480": {
		size: "854x480",
		width: 854,
		height: 480,
		resolution: "480p",
		orientation: "landscape",
	},
	"480x854": {
		size: "480x854",
		width: 480,
		height: 854,
		resolution: "480p",
		orientation: "portrait",
	},
	"960x540": {
		size: "960x540",
		width: 960,
		height: 540,
		resolution: "540p",
		orientation: "landscape",
	},
	"540x960": {
		size: "540x960",
		width: 540,
		height: 960,
		resolution: "540p",
		orientation: "portrait",
	},
	"1280x720": {
		size: "1280x720",
		width: 1280,
		height: 720,
		resolution: "720p",
		orientation: "landscape",
	},
	"1696x960": {
		size: "1696x960",
		width: 1696,
		height: 960,
		resolution: "960p",
		orientation: "landscape",
	},
	"720x1280": {
		size: "720x1280",
		width: 720,
		height: 1280,
		resolution: "720p",
		orientation: "portrait",
	},
	"960x720": {
		size: "960x720",
		width: 960,
		height: 720,
		resolution: "720p",
		orientation: "landscape",
	},
	"720x720": {
		size: "720x720",
		width: 720,
		height: 720,
		resolution: "720p",
		orientation: "square",
	},
	"720x960": {
		size: "720x960",
		width: 720,
		height: 960,
		resolution: "720p",
		orientation: "portrait",
	},
	"1680x720": {
		size: "1680x720",
		width: 1680,
		height: 720,
		resolution: "720p",
		orientation: "landscape",
	},
	"1366x768": {
		size: "1366x768",
		width: 1366,
		height: 768,
		resolution: "768p",
		orientation: "landscape",
	},
	"768x1366": {
		size: "768x1366",
		width: 768,
		height: 1366,
		resolution: "768p",
		orientation: "portrait",
	},
	"1920x1080": {
		size: "1920x1080",
		width: 1920,
		height: 1080,
		resolution: "1080p",
		orientation: "landscape",
	},
	"1080x1920": {
		size: "1080x1920",
		width: 1080,
		height: 1920,
		resolution: "1080p",
		orientation: "portrait",
	},
	"2560x1440": {
		size: "2560x1440",
		width: 2560,
		height: 1440,
		resolution: "2k",
		orientation: "landscape",
	},
	"1440x2560": {
		size: "1440x2560",
		width: 1440,
		height: 2560,
		resolution: "2k",
		orientation: "portrait",
	},
	"3840x2160": {
		size: "3840x2160",
		width: 3840,
		height: 2160,
		resolution: "4k",
		orientation: "landscape",
	},
	"2160x3840": {
		size: "2160x3840",
		width: 2160,
		height: 3840,
		resolution: "4k",
		orientation: "portrait",
	},
	"1792x1024": {
		size: "1792x1024",
		width: 1792,
		height: 1024,
		resolution: "hd",
		orientation: "landscape",
	},
	"1024x1792": {
		size: "1024x1792",
		width: 1024,
		height: 1792,
		resolution: "hd",
		orientation: "portrait",
	},
	// Seedance 4:3, 1:1, 3:4 and 21:9 frames (BytePlus ratio table).
	"752x560": {
		size: "752x560",
		width: 752,
		height: 560,
		resolution: "480p",
		orientation: "landscape",
	},
	"640x640": {
		size: "640x640",
		width: 640,
		height: 640,
		resolution: "480p",
		orientation: "square",
	},
	"560x752": {
		size: "560x752",
		width: 560,
		height: 752,
		resolution: "480p",
		orientation: "portrait",
	},
	"992x432": {
		size: "992x432",
		width: 992,
		height: 432,
		resolution: "480p",
		orientation: "landscape",
	},
	"1112x834": {
		size: "1112x834",
		width: 1112,
		height: 834,
		resolution: "720p",
		orientation: "landscape",
	},
	"960x960": {
		size: "960x960",
		width: 960,
		height: 960,
		resolution: "720p",
		orientation: "square",
	},
	"834x1112": {
		size: "834x1112",
		width: 834,
		height: 1112,
		resolution: "720p",
		orientation: "portrait",
	},
	"1470x630": {
		size: "1470x630",
		width: 1470,
		height: 630,
		resolution: "720p",
		orientation: "landscape",
	},
	"1664x1248": {
		size: "1664x1248",
		width: 1664,
		height: 1248,
		resolution: "1080p",
		orientation: "landscape",
	},
	"1440x1440": {
		size: "1440x1440",
		width: 1440,
		height: 1440,
		resolution: "1080p",
		orientation: "square",
	},
	"1248x1664": {
		size: "1248x1664",
		width: 1248,
		height: 1664,
		resolution: "1080p",
		orientation: "portrait",
	},
	"2206x946": {
		size: "2206x946",
		width: 2206,
		height: 946,
		resolution: "1080p",
		orientation: "landscape",
	},
	"3326x2494": {
		size: "3326x2494",
		width: 3326,
		height: 2494,
		resolution: "4k",
		orientation: "landscape",
	},
	"2880x2880": {
		size: "2880x2880",
		width: 2880,
		height: 2880,
		resolution: "4k",
		orientation: "square",
	},
	"2494x3326": {
		size: "2494x3326",
		width: 2494,
		height: 3326,
		resolution: "4k",
		orientation: "portrait",
	},
	"4398x1886": {
		size: "4398x1886",
		width: 4398,
		height: 1886,
		resolution: "4k",
		orientation: "landscape",
	},
} as const;

type SupportedVideoSize = keyof typeof SUPPORTED_VIDEO_SIZES;
type VideoSizeConfig = (typeof SUPPORTED_VIDEO_SIZES)[SupportedVideoSize];

const videoImageInputSchema = z
	.union([
		z.string(),
		z.object({
			image_url: z.string(),
		}),
	])
	.openapi({
		description:
			"Input image for image-to-video generation. Supports HTTPS URLs and base64 data URLs. Routed to provider-specific image-to-video generation when supported by the selected model.",
		example: {
			image_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA...",
		},
	});

const SEEDANCE_2_MAX_REFERENCE_IMAGES = 9;
const DEFAULT_MAX_REFERENCE_IMAGES = 3;
const ALIBABA_WAN3_MAX_REFERENCE_IMAGES = 10;
const META_MAX_REFERENCE_IMAGES = 20;
// Seedance 2.5 and 2.6 take 30 reference images, 10 videos and 10 audio clips.
// Per-provider checks enforce lower limits.
const MAX_REFERENCE_IMAGES = 30;
const MAX_REFERENCE_MEDIA = 10;
const DEFAULT_MAX_REFERENCE_VIDEOS = 3;
/** Bound on DNS validation of input video URLs before their scan. */
const VIDEO_URL_VALIDATION_TIMEOUT_MS = 5_000;
const GEMINI_OMNI_MAX_SOURCE_VIDEO_SECONDS = 10;

const videoReferenceImagesSchema = z
	.array(videoImageInputSchema)
	.min(1)
	.max(MAX_REFERENCE_IMAGES);

const referenceVideoUrlSchema = z
	.string()
	.url()
	.refine((value) => /^https:\/\//i.test(value), {
		message: "Reference video URL must be an HTTPS URL",
	});

const videoReferenceVideoInputSchema = z
	.union([
		referenceVideoUrlSchema,
		z.object({
			video_url: referenceVideoUrlSchema,
		}),
	])
	.openapi({
		description:
			"Reference video input for omni-reference video generation. Must be a publicly reachable HTTPS URL; base64 data URLs are not supported for videos.",
		example: {
			video_url: "https://example.com/reference-motion.mp4",
		},
	});

const videoReferenceVideosSchema = z
	.array(videoReferenceVideoInputSchema)
	.min(1)
	.max(MAX_REFERENCE_MEDIA);

const referenceAudioUrlSchema = z
	.string()
	.url()
	.refine((value) => /^https:\/\//i.test(value), {
		message: "Reference audio URL must be an HTTPS URL",
	});

const videoReferenceAudioInputSchema = z
	.union([
		referenceAudioUrlSchema,
		z.object({
			audio_url: referenceAudioUrlSchema,
		}),
	])
	.openapi({
		description:
			"Reference audio input for omni-reference video generation. Must be a publicly reachable HTTPS URL; base64 data URLs are not supported for audio.",
		example: {
			audio_url: "https://example.com/reference-track.mp3",
		},
	});

const videoReferenceAudiosSchema = z
	.array(videoReferenceAudioInputSchema)
	.min(1)
	.max(MAX_REFERENCE_MEDIA);

const sourceVideoUrlSchema = z
	.string()
	.url()
	.refine((value) => /^https:\/\//i.test(value), {
		message: "Source video URL must be an HTTPS URL",
	});

const videoSourceVideoInputSchema = z
	.union([
		sourceVideoUrlSchema,
		z.object({
			video_url: sourceVideoUrlSchema,
		}),
	])
	.openapi({
		description:
			"LLMGateway extension. Source video (up to 10 seconds) to edit or extend, see video_task. Must be a publicly reachable HTTPS URL. Currently only supported on google-ai-studio Gemini Omni models.",
		example: {
			video_url: "https://example.com/source.mp4",
		},
	});

const MAX_CALLBACK_FIELD_LENGTH = 8192;
const callbackFieldTooLong = `Must be at most ${MAX_CALLBACK_FIELD_LENGTH} characters`;

const createVideoRequestSchema = z
	.object({
		model: z.string().default("veo-3.1-generate-preview").openapi({
			description:
				"Video model ID, optionally prefixed with its provider. New videos default to veo-3.1-generate-preview. With draft_id, specify the model that created the draft.",
			example: "veo-3.1-generate-preview",
		}),
		prompt: z.string().min(1).optional().openapi({
			description:
				"Text prompt. Optional with Kling 4.5 Preview frame inputs. Omit with draft_id.",
			example:
				"A cinematic drone shot flying through a neon-lit futuristic city at night",
		}),
		size: z.string().optional().openapi({
			description:
				"Output resolution in OpenAI widthxheight format. Supported values depend on the selected model. Defaults to 1280x720 or the closest supported landscape size. Kling 4.5 Preview defaults to 1920x1080, or 848x480 for a draft.",
			example: "1280x720",
		}),
		callback_url: z
			.string()
			.max(MAX_CALLBACK_FIELD_LENGTH, callbackFieldTooLong)
			.url()
			.optional()
			.openapi({
				description:
					"LLMGateway extension. When set, a signed webhook is delivered after the job reaches a terminal state.",
				example: "https://example.com/webhooks/video",
			}),
		callback_secret: z
			.string()
			.min(1)
			.max(MAX_CALLBACK_FIELD_LENGTH, callbackFieldTooLong)
			.optional()
			.openapi({
				description:
					"LLMGateway extension. Shared secret used to sign webhook deliveries with HMAC-SHA256.",
				example: "whsec_test_secret",
			}),
		input_reference: z
			.union([videoImageInputSchema, videoReferenceImagesSchema])
			.optional()
			.openapi({
				description:
					"Reference image input alias. Accepts HTTPS URLs or base64 data URLs and routes to provider-specific image-guided video generation when supported.",
			}),
		last_frame: videoImageInputSchema.optional().openapi({
			description:
				"Optional ending frame for frame-to-video generation. Requires image except on Kling 4.5 Preview.",
			example: {
				image_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA...",
			},
		}),
		seconds: z
			.number()
			.int()
			.min(-1)
			.refine((seconds) => seconds !== 0, "seconds must be -1 or at least 1")
			.optional()
			.openapi({
				description:
					"Output duration in seconds. Required unless draft_id is set or the model is Kling 4.5 Preview (default 10). -1 lets the model pick the length; only ByteDance Seedance 2.5 and 2.6 accept it, and credits are reserved for the model's maximum duration.",
				example: 8,
			}),
		draft: z.boolean().optional().openapi({
			description:
				"LLMGateway extension. Render a 480p draft for later completion at 1080p (Kling 4.5 Preview) or 1080p or 4K (Seedance 2.5).",
			example: true,
		}),
		draft_id: z.string().min(1).optional().openapi({
			description:
				"LLMGateway extension. ID of a completed draft video from this project to render at size (1080p or 4K). The draft supplies all inputs and duration. Kling 4.5 Preview completes at 1080p only; omit prompt and seconds.",
			example: "video_draft_id",
		}),
		audio: z.boolean().optional().openapi({
			description:
				"Whether the generated video should include audio. Defaults to true when the model can generate audio, otherwise false.",
			example: true,
		}),
		reasoning_effort: z.enum(["low", "high"]).optional().openapi({
			description: "FLUX 3 Max reasoning effort. Defaults to high.",
		}),
		seed: z.number().int().min(-1).max(2147483647).optional().openapi({
			description:
				"Seed for reproducible output; -1 picks a random one. ByteDance Seedance 2.x only.",
			example: 42,
		}),
		n: z.number().int().optional(),
		image: videoImageInputSchema.optional(),
		reference_images: videoReferenceImagesSchema.optional().openapi({
			description:
				"Reference images for provider-specific asset or material-guided video generation. ByteDance Seedance 2.5 and 2.6 accept up to 30, Meta Muse Video 2 up to 20, Seedance 2.5 Flash, 2.6 Flash and Alibaba Wan 3.0 up to 10, the Seedance 2.0 series up to 9; other providers accept up to 3.",
			example: [
				{
					image_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA...",
				},
			],
		}),
		reference_videos: videoReferenceVideosSchema.optional().openapi({
			description:
				"Reference videos (HTTPS URLs) for omni-reference video generation. Supported on ByteDance Seedance 2.x (up to 10 on Seedance 2.5 and 2.6, 5 on 2.5 Flash and 2.6 Flash, 3 on the 2.0 series) and Gemini Omni (up to 3) and can be combined with reference_images.",
			example: [
				{
					video_url: "https://example.com/reference-motion.mp4",
				},
			],
		}),
		video: videoSourceVideoInputSchema.optional(),
		video_task: z.enum(["edit", "extend"]).optional().openapi({
			description:
				"LLMGateway extension. What to do with `video`: `edit` (default) changes the source and keeps its length, ignoring `seconds`; `extend` appends a `seconds`-long continuation.",
			example: "extend",
		}),
		reference_audios: videoReferenceAudiosSchema.optional().openapi({
			description:
				"Reference audio clips (HTTPS URLs) for omni-reference video generation. Supported on ByteDance Seedance 2.x models (up to 10 on Seedance 2.5 and 2.6, 5 on 2.5 Flash and 2.6 Flash, 3 on the 2.0 series, which also need a reference image or video), where they can be combined with reference_images and reference_videos, and on VEED Fabric models, which take exactly one clip as the speech to lip-sync to one input_reference image.",
			example: [
				{
					audio_url: "https://example.com/reference-track.mp3",
				},
			],
		}),
		...clientSafetyIdentifierFields,
	})
	.superRefine((value, ctx) => {
		const hasCallbackUrl = value.callback_url !== undefined;
		const hasCallbackSecret = value.callback_secret !== undefined;

		if (hasCallbackUrl !== hasCallbackSecret) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message:
					"callback_url and callback_secret must either both be provided or both be omitted",
				path: hasCallbackUrl ? ["callback_secret"] : ["callback_url"],
			});
		}

		if (value.n !== undefined && value.n !== 1) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: "Only n=1 is supported for Veo 3.1 preview models",
				path: ["n"],
			});
		}

		if (
			value.size !== undefined &&
			!Object.hasOwn(SUPPORTED_VIDEO_SIZES, value.size)
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: `size must be one of ${Object.keys(SUPPORTED_VIDEO_SIZES).join(", ")}`,
				path: ["size"],
			});
		}

		const hasFrameInput =
			value.image !== undefined || value.last_frame !== undefined;
		const hasReferenceInput =
			value.reference_images !== undefined ||
			value.input_reference !== undefined ||
			value.reference_videos !== undefined ||
			value.reference_audios !== undefined;

		const klingPreview = isKling45Preview(value.model);
		if (value.draft_id === undefined) {
			for (const field of ["prompt", "seconds"] as const) {
				if (klingPreview && (field === "seconds" || hasFrameInput)) {
					continue;
				}
				if (value[field] === undefined) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						message: `${field} is required`,
						path: [field],
					});
				}
			}
		} else {
			if (
				klingPreview &&
				(value.prompt !== undefined || value.seconds !== undefined)
			) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message:
						"Kling 4.5 Preview reuses the draft's prompt and duration; omit prompt and seconds",
					path: ["draft_id"],
				});
			}
			if (value.draft === true) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message: "draft cannot be combined with draft_id",
					path: ["draft"],
				});
			}
			if (
				hasFrameInput ||
				hasReferenceInput ||
				value.video !== undefined ||
				value.audio !== undefined ||
				value.seed !== undefined
			) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message:
						"draft_id reuses the draft's inputs, seed and audio; omit image, last_frame, references, video, seed and audio",
					path: ["draft_id"],
				});
			}
		}

		if (
			!klingPreview &&
			value.last_frame !== undefined &&
			value.image === undefined
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: "last_frame requires image to also be provided",
				path: ["last_frame"],
			});
		}

		if (
			value.reference_images !== undefined &&
			value.input_reference !== undefined
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message:
					"Only one of reference_images or input_reference can be provided for a video request",
				path: ["reference_images"],
			});
		}

		if (value.video_task !== undefined && value.video === undefined) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: "video_task requires video to also be provided",
				path: ["video_task"],
			});
		}

		if (value.video !== undefined && (hasFrameInput || hasReferenceInput)) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message:
					"A source video cannot be combined with frame or reference inputs",
				path: ["video"],
			});
		}

		if (hasFrameInput && hasReferenceInput) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message:
					"Frame inputs (image/last_frame) cannot be combined with reference image inputs",
				path: ["image"],
			});
		}
	});

const videoErrorSchema = z.object({
	code: z.string().optional(),
	message: z.string(),
	details: z.unknown().optional(),
});

const videoContentSchema = z.array(
	z.object({
		type: z.literal("video"),
		url: z.string().url(),
		mime_type: z.string().nullable().optional(),
	}),
);

const videoResponseSchema = z.object({
	id: z.string(),
	object: z.literal("video"),
	model: z.string(),
	status: z.enum([
		"queued",
		"in_progress",
		"completed",
		"failed",
		"canceled",
		"expired",
	]),
	progress: z.number().int().min(0).max(100).nullable(),
	created_at: z.number(),
	completed_at: z.number().nullable(),
	expires_at: z.number().nullable(),
	error: videoErrorSchema.nullable(),
	content: videoContentSchema.optional(),
	usage: z
		.object({
			cost: z.number(),
			cost_details: z.object({
				video_output_cost: z.number(),
				image_input_cost: z.number(),
			}),
		})
		.optional()
		.openapi({
			description:
				"Billed cost in USD. Present once the job reaches a terminal status and has been billed.",
		}),
});

const createVideo = createRoute({
	operationId: "v1_videos_create",
	summary: "Create video",
	description:
		"Creates a new asynchronous video generation job using an OpenAI-compatible request format.",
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
					schema: createVideoRequestSchema,
				},
			},
		},
	},
	responses: {
		200: {
			headers: rateLimitHeaders,
			content: {
				"application/json": {
					schema: videoResponseSchema,
				},
			},
			description: "Video job created.",
		},
		...standardErrorResponses(),
	},
});

const getVideo = createRoute({
	operationId: "v1_videos_retrieve",
	summary: "Retrieve video",
	description: "Retrieves the current state of a video generation job.",
	method: "get",
	path: "/{video_id}",
	security: [
		{
			bearerAuth: [],
		},
	],
	request: {
		params: z.object({
			video_id: z.string(),
		}),
	},
	responses: {
		200: {
			headers: rateLimitHeaders,
			content: {
				"application/json": {
					schema: videoResponseSchema,
				},
			},
			description: "Video job state.",
		},
		...standardErrorResponses(),
	},
});

const videoRangeRequestHeaders = z.object({
	range: z
		.string()
		.optional()
		.openapi({ description: "Requested byte range for playback or seeking." }),
	"if-range": z.string().optional().openapi({
		description: "Return the range only if the upstream validator matches.",
	}),
});
const videoRangeResponses = {
	206: {
		description: "Partial video bytes.",
		headers: z.object({
			"Content-Range": z.string(),
			"Accept-Ranges": z.string(),
		}),
		content: {
			"video/mp4": { schema: z.string().openapi({ format: "binary" }) },
			"application/octet-stream": {
				schema: z.string().openapi({ format: "binary" }),
			},
		},
	},
	416: {
		description: "The requested byte range is not satisfiable.",
		headers: z.object({ "Content-Range": z.string() }),
	},
};

const getVideoContent = createRoute({
	operationId: "v1_videos_content",
	summary: "Video content",
	description:
		"Streams the generated video content once the job has completed successfully.",
	method: "get",
	path: "/{video_id}/content",
	security: [
		{
			bearerAuth: [],
		},
	],
	request: {
		headers: videoRangeRequestHeaders,
		params: z.object({
			video_id: z.string(),
		}),
	},
	responses: {
		200: {
			headers: rateLimitHeaders,
			content: {
				"video/mp4": {
					schema: z.any(),
				},
				"application/octet-stream": {
					schema: z.any(),
				},
			},
			description: "Video bytes.",
		},

		...standardErrorResponses(),
		...videoRangeResponses,
	},
});

const getVideoLogContent = createRoute({
	operationId: "v1_videos_log_content",
	summary: "Video log content",
	description:
		"Streams generated video content through a gateway-managed proxy URL keyed by log ID.",
	method: "get",
	path: "/logs/{log_id}/content",
	request: {
		headers: videoRangeRequestHeaders,
		params: z.object({
			log_id: z.string(),
		}),
		query: z.object({
			token: z.string().min(1).optional(),
		}),
	},
	responses: {
		200: {
			headers: rateLimitHeaders,
			content: {
				"video/mp4": {
					schema: z.any(),
				},
				"application/octet-stream": {
					schema: z.any(),
				},
			},
			description: "Video bytes.",
		},

		...standardErrorResponses(),
		...videoRangeResponses,
	},
});

type VideoJobRecord = InferSelectModel<typeof tables.videoJob>;

interface RequestContext {
	apiKey: GatewayApiKey;
	project: InferSelectModel<typeof tables.project>;
	organization: InferSelectModel<typeof tables.organization>;
	wallet: InferSelectModel<typeof tables.wallet> | null;
	requestId: string;
	routingCfg: ResolvedRoutingConfig;
}

interface ProviderContext {
	providerId: Provider;
	baseUrl: string;
	/** BYOK base URL; set means the upstream connection gets the SSRF guard. */
	tenantBaseUrl: string | null;
	token: string;
	requestId: string;
	usedMode: "api-keys" | "credits";
	configIndex: number | null;
	envSources?: ReturnType<typeof videoEnvSources>;
	reserveKeyRequest?: ReturnType<typeof prepareProviderKeyReservation>;
	/**
	 * Managed credential serving this job, when one did. Persisted on the job
	 * so polling and content retrieval re-use the exact same credential.
	 */
	managedProviderKeyId?: string;
	/**
	 * BYOK provider key that created the job. Polls and content retrieval
	 * prefer it, falling back to the org's other active keys once it is gone.
	 */
	providerKeyId?: string;
	/**
	 * That key named as its owner sees it, for the routing view. BYOK only —
	 * providerKeyLabel() returns undefined for a platform credential.
	 */
	providerKeyLabel?: string;
	/**
	 * Whether this credential forwards LLM Gateway's organization identifier
	 * upstream: platform credentials do unless the managed key opts out, BYOK
	 * never does.
	 */
	forwardsSafetyIdentifier?: boolean;
	vertexProjectId?: string;
	vertexRegion?: string;
	vertexTokenType?: VertexTokenType;
}

/**
 * Credentials a video submission already failed on, skipped when it rotates to
 * another key of the same provider.
 */
interface VideoKeyExclusions {
	providerKeyIds?: ReadonlySet<string>;
	envIndices?: ReadonlySet<number>;
}

interface VideoKeySelection {
	organizationId: string;
	model: string;
	variant: EnvVarVariant | undefined;
	rateLimitExemption: ProviderKeyRateLimitExemption;
}

/**
 * Resolve the Vertex token type for video requests so the upstream call can
 * choose between `?key=` (API key) and `Authorization: Bearer` (OAuth2).
 * Database-backed credentials — an organization's BYOK key or a managed
 * credential — resolve from their own settings with env skipped; env-backed
 * tokens resolve from the `LLM_GOOGLE_VERTEX_TOKEN_TYPE` env var.
 */
function resolveVideoVertexTokenType(
	providerId: Provider,
	providerKey: InferSelectModel<typeof tables.providerKey> | undefined,
	configIndex: number | null,
	variant?: EnvVarVariant,
	managedKey?: InferSelectModel<typeof tables.providerKey>,
): VertexTokenType | undefined {
	if (providerId !== "google-vertex") {
		return undefined;
	}
	const databaseKeyOptions = providerKey
		? (providerKey.options ?? undefined)
		: managedCredentialOptions(managedKey);
	return providerKey || managedKey
		? resolveVertexTokenType(providerId, databaseKeyOptions, undefined, true)
		: resolveVertexTokenType(
				providerId,
				undefined,
				configIndex ?? undefined,
				false,
				variant,
			);
}

interface ResolvedVideoExecution {
	providerMapping: ProviderModelMapping;
	providerContext: ProviderContext;
	upstreamModelName: string;
	routingMetadata?: RoutingMetadata;
	orderedMappings: ProviderModelMapping[];
}

interface ParsedVideoRequest {
	rawBody: unknown;
	request: z.infer<typeof createVideoRequestSchema>;
}

/** A create request with the fields a draft_id request reuses filled in. */
type CreateVideoRequest = z.infer<typeof createVideoRequestSchema> & {
	prompt: string;
	seconds: number;
};

/** Render a 480p draft or complete it at a higher resolution. */
type VideoDraftOptions =
	| { mode: "draft" }
	| {
			mode: "finalize";
			upstreamId: string;
			durationSeconds: number;
			includeAudio: boolean;
			hasVideoInput: boolean;
	  };

/** Output resolutions a draft can be rendered at again. */
const VIDEO_DRAFT_FINAL_RESOLUTIONS: ReadonlySet<string> = new Set([
	"1080p",
	"4k",
]);

interface VideoDraft {
	job: VideoJobRecord;
	hasImageInput: boolean;
	verifiedPolicy: unknown;
	aspectRatio?: string;
	durationSeconds: number;
	includeAudio: boolean;
	hasVideoInput: boolean;
	referenceVideoCount: number;
}

type VideoImageInput = z.infer<typeof videoImageInputSchema>;
interface ProcessedVideoImageInput {
	bytesBase64Encoded: string;
	mimeType: string;
}

type VideoInputMode = "none" | "frames" | "reference" | "source" | "draft";

function getFormattedRequestedVideoModel(
	normalizedModel: string,
	requestedProvider: string | undefined,
): string {
	return requestedProvider
		? `${requestedProvider}/${normalizedModel}`
		: normalizedModel;
}

function getFormattedUsedVideoModel(provider: Provider, model: string): string {
	return `${provider}/${model}`;
}

function getVideoImageFileExtension(mimeType: string): string {
	switch (mimeType) {
		case "image/jpeg":
			return "jpg";
		case "image/webp":
			return "webp";
		case "image/gif":
			return "gif";
		case "image/png":
		default:
			return "png";
	}
}

/**
 * Pre-charge estimate for a credits-billed video job. Video bills only at
 * worker finalization, minutes after submission — without an up-front figure,
 * a burst of submissions would all pass the credit and spend-cap gates
 * together and overshoot by however many jobs fit in the async window. The
 * estimate gates submission against the org's available credits, is recorded
 * against the spend counters, stamped on the job
 * (`llmgateway_reserved_spend_usd`), and reconciled to the actual billed cost
 * when the worker finalizes.
 */
function estimateVideoSpendUsd(
	mapping: ProviderModelMapping,
	resolution: string,
	durationSeconds: number,
	inputImageCount: number,
	inputVideoDurationSeconds = 0,
): number {
	return estimateVideoCostUsd(
		mapping,
		resolution,
		durationSeconds,
		inputImageCount,
		inputVideoDurationSeconds,
	);
}

// Reservations of jobs the worker has not finalized yet still count against
// the credits of their payer, the org or an end-user wallet (the job row is the
// reservation: finalization stamps logId). Bounded to the worker's job lifetime
// so a stuck row cannot block a payer forever.
const PENDING_VIDEO_RESERVATION_WINDOW_MS = 2 * 60 * 60 * 1000;

async function getPendingVideoReservationUsd(
	database: Pick<typeof db, "select">,
	organizationId: string,
	walletId: string | undefined,
): Promise<number> {
	const [row] = await database
		.select({
			total: sql<string>`coalesce(sum((${tables.videoJob.upstreamCreateResponse} ->> 'llmgateway_reserved_spend_usd')::numeric), 0)`,
		})
		.from(tables.videoJob)
		.where(
			and(
				eq(tables.videoJob.organizationId, organizationId),
				eq(tables.videoJob.usedMode, "credits"),
				isNull(tables.videoJob.logId),
				walletId
					? eq(tables.videoJob.endCustomerWalletId, walletId)
					: isNull(tables.videoJob.endCustomerWalletId),
				or(
					gt(
						tables.videoJob.createdAt,
						new Date(Date.now() - PENDING_VIDEO_RESERVATION_WINDOW_MS),
					),
					and(
						eq(tables.videoJob.usedProvider, "bytedance"),
						or(
							sql`${tables.videoJob.upstreamStatusResponse} ->> 'llmgateway_billing_pending' = 'true'`,
							sql`${tables.videoJob.upstreamStatusResponse} ->> 'llmgateway_billing_quarantined' = 'true'`,
							sql`${tables.videoJob.upstreamStatusResponse} ->> 'llmgateway_billing_fallback' = 'true'`,
						),
					),
				),
			),
		);
	return Number(row?.total ?? 0) || 0;
}

/**
 * The wallet's balance less the finished videos it has not paid for yet: the
 * worker debits it a moment after it finalizes a job. Its other requests hold
 * `otherHoldsUsd`, read before, so a debit in between is never missed.
 */
async function getAvailableWalletUsd(
	database: Pick<typeof db, "select">,
	wallet: { id: string; projectId: string },
	otherHoldsUsd: Decimal,
): Promise<string> {
	const heldUsd = sql`${tables.videoJob.upstreamCreateResponse} ->> ${VIDEO_WALLET_DEBIT_PENDING_KEY}`;
	const [finished] = await database
		.select({ total: sql<string>`coalesce(sum((${heldUsd})::numeric), 0)` })
		.from(tables.videoJob)
		.where(
			and(
				eq(tables.videoJob.projectId, wallet.projectId),
				gt(
					tables.videoJob.createdAt,
					new Date(Date.now() - PENDING_VIDEO_RESERVATION_WINDOW_MS),
				),
				eq(tables.videoJob.endCustomerWalletId, wallet.id),
				sql`${heldUsd} is not null`,
			),
		);
	const [current] = await database
		.select({ balance: tables.wallet.balance })
		.from(tables.wallet)
		.where(eq(tables.wallet.id, wallet.id))
		.limit(1);
	return new Decimal(current?.balance ?? 0)
		.minus(finished.total)
		.minus(otherHoldsUsd)
		.toString();
}

interface VideoCreditShortfall {
	requiredUsd: number;
	availableUsd: number;
	pendingUsd: number;
}

/**
 * The payer must hold the job's estimated cost (never less than the flat
 * minimum) beyond what its still-running video jobs already reserve.
 */
function getVideoCreditShortfall(
	organization: InferSelectModel<typeof tables.organization>,
	estimatedUsd: number,
	pendingUsd: number,
): VideoCreditShortfall | null {
	const requiredUsd = Math.max(MIN_VIDEO_GENERATION_BALANCE, estimatedUsd);
	const availableUsd =
		getAvailableCredits(organization).totalAvailableCredits - pendingUsd;
	return availableUsd < requiredUsd
		? { requiredUsd, availableUsd, pendingUsd }
		: null;
}

function formatUsd(value: number): string {
	return `$${Math.max(0, value).toFixed(2)}`;
}

function getInsufficientVideoGenerationBalanceError(
	shortfall: VideoCreditShortfall,
	payer: "organization" | "wallet",
): HTTPException {
	const reserved =
		shortfall.pendingUsd > 0
			? ` after ${formatUsd(shortfall.pendingUsd)} reserved for videos still in progress`
			: "";
	return new HTTPException(402, {
		message: `Video generation requires an estimated ${formatUsd(shortfall.requiredUsd)} in available credits for this request (minimum ${formatUsd(MIN_VIDEO_GENERATION_BALANCE)}), but your ${payer} has ${formatUsd(shortfall.availableUsd)} available${reserved}. Please add credits and try again.`,
	});
}

function isNoFallbackEnabled(c: Context): boolean {
	return (
		c.req.raw.headers.get("x-no-fallback") === "true" ||
		c.req.raw.headers.get("x-no-fallback") === "1"
	);
}

// The shared parser, so this and the read-access check select the same key.
function extractToken(c: Context): string {
	const token = parseApiToken(c);
	if (token) {
		return token;
	}

	throw new HTTPException(401, {
		message:
			"Unauthorized: No API key provided. Expected 'Authorization: Bearer your-api-token' header or 'x-api-key: your-api-token' header",
	});
}

async function requireRequestContext(
	c: Context,
	// Retrieving a job adds no spend, so an exhausted project budget must not
	// lock its owner out of videos already paid for.
	{ enforceProjectBudget = true }: { enforceProjectBudget?: boolean } = {},
): Promise<RequestContext> {
	const token = extractToken(c);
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

	if (!apiKey.endUserSession) {
		await getAuthenticatedReadAccess(c);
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
	if (enforceProjectBudget) {
		await assertProjectWithinBudget(baseProject, apiKey);
	}

	const baseOrganization = await findOrganizationById(
		baseProject.organizationId,
	);
	if (!baseOrganization) {
		throw new HTTPException(500, {
			message: "Could not find organization",
		});
	}

	assertOrganizationUsable(baseOrganization);

	// LLM SDK: ephemeral end-user sessions bill the bound wallet. No-op
	// for normal keys.
	const { project, organization, wallet } = await applyEndUserSession(
		c,
		apiKey,
		baseProject,
		baseOrganization,
	);

	const requestId = c.req.header("x-request-id")?.trim() || shortid(40);
	const routingCfg = await getResolvedRoutingConfig(
		project.id,
		organization,
		organization.kind,
	);

	return {
		apiKey,
		project,
		organization,
		wallet,
		requestId,
		routingCfg,
	};
}

function getVideoModel(model: string): {
	normalizedModel: string;
	requestedProvider: string | undefined;
} {
	const now = new Date();
	const allVideoModels = models.filter((modelInfo) =>
		modelInfo.providers.some(
			(provider) => (provider as ProviderModelMapping).videoGenerations,
		),
	);
	const supportedVideoModels = allVideoModels
		.map((modelInfo) => ({
			...modelInfo,
			providers: modelInfo.providers.filter(
				(provider) =>
					(provider as ProviderModelMapping).videoGenerations &&
					!(
						(provider as ProviderModelMapping).deactivatedAt &&
						now > (provider as ProviderModelMapping).deactivatedAt!
					),
			),
		}))
		.filter((modelInfo) => modelInfo.providers.length > 0);
	const exactMatch = supportedVideoModels.find(
		(modelInfo) => modelInfo.id === model,
	);
	if (exactMatch) {
		return {
			normalizedModel: model,
			requestedProvider: undefined,
		};
	}

	const exactDeactivatedMatch = allVideoModels.find(
		(modelInfo) => modelInfo.id === model,
	);
	if (exactDeactivatedMatch) {
		throw new HTTPException(410, {
			message: `Model ${model} has been deactivated and is no longer available`,
		});
	}

	for (const modelInfo of supportedVideoModels) {
		for (const provider of modelInfo.providers as readonly ProviderModelMapping[]) {
			if (!provider.videoGenerations) {
				continue;
			}

			const prefixedModel = `${provider.providerId}/${modelInfo.id}`;
			if (model === prefixedModel) {
				return {
					normalizedModel: modelInfo.id,
					requestedProvider: provider.providerId,
				};
			}
		}
	}

	for (const modelInfo of allVideoModels) {
		for (const provider of modelInfo.providers as readonly ProviderModelMapping[]) {
			if (!provider.videoGenerations) {
				continue;
			}

			const prefixedModel = `${provider.providerId}/${modelInfo.id}`;
			if (model === prefixedModel) {
				throw new HTTPException(410, {
					message: `Model ${model} has been deactivated and is no longer available`,
				});
			}
		}
	}

	throw new HTTPException(400, {
		message:
			"Unsupported video model. Use a video-capable model from /v1/models, optionally prefixed with a configured provider like openai/ or google-vertex/.",
	});
}

function isSupportedVideoSize(size: string): size is SupportedVideoSize {
	return Object.hasOwn(SUPPORTED_VIDEO_SIZES, size);
}

function getVideoSizeConfig(size: string): VideoSizeConfig {
	if (!isSupportedVideoSize(size)) {
		throw new HTTPException(400, {
			message: `size must be one of ${Object.keys(SUPPORTED_VIDEO_SIZES).join(", ")}`,
		});
	}
	return SUPPORTED_VIDEO_SIZES[size];
}

function isSoraVideoModelName(externalId: string): boolean {
	return externalId === "sora-2" || externalId === "sora-2-pro";
}

function isBytedanceSeedance2Model(externalId: string): boolean {
	return (
		externalId === "dreamina-seedance-2-0-260128" ||
		externalId === "dreamina-seedance-2-0-fast-260128" ||
		externalId === "dreamina-seedance-2-0-mini-260615" ||
		isBytedanceSeedance25Model(externalId)
	);
}

// Seedance 2.6 and the 2.5 series: only ratio "adaptive" with a first frame,
// more references, and reference audio without an image or video.
function isBytedanceSeedance25Model(externalId: string): boolean {
	return (
		externalId === "dreamina-seedance-2-6-261215" ||
		externalId === "dreamina-seedance-2-6-flash-261215" ||
		externalId === "dreamina-seedance-2-5-260628" ||
		externalId === "dreamina-seedance-2-5-flash-261115"
	);
}

// BytePlus caps reference videos and audio clips separately per model.
function getSeedanceMaxReferenceMedia(externalId: string): number {
	if (
		externalId === "dreamina-seedance-2-6-261215" ||
		externalId === "dreamina-seedance-2-5-260628"
	) {
		return 10;
	}
	if (
		externalId === "dreamina-seedance-2-6-flash-261215" ||
		externalId === "dreamina-seedance-2-5-flash-261115"
	) {
		return 5;
	}
	return 3;
}

function isGoogleVertexVideoProvider(providerId: string): boolean {
	return providerId === "google-vertex";
}

function isAtlasCloudVideoProvider(providerId: string): boolean {
	return providerId === "atlascloud";
}

function isAtlasCloudCollapsedKlingModel(externalId: string): boolean {
	return (
		externalId === "kwaivgi/kling-v3.0" ||
		externalId === "kwaivgi/kling-v3.0-pro" ||
		externalId === "kwaivgi/kling-v3.0-turbo"
	);
}

function isAtlasCloudKlingOmniModel(externalId: string): boolean {
	return externalId === "kwaivgi/kling-video-o3";
}

function isAtlasCloudLumaRayModel(externalId: string): boolean {
	return externalId === "luma/ray-3.2";
}

const KLING_PREVIEW_FRAME_LIMIT_MB = 30;

// AtlasCloud Kling 3.0 Omni reference-to-video image limits.
const KLING_OMNI_MAX_REFERENCE_IMAGES = 7;
const KLING_OMNI_MAX_REFERENCE_IMAGES_WITH_VIDEO = 4;

// HappyWan shares the Wan 3.0 request shape.
function isAlibabaWan3VideoModel(externalId: string): boolean {
	return (
		externalId === "wan3.0-video" ||
		externalId === "wan3.0-video-prime" ||
		externalId === "happywan" ||
		externalId === "happywan-prime"
	);
}

// HappyHorse serves each input mode from its own -t2v/-i2v/-r2v model.
function isAlibabaHappyHorseVideoModel(externalId: string): boolean {
	return externalId === "happyhorse-1.1" || externalId === "happyhorse-1.0";
}

function isAtlasCloudFabricModel(externalId: string): boolean {
	return (
		externalId === "veed/fabric-1.0" || externalId === "veed/fabric-1.0/fast"
	);
}

function getVideoProviderConstraintReasons(
	modelId: string,
	provider: ProviderModelMapping,
	videoSize: VideoSizeConfig,
	videoDurationSeconds: number,
	inputMode: VideoInputMode,
	inputImageCount: number,
	referenceVideoCount: number,
	referenceAudioCount: number,
	includeAudio: boolean,
): string[] {
	const reasons: string[] = [];

	if (includeAudio) {
		if (provider.supportsVideoAudio === false) {
			reasons.push(
				`audio output is not supported by ${modelId}, which generates silent video; set audio to false`,
			);
		}
	} else if (provider.supportsVideoWithoutAudio !== true) {
		reasons.push(
			`audio=false is unsupported: ${modelId} always generates audio`,
		);
	}

	if (
		provider.supportedVideoSizes?.length &&
		!provider.supportedVideoSizes.includes(videoSize.size)
	) {
		reasons.push(
			`size ${videoSize.size} is unsupported (supported sizes: ${provider.supportedVideoSizes.join(", ")})`,
		);
	}

	if (videoDurationSeconds === VIDEO_AUTO_DURATION_SECONDS) {
		if (!provider.supportsVideoAutoDuration) {
			reasons.push(
				"seconds -1 (model-picked length) is unsupported; send a duration",
			);
		}
	} else if (
		provider.supportedVideoDurationsSeconds?.length &&
		!provider.supportedVideoDurationsSeconds.includes(videoDurationSeconds)
	) {
		const supportedDurations = provider.supportedVideoDurationsSeconds
			.map((duration) => `${duration}s`)
			.join(", ");
		reasons.push(
			`duration ${videoDurationSeconds}s is unsupported (supported durations: ${supportedDurations})`,
		);
	}

	// MiniMax Hailuo serves 10s only at 768P; 1080P is 6s only.
	if (
		provider.providerId === "minimax" &&
		!isMinimaxV2VideoModel(provider.externalId) &&
		videoSize.resolution === "1080p" &&
		videoDurationSeconds !== 6
	) {
		reasons.push(
			`duration ${videoDurationSeconds}s is unsupported at ${videoSize.size} (1080p supports 6s only; use 1366x768 for longer videos)`,
		);
	}

	// Frame mode counts the start frame plus an optional last_frame.
	if (
		inputMode === "frames" &&
		inputImageCount > 1 &&
		provider.supportsVideoStartFrame === true &&
		provider.supportsVideoEndFrame === false
	) {
		reasons.push(`last_frame is not supported by ${modelId}`);
	}

	if (inputMode === "source") {
		if (!isGoogleAiStudioVideoProvider(provider.providerId)) {
			reasons.push(
				"source video edit/extend is currently only supported through google-ai-studio",
			);
		}
		return reasons;
	}

	if (
		isAtlasCloudVideoProvider(provider.providerId) &&
		isAtlasCloudFabricModel(provider.externalId)
	) {
		if (
			inputMode !== "reference" ||
			inputImageCount !== 1 ||
			referenceAudioCount !== 1 ||
			referenceVideoCount > 0
		) {
			reasons.push(
				"VEED Fabric requires exactly one input_reference image and one reference_audios clip, and no other image or video inputs",
			);
		}
		return reasons;
	}

	if (provider.providerId === "fal-ai") {
		if (provider.externalId !== "blackforestlabs/flux-3-max") {
			reasons.push("unsupported fal video model");
		}
		if (
			referenceVideoCount > 0 ||
			referenceAudioCount > 0 ||
			(inputMode === "reference" && inputImageCount !== 1)
		) {
			reasons.push(
				"FLUX 3 Max supports only a single reference image or first/last frames",
			);
		}
		return reasons;
	}

	if (provider.providerId === "alibaba") {
		if (
			inputMode !== "none" &&
			!isAlibabaWan3VideoModel(provider.externalId) &&
			!isAlibabaHappyHorseVideoModel(provider.externalId)
		) {
			reasons.push(
				"image inputs are only supported on Alibaba Wan 3.0, HappyWan and HappyHorse video models",
			);
		}
		if (referenceVideoCount > 0 || referenceAudioCount > 0) {
			reasons.push("reference videos and audio are unsupported on alibaba");
		}
		if (
			inputMode === "reference" &&
			inputImageCount >
				(provider.maxInputImages ?? ALIBABA_WAN3_MAX_REFERENCE_IMAGES)
		) {
			reasons.push(
				`${modelId} supports at most ${provider.maxInputImages ?? ALIBABA_WAN3_MAX_REFERENCE_IMAGES} reference images`,
			);
		}
		return reasons;
	}

	if (provider.providerId === "meta") {
		if (inputMode === "frames") {
			reasons.push(
				"frame inputs are unsupported on meta; pass images as reference_images",
			);
		}
		if (referenceVideoCount > 0 || referenceAudioCount > 0) {
			reasons.push("reference videos and audio are unsupported on meta");
		}
		const maxReferenceImages =
			provider.maxInputImages ?? META_MAX_REFERENCE_IMAGES;
		if (inputMode === "reference" && inputImageCount > maxReferenceImages) {
			reasons.push(
				`${modelId} supports at most ${maxReferenceImages} reference images`,
			);
		}
		return reasons;
	}

	if (isGoogleAiStudioVideoProvider(provider.providerId)) {
		if (referenceAudioCount > 0) {
			reasons.push("reference audio is unsupported on google-ai-studio");
		}
		if (referenceVideoCount > DEFAULT_MAX_REFERENCE_VIDEOS) {
			reasons.push(
				`${modelId} supports at most ${DEFAULT_MAX_REFERENCE_VIDEOS} reference videos`,
			);
		}
		const maxReferenceImages =
			provider.maxInputImages ?? DEFAULT_MAX_REFERENCE_IMAGES;
		if (inputImageCount > maxReferenceImages) {
			reasons.push(
				`${modelId} supports at most ${maxReferenceImages} reference images`,
			);
		}
		return reasons;
	}

	if (isSoraVideoModelName(provider.externalId) && inputMode === "frames") {
		reasons.push(
			"Sora models do not support image/last_frame inputs. Use input_reference or reference_images with exactly one image.",
		);
	}

	if (!isSoraVideoModelName(provider.externalId) && inputMode === "frames") {
		if (provider.providerId === "bytedance") {
			if (!isBytedanceSeedance2Model(provider.externalId)) {
				reasons.push(
					"frame inputs are currently only supported on bytedance Seedance 2.x (seedance-2-0, seedance-2-0-fast, seedance-2-0-mini, seedance-2-5, seedance-2-5-flash, seedance-2-6, seedance-2-6-flash)",
				);
			}
		} else if (isAtlasCloudVideoProvider(provider.providerId)) {
			const isLumaRay = isAtlasCloudLumaRayModel(provider.externalId);
			const framesFollowCatalog =
				isKling45Preview(modelId) ||
				isAtlasCloudKlingOmniModel(provider.externalId) ||
				isLumaRay;
			if (isLumaRay && videoDurationSeconds !== 5) {
				reasons.push("Luma Ray only supports 5s outputs with frame inputs");
			}
			if (
				!framesFollowCatalog &&
				!isAtlasCloudCollapsedKlingModel(provider.externalId)
			) {
				reasons.push(
					"frame inputs are only supported on AtlasCloud KLING and Luma Ray video models",
				);
			}
			if (
				!framesFollowCatalog &&
				videoDurationSeconds !== 5 &&
				videoDurationSeconds !== 10
			) {
				reasons.push(
					"duration is unsupported because AtlasCloud KLING v3.0 only supports 5s and 10s outputs",
				);
			}
		} else if (
			!isGoogleVertexVideoProvider(provider.providerId) &&
			provider.providerId !== "minimax" &&
			provider.providerId !== "xai"
		) {
			reasons.push(
				"frame inputs are currently only supported through google-vertex, google-ai-studio, minimax, xai, or bytedance",
			);
		}
	}

	if (inputMode === "reference") {
		if (isSoraVideoModelName(provider.externalId)) {
			if (referenceVideoCount > 0) {
				reasons.push(
					"Sora models do not support reference videos. Use reference_images with exactly one image.",
				);
			}
			if (referenceAudioCount > 0) {
				reasons.push(
					"Sora models do not support reference audio. Use reference_images with exactly one image.",
				);
			}
			if (inputImageCount !== 1) {
				reasons.push(
					"Sora reference-image video generation supports exactly 1 input image",
				);
			}

			return reasons;
		}

		if (isAtlasCloudVideoProvider(provider.providerId)) {
			if (!isAtlasCloudKlingOmniModel(provider.externalId)) {
				reasons.push(
					"reference inputs are only supported on AtlasCloud Kling 3.0 Omni",
				);
				return reasons;
			}
			if (videoSize.resolution === "4k") {
				reasons.push(
					"reference inputs are unsupported at 4k on Kling 3.0 Omni",
				);
			}
			if (referenceAudioCount > 0) {
				reasons.push("reference audio is unsupported on Kling 3.0 Omni");
			}
			if (referenceVideoCount > 1) {
				reasons.push("Kling 3.0 Omni supports at most 1 reference video");
			}
			if (referenceVideoCount > 0 && includeAudio) {
				reasons.push(
					"Kling 3.0 Omni generates no audio with a reference video; set audio to false",
				);
			}
			const maxReferenceImages =
				referenceVideoCount > 0
					? KLING_OMNI_MAX_REFERENCE_IMAGES_WITH_VIDEO
					: KLING_OMNI_MAX_REFERENCE_IMAGES;
			if (inputImageCount > maxReferenceImages) {
				reasons.push(
					`Kling 3.0 Omni supports at most ${maxReferenceImages} reference images${referenceVideoCount > 0 ? " with a reference video" : ""}`,
				);
			}

			return reasons;
		}

		if (provider.providerId === "bytedance") {
			if (!isBytedanceSeedance2Model(provider.externalId)) {
				reasons.push(
					"reference inputs are currently only supported on bytedance Seedance 2.x (seedance-2-0, seedance-2-0-fast, seedance-2-0-mini, seedance-2-5, seedance-2-5-flash, seedance-2-6, seedance-2-6-flash)",
				);
				return reasons;
			}
			const maxReferenceImages =
				provider.maxInputImages ?? SEEDANCE_2_MAX_REFERENCE_IMAGES;
			if (inputImageCount > maxReferenceImages) {
				reasons.push(
					`${modelId} supports at most ${maxReferenceImages} reference images`,
				);
			}
			const maxReferenceMedia = getSeedanceMaxReferenceMedia(
				provider.externalId,
			);
			if (referenceVideoCount > maxReferenceMedia) {
				reasons.push(
					`${modelId} supports at most ${maxReferenceMedia} reference videos`,
				);
			}
			if (referenceAudioCount > maxReferenceMedia) {
				reasons.push(
					`${modelId} supports at most ${maxReferenceMedia} reference audio clips`,
				);
			}
			if (
				referenceAudioCount > 0 &&
				inputImageCount === 0 &&
				referenceVideoCount === 0 &&
				!isBytedanceSeedance25Model(provider.externalId)
			) {
				reasons.push(
					`${modelId} needs a reference image or video alongside reference audio`,
				);
			}

			return reasons;
		}

		if (referenceVideoCount > 0) {
			reasons.push(
				"reference videos are currently only supported on bytedance Seedance 2.x models",
			);
		}

		if (referenceAudioCount > 0) {
			reasons.push(
				"reference audio is currently only supported on bytedance Seedance 2.x models",
			);
		}

		if (inputImageCount > DEFAULT_MAX_REFERENCE_IMAGES) {
			reasons.push(
				`${modelId} supports at most ${DEFAULT_MAX_REFERENCE_IMAGES} reference images`,
			);
		}

		if (isGoogleVertexVideoProvider(provider.providerId)) {
			if (provider.externalId !== "veo-3.1-generate-001") {
				reasons.push(
					`reference images are currently only supported on ${provider.providerId}/veo-3.1-generate-preview`,
				);
			}
		} else {
			reasons.push(
				"reference images are currently only supported through google-vertex",
			);
		}

		if (videoDurationSeconds !== 8) {
			reasons.push(
				"reference images are currently only supported for 8 second outputs",
			);
		}
	}

	return reasons;
}

function formatVideoProviderConstraintSummary(
	modelId: string,
	providers: ProviderModelMapping[],
	videoSize: VideoSizeConfig,
	videoDurationSeconds: number,
	inputMode: VideoInputMode,
	inputImageCount: number,
	referenceVideoCount: number,
	referenceAudioCount: number,
	includeAudio: boolean,
): string {
	const providerReasons = providers.map((provider) => ({
		providerId: provider.providerId,
		reasons: getVideoProviderConstraintReasons(
			modelId,
			provider,
			videoSize,
			videoDurationSeconds,
			inputMode,
			inputImageCount,
			referenceVideoCount,
			referenceAudioCount,
			includeAudio,
		),
	}));

	if (providerReasons.length === 1) {
		return `Requested parameters are not supported by ${modelId}: ${providerReasons[0].reasons.join("; ")}.`;
	}

	return `Requested parameters are not supported by ${modelId}. ${providerReasons
		.map(({ providerId, reasons }) => `${providerId}: ${reasons.join("; ")}`)
		.join(". ")}.`;
}

function getCandidateVideoProviderMappings(
	modelInfo: ModelDefinition,
	requestedProvider: string | undefined,
): ProviderModelMapping[] {
	const now = new Date();
	return (modelInfo.providers as ProviderModelMapping[]).filter((provider) => {
		if (!provider.videoGenerations) {
			return false;
		}

		if (provider.deactivatedAt && now > provider.deactivatedAt) {
			return false;
		}

		if (requestedProvider && provider.providerId !== requestedProvider) {
			return false;
		}

		return true;
	});
}

function getEligibleVideoProviderMappings(
	modelInfo: ModelDefinition,
	requestedProvider: string | undefined,
	videoSize: VideoSizeConfig,
	videoDurationSeconds: number,
	inputMode: VideoInputMode,
	inputImageCount: number,
	referenceVideoCount: number,
	referenceAudioCount: number,
	includeAudio: boolean,
): ProviderModelMapping[] {
	const candidateProviders = getCandidateVideoProviderMappings(
		modelInfo,
		requestedProvider,
	);

	const matchingProviders = candidateProviders.filter((provider) => {
		return (
			getVideoProviderConstraintReasons(
				modelInfo.id,
				provider,
				videoSize,
				videoDurationSeconds,
				inputMode,
				inputImageCount,
				referenceVideoCount,
				referenceAudioCount,
				includeAudio,
			).length === 0
		);
	});

	if (matchingProviders.length === 0) {
		throw new HTTPException(400, {
			message: formatVideoProviderConstraintSummary(
				modelInfo.id,
				candidateProviders,
				videoSize,
				videoDurationSeconds,
				inputMode,
				inputImageCount,
				referenceVideoCount,
				referenceAudioCount,
				includeAudio,
			),
		});
	}

	return matchingProviders;
}

function getAtlasCloudTaskName(inputMode: VideoInputMode): string {
	if (inputMode === "draft") {
		return "draft-complete";
	}
	if (inputMode === "frames") {
		return "image-to-video";
	}

	return "text-to-video";
}

function getAtlasCloudVideoModelName(
	baseModelName: string,
	videoSize: VideoSizeConfig,
	inputMode: VideoInputMode,
): string {
	if (isAtlasCloudFabricModel(baseModelName)) {
		return `${baseModelName}/image-to-video`;
	}

	const taskName = getAtlasCloudTaskName(inputMode);
	if (
		isAtlasCloudLumaRayModel(baseModelName) ||
		baseModelName === "kwaivgi/kling-v4.5-preview"
	) {
		return `${baseModelName}/${taskName}`;
	}

	if (isAtlasCloudKlingOmniModel(baseModelName)) {
		// Omni splits into 720p (std), 1080p (pro), and 4k upstream models.
		const tier =
			videoSize.resolution === "4k"
				? "4k"
				: videoSize.resolution === "1080p"
					? "pro"
					: "std";
		const omniTask =
			inputMode === "reference" ? "reference-to-video" : taskName;
		return `${baseModelName}-${tier}/${omniTask}`;
	}

	if (
		baseModelName === "kwaivgi/kling-v3.0-turbo" ||
		baseModelName === "kwaivgi/kling-v3.0-pro"
	) {
		return `${baseModelName}/${taskName}`;
	}

	// KLING v3.0 splits into 720p (std), 1080p (pro), and 4k upstream models.
	if (videoSize.resolution === "4k") {
		return `kwaivgi/kling-v3.0-4k/${taskName}`;
	}

	if (videoSize.resolution === "1080p") {
		return `kwaivgi/kling-v3.0-pro/${taskName}`;
	}

	return `kwaivgi/kling-v3.0-std/${taskName}`;
}

function getVideoUpstreamModelName(
	providerId: Provider,
	baseModelName: string,
	videoSize: VideoSizeConfig,
	inputMode: VideoInputMode,
): string {
	switch (providerId) {
		case "atlascloud":
			return getAtlasCloudVideoModelName(baseModelName, videoSize, inputMode);
		case "bytedance":
		case "google-vertex":
		case "minimax":
		default:
			return baseModelName;
	}
}

function getVertexAspectRatio(videoSize: VideoSizeConfig): "16:9" | "9:16" {
	return videoSize.orientation === "portrait" ? "9:16" : "16:9";
}

function getVertexResolution(
	videoSize: VideoSizeConfig,
): "720p" | "1080p" | "4k" {
	switch (videoSize.resolution) {
		case "1080p":
			return "1080p";
		case "4k":
			return "4k";
		default:
			return "720p";
	}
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

/**
 * Base URLs a credential may point at and still serve Google Vertex video:
 * the provider's canonical endpoint plus whatever the deployment configured.
 * Vertex video writes its output to a bucket in the storage project, so a
 * credential aimed anywhere else cannot produce a retrievable result.
 */
function getAllowedVideoBaseUrls(providerId: Provider): Set<string> {
	const allowedBaseUrls = new Set<string>();
	const defaultBaseUrl = getDefaultVideoProviderBaseUrl(providerId);
	if (defaultBaseUrl) {
		allowedBaseUrls.add(defaultBaseUrl);
	}
	const envBaseUrl = getProviderEnvValue(providerId, "baseUrl");
	if (envBaseUrl) {
		allowedBaseUrls.add(envBaseUrl);
	}
	return allowedBaseUrls;
}

function getVideoProviderKeyFilter(
	providerId: Provider,
): ((key: { baseUrl: string | null }) => boolean) | undefined {
	if (!isGoogleVertexVideoProvider(providerId)) {
		return undefined;
	}
	const allowedBaseUrls = getAllowedVideoBaseUrls(providerId);
	return (key) => !key.baseUrl || allowedBaseUrls.has(key.baseUrl);
}

/**
 * Managed credentials that can serve video generation for a provider.
 *
 * Mirrors the constraints applied to env credentials by
 * getVideoExcludedConfigIndices and to BYOK keys by getVideoProviderKeyFilter:
 * Google Vertex video writes its output to a bucket in the storage project, so
 * a credential pointed at a different base URL or a different GCP project
 * cannot serve it.
 */
function getManagedVideoCredentialFilter(
	providerId: Provider,
): ((key: InferSelectModel<typeof tables.providerKey>) => boolean) | undefined {
	if (!isGoogleVertexVideoProvider(providerId)) {
		return undefined;
	}
	const allowedBaseUrls = getAllowedVideoBaseUrls(providerId);
	const storageProjectId = process.env.GOOGLE_CLOUD_PROJECT?.trim();
	return (key) => {
		const baseUrl = key.config?.baseUrl;
		if (baseUrl && !allowedBaseUrls.has(baseUrl)) {
			return false;
		}
		// Vertex video needs a project; a projectless credential must not win
		// selection over one that can serve the request.
		const project = key.config?.project;
		if (!project) {
			return false;
		}
		return !storageProjectId || project === storageProjectId;
	};
}

async function listManagedVideoKeys(
	providerId: Provider,
	selection: VideoKeySelection,
	pinnedKeyId?: string,
) {
	const videoFilter = getManagedVideoCredentialFilter(providerId);
	const defaultBaseUrl = getDefaultVideoProviderBaseUrl(providerId);
	return await listManagedProviderKeyCandidates(providerId, {
		organizationId: selection.organizationId,
		variant: selection.variant,
		pinnedKeyId,
		filter: (key) =>
			providerKeyAllowsModel(key.allowedModels, selection.model) &&
			Boolean(key.config?.baseUrl ?? defaultBaseUrl) &&
			(videoFilter?.(key) ?? true),
	});
}

function getVideoExcludedConfigIndices(
	providerId: Provider,
	variant: EnvVarVariant | undefined,
): ReadonlySet<number> | undefined {
	if (!isGoogleVertexVideoProvider(providerId)) {
		return undefined;
	}
	const apiKeyEnvVar =
		getVariantEnvVarName(providerId, variant) ?? getProviderEnvVar(providerId);
	if (!apiKeyEnvVar) {
		return undefined;
	}
	const apiKeyValue = process.env[apiKeyEnvVar];
	if (!apiKeyValue) {
		return undefined;
	}
	const valueCount = apiKeyValue
		.split(",")
		.map((value) => value.trim())
		.filter((value) => value.length > 0).length;
	if (valueCount === 0) {
		return undefined;
	}
	const defaultBaseUrl = getDefaultVideoProviderBaseUrl(providerId);
	const storageProjectId = process.env.GOOGLE_CLOUD_PROJECT?.trim();
	const excluded = new Set<number>();
	for (let index = 0; index < valueCount; index += 1) {
		const baseUrl = getProviderEnvValue(
			providerId,
			"baseUrl",
			index,
			undefined,
			variant,
		);
		if (baseUrl && baseUrl !== defaultBaseUrl) {
			excluded.add(index);
			continue;
		}
		if (storageProjectId) {
			const indexProjectId = getProviderEnvValue(
				providerId,
				"project",
				index,
				undefined,
				variant,
			);
			if (indexProjectId && indexProjectId !== storageProjectId) {
				excluded.add(index);
			}
		}
	}
	return excluded.size > 0 ? excluded : undefined;
}

function addRequestedVideoMetadata(
	body: Record<string, unknown>,
	videoSize: VideoSizeConfig,
): Record<string, unknown> {
	return {
		...body,
		size:
			typeof body.size === "string" && body.size.length > 0
				? body.size
				: videoSize.size,
		resolution:
			typeof body.resolution === "string" && body.resolution.length > 0
				? body.resolution
				: videoSize.resolution,
		width:
			typeof body.width === "number" && Number.isFinite(body.width)
				? body.width
				: videoSize.width,
		height:
			typeof body.height === "number" && Number.isFinite(body.height)
				? body.height
				: videoSize.height,
	};
}

const DEFAULT_VERTEX_VIDEO_REGION = "us-central1";

/**
 * Settings of a BYOK key serving video generation. The key is self-contained:
 * `LLM_*` env vars are never applied implicitly (mirrors getProviderEndpoint's
 * skipEnvVars), so the deployment's proxy or GCP project only reaches an org's
 * own key when the key itself is configured for it. Vertex output written to
 * the platform bucket is reserved for platform credentials (see
 * getVertexVideoOutputBucket), so a BYOK Vertex key always needs its own project.
 */
function resolveByokVideoProviderSettings(
	providerId: Provider,
	providerKey: InferSelectModel<typeof tables.providerKey>,
): {
	baseUrl: string | null;
	vertexProjectId?: string;
	vertexRegion?: string;
	hasVertexProject: boolean;
} {
	const baseUrl =
		providerKey.baseUrl ?? getDefaultVideoProviderBaseUrl(providerId);
	if (!isGoogleVertexVideoProvider(providerId)) {
		return { baseUrl, hasVertexProject: true };
	}
	const vertexProjectId = providerKey.options?.google_vertex_project_id;
	return {
		baseUrl,
		vertexProjectId,
		vertexRegion: DEFAULT_VERTEX_VIDEO_REGION,
		hasVertexProject: Boolean(vertexProjectId),
	};
}

/**
 * Platform GCS bucket for a Vertex video attempt's output. Only platform
 * credentials (credits mode) can write to it; a BYOK key runs in the customer's
 * own GCP project, so Veo returns its output inline instead.
 */
function getVertexVideoOutputBucket(
	providerContext: Pick<ProviderContext, "usedMode">,
): string | null {
	return providerContext.usedMode === "credits"
		? getGoogleVertexVideoOutputBucket()
		: null;
}

function getVertexInlineVideoRetentionMessage(
	providerContext: Pick<ProviderContext, "usedMode">,
): string {
	return providerContext.usedMode === "api-keys"
		? "Google Vertex video generation with your own provider key returns the video inline, which requires data retention to be enabled for your organization."
		: "Google Vertex video generation requires either GCS output storage or data retention to be enabled.";
}

function prepareVideoKeyReservation(
	key: InferSelectModel<typeof tables.providerKey>,
	selection: VideoKeySelection,
) {
	return isKling45Preview(selection.model)
		? prepareProviderKeyReservation(
				key,
				selection.model,
				selection.rateLimitExemption,
			)
		: undefined;
}
function resolveByokVideoProviderContext(
	providerId: Provider,
	providerKey: InferSelectModel<typeof tables.providerKey>,
	requestId: string,
	selection: VideoKeySelection,
): ProviderContext {
	const settings = resolveByokVideoProviderSettings(providerId, providerKey);
	if (!settings.baseUrl) {
		throw new HTTPException(500, {
			message: `No base URL set for provider: ${providerId}`,
		});
	}
	if (!settings.hasVertexProject) {
		throw new HTTPException(400, {
			message: `Google Vertex video generation requires google_vertex_project_id on the provider key`,
		});
	}
	return {
		providerId,
		baseUrl: settings.baseUrl,
		tenantBaseUrl: providerKey.baseUrl ?? null,
		token: readProviderKey(providerKey),
		requestId,
		usedMode: "api-keys",
		configIndex: null,
		providerKeyId: providerKey.id,
		reserveKeyRequest: prepareVideoKeyReservation(providerKey, selection),
		providerKeyLabel: providerKeyLabel(providerKey),
		vertexProjectId: settings.vertexProjectId,
		vertexRegion: settings.vertexRegion,
		vertexTokenType: resolveVideoVertexTokenType(providerId, providerKey, null),
	};
}

function getByokVideoKeyFilter(providerId: Provider, model: string) {
	const filter = buildByokKeyFilter(
		model,
		getVideoProviderKeyFilter(providerId),
	);
	return (key: InferSelectModel<typeof tables.providerKey>) => {
		const settings = resolveByokVideoProviderSettings(providerId, key);
		return (
			filter(key) && Boolean(settings.baseUrl) && settings.hasVertexProject
		);
	};
}

async function resolveProviderContext(
	providerId: Provider,
	project: InferSelectModel<typeof tables.project>,
	selection: VideoKeySelection,
	requestId: string,
	exclusions: VideoKeyExclusions = {},
): Promise<ProviderContext> {
	if (project.mode !== "credits") {
		const { organizationId, model, rateLimitExemption } = selection;
		const filter = getByokVideoKeyFilter(providerId, model);
		const providerKey = await findProviderKey(
			organizationId,
			providerId,
			model,
			exclusions.providerKeyIds,
			filter,
			rateLimitExemption,
			model,
		);
		if (providerKey) {
			return resolveByokVideoProviderContext(
				providerId,
				providerKey,
				requestId,
				selection,
			);
		}
		if (project.mode === "api-keys") {
			await assertProviderKeysNotRateLimited(organizationId, providerId, {
				model,
				filter,
				rateLimitExemption,
				excludedKeyIds: exclusions.providerKeyIds,
			});
			throw new HTTPException(400, {
				message: `No API key set for provider: ${providerId}. Please add a provider key in your settings or add credits and switch to credits or hybrid mode.`,
			});
		}
	}

	return await resolvePlatformVideoProviderContext(
		providerId,
		selection,
		requestId,
		exclusions,
	);
}

/**
 * Credential LLM Gateway itself pays for, for video generation: a managed
 * provider credential when one is configured, otherwise the provider's `LLM_*`
 * env vars. Shared by credits mode and hybrid mode's fallback so both persist
 * the same credential onto the job.
 */
async function resolvePlatformVideoProviderContext(
	providerId: Provider,
	selection: VideoKeySelection,
	requestId: string,
	exclusions: VideoKeyExclusions = {},
): Promise<ProviderContext> {
	const envVariant = selection.variant;
	const defaultBaseUrl = getDefaultVideoProviderBaseUrl(providerId);
	const videoExcludedEnvIndices = getVideoExcludedConfigIndices(
		providerId,
		envVariant,
	);
	const platformCredential = await resolvePlatformCredential(providerId, {
		...selection,
		selectionScope: selection.model,
		region: undefined,
		requiresServiceTier: false,
		excludedEnvIndices: exclusions.envIndices?.size
			? new Set([...(videoExcludedEnvIndices ?? []), ...exclusions.envIndices])
			: videoExcludedEnvIndices,
		excludedProviderKeyIds: exclusions.providerKeyIds,
		filter: getManagedVideoCredentialFilter(providerId),
	});
	const managedKey = platformCredential.managedKey;
	const configIndex = platformCredential.configIndex;

	const readSetting = (key: string, defaultValue?: string) =>
		getCredentialSetting(
			providerId,
			key,
			{ managedKey },
			{ configIndex, defaultValue, variant: envVariant },
		);

	const baseUrl = readSetting("baseUrl") ?? defaultBaseUrl;
	if (!baseUrl) {
		throw new HTTPException(500, {
			message: `Base URL environment variable is required for ${providerId} provider`,
		});
	}

	const vertexProjectId = isGoogleVertexVideoProvider(providerId)
		? readSetting("project")
		: undefined;
	const vertexRegion = isGoogleVertexVideoProvider(providerId)
		? (readSetting("region", DEFAULT_VERTEX_VIDEO_REGION) ??
			DEFAULT_VERTEX_VIDEO_REGION)
		: undefined;

	if (isGoogleVertexVideoProvider(providerId) && !vertexProjectId) {
		throw new HTTPException(500, {
			message: `${providerId} project environment variable is required for video generation`,
		});
	}

	return {
		providerId,
		baseUrl,
		tenantBaseUrl: null,
		token: platformCredential.token,
		requestId,
		usedMode: "credits",
		configIndex,
		managedProviderKeyId: managedKey?.id,
		forwardsSafetyIdentifier:
			forwardedSafetyIdentifier(managedKey, "forwarded") !== undefined,
		reserveKeyRequest:
			managedKey && prepareVideoKeyReservation(managedKey, selection),
		envSources: managedKey
			? undefined
			: videoEnvSources(providerId, envVariant),
		vertexProjectId,
		vertexRegion,
		vertexTokenType: resolveVideoVertexTokenType(
			providerId,
			undefined,
			configIndex,
			envVariant,
			managedKey,
		),
	};
}

interface TriedVideoKeys {
	providerKeyIds: Set<string>;
	envIndices: Set<number>;
}

/**
 * The same video provider on another of its credentials, after a submission
 * failed in a way another key may not: an auth rejection (a revoked or
 * misconfigured key) or a retryable upstream error, as chat's alternate-key
 * retry does. Records the failed credential in `tried` so each key is
 * attempted once; null when no untried eligible credential remains.
 */
async function resolveAlternateVideoKey(
	failed: ProviderContext,
	tried: TriedVideoKeys,
	project: InferSelectModel<typeof tables.project>,
	selection: VideoKeySelection,
	requestId: string,
): Promise<ProviderContext | null> {
	const failedKeyId = failed.providerKeyId ?? failed.managedProviderKeyId;
	if (failedKeyId) {
		tried.providerKeyIds.add(failedKeyId);
	} else if (failed.configIndex !== null) {
		tried.envIndices.add(failed.configIndex);
	}
	try {
		const next = await resolveProviderContext(
			failed.providerId,
			project,
			selection,
			requestId,
			tried,
		);
		// Two credential rows can carry the same token.
		return next.token === failed.token ? null : next;
	} catch (error) {
		// An HTTPException here means no eligible credential is left.
		if (!(error instanceof HTTPException)) {
			logger.warn("Failed to resolve an alternate video credential", {
				providerId: failed.providerId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return null;
	}
}

async function getVideoProviderAvailability(
	providerId: Provider,
	mode: RequestContext["project"]["mode"],
	selection: VideoKeySelection,
) {
	const { organizationId, model, rateLimitExemption } = selection;
	const limited: [string, number][] = [];
	const hasCapacity = async (
		keys: InferSelectModel<typeof tables.providerKey>[],
	) => {
		const capped = await getRateLimitedProviderKeys(
			keys,
			rateLimitExemption,
			model,
		);
		if (capped.size < keys.length) {
			return true;
		}
		limited.push(...capped);
		return false;
	};

	let available = false;
	if (mode !== "credits") {
		const keys = await listEligibleProviderKeys(
			organizationId,
			providerId,
			getByokVideoKeyFilter(providerId, model),
		);
		available = await hasCapacity(keys);
	}
	if (!available && mode !== "api-keys") {
		const keys = await listManagedVideoKeys(providerId, selection);
		available =
			(await hasCapacity(keys)) ||
			(!(await hasManagedProviderCredential(providerId, organizationId)) &&
				hasVideoEnvConfiguration(providerId, selection.variant));
	}
	return { providerId, available, limited };
}

function hasVideoEnvConfiguration(
	providerId: Provider,
	variant: EnvVarVariant | undefined,
): boolean {
	let env;
	try {
		env = getProviderEnv(providerId, {
			advanceRoundRobin: false,
			variant,
			excludedIndices: getVideoExcludedConfigIndices(providerId, variant),
		});
	} catch {
		return false;
	}
	const baseUrl =
		getProviderEnvValue(
			providerId,
			"baseUrl",
			env.configIndex,
			undefined,
			variant,
		) ?? getDefaultVideoProviderBaseUrl(providerId);
	if (!baseUrl) {
		return false;
	}
	if (
		isGoogleVertexVideoProvider(providerId) &&
		!getProviderEnvValue(
			providerId,
			"project",
			env.configIndex,
			undefined,
			variant,
		)
	) {
		return false;
	}
	return true;
}

async function resolveVideoExecution(
	modelInfo: ModelDefinition,
	requestedProvider: string | undefined,
	videoSize: VideoSizeConfig,
	videoDurationSeconds: number,
	inputMode: VideoInputMode,
	inputImageCount: number,
	referenceVideoCount: number,
	referenceAudioCount: number,
	includeAudio: boolean,
	project: InferSelectModel<typeof tables.project>,
	selection: VideoKeySelection,
	requestId: string,
	noFallback: boolean,
	xNoFallbackHeaderSet: boolean,
	routingCfg: ResolvedRoutingConfig,
	draftJob?: VideoJobRecord,
): Promise<ResolvedVideoExecution> {
	const { organizationId } = selection;
	const providerDiscountResolver =
		createProviderDiscountResolver(organizationId);
	const providerRoutingScoreMultiplierResolver =
		createProviderRoutingScoreMultiplierResolver();
	const videoPricing: VideoPricingContext = {
		durationSeconds:
			videoDurationSeconds === VIDEO_AUTO_DURATION_SECONDS
				? (modelInfo.maxVideoDurationSeconds ?? 0)
				: videoDurationSeconds,
		includeAudio,
		resolution:
			videoSize.resolution === "4k"
				? "4k"
				: videoSize.resolution === "1080p"
					? "1080p"
					: videoSize.resolution === "768p"
						? "768p"
						: videoSize.resolution === "720p"
							? "720p"
							: videoSize.resolution === "480p"
								? "480p"
								: videoSize.resolution === "360p"
									? "360p"
									: videoSize.resolution === "hd"
										? "hd"
										: videoSize.resolution === "2k" ||
											  videoSize.resolution === "540p"
											? videoSize.resolution
											: "default",
	};
	const eligibleMappings = getEligibleVideoProviderMappings(
		modelInfo,
		requestedProvider,
		videoSize,
		videoDurationSeconds,
		inputMode,
		inputImageCount,
		referenceVideoCount,
		referenceAudioCount,
		includeAudio,
	);
	const candidateProviderIds = new Set(
		(requestedProvider
			? eligibleMappings
			: modelInfo.providers.filter((provider) => provider.videoGenerations)
		).map((provider) => provider.providerId as Provider),
	);
	const availability = draftJob
		? []
		: await Promise.all(
				[...candidateProviderIds].map((providerId) =>
					getVideoProviderAvailability(providerId, project.mode, selection),
				),
			);
	const configuredProviders = new Set(
		draftJob
			? [draftJob.usedProvider as Provider]
			: availability
					.filter((probe) => probe.available)
					.map((probe) => probe.providerId),
	);
	const configuredEligibleMappings = eligibleMappings.filter((provider) =>
		configuredProviders.has(provider.providerId as Provider),
	);
	if (configuredEligibleMappings.length === 0) {
		const limited = availability
			.filter((probe) =>
				eligibleMappings.some(
					(mapping) => mapping.providerId === probe.providerId,
				),
			)
			.flatMap((probe) => probe.limited);
		assertVideoKeysNotRateLimited(new Map(limited));
		if (!requestedProvider && configuredProviders.size > 0) {
			throw new HTTPException(400, {
				message: formatVideoProviderConstraintSummary(
					modelInfo.id,
					modelInfo.providers.filter(
						(provider) =>
							provider.videoGenerations &&
							configuredProviders.has(provider.providerId as Provider),
					),
					videoSize,
					videoDurationSeconds,
					inputMode,
					inputImageCount,
					referenceVideoCount,
					referenceAudioCount,
					includeAudio,
				),
			});
		}
		throw new HTTPException(400, {
			message: `No configured provider is available for model ${modelInfo.id} and size ${videoSize.size}.`,
		});
	}

	let routingMetadata: RoutingMetadata | undefined;
	let orderedMappings = configuredEligibleMappings;

	if (configuredEligibleMappings.length > 1) {
		const metricsCombinations = configuredEligibleMappings.map((provider) => ({
			modelId: modelInfo.id,
			providerId: provider.providerId,
			region: provider.region,
		}));
		const metricsMap = await getProviderMetricsForRouting(
			metricsCombinations,
			routingCfg,
		);

		const cheapestResult = await getCheapestFromAvailableProviders(
			configuredEligibleMappings,
			modelInfo,
			{
				metricsMap,
				isStreaming: false,
				videoPricing,
				routingConfig: routingCfg,
				organizationId,
				providerDiscountResolver,
				providerRoutingScoreMultiplierResolver,
			},
		);
		if (cheapestResult) {
			routingMetadata = {
				...cheapestResult.metadata,
				...getNoFallbackRoutingMetadata(noFallback, xNoFallbackHeaderSet),
			};
			const orderedProviderIds = [
				cheapestResult.provider.providerId,
				...cheapestResult.metadata.providerScores
					.filter(
						(score) => score.providerId !== cheapestResult.provider.providerId,
					)
					.sort((a, b) => a.score - b.score)
					.map((score) => score.providerId),
			];
			orderedMappings = orderedProviderIds
				.map((providerId) =>
					configuredEligibleMappings.find(
						(provider) => provider.providerId === providerId,
					),
				)
				.filter((provider): provider is ProviderModelMapping =>
					Boolean(provider),
				);
		}
	}

	routingMetadata ??= {
		availableProviders: configuredEligibleMappings.map(
			(provider) => provider.providerId,
		),
		selectedProvider: orderedMappings[0].providerId,
		selectionReason: requestedProvider
			? "direct-provider-specified"
			: configuredEligibleMappings.length === 1
				? "single-provider-available"
				: "fallback-first-available",
		providerScores: await Promise.all(
			configuredEligibleMappings.map(async (provider) => {
				const { price, discount } = await getDiscountedProviderSelectionPrice(
					provider,
					modelInfo.id,
					{
						organizationId,
						videoPricing,
						providerDiscountResolver,
					},
				);

				return {
					providerId: provider.providerId,
					score: provider.providerId === orderedMappings[0].providerId ? 0 : 1,
					price: price.toNumber(),
					discount: discount.toNumber(),
				};
			}),
		),
		...getNoFallbackRoutingMetadata(noFallback, xNoFallbackHeaderSet),
	};

	const providerMapping = orderedMappings[0];
	const providerContext = draftJob
		? await resolveVideoDraftProviderContext(draftJob, requestId, selection)
		: await resolveProviderContext(
				providerMapping.providerId as Provider,
				project,
				selection,
				requestId,
			);
	return {
		providerMapping,
		providerContext,
		upstreamModelName: getVideoUpstreamModelName(
			providerMapping.providerId as Provider,
			providerMapping.externalId,
			videoSize,
			inputMode,
		),
		routingMetadata,
		orderedMappings,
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

/** `seconds: -1`: the provider picks the output length. */
const VIDEO_AUTO_DURATION_SECONDS = -1;

function getVideoDurationSeconds(
	modelInfo: ModelDefinition,
	seconds: number,
): number {
	if (seconds === VIDEO_AUTO_DURATION_SECONDS) {
		if (
			!modelInfo.providers.some(
				(provider) =>
					(provider as ProviderModelMapping).supportsVideoAutoDuration,
			)
		) {
			throw new HTTPException(400, {
				message: `seconds -1 (model-picked length) is not supported by model ${modelInfo.id}`,
			});
		}
		return seconds;
	}
	if (
		modelInfo.maxVideoDurationSeconds !== undefined &&
		seconds > modelInfo.maxVideoDurationSeconds
	) {
		throw new HTTPException(400, {
			message: `duration ${seconds}s exceeds the maximum supported duration of ${modelInfo.maxVideoDurationSeconds}s for model ${modelInfo.id}`,
		});
	}

	return seconds;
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
			return "queued";
		case "in_progress":
		case "in-progress":
		case "processing":
		case "running":
		case "generating":
			return "in_progress";
		case "completed":
		case "done":
		case "succeeded":
		case "success":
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

/**
 * The error of a create answer that is already finished. Its status can still
 * say it succeeded, so the error decides. Some providers send an empty error
 * with every status, which is none.
 */
function getFinishedVideoError(
	answer: Record<string, unknown>,
): Record<string, unknown> | null {
	const isFinished =
		answer.done === true ||
		["completed", "failed"].includes(normalizeVideoStatus(answer.status));
	const reported: unknown =
		(Array.isArray(answer.errors) && answer.errors[0]) || answer.error;
	const error =
		typeof reported === "string"
			? { message: reported }
			: (reported as Record<string, unknown> | null | undefined);
	return isFinished && (error?.code || error?.message) ? error : null;
}

function parseTimestamp(value: unknown): Date | null {
	if (value instanceof Date) {
		return value;
	}

	if (typeof value === "number" && Number.isFinite(value)) {
		return new Date(value > 1_000_000_000_000 ? value : value * 1000);
	}

	if (typeof value === "string" && value.length > 0) {
		const asNumber = Number(value);
		if (!Number.isNaN(asNumber)) {
			return new Date(
				asNumber > 1_000_000_000_000 ? asNumber : asNumber * 1000,
			);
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

function toUnixTimestamp(value: Date | null): number | null {
	return value ? Math.floor(value.getTime() / 1000) : null;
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
				toError(error),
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

function getInlineGoogleVertexVideoFromBodies(
	candidates: Array<unknown>,
): { bytesBase64Encoded: string; mimeType: string } | null {
	for (const candidate of candidates) {
		if (!candidate || typeof candidate !== "object") {
			continue;
		}

		const response =
			"response" in candidate &&
			candidate.response &&
			typeof candidate.response === "object"
				? (candidate.response as Record<string, unknown>)
				: null;
		const videos =
			response && "videos" in response && Array.isArray(response.videos)
				? response.videos
				: null;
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
			getGoogleAiStudioVideoFileNameFromJob(job) ||
			getInlineGoogleVertexVideoFromBodies([
				job.upstreamStatusResponse,
				job.upstreamCreateResponse,
			]))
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

async function storeAcceptedVideoJob(
	job: typeof tables.videoJob.$inferInsert & { id: string },
): Promise<VideoJobRecord> {
	try {
		const [created] = await db
			.insert(tables.videoJob)
			.values(toStorableRow(job))
			.returning();
		return created;
	} catch (error) {
		// The provider already works on the job, so it is stored without the parts
		// that only serve debugging before the request fails.
		logger.warn("Storing a submitted video job again without debug payload", {
			videoJobId: job.id,
			error: error instanceof Error ? error.message : String(error),
		});
		const {
			llmgateway_raw_request: _rawRequest,
			llmgateway_upstream_request: _upstreamRequest,
			...upstreamCreateResponse
		} = job.upstreamCreateResponse as Record<string, unknown>;
		const [retried] = await db
			.insert(tables.videoJob)
			.values(toStorableRow({ ...job, upstreamCreateResponse }))
			.onConflictDoNothing({ target: tables.videoJob.id })
			.returning();
		if (retried) {
			return retried;
		}
		const committed = await db.query.videoJob.findFirst({
			where: {
				id: job.id,
				projectId: job.projectId,
				organizationId: job.organizationId,
				apiKeyId: job.apiKeyId,
				requestId: job.requestId,
				usedProvider: job.usedProvider,
				upstreamId: job.upstreamId,
			},
		});
		if (!committed) {
			throw error;
		}
		return committed;
	}
}
async function serializeVideoJob(job: VideoJobRecord, logId?: string | null) {
	const contentUrl = await getPublicVideoContentUrl(job, logId);

	return {
		id: job.id,
		object: "video" as const,
		model: getFormattedUsedVideoModel(job.usedProvider as Provider, job.model),
		status: job.status,
		progress: TERMINAL_VIDEO_STATUSES.has(job.status)
			? job.status === "completed"
				? 100
				: job.progress
			: job.progress,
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

function getGoogleVertexInlineVideo(
	job: VideoJobRecord,
): { bytesBase64Encoded: string; mimeType: string } | null {
	return getInlineGoogleVertexVideoFromBodies([
		job.upstreamStatusResponse,
		job.upstreamCreateResponse,
	]);
}

// Pinned cdb/SWR TTL for video-job reads on the client poll loop. The worker
// updates job status outside cdb (no auto-invalidation), so a short fixed TTL
// keeps polls fresh while collapsing tight poll loops to one query per window.
// Defaults off under test runners: specs poll immediately after a status
// transition and a cached "queued" would make them flaky.
function videoJobCacheTtlSeconds(): number {
	const explicit = process.env.GATEWAY_VIDEO_JOB_CACHE_SECONDS;
	if (explicit !== undefined) {
		const parsed = Number(explicit);
		return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
	}
	return process.env.NODE_ENV === "test" || process.env.E2E_TEST === "true"
		? 0
		: 2;
}

// Timestamp columns that must survive the SWR mirror's JSON round trip: a
// stale-fallback row would otherwise carry ISO strings, and downstream code
// (serializeVideoJob etc.) calls .getTime() on them.
const VIDEO_JOB_DATE_FIELDS = [
	"createdAt",
	"updatedAt",
	"storageExpiresAt",
	"completedAt",
	"expiresAt",
	"lastPolledAt",
	"nextPollAt",
	"callbackDeliveredAt",
	"resultLoggedAt",
] as const;

function rehydrateVideoJobDates(job: VideoJobRecord): VideoJobRecord {
	const rehydrated = { ...job } as Record<string, unknown>;
	for (const field of VIDEO_JOB_DATE_FIELDS) {
		const value = rehydrated[field];
		if (typeof value === "string") {
			rehydrated[field] = new Date(value);
		}
	}
	return rehydrated as VideoJobRecord;
}

async function findVideoJobCached(
	swrKey: string,
	tag: string,
	where: ReturnType<typeof and> | ReturnType<typeof eq>,
): Promise<VideoJobRecord | undefined> {
	const ttl = videoJobCacheTtlSeconds();
	if (ttl <= 0) {
		// Caching disabled: plain client so not even cdb's default 60s entry
		// can serve a stale status.
		const rows = await db.select().from(tables.videoJob).where(where).limit(1);
		return rows[0];
	}
	const rows = await swrWrap(
		swrKey,
		[getTableName(tables.videoJob)],
		async () =>
			await cdb
				.select()
				.from(tables.videoJob)
				.where(where)
				.limit(1)
				.$withCache({
					tag,
					autoInvalidate: false,
					config: { ex: ttl },
				}),
	);
	return rows[0] ? rehydrateVideoJobDates(rows[0]) : undefined;
}

async function requireVideoJobForProject(
	context: RequestContext,
	videoId: string,
): Promise<VideoJobRecord> {
	const { project, organization, apiKey } = context;
	const job = await findVideoJobCached(
		`videoJob:${project.id}:${videoId}`,
		`video-job:${project.id}:${videoId}`,
		and(
			eq(tables.videoJob.id, videoId),
			eq(tables.videoJob.projectId, project.id),
		),
	);

	if (!job) {
		throw new HTTPException(404, {
			message: "Video not found",
		});
	}

	const sessionWalletId = apiKey.endCustomerWalletId;
	if (sessionWalletId && job.endCustomerWalletId !== sessionWalletId) {
		throw new HTTPException(404, {
			message: "Video not found",
		});
	}

	// Preserve historical org-only video access; the added read guard is opt-in.
	if (apiKey.providerCompliancePolicy?.enabled) {
		await assertProviderCompliant(
			organization,
			job.usedProvider,
			{
				organizationId: organization.id,
				modelId: job.model,
				apiKeyId: apiKey.id,
				model: getFormattedUsedVideoModel(job.usedProvider, job.usedModel),
			},
			apiKey,
		);
	}

	return job;
}

function getDirectVideoContentUrlFromJob(job: VideoJobRecord): string | null {
	const upstreamResponse =
		job.upstreamStatusResponse && typeof job.upstreamStatusResponse === "object"
			? (job.upstreamStatusResponse as Record<string, unknown>)
			: null;
	return upstreamResponse ? extractContentUrl(upstreamResponse) : null;
}

async function getVideoSourceUrlFromCacheOrJob(
	logId: string,
	job: VideoJobRecord,
): Promise<string | null> {
	try {
		const cachedUrl = await redisClient.get(getVideoProxyRedisKey(logId));
		if (cachedUrl) {
			return cachedUrl;
		}
	} catch (error) {
		logger.warn("Failed to read video proxy source URL from cache", {
			logId,
			error: error instanceof Error ? error.message : String(error),
		});
	}

	const sourceUrl = getDirectVideoContentUrlFromJob(job);
	if (sourceUrl) {
		await cacheVideoProxySourceUrl(logId, sourceUrl);
	}

	return sourceUrl;
}

/**
 * Map a failed content fetch (unreachable host, refused SSRF target, redirect)
 * to a 502 instead of an unhandled 500.
 */
async function fetchVideoContent(
	fetchContent: () => Promise<Response>,
): Promise<Response> {
	try {
		return await fetchContent();
	} catch (error) {
		logger.warn("Failed to fetch video content", {
			error: toError(error).message,
		});
		throw new HTTPException(502, {
			message: "Failed to fetch video content",
		});
	}
}

async function streamVideoFromUrl(
	contentUrl: string,
	requestHeaders: Headers,
	contentType?: string | null,
	signal?: AbortSignal,
): Promise<Response> {
	const upstreamResponse = await fetchVideoContent(() =>
		fetchProviderIssuedUrl(
			contentUrl,
			{ headers: videoRangeHeaders(requestHeaders), signal },
			"unlimited",
		),
	);
	return videoProxyResponse(upstreamResponse, contentType);
}

function shouldProxyDirectUpstreamVideoContent(job: VideoJobRecord): boolean {
	return (
		job.usedProvider === "openai" ||
		job.usedProvider === "minimax" ||
		job.usedProvider === "xai" ||
		job.usedProvider === "meta" ||
		getGoogleAiStudioVideoFileNameFromJob(job) !== null
	);
}

function assertVideoKeysNotRateLimited(limited: ReadonlyMap<string, number>) {
	if (limited.size > 0) {
		throw new ProviderKeyRateLimitError(
			"All eligible video credentials are at their configured rate limit. Please try again later.",
			limited,
		);
	}
}

async function assertVideoDraftKeyCapacity(
	key: InferSelectModel<typeof tables.providerKey>,
	selection: VideoKeySelection,
) {
	const limited = await getRateLimitedProviderKeys(
		[key],
		selection.rateLimitExemption,
		selection.model,
	);
	assertVideoKeysNotRateLimited(limited);
}

async function findManagedDraftKey(
	provider: Provider,
	pinnedKeyId: string,
	selection: VideoKeySelection,
) {
	const [key] = await listManagedVideoKeys(provider, selection, pinnedKeyId);
	if (!key) {
		throw new HTTPException(400, {
			message: "The credential that created this draft is unavailable",
		});
	}
	return key;
}

async function resolveVideoJobProviderContext(
	job: VideoJobRecord,
	draftSelection?: VideoKeySelection,
): Promise<{
	providerId: Provider;
	baseUrl: string;
	token: string;
	requestId: string;
	configIndex?: number;
	envSources?: ReturnType<typeof videoEnvSources>;
	reserveKeyRequest?: ProviderContext["reserveKeyRequest"];
	/** Set when the base URL may be tenant-supplied (BYOK). */
	tenantBaseUrl: string | null;
}> {
	const providerId = job.usedProvider as Provider;
	const defaultBaseUrl = getDefaultVideoProviderBaseUrl(providerId);
	const binding = videoCredentialBinding(job);

	if (job.usedMode === "api-keys") {
		const keys = await listEligibleProviderKeys(
			job.organizationId,
			providerId,
			draftSelection
				? getByokVideoKeyFilter(providerId, job.model)
				: getVideoProviderKeyFilter(providerId),
		);
		const creatingKey = keys.find((key) => key.id === job.providerKeyId);
		if ((draftSelection || binding) && !creatingKey) {
			throw new HTTPException(400, {
				message: "The API key that created this draft is unavailable",
			});
		}
		const providerKey = creatingKey ?? keys[0];
		if (!providerKey) {
			throw new HTTPException(400, {
				message: `No API key set for provider: ${providerId}`,
			});
		}

		const { baseUrl } = resolveByokVideoProviderSettings(
			providerId,
			providerKey,
		);
		if (!baseUrl) {
			throw new HTTPException(400, {
				message: `No base URL set for provider: ${providerId}`,
			});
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
			throw new HTTPException(400, {
				message: "The credential that created this draft is unavailable",
			});
		}
		if (draftSelection) {
			await assertVideoDraftKeyCapacity(providerKey, draftSelection);
		}
		return {
			providerId,
			baseUrl,
			token,
			requestId: job.requestId,
			tenantBaseUrl: baseUrl,
			reserveKeyRequest:
				draftSelection &&
				prepareVideoKeyReservation(providerKey, draftSelection),
		};
	}

	// Polls/content retrieval must use the same credential as job creation:
	// some providers scope job visibility to the creating API key. A managed
	// credential is pinned by id on the job; env credentials are re-resolved
	// with the same variant so an enterprise/plan org's job created with a
	// variant override is also polled with it.
	if (job.managedProviderKeyId) {
		const managedKey = draftSelection
			? await findManagedDraftKey(
					providerId,
					job.managedProviderKeyId,
					draftSelection,
				)
			: await findManagedProviderKeyById(job.managedProviderKeyId);
		if (!managedKey) {
			throw new HTTPException(500, {
				message: `The managed credential that created this ${providerId} job no longer exists`,
			});
		}
		const baseUrl = managedKey.config?.baseUrl ?? defaultBaseUrl;
		if (!baseUrl) {
			throw new HTTPException(500, {
				message: `No base URL set for provider: ${providerId}`,
			});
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
			throw new HTTPException(400, {
				message: "The credential that created this draft is unavailable",
			});
		}
		if (draftSelection) {
			await assertVideoDraftKeyCapacity(managedKey, draftSelection);
		}
		return {
			providerId,
			baseUrl,
			token,
			requestId: job.requestId,
			tenantBaseUrl: null,
			reserveKeyRequest:
				draftSelection &&
				prepareVideoKeyReservation(managedKey, draftSelection),
		};
	}

	if (
		draftSelection &&
		(job.providerConfigIndex === null ||
			(await hasManagedProviderCredential(providerId, job.organizationId)))
	) {
		throw new HTTPException(400, {
			message: "The credential that created this draft is unavailable",
		});
	}
	const sources = draftSelection
		? videoEnvSources(providerId, draftSelection.variant)
		: (storedVideoEnvSources(job) ??
			videoEnvSources(
				providerId,
				getLicensedOrganizationEnvVariant(
					await findOrganizationById(job.organizationId),
				),
			));
	if (binding) {
		const pinned = resolvePinnedVideoEnvCredential(
			providerId,
			sources,
			defaultBaseUrl,
			binding.pin,
		);
		if (!pinned) {
			throw new HTTPException(400, {
				message: "The credential that created this draft is unavailable",
			});
		}
		return {
			providerId,
			...pinned,
			envSources: sources,
			requestId: job.requestId,
			tenantBaseUrl: null,
		};
	}
	const env = getProviderEnv(providerId, {
		configIndex: job.providerConfigIndex ?? undefined,
		excludedIndices: getVideoExcludedConfigIndices(providerId, sources.apiKey),
		selectionScope: job.usedModel,
		variant: sources.apiKey,
	});
	const baseUrl =
		getProviderEnvValue(
			providerId,
			"baseUrl",
			env.configIndex,
			undefined,
			sources.baseUrl,
		) ?? defaultBaseUrl;
	if (!baseUrl) {
		throw new HTTPException(500, {
			message: `Base URL environment variable is required for ${providerId} provider`,
		});
	}

	return {
		providerId,
		baseUrl,
		token: env.token,
		envSources: sources,
		requestId: job.requestId,
		tenantBaseUrl: null,
	};
}

/**
 * The completed draft a draft_id request renders again, with the settings the
 * draft was billed with: the upstream reuses them, so billing must too.
 */
async function requireVideoDraft(
	context: RequestContext,
	draftId: string,
): Promise<VideoDraft> {
	const job = await requireVideoJobForProject(context, draftId);
	const createResponse =
		job.upstreamCreateResponse &&
		typeof job.upstreamCreateResponse === "object" &&
		!Array.isArray(job.upstreamCreateResponse)
			? (job.upstreamCreateResponse as Record<string, unknown>)
			: {};
	if (createResponse.llmgateway_video_draft !== true) {
		throw new HTTPException(400, {
			message: `Video ${draftId} is not a draft; create one with draft: true`,
		});
	}
	if (job.status !== "completed") {
		throw new HTTPException(400, {
			message: `Draft ${draftId} is ${job.status}; only a completed draft can be rendered again`,
		});
	}
	if (
		(context.project.mode !== "hybrid" &&
			context.project.mode !== job.usedMode) ||
		(createResponse.llmgateway_draft_managed_key === true &&
			!job.managedProviderKeyId)
	) {
		throw new HTTPException(400, {
			message: "The credential that created this draft is unavailable",
		});
	}
	const klingPreview =
		isKling45Preview(job.model) && job.usedProvider === "atlascloud";
	if (
		klingPreview &&
		Date.now() - job.createdAt.getTime() >= KLING_DRAFT_TTL_MS
	) {
		throw new HTTPException(400, {
			message: "Kling 4.5 Preview drafts expire after 14 days",
		});
	}
	const pricing = klingPreview
		? { includeAudio: true, hasVideoInput: false }
		: (createResponse.llmgateway_video_token_pricing as
				Record<string, unknown> | undefined);
	const durationSeconds = createResponse.llmgateway_requested_duration_seconds;
	if (
		(klingPreview &&
			createResponse.llmgateway_requested_resolution !== "480p") ||
		typeof durationSeconds !== "number" ||
		typeof pricing?.includeAudio !== "boolean" ||
		typeof pricing.hasVideoInput !== "boolean"
	) {
		throw new HTTPException(500, {
			message: `Draft ${draftId} is missing its render settings`,
		});
	}
	const size = createResponse.llmgateway_requested_size;
	const referenceVideoCount = createResponse.llmgateway_reference_video_count;
	return {
		job,
		hasImageInput: createResponse.llmgateway_input_image_count !== 0,
		verifiedPolicy: createResponse.llmgateway_verified_draft_policy,
		aspectRatio:
			klingPreview && typeof size === "string" && isSupportedVideoSize(size)
				? getVideoAspectRatio(getVideoSizeConfig(size))
				: undefined,
		durationSeconds,
		includeAudio: pricing.includeAudio,
		hasVideoInput: pricing.hasVideoInput,
		referenceVideoCount:
			typeof referenceVideoCount === "number" ? referenceVideoCount : 0,
	};
}

/**
 * The credential that rendered a draft: the upstream only renders a draft
 * again on the account that created it, so this request never falls back.
 */
async function resolveVideoDraftProviderContext(
	job: VideoJobRecord,
	requestId: string,
	selection: VideoKeySelection,
): Promise<ProviderContext> {
	const context = await resolveVideoJobProviderContext(job, selection);
	return {
		...context,
		requestId,
		usedMode: job.usedMode,
		configIndex: context.configIndex ?? job.providerConfigIndex,
		managedProviderKeyId: job.managedProviderKeyId ?? undefined,
		providerKeyId: job.providerKeyId ?? undefined,
	};
}

async function streamDirectUpstreamVideoContent(
	job: VideoJobRecord,
	requestHeaders: Headers,
	signal?: AbortSignal,
): Promise<Response> {
	const providerContext = await resolveVideoJobProviderContext(job);
	const headers = {
		...getProviderHeaders(providerContext.providerId, providerContext.token, {
			requestId: providerContext.requestId,
		}),
		...videoRangeHeaders(requestHeaders),
	};

	const googleAiStudioFileName = getGoogleAiStudioVideoFileNameFromJob(job);
	if (googleAiStudioFileName) {
		const downloadUrl = joinUrl(
			providerContext.baseUrl,
			`/v1beta/${googleAiStudioFileName}:download?alt=media`,
		);
		const downloadResponse = await fetchVideoContent(() =>
			fetchProvider(
				downloadUrl,
				{
					headers: {
						...headers,
						"x-goog-api-key": providerContext.token,
					},
					signal,
				},
				providerContext.tenantBaseUrl,
				"unlimited",
			),
		);
		return videoProxyResponse(downloadResponse, job.contentType);
	}

	if (providerContext.providerId === "minimax") {
		const statusResponse =
			job.upstreamStatusResponse &&
			typeof job.upstreamStatusResponse === "object" &&
			!Array.isArray(job.upstreamStatusResponse)
				? (job.upstreamStatusResponse as Record<string, unknown>)
				: {};
		const fileId =
			typeof statusResponse.file_id === "string"
				? statusResponse.file_id
				: typeof statusResponse.file_id === "number"
					? String(statusResponse.file_id)
					: null;
		if (!fileId) {
			throw new HTTPException(502, {
				message: "MiniMax video response did not include a file_id for content",
			});
		}
		const retrieveUrl = joinUrl(
			providerContext.baseUrl,
			`/v1/files/retrieve?file_id=${fileId}`,
		);
		const retrieveResponse = await fetchVideoContent(() =>
			fetchProvider(
				retrieveUrl,
				{
					headers: getProviderHeaders(
						providerContext.providerId,
						providerContext.token,
						{ requestId: providerContext.requestId },
					),
					signal,
				},
				providerContext.tenantBaseUrl,
			),
		);
		if (!retrieveResponse.ok) {
			await retrieveResponse.body?.cancel();
			throw new HTTPException(502, {
				message: "Failed to retrieve MiniMax video download URL",
			});
		}
		const retrieveBody = (await retrieveResponse.json()) as {
			file?: { download_url?: string };
		};
		const downloadUrl = retrieveBody.file?.download_url;
		if (!downloadUrl) {
			throw new HTTPException(502, {
				message:
					"MiniMax file retrieve response did not include a download_url",
			});
		}
		const downloadResponse = await fetchVideoContent(() =>
			// Presigned URL on another host: never forward the provider credential.
			fetchProviderIssuedUrl(
				downloadUrl,
				{ headers: videoRangeHeaders(requestHeaders), signal },
				"unlimited",
			),
		);
		return videoProxyResponse(downloadResponse, job.contentType);
	}

	const contentUrl = joinUrl(
		providerContext.baseUrl,
		`/v1/videos/${job.upstreamId}/content`,
	);
	const upstreamResponse = await fetchVideoContent(() =>
		fetchProvider(
			contentUrl,
			{ headers, signal },
			providerContext.tenantBaseUrl,
			"unlimited",
		),
	);
	return videoProxyResponse(upstreamResponse, job.contentType);
}

async function markVideoDownloaded(logId: string): Promise<void> {
	await db
		.update(tables.log)
		.set({
			videoDownloadCount: sql`${tables.log.videoDownloadCount} + 1`,
			lastVideoDownloadedAt: new Date(),
		})
		.where(eq(tables.log.id, logId));
}

async function parseJsonBody(c: Context): Promise<ParsedVideoRequest> {
	let rawBody: unknown;
	try {
		rawBody = await c.req.json();
	} catch {
		throw new HTTPException(400, {
			message: "Invalid JSON in request body",
		});
	}

	const validationResult = createVideoRequestSchema.safeParse(rawBody);
	if (!validationResult.success) {
		throw new HTTPException(400, {
			message: `Invalid request parameters: ${validationResult.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join(", ")}`,
		});
	}

	return {
		rawBody,
		request: validationResult.data,
	};
}

function isDebugMode(c: Context): boolean {
	return (
		c.req.header("x-debug") === "true" ||
		process.env.FORCE_DEBUG_MODE === "true" ||
		process.env.NODE_ENV !== "production"
	);
}

// Tags a submission the provider's own moderation rejected. The client-facing
// message can lose the error code that identifies the block.
const PROVIDER_CONTENT_FILTER_CAUSE = "provider_content_filter";
// Tags a refusal of the request itself inside an HTTP 200: it has no client
// error status to tell.
const PROVIDER_REQUEST_ERROR_CAUSE = "provider_request_error";

/** The upstream answer as received, for the terminal client error and the log. */
interface UpstreamVideoErrorDetails {
	statusText: string;
	headers: Headers;
	responseText: string;
}

/**
 * An error a provider answered a submission with, by HTTP status or inside an
 * HTTP 200. It keeps the upstream answer: `providerAccountErrorResponse`
 * decides whether the customer may see the status and message.
 */
class UpstreamVideoError extends HTTPException {
	public constructor(
		status: ContentfulStatusCode,
		public readonly upstream: UpstreamVideoErrorDetails,
		options: { message: string; cause?: unknown },
	) {
		super(status, options);
	}
}

/** An error a provider reported inside an HTTP 200. */
interface VideoApplicationError {
	status: ContentfulStatusCode;
	message: string;
	/** The provider refused the request itself, so its text stays visible. */
	aboutRequest?: boolean;
}

function readMinimaxVideoError(
	body: Record<string, unknown>,
): VideoApplicationError | null {
	const baseResp = body.base_resp as
		{ status_code?: number; status_msg?: string } | undefined;
	if (!baseResp || baseResp.status_code === 0) {
		return null;
	}
	const code = baseResp.status_code ?? -1;
	return {
		...classifyMinimaxError(code),
		message: `MiniMax video API error: ${baseResp.status_msg ?? "unknown error"} (code ${baseResp.status_code})`,
	};
}

function getAlibabaVideoTaskId(body: Record<string, unknown>): string | null {
	const output =
		body.output && typeof body.output === "object"
			? (body.output as Record<string, unknown>)
			: null;
	return output && typeof output.task_id === "string" ? output.task_id : null;
}

function getAlibabaErrorStatus(code: string | undefined): ContentfulStatusCode {
	if (code === "InvalidApiKey") {
		return 401;
	}
	if (code === "Arrearage") {
		return 402;
	}
	return code?.startsWith("Throttling") ? 429 : 502;
}

function readAlibabaVideoError(
	body: Record<string, unknown>,
): VideoApplicationError | null {
	if (getAlibabaVideoTaskId(body)) {
		return null;
	}
	const message =
		typeof body.message === "string"
			? body.message
			: "Alibaba video response did not include a task id";
	const code = typeof body.code === "string" ? body.code : undefined;
	return {
		status: getAlibabaErrorStatus(code),
		message: code
			? `Alibaba video API error: ${message} (code ${code})`
			: message,
		aboutRequest: !!code && /^(?:InvalidParameter|DataInspection)/.test(code),
	};
}

/**
 * `retryErrorType` drives key rotation and provider fallback, `finishReason`
 * the client response and the log. The parsed message alone can lose the code
 * that identifies an account error, so the raw body is classified too.
 */
function classifyVideoError(
	error: unknown,
	credentialSource: RoutingCredentialSource,
): {
	retryErrorType: string;
	finishReason: string;
} {
	if (!(error instanceof HTTPException)) {
		return { retryErrorType: "network_error", finishReason: "network_error" };
	}
	if (error.cause === SAFETY_IDENTIFIER_BLOCKED_CODE) {
		return { retryErrorType: "client_error", finishReason: "client_error" };
	}
	const byMessage = getFinishReasonFromError(error.status, error.message);
	if (!(error instanceof UpstreamVideoError)) {
		return { retryErrorType: byMessage, finishReason: byMessage };
	}
	if (error.cause === PROVIDER_REQUEST_ERROR_CAUSE) {
		// The refusal code settles it, unless the text blames our account.
		const asRequestError = getFinishReasonFromError(
			400,
			error.upstream.responseText,
		);
		return {
			retryErrorType: byMessage,
			finishReason:
				credentialSource !== "byok" && isRetryableErrorType(asRequestError)
					? asRequestError
					: "client_error",
		};
	}
	const { responseText } = error.upstream;
	const byBody = getFinishReasonFromError(error.status, responseText);
	const retryErrorType = isRetryableErrorType(byMessage) ? byMessage : byBody;
	// A moderation block keeps its own response, also when it came as a 5xx.
	const contentFilter =
		byBody === "content_filter" ||
		(error.status >= 500 && isContentFilterErrorText(responseText));
	return {
		retryErrorType,
		finishReason: contentFilter ? "content_filter" : retryErrorType,
	};
}

async function fetchUpstreamJson(
	url: string,
	init: RequestInit,
	providerContext: Pick<ProviderContext, "providerId" | "tenantBaseUrl">,
	// Reads a provider's own way of reporting an error inside an HTTP 200.
	readApplicationError?: (
		body: Record<string, unknown>,
	) => VideoApplicationError | null,
): Promise<Record<string, unknown>> {
	const { providerId } = providerContext;
	const response = await fetchProvider(
		url,
		init,
		providerContext.tenantBaseUrl,
	);
	const text = await response.text();
	let body: Record<string, unknown> = {};

	if (text.length > 0) {
		try {
			const parsed: unknown = JSON.parse(text);
			body =
				typeof parsed === "object" && parsed !== null
					? (parsed as Record<string, unknown>)
					: {
							error: {
								message: text,
							},
						};
		} catch {
			body = {
				error: {
					message: text,
				},
			};
		}
	}

	const upstreamApplicationError: VideoApplicationError | null =
		typeof body.msg === "string" &&
		body.msg.length > 0 &&
		typeof body.code === "number" &&
		body.code !== 200
			? {
					status:
						body.code >= 400 && body.code <= 599
							? (body.code as ContentfulStatusCode)
							: 502,
					message: body.msg,
				}
			: (readApplicationError?.(body) ?? null);

	if (!response.ok) {
		const rawMessage =
			typeof body.error === "object" &&
			body.error &&
			"message" in body.error &&
			typeof body.error.message === "string"
				? body.error.message
				: `Upstream provider error (${response.status})`;
		// The message alone can lose the block's code, so tag the exception.
		const blockedSafetyIdentifier = hasBlockedSafetyIdentifierError(
			JSON.stringify(body),
		);
		const providerContentFilter = isContentFilterErrorText(
			JSON.stringify(body),
		);
		logger.warn("Upstream video request failed", {
			url: upstreamUrlForLog(url),
			status: response.status,
			body,
		});
		throw new UpstreamVideoError(
			response.status as ContentfulStatusCode,
			{
				statusText: response.statusText,
				headers: response.headers,
				responseText: text,
			},
			blockedSafetyIdentifier
				? {
						message: SAFETY_IDENTIFIER_BLOCKED_MESSAGE,
						cause: SAFETY_IDENTIFIER_BLOCKED_CODE,
					}
				: {
						message: clientFacingUpstreamErrorMessage(
							providerId,
							response.status,
							rawMessage,
						),
						...(providerContentFilter && {
							cause: PROVIDER_CONTENT_FILTER_CAUSE,
						}),
					},
		);
	}

	if (upstreamApplicationError) {
		logger.warn("Upstream video request returned an application error", {
			url: upstreamUrlForLog(url),
			status: upstreamApplicationError.status,
			body,
		});
		const upstream = {
			statusText: canonicalStatusText(upstreamApplicationError.status),
			headers: response.headers,
			responseText: text,
		};
		if (upstreamApplicationError.aboutRequest) {
			throw new UpstreamVideoError(upstreamApplicationError.status, upstream, {
				message: upstreamApplicationError.message,
				cause: PROVIDER_REQUEST_ERROR_CAUSE,
			});
		}
		throw new UpstreamVideoError(
			upstreamApplicationError.status,
			upstream,
			hasBlockedSafetyIdentifierError(upstreamApplicationError.message)
				? {
						message: SAFETY_IDENTIFIER_BLOCKED_MESSAGE,
						cause: SAFETY_IDENTIFIER_BLOCKED_CODE,
					}
				: {
						message: clientFacingUpstreamErrorMessage(
							providerId,
							upstreamApplicationError.status,
							upstreamApplicationError.message,
						),
					},
		);
	}

	return body;
}

function extractUpstreamVideoId(body: Record<string, unknown>): string | null {
	const data =
		body.data && typeof body.data === "object"
			? (body.data as Record<string, unknown>)
			: null;

	for (const value of [
		body.name,
		body.id,
		body.request_id,
		body.video_id,
		body.task_id,
		body.job_id,
		body.taskId,
		data?.taskId,
		data?.task_id,
		data?.id,
	]) {
		if (typeof value === "string" && value.length > 0) {
			return value;
		}
	}

	return null;
}

function buildVideoInputReferenceFormData(
	model: string,
	prompt: string,
	size: string,
	seconds: number | undefined,
	inputReferenceImages: ProcessedVideoImageInput[],
): FormData {
	const formData = new FormData();
	formData.set("model", model);
	formData.set("prompt", prompt);
	formData.set("size", size);
	if (seconds !== undefined) {
		formData.set("seconds", String(seconds));
	}

	for (const [index, image] of inputReferenceImages.entries()) {
		const fileExtension = getVideoImageFileExtension(image.mimeType);
		const fileName = `input_reference_${index + 1}.${fileExtension}`;
		formData.append(
			"input_reference",
			new Blob([Buffer.from(image.bytesBase64Encoded, "base64")], {
				type: image.mimeType,
			}),
			fileName,
		);
	}

	return formData;
}

async function createOpenAIVideoJob(
	providerContext: ProviderContext,
	providerMapping: ProviderModelMapping,
	videoSize: VideoSizeConfig,
	prompt: string,
	durationSeconds: number,
	referenceImages: ProcessedVideoImageInput[],
): Promise<{
	upstreamId: string;
	upstreamRequest: Record<string, unknown>;
	upstreamResponse: Record<string, unknown>;
}> {
	const upstreamUrl = joinUrl(providerContext.baseUrl, "/v1/videos");
	const upstreamModelName = getVideoUpstreamModelName(
		"openai",
		providerMapping.externalId,
		videoSize,
		referenceImages.length > 0 ? "reference" : "none",
	);
	const upstreamRequest =
		referenceImages.length > 0
			? {
					model: upstreamModelName,
					prompt,
					size: videoSize.size,
					seconds: String(durationSeconds),
					input_reference: referenceImages.map((image, index) => ({
						filename: `input_reference_${index + 1}.${getVideoImageFileExtension(image.mimeType)}`,
						mimeType: image.mimeType,
					})),
				}
			: {
					model: upstreamModelName,
					prompt,
					size: videoSize.size,
					seconds: String(durationSeconds),
				};
	const upstreamBody =
		referenceImages.length > 0
			? buildVideoInputReferenceFormData(
					upstreamModelName,
					prompt,
					videoSize.size,
					durationSeconds,
					referenceImages,
				)
			: JSON.stringify(upstreamRequest);
	const rawResponse = await fetchUpstreamJson(
		upstreamUrl,
		{
			method: "POST",
			headers: {
				...getProviderHeaders("openai", providerContext.token, {
					requestId: providerContext.requestId,
				}),
				...(referenceImages.length === 0
					? { "Content-Type": "application/json" }
					: {}),
			},
			body: upstreamBody,
		},
		providerContext,
	);
	const upstreamResponse = addRequestedVideoMetadata(
		{
			...rawResponse,
			model: upstreamModelName,
			seconds:
				typeof rawResponse.seconds === "string"
					? rawResponse.seconds
					: String(durationSeconds),
		},
		videoSize,
	);
	const upstreamId = extractUpstreamVideoId(upstreamResponse);
	if (!upstreamId) {
		throw new HTTPException(502, {
			message: "OpenAI video response did not include an id",
		});
	}

	return { upstreamId, upstreamRequest, upstreamResponse };
}

async function createGoogleVertexVideoJob(
	providerContext: ProviderContext,
	providerMapping: ProviderModelMapping,
	videoSize: VideoSizeConfig,
	prompt: string,
	durationSeconds: number,
	includeAudio: boolean,
	firstFrame: ProcessedVideoImageInput | null,
	lastFrameInput: ProcessedVideoImageInput | null,
	referenceImages: ProcessedVideoImageInput[],
	videoJobId: string,
	organizationId: string,
	projectId: string,
): Promise<{
	upstreamId: string;
	upstreamRequest: Record<string, unknown>;
	upstreamResponse: Record<string, unknown>;
}> {
	const outputBucket = getVertexVideoOutputBucket(providerContext);
	const storageProjectId = process.env.GOOGLE_CLOUD_PROJECT?.trim();
	const vertexProjectId = outputBucket
		? storageProjectId
		: providerContext.vertexProjectId;

	if (outputBucket && !storageProjectId) {
		throw new HTTPException(500, {
			message:
				"GOOGLE_CLOUD_PROJECT environment variable is required for vertex-compatible video output storage",
		});
	}

	if (!vertexProjectId || !providerContext.vertexRegion) {
		throw new HTTPException(500, {
			message:
				"Vertex-compatible video generation requires project and region metadata",
		});
	}

	const upstreamModelName = getVideoUpstreamModelName(
		providerContext.providerId,
		providerMapping.externalId,
		videoSize,
		referenceImages.length > 0
			? "reference"
			: firstFrame || lastFrameInput
				? "frames"
				: "none",
	);
	const outputStorageUri = outputBucket
		? buildVertexVideoOutputStorageUri({
				bucket: outputBucket,
				prefix: getGoogleVertexVideoOutputPrefix(),
				organizationId,
				projectId,
				videoJobId,
			})
		: null;
	const upstreamUrl = joinUrl(
		providerContext.baseUrl,
		`/v1/projects/${vertexProjectId}/locations/${providerContext.vertexRegion}/publishers/google/models/${upstreamModelName}:predictLongRunning`,
	);
	const useOAuth = providerContext.vertexTokenType === "oauth";
	const authenticatedUpstreamUrl = useOAuth
		? upstreamUrl
		: appendQueryParam(upstreamUrl, "key", providerContext.token);
	const upstreamRequest = {
		instances: [
			{
				prompt,
				...(firstFrame ? { image: firstFrame } : {}),
				...(lastFrameInput ? { lastFrame: lastFrameInput } : {}),
				...(referenceImages.length > 0
					? {
							referenceImages: referenceImages.map((image) => ({
								image,
								referenceType: "asset",
							})),
						}
					: {}),
			},
		],
		parameters: {
			aspectRatio: getVertexAspectRatio(videoSize),
			durationSeconds,
			generateAudio: includeAudio,
			resolution: getVertexResolution(videoSize),
			sampleCount: 1,
			...(outputStorageUri ? { storageUri: outputStorageUri } : {}),
		},
	};
	const rawResponse = await fetchUpstreamJson(
		authenticatedUpstreamUrl,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-request-id": providerContext.requestId,
				...(useOAuth
					? { Authorization: `Bearer ${providerContext.token}` }
					: {}),
			},
			body: JSON.stringify(upstreamRequest),
		},
		providerContext,
	);
	const upstreamId =
		typeof rawResponse.name === "string" && rawResponse.name.length > 0
			? rawResponse.name
			: extractUpstreamVideoId(rawResponse);
	if (!upstreamId) {
		throw new HTTPException(502, {
			message: "Google Vertex video response did not include an operation name",
		});
	}

	return {
		upstreamId,
		upstreamRequest,
		upstreamResponse: addRequestedVideoMetadata(
			{
				...rawResponse,
				name: upstreamId,
				status: rawResponse.done === true ? "completed" : "queued",
				duration: durationSeconds,
				google_vertex_project_id: vertexProjectId,
				google_vertex_region: providerContext.vertexRegion,
				google_vertex_model_name: upstreamModelName,
				google_vertex_generate_audio: includeAudio,
				...(outputStorageUri
					? {
							google_vertex_output_storage_uri: outputStorageUri,
						}
					: {}),
			},
			videoSize,
		),
	};
}

const VIDEO_ASPECT_RATIOS = [
	{ ratio: "21:9", value: 21 / 9 },
	{ ratio: "16:9", value: 16 / 9 },
	{ ratio: "4:3", value: 4 / 3 },
	{ ratio: "1:1", value: 1 },
	{ ratio: "3:4", value: 3 / 4 },
	{ ratio: "9:16", value: 9 / 16 },
] as const;

// The supported ratio closest to width:height (854x480 is 16:9).
function getClosestVideoRatio(width: number, height: number): string {
	const target = Math.log(width / height);
	const distance = (value: number) => Math.abs(Math.log(value) - target);
	return VIDEO_ASPECT_RATIOS.reduce((best, candidate) =>
		distance(candidate.value) < distance(best.value) ? candidate : best,
	).ratio;
}

function readVideoFrameInfo(frame: ProcessedVideoImageInput) {
	const data = frame.bytesBase64Encoded;
	const header = Buffer.from(
		data.slice(0, IMAGE_HEADER_BASE64_CHARS),
		"base64",
	);
	const info = readImageInfo(header);
	if (
		info ||
		data.length <= IMAGE_HEADER_BASE64_CHARS ||
		header[0] !== 0xff ||
		header[1] !== 0xd8
	) {
		return info;
	}
	// JPEG metadata segments may precede the frame header. The input is already size-limited.
	return readImageInfo(Buffer.from(data, "base64"));
}

function validateKlingPreviewFrame(frame: ProcessedVideoImageInput | null) {
	if (!frame) {
		return undefined;
	}
	const info = readVideoFrameInfo(frame);
	if (
		!info ||
		(info.mediaType !== "image/png" && info.mediaType !== "image/jpeg") ||
		Math.min(info.width, info.height) < 300 ||
		info.width / info.height < 2 / 5 ||
		info.width / info.height > 5 / 2
	) {
		throw new HTTPException(400, {
			message:
				"Kling 4.5 Preview requires JPEG or PNG frames of at least 300 pixels per side and an aspect ratio between 2:5 and 5:2",
		});
	}
	return getClosestVideoRatio(info.width, info.height);
}

function getVideoAspectRatio(videoSize: VideoSizeConfig): string {
	return getClosestVideoRatio(videoSize.width, videoSize.height);
}

// Decode the first 256 KiB on the common path.
const IMAGE_HEADER_BASE64_CHARS = 349_528;

/**
 * The size of a video that follows a keyframe: the requested
 * resolution at the ratio closest to the frame's. Null when the frame's
 * dimensions are unreadable or the mapping lists no such size.
 */
function getFrameOutputSize(
	providerMapping: ProviderModelMapping,
	videoSize: VideoSizeConfig,
	firstFrame: ProcessedVideoImageInput,
): VideoSizeConfig | null {
	const image = readVideoFrameInfo(firstFrame);
	if (!image) {
		return null;
	}
	return getVideoSizeForRatio(
		providerMapping,
		videoSize,
		getClosestVideoRatio(image.width, image.height),
	);
}

function getVideoSizeForRatio(
	providerMapping: ProviderModelMapping,
	videoSize: VideoSizeConfig,
	ratio: string,
): VideoSizeConfig | null {
	if (getVideoAspectRatio(videoSize) === ratio) {
		return videoSize;
	}
	const area = videoSize.width * videoSize.height;
	const areaDistance = (candidate: VideoSizeConfig) => {
		const candidateArea = candidate.width * candidate.height;
		return Math.abs(candidateArea - area);
	};
	const candidates = Object.values(SUPPORTED_VIDEO_SIZES).filter(
		(candidate) =>
			candidate.resolution === videoSize.resolution &&
			getVideoAspectRatio(candidate) === ratio &&
			(providerMapping.supportedVideoSizes?.includes(candidate.size) ?? true),
	);
	// 854x480 over 848x480: the same pixel count as the requested 480x854.
	return candidates.length === 0
		? null
		: candidates.reduce((best, candidate) =>
				areaDistance(candidate) < areaDistance(best) ? candidate : best,
			);
}

function getAtlasCloudVideoAspectRatio(videoSize: VideoSizeConfig): string {
	return videoSize.orientation === "portrait" ? "9:16" : "16:9";
}

function atlasCloudVideoModelAcceptsSound(modelName: string): boolean {
	return !modelName.startsWith("kwaivgi/kling-v3.0-turbo/");
}

async function uploadAtlasCloudMedia(
	providerContext: ProviderContext,
	image: ProcessedVideoImageInput,
): Promise<string> {
	const uploadUrl = joinUrl(
		providerContext.baseUrl,
		"/api/v1/model/uploadMedia",
	);
	const fileExtension = getVideoImageFileExtension(image.mimeType);
	const formData = new FormData();
	formData.append(
		"file",
		new Blob([Buffer.from(image.bytesBase64Encoded, "base64")], {
			type: image.mimeType,
		}),
		`input.${fileExtension}`,
	);
	const response = await fetchUpstreamJson(
		uploadUrl,
		{
			method: "POST",
			headers: getProviderHeaders("atlascloud", providerContext.token, {
				requestId: providerContext.requestId,
			}),
			body: formData,
		},
		providerContext,
	);
	const uploadedUrl = extractAtlasCloudUploadedMediaUrl(response);

	if (!uploadedUrl) {
		throw new HTTPException(502, {
			message: "AtlasCloud media upload did not return a usable URL",
		});
	}

	return uploadedUrl;
}

function extractAtlasCloudUploadedMediaUrl(
	response: Record<string, unknown>,
): string | null {
	const preferredKeys = new Set([
		"url",
		"fileUrl",
		"file_url",
		"downloadUrl",
		"download_url",
		"mediaUrl",
		"media_url",
		"temporaryUrl",
		"temporary_url",
		"tempUrl",
		"temp_url",
	]);

	const isHttpUrl = (value: unknown): value is string =>
		typeof value === "string" && /^https?:\/\//i.test(value);

	const visitPreferred = (value: unknown): string | null => {
		if (isHttpUrl(value)) {
			return value;
		}
		if (Array.isArray(value)) {
			for (const item of value) {
				const found = visitPreferred(item);
				if (found) {
					return found;
				}
			}
			return null;
		}
		if (!value || typeof value !== "object") {
			return null;
		}

		const record = value as Record<string, unknown>;
		for (const key of preferredKeys) {
			const found = visitPreferred(record[key]);
			if (found) {
				return found;
			}
		}
		for (const nested of Object.values(record)) {
			const found = visitPreferred(nested);
			if (found) {
				return found;
			}
		}
		return null;
	};

	return visitPreferred(response);
}

async function getAtlasCloudImageUrl(
	providerContext: ProviderContext,
	videoImage: VideoImageInput,
): Promise<string> {
	const imageUrl = getVideoImageUrl(videoImage);
	if (/^https:\/\//i.test(imageUrl)) {
		// AtlasCloud fetches the image itself; still refuse internal targets.
		try {
			await assertSafeUserContentUrl(imageUrl);
		} catch (error) {
			throw new HTTPException(400, {
				message: `Invalid image URL: ${toError(error).message}`,
			});
		}
		return imageUrl;
	}

	const processedImage = await processVideoImageInput(videoImage);
	if (!processedImage) {
		throw new HTTPException(400, {
			message: "image must include a non-empty image URL",
		});
	}

	return await uploadAtlasCloudMedia(providerContext, processedImage);
}

async function buildAtlasCloudKlingVideoRequest(
	providerContext: ProviderContext,
	upstreamModelName: string,
	videoSize: VideoSizeConfig,
	prompt: string,
	durationSeconds: number,
	includeAudio: boolean,
	firstFrameInput: VideoImageInput | undefined,
	lastFrameInput: VideoImageInput | undefined,
	referenceImageInputs: VideoImageInput[],
	referenceVideoUrls: string[],
): Promise<Record<string, unknown>> {
	const [imageUrl, endImageUrl, referenceImageUrls] = await Promise.all([
		firstFrameInput
			? getAtlasCloudImageUrl(providerContext, firstFrameInput)
			: null,
		lastFrameInput
			? getAtlasCloudImageUrl(providerContext, lastFrameInput)
			: null,
		Promise.all(
			referenceImageInputs.map((imageInput) =>
				getAtlasCloudImageUrl(providerContext, imageInput),
			),
		),
	]);
	if (upstreamModelName.endsWith("/reference-to-video")) {
		const [referenceVideoUrl] = referenceVideoUrls;
		if (referenceVideoUrl) {
			// AtlasCloud fetches the video itself; still refuse internal targets.
			try {
				await assertSafeUserContentUrl(referenceVideoUrl);
			} catch (error) {
				throw new HTTPException(400, {
					message: `Invalid reference video URL: ${toError(error).message}`,
				});
			}
		}
		return {
			model: upstreamModelName,
			prompt,
			duration: durationSeconds,
			aspect_ratio: getAtlasCloudVideoAspectRatio(videoSize),
			// Upstream ignores sound when a reference video is set.
			sound: includeAudio && !referenceVideoUrl,
			...(referenceImageUrls.length > 0 ? { images: referenceImageUrls } : {}),
			...(referenceVideoUrl
				? { video: referenceVideoUrl, keep_original_sound: false }
				: {}),
		};
	}
	return {
		model: upstreamModelName,
		prompt,
		duration: durationSeconds,
		aspect_ratio: getAtlasCloudVideoAspectRatio(videoSize),
		...(atlasCloudVideoModelAcceptsSound(upstreamModelName)
			? { sound: includeAudio }
			: {}),
		...(imageUrl ? { image: imageUrl } : {}),
		...(endImageUrl ? { end_image: endImageUrl } : {}),
		...(referenceImageUrls.length > 0
			? { reference_image_urls: referenceImageUrls }
			: {}),
		...(referenceVideoUrls.length > 0
			? { reference_video_urls: referenceVideoUrls }
			: {}),
	};
}

async function buildAtlasCloudLumaVideoRequest(
	providerContext: ProviderContext,
	upstreamModelName: string,
	videoSize: VideoSizeConfig,
	prompt: string,
	durationSeconds: number,
	firstFrameInput: VideoImageInput | undefined,
	lastFrameInput: VideoImageInput | undefined,
): Promise<Record<string, unknown>> {
	if (lastFrameInput && !firstFrameInput) {
		throw new HTTPException(400, {
			message: "Luma Ray requires image when last_frame is provided",
		});
	}
	const [imageUrl, lastImageUrl] = await Promise.all([
		firstFrameInput
			? getAtlasCloudImageUrl(providerContext, firstFrameInput)
			: null,
		lastFrameInput
			? getAtlasCloudImageUrl(providerContext, lastFrameInput)
			: null,
	]);
	return {
		model: upstreamModelName,
		prompt,
		duration: durationSeconds,
		resolution: videoSize.resolution,
		// Image-to-video follows the first frame's aspect ratio.
		...(imageUrl
			? { image: imageUrl }
			: { aspect_ratio: getAtlasCloudVideoAspectRatio(videoSize) }),
		...(lastImageUrl ? { last_image: lastImageUrl } : {}),
	};
}

async function buildAtlasCloudFabricVideoRequest(
	providerContext: ProviderContext,
	upstreamModelName: string,
	videoSize: VideoSizeConfig,
	referenceImageInputs: VideoImageInput[],
	referenceAudioUrls: string[],
): Promise<Record<string, unknown>> {
	const [imageInput] = referenceImageInputs;
	const [audioUrl] = referenceAudioUrls;
	if (!imageInput || !audioUrl) {
		throw new HTTPException(400, {
			message:
				"VEED Fabric requires one input_reference image and one reference_audios clip",
		});
	}
	// AtlasCloud fetches the audio itself; still refuse internal targets.
	try {
		await assertSafeUserContentUrl(audioUrl);
	} catch (error) {
		throw new HTTPException(400, {
			message: `Invalid audio URL: ${toError(error).message}`,
		});
	}

	return {
		model: upstreamModelName,
		image_url: await getAtlasCloudImageUrl(providerContext, imageInput),
		audio_url: audioUrl,
		resolution: videoSize.resolution,
	};
}

async function createAtlasCloudVideoJob(
	providerContext: ProviderContext,
	providerMapping: ProviderModelMapping,
	videoSize: VideoSizeConfig,
	prompt: string,
	durationSeconds: number,
	includeAudio: boolean,
	firstFrameInput: VideoImageInput | undefined,
	lastFrameInput: VideoImageInput | undefined,
	referenceImageInputs: VideoImageInput[],
	referenceVideoUrls: string[],
	referenceAudioUrls: string[],
	inputMode: VideoInputMode,
	draft: VideoDraftOptions | null,
	processedFirstFrame: ProcessedVideoImageInput | null,
	processedLastFrame: ProcessedVideoImageInput | null,
): Promise<{
	upstreamId: string;
	upstreamRequest: Record<string, unknown>;
	upstreamResponse: Record<string, unknown>;
}> {
	const upstreamModelName = getVideoUpstreamModelName(
		"atlascloud",
		providerMapping.externalId,
		videoSize,
		inputMode,
	);
	let upstreamRequest: Record<string, unknown>;
	if (draft?.mode === "finalize") {
		upstreamRequest = {
			model: upstreamModelName,
			draft_id: draft.upstreamId,
			resolution: videoSize.resolution,
		};
	} else if (providerMapping.externalId === "kwaivgi/kling-v4.5-preview") {
		const [imageUrl, endImageUrl] = await Promise.all([
			processedFirstFrame &&
				uploadAtlasCloudMedia(providerContext, processedFirstFrame),
			processedLastFrame &&
				uploadAtlasCloudMedia(providerContext, processedLastFrame),
		]);
		upstreamRequest = {
			model: upstreamModelName,
			...(prompt ? { prompt } : {}),
			duration: durationSeconds,
			resolution: videoSize.resolution,
			...(imageUrl ? { image: imageUrl } : {}),
			...(endImageUrl ? { last_image: endImageUrl } : {}),
			...(!imageUrl && !endImageUrl
				? { aspect_ratio: getVideoAspectRatio(videoSize) }
				: {}),
		};
	} else if (isAtlasCloudFabricModel(providerMapping.externalId)) {
		upstreamRequest = await buildAtlasCloudFabricVideoRequest(
			providerContext,
			upstreamModelName,
			videoSize,
			referenceImageInputs,
			referenceAudioUrls,
		);
	} else if (isAtlasCloudLumaRayModel(providerMapping.externalId)) {
		upstreamRequest = await buildAtlasCloudLumaVideoRequest(
			providerContext,
			upstreamModelName,
			videoSize,
			prompt,
			durationSeconds,
			firstFrameInput,
			lastFrameInput,
		);
	} else {
		upstreamRequest = await buildAtlasCloudKlingVideoRequest(
			providerContext,
			upstreamModelName,
			videoSize,
			prompt,
			durationSeconds,
			includeAudio,
			firstFrameInput,
			lastFrameInput,
			referenceImageInputs,
			referenceVideoUrls,
		);
	}

	const upstreamUrl = joinUrl(
		providerContext.baseUrl,
		"/api/v1/model/generateVideo",
	);
	const release = await providerContext.reserveKeyRequest?.();
	const rawResponse = await fetchUpstreamJson(
		upstreamUrl,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...getProviderHeaders("atlascloud", providerContext.token, {
					requestId: providerContext.requestId,
				}),
			},
			body: JSON.stringify(upstreamRequest),
		},
		providerContext,
	).catch(async (error: unknown) => {
		if (
			release &&
			error instanceof HTTPException &&
			[400, 401, 402, 403, 404, 413, 415, 422, 429].includes(error.status)
		) {
			await release();
		}
		throw error;
	});

	const upstreamResponse = addRequestedVideoMetadata(
		{
			...rawResponse,
			model: upstreamModelName,
			status: "queued",
			duration: durationSeconds,
			aspect_ratio: upstreamRequest.aspect_ratio,
			sound: includeAudio,
			audio: includeAudio,
		},
		videoSize,
	);
	const upstreamId = extractUpstreamVideoId(upstreamResponse);
	if (!upstreamId) {
		throw new HTTPException(502, {
			message: "AtlasCloud video response did not include a prediction id",
		});
	}

	return { upstreamId, upstreamRequest, upstreamResponse };
}

async function createBytedanceVideoJob(
	providerContext: ProviderContext,
	providerMapping: ProviderModelMapping,
	videoSize: VideoSizeConfig,
	prompt: string,
	durationSeconds: number,
	includeAudio: boolean,
	firstFrameInput: VideoImageInput | undefined,
	processedFirstFrame: ProcessedVideoImageInput | null,
	processedLastFrame: ProcessedVideoImageInput | null,
	processedReferenceImages: ProcessedVideoImageInput[],
	referenceVideoUrls: string[],
	referenceAudioUrls: string[],
	draft: VideoDraftOptions | null,
	seed: number | undefined,
): Promise<{
	upstreamId: string;
	upstreamRequest: Record<string, unknown>;
	upstreamResponse: Record<string, unknown>;
	outputVideoSize?: VideoSizeConfig;
}> {
	const upstreamModelName = providerMapping.externalId;
	if (draft?.mode === "finalize") {
		return await createBytedanceDraftFinalJob(
			providerContext,
			upstreamModelName,
			videoSize,
			draft,
		);
	}
	const content: Array<Record<string, unknown>> = [
		{
			type: "text",
			text: prompt,
		},
	];

	if (processedFirstFrame) {
		content.push({
			type: "image_url",
			image_url: {
				url: `data:${processedFirstFrame.mimeType};base64,${processedFirstFrame.bytesBase64Encoded}`,
			},
			role: "first_frame",
		});
	}

	if (processedLastFrame) {
		content.push({
			type: "image_url",
			image_url: {
				url: `data:${processedLastFrame.mimeType};base64,${processedLastFrame.bytesBase64Encoded}`,
			},
			role: "last_frame",
		});
	}

	if (processedReferenceImages.length > 0) {
		for (const image of processedReferenceImages) {
			content.push({
				type: "image_url",
				image_url: {
					url: `data:${image.mimeType};base64,${image.bytesBase64Encoded}`,
				},
				role: "reference_image",
			});
		}
	}

	for (const referenceVideoUrl of referenceVideoUrls) {
		content.push({
			type: "video_url",
			video_url: {
				url: referenceVideoUrl,
			},
			role: "reference_video",
		});
	}

	for (const referenceAudioUrl of referenceAudioUrls) {
		content.push({
			type: "audio_url",
			audio_url: {
				url: referenceAudioUrl,
			},
			role: "reference_audio",
		});
	}

	// The 2.0 series crops a first frame to the requested ratio. Seedance 2.6,
	// 2.5 and 2.5 Flash reject every ratio but "adaptive" with a first frame and
	// follow the frame's shape, so the job records the frame's ratio and size.
	const followsFirstFrame =
		processedFirstFrame !== null &&
		isBytedanceSeedance25Model(upstreamModelName);
	const firstFrameOutputSize =
		followsFirstFrame && processedFirstFrame
			? getFrameOutputSize(providerMapping, videoSize, processedFirstFrame)
			: null;
	const outputVideoSize = firstFrameOutputSize ?? videoSize;
	const videoRatio = followsFirstFrame
		? "adaptive"
		: getVideoAspectRatio(videoSize);
	const upstreamRequest: Record<string, unknown> = {
		model: upstreamModelName,
		content,
		duration: durationSeconds,
		ratio: videoRatio,
		generate_audio: includeAudio,
		resolution: videoSize.resolution,
		...(seed !== undefined ? { seed } : {}),
		...(draft?.mode === "draft" ? { draft: true } : {}),
	};

	const upstreamUrl = joinUrl(
		providerContext.baseUrl,
		"/contents/generations/tasks",
	);
	const rawResponse = await fetchUpstreamJson(
		upstreamUrl,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...getProviderHeaders("bytedance", providerContext.token, {
					requestId: providerContext.requestId,
				}),
			},
			body: JSON.stringify(upstreamRequest),
		},
		providerContext,
	);

	const upstreamResponse = addRequestedVideoMetadata(
		{
			...rawResponse,
			status: rawResponse.status ?? "queued",
			duration: durationSeconds,
			aspect_ratio: firstFrameOutputSize
				? getVideoAspectRatio(firstFrameOutputSize)
				: videoRatio,
			llmgateway_video_token_pricing: {
				resolution: upstreamRequest.resolution,
				includeAudio: upstreamRequest.generate_audio,
				hasVideoInput: content.some((entry) => entry.type === "video_url"),
			},
		},
		outputVideoSize,
	);

	const upstreamId = extractUpstreamVideoId(upstreamResponse);
	if (!upstreamId) {
		throw new HTTPException(502, {
			message: "ByteDance video response did not include a task id",
		});
	}

	return { upstreamId, upstreamRequest, upstreamResponse, outputVideoSize };
}

/**
 * Renders a ByteDance draft again at a higher resolution. The upstream reuses
 * the draft's prompt, inputs, duration, ratio, seed and audio, and rejects
 * them when sent again.
 */
async function createBytedanceDraftFinalJob(
	providerContext: ProviderContext,
	upstreamModelName: string,
	videoSize: VideoSizeConfig,
	draft: Extract<VideoDraftOptions, { mode: "finalize" }>,
): Promise<{
	upstreamId: string;
	upstreamRequest: Record<string, unknown>;
	upstreamResponse: Record<string, unknown>;
}> {
	const upstreamRequest: Record<string, unknown> = {
		model: upstreamModelName,
		content: [{ type: "draft_task", draft_task: { id: draft.upstreamId } }],
		resolution: videoSize.resolution,
	};
	const rawResponse = await fetchUpstreamJson(
		joinUrl(providerContext.baseUrl, "/contents/generations/tasks"),
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...getProviderHeaders("bytedance", providerContext.token, {
					requestId: providerContext.requestId,
				}),
			},
			body: JSON.stringify(upstreamRequest),
		},
		providerContext,
	);
	const upstreamResponse = addRequestedVideoMetadata(
		{
			...rawResponse,
			status: rawResponse.status ?? "queued",
			duration: draft.durationSeconds,
			llmgateway_video_token_pricing: {
				resolution: videoSize.resolution,
				includeAudio: draft.includeAudio,
				hasVideoInput: draft.hasVideoInput,
			},
		},
		videoSize,
	);
	const upstreamId = extractUpstreamVideoId(upstreamResponse);
	if (!upstreamId) {
		throw new HTTPException(502, {
			message: "ByteDance video response did not include a task id",
		});
	}
	return { upstreamId, upstreamRequest, upstreamResponse };
}

function getMinimaxResolution(videoSize: VideoSizeConfig): string {
	if (videoSize.resolution === "1080p") {
		return "1080P";
	}
	if (videoSize.resolution === "4k") {
		return "1080P";
	}
	return "768P";
}

async function createMinimaxV2VideoJob(
	providerContext: ProviderContext,
	providerMapping: ProviderModelMapping,
	videoSize: VideoSizeConfig,
	prompt: string,
	durationSeconds: number,
	processedFirstFrame: ProcessedVideoImageInput | null,
	processedLastFrame: ProcessedVideoImageInput | null,
): Promise<{
	upstreamId: string;
	upstreamRequest: Record<string, unknown>;
	upstreamResponse: Record<string, unknown>;
}> {
	const upstreamModelName = providerMapping.externalId;
	const content: Record<string, unknown>[] = [{ type: "text", text: prompt }];
	for (const [frame, role] of [
		[processedFirstFrame, "first_frame"],
		[processedLastFrame, "last_frame"],
	] as const) {
		if (frame) {
			content.push({
				type: "image_url",
				image_url: {
					url: `data:${frame.mimeType};base64,${frame.bytesBase64Encoded}`,
				},
				role,
			});
		}
	}
	const hasFrames = content.length > 1;
	const upstreamRequest: Record<string, unknown> = {
		model: upstreamModelName,
		content,
		resolution:
			videoSize.resolution === "480p"
				? "480P"
				: videoSize.resolution === "2k"
					? "2K"
					: "768P",
		duration: durationSeconds,
		ratio: hasFrames
			? "adaptive"
			: videoSize.orientation === "portrait"
				? "9:16"
				: "16:9",
	};

	const rawResponse = await fetchUpstreamJson(
		joinUrl(providerContext.baseUrl, "/v2/video_generation"),
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...getProviderHeaders("minimax", providerContext.token, {
					requestId: providerContext.requestId,
				}),
			},
			body: JSON.stringify(upstreamRequest),
		},
		providerContext,
	);

	const upstreamResponse = addRequestedVideoMetadata(
		{
			...rawResponse,
			model: upstreamModelName,
			status: "queued",
			duration: durationSeconds,
		},
		videoSize,
	);

	const upstreamId = extractUpstreamVideoId(upstreamResponse);
	if (!upstreamId) {
		throw new HTTPException(502, {
			message: "MiniMax video response did not include a task id",
		});
	}

	return { upstreamId, upstreamRequest, upstreamResponse };
}

async function createMinimaxVideoJob(
	providerContext: ProviderContext,
	providerMapping: ProviderModelMapping,
	videoSize: VideoSizeConfig,
	prompt: string,
	durationSeconds: number,
	processedFirstFrame: ProcessedVideoImageInput | null,
	processedLastFrame: ProcessedVideoImageInput | null,
): Promise<{
	upstreamId: string;
	upstreamRequest: Record<string, unknown>;
	upstreamResponse: Record<string, unknown>;
}> {
	if (isMinimaxV2VideoModel(providerMapping.externalId)) {
		return await createMinimaxV2VideoJob(
			providerContext,
			providerMapping,
			videoSize,
			prompt,
			durationSeconds,
			processedFirstFrame,
			processedLastFrame,
		);
	}

	const upstreamModelName = providerMapping.externalId;
	const resolution = getMinimaxResolution(videoSize);
	const effectiveDuration =
		resolution === "1080P" && durationSeconds > 6 ? 6 : durationSeconds;
	const upstreamRequest: Record<string, unknown> = {
		model: upstreamModelName,
		prompt,
		duration: effectiveDuration,
		resolution,
	};

	if (processedFirstFrame) {
		upstreamRequest.first_frame_image = `data:${processedFirstFrame.mimeType};base64,${processedFirstFrame.bytesBase64Encoded}`;
	}

	const upstreamUrl = joinUrl(providerContext.baseUrl, "/v1/video_generation");
	const rawResponse = await fetchUpstreamJson(
		upstreamUrl,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...getProviderHeaders("minimax", providerContext.token, {
					requestId: providerContext.requestId,
				}),
			},
			body: JSON.stringify(upstreamRequest),
		},
		providerContext,
		readMinimaxVideoError,
	);

	const upstreamResponse = addRequestedVideoMetadata(
		{
			...rawResponse,
			model: upstreamModelName,
			status: "queued",
			duration: durationSeconds,
		},
		videoSize,
	);

	const upstreamId = extractUpstreamVideoId(upstreamResponse);
	if (!upstreamId) {
		throw new HTTPException(502, {
			message: "MiniMax video response did not include a task id",
		});
	}

	return { upstreamId, upstreamRequest, upstreamResponse };
}

async function createXaiVideoJob(
	providerContext: ProviderContext,
	providerMapping: ProviderModelMapping,
	videoSize: VideoSizeConfig,
	prompt: string,
	durationSeconds: number,
	processedFirstFrame: ProcessedVideoImageInput | null,
): Promise<{
	upstreamId: string;
	upstreamRequest: Record<string, unknown>;
	upstreamResponse: Record<string, unknown>;
}> {
	const upstreamModelName = providerMapping.externalId;
	const upstreamRequest: Record<string, unknown> = {
		model: upstreamModelName,
		prompt,
		size: videoSize.size,
		duration: durationSeconds,
	};

	if (processedFirstFrame) {
		upstreamRequest.image = {
			url: `data:${processedFirstFrame.mimeType};base64,${processedFirstFrame.bytesBase64Encoded}`,
		};
	}

	const upstreamUrl = joinUrl(
		providerContext.baseUrl,
		"/v1/videos/generations",
	);
	const rawResponse = await fetchUpstreamJson(
		upstreamUrl,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...getProviderHeaders("xai", providerContext.token, {
					requestId: providerContext.requestId,
				}),
			},
			body: JSON.stringify(upstreamRequest),
		},
		providerContext,
	);

	const upstreamResponse = addRequestedVideoMetadata(
		{
			...rawResponse,
			model: upstreamModelName,
			// Polled for its result, unless the create answer already failed.
			status: getFinishedVideoError(rawResponse) ? "failed" : "queued",
			duration: durationSeconds,
		},
		videoSize,
	);

	const upstreamId = extractUpstreamVideoId(upstreamResponse);
	if (!upstreamId) {
		throw new HTTPException(502, {
			message: "xAI video response did not include a request id",
		});
	}

	return { upstreamId, upstreamRequest, upstreamResponse };
}

function toDataUrl(image: ProcessedVideoImageInput): string {
	return `data:${image.mimeType};base64,${image.bytesBase64Encoded}`;
}

// Muse Video is the only video submission that carries the organization's
// identifier upstream.
function sendsOrganizationSafetyIdentifier(
	providerContext: ProviderContext,
): boolean {
	return (
		providerContext.providerId === "meta" &&
		providerContext.forwardsSafetyIdentifier === true
	);
}

// Muse Video takes duration/ratio (it 400s on seconds/size) and always renders audio.
async function createMetaVideoJob(
	providerContext: ProviderContext,
	providerMapping: ProviderModelMapping,
	videoSize: VideoSizeConfig,
	prompt: string,
	durationSeconds: number,
	processedReferenceImages: ProcessedVideoImageInput[],
	organizationSafetyIdentifier: string,
): Promise<{
	upstreamId: string;
	upstreamRequest: Record<string, unknown>;
	upstreamResponse: Record<string, unknown>;
}> {
	const upstreamModelName = providerMapping.externalId;
	const upstreamRequest: Record<string, unknown> = {
		model: upstreamModelName,
		prompt,
		duration: durationSeconds,
		ratio: getClosestVideoRatio(videoSize.width, videoSize.height),
		resolution: videoSize.resolution,
		...(sendsOrganizationSafetyIdentifier(providerContext) && {
			safety_identifier: organizationSafetyIdentifier,
		}),
	};
	if (processedReferenceImages.length > 0) {
		upstreamRequest.reference_images = processedReferenceImages.map(
			(image) => ({ image_url: toDataUrl(image) }),
		);
	}

	const rawResponse = await fetchUpstreamJson(
		joinUrl(providerContext.baseUrl, "/v1/videos"),
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...getProviderHeaders("meta", providerContext.token, {
					requestId: providerContext.requestId,
				}),
			},
			body: JSON.stringify(upstreamRequest),
		},
		providerContext,
	);
	const upstreamResponse = addRequestedVideoMetadata(
		{
			...rawResponse,
			model: upstreamModelName,
			seconds:
				typeof rawResponse.seconds === "string"
					? rawResponse.seconds
					: String(durationSeconds),
		},
		videoSize,
	);
	const upstreamId = extractUpstreamVideoId(upstreamResponse);
	if (!upstreamId) {
		throw new HTTPException(502, {
			message: "Meta video response did not include an id",
		});
	}

	return { upstreamId, upstreamRequest, upstreamResponse };
}

function buildAlibabaWan3VideoRequest(
	upstreamModelName: string,
	videoSize: VideoSizeConfig,
	prompt: string,
	durationSeconds: number,
	includeAudio: boolean,
	processedFirstFrame: ProcessedVideoImageInput | null,
	processedLastFrame: ProcessedVideoImageInput | null,
	processedReferenceImages: ProcessedVideoImageInput[],
): Record<string, unknown> {
	const media = [
		...(processedFirstFrame
			? [{ type: "first_frame", url: toDataUrl(processedFirstFrame) }]
			: []),
		...(processedLastFrame
			? [{ type: "last_frame", url: toDataUrl(processedLastFrame) }]
			: []),
		...processedReferenceImages.map((image) => ({
			type: "reference_image",
			url: toDataUrl(image),
		})),
	];
	return {
		model: upstreamModelName,
		input: {
			prompt,
			...(media.length > 0 && { media }),
		},
		parameters: {
			resolution: videoSize.resolution.toUpperCase(),
			ratio: videoSize.orientation === "portrait" ? "9:16" : "16:9",
			duration: durationSeconds,
			audio: includeAudio,
		},
	};
}

function buildAlibabaHappyHorseVideoRequest(
	baseModelName: string,
	videoSize: VideoSizeConfig,
	prompt: string,
	durationSeconds: number,
	processedFirstFrame: ProcessedVideoImageInput | null,
	processedReferenceImages: ProcessedVideoImageInput[],
): Record<string, unknown> {
	const task = processedFirstFrame
		? "i2v"
		: processedReferenceImages.length > 0
			? "r2v"
			: "t2v";
	const media = processedFirstFrame
		? [{ type: "first_frame", url: toDataUrl(processedFirstFrame) }]
		: processedReferenceImages.map((image) => ({
				type: "reference_image",
				url: toDataUrl(image),
			}));
	return {
		model: `${baseModelName}-${task}`,
		input: {
			prompt,
			...(media.length > 0 && { media }),
		},
		parameters: {
			resolution: videoSize.resolution.toUpperCase(),
			// Image-to-video follows the first frame's aspect ratio.
			...(task !== "i2v" && {
				ratio: videoSize.orientation === "portrait" ? "9:16" : "16:9",
			}),
			duration: durationSeconds,
			watermark: false,
		},
	};
}

function buildAlibabaVideoRequest(
	upstreamModelName: string,
	videoSize: VideoSizeConfig,
	prompt: string,
	durationSeconds: number,
	includeAudio: boolean,
	processedFirstFrame: ProcessedVideoImageInput | null,
	processedLastFrame: ProcessedVideoImageInput | null,
	processedReferenceImages: ProcessedVideoImageInput[],
): Record<string, unknown> {
	if (isAlibabaHappyHorseVideoModel(upstreamModelName)) {
		return buildAlibabaHappyHorseVideoRequest(
			upstreamModelName,
			videoSize,
			prompt,
			durationSeconds,
			processedFirstFrame,
			processedReferenceImages,
		);
	}
	// Wan 3.0 takes a resolution tier and ratio; older Wan models take a pixel size.
	if (isAlibabaWan3VideoModel(upstreamModelName)) {
		return buildAlibabaWan3VideoRequest(
			upstreamModelName,
			videoSize,
			prompt,
			durationSeconds,
			includeAudio,
			processedFirstFrame,
			processedLastFrame,
			processedReferenceImages,
		);
	}
	return {
		model: upstreamModelName,
		input: {
			prompt,
		},
		parameters: {
			size: `${videoSize.width}*${videoSize.height}`,
			duration: durationSeconds,
		},
	};
}

async function createAlibabaVideoJob(
	providerContext: ProviderContext,
	providerMapping: ProviderModelMapping,
	videoSize: VideoSizeConfig,
	prompt: string,
	durationSeconds: number,
	includeAudio: boolean,
	processedFirstFrame: ProcessedVideoImageInput | null,
	processedLastFrame: ProcessedVideoImageInput | null,
	processedReferenceImages: ProcessedVideoImageInput[],
): Promise<{
	upstreamId: string;
	upstreamRequest: Record<string, unknown>;
	upstreamResponse: Record<string, unknown>;
}> {
	const upstreamModelName = providerMapping.externalId;
	const upstreamRequest = buildAlibabaVideoRequest(
		upstreamModelName,
		videoSize,
		prompt,
		durationSeconds,
		includeAudio,
		processedFirstFrame,
		processedLastFrame,
		processedReferenceImages,
	);

	const upstreamUrl = joinUrl(
		providerContext.baseUrl,
		"/api/v1/services/aigc/video-generation/video-synthesis",
	);
	const rawResponse = await fetchUpstreamJson(
		upstreamUrl,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-DashScope-Async": "enable",
				...getProviderHeaders("alibaba", providerContext.token, {
					requestId: providerContext.requestId,
				}),
			},
			body: JSON.stringify(upstreamRequest),
		},
		providerContext,
		readAlibabaVideoError,
	);

	const taskId = getAlibabaVideoTaskId(rawResponse);
	if (!taskId) {
		throw new HTTPException(502, {
			message: "Alibaba video response did not include a task id",
		});
	}

	const upstreamResponse = addRequestedVideoMetadata(
		{
			...rawResponse,
			task_id: taskId,
			model: upstreamRequest.model,
			status: "queued",
			duration: durationSeconds,
		},
		videoSize,
	);

	return { upstreamId: taskId, upstreamRequest, upstreamResponse };
}

async function createFalVideoJob(
	providerContext: ProviderContext,
	providerMapping: ProviderModelMapping,
	videoSize: VideoSizeConfig,
	prompt: string,
	durationSeconds: number,
	includeAudio: boolean,
	firstFrame: ProcessedVideoImageInput | null,
	lastFrame: ProcessedVideoImageInput | null,
	reasoningEffort: "low" | "high" = "high",
): Promise<{
	upstreamId: string;
	upstreamRequest: Record<string, unknown>;
	upstreamResponse: Record<string, unknown>;
}> {
	const imageUrl = (image: ProcessedVideoImageInput) =>
		`data:${image.mimeType};base64,${image.bytesBase64Encoded}`;
	const upstreamRequest = {
		prompt,
		duration: durationSeconds,
		resolution: videoSize.resolution,
		aspect_ratio: getVertexAspectRatio(videoSize),
		generate_audio: includeAudio,
		reasoning_level: reasoningEffort,
		...(firstFrame ? { image_url: imageUrl(firstFrame) } : {}),
		...(lastFrame ? { end_image_url: imageUrl(lastFrame) } : {}),
	};
	const rawResponse = await fetchUpstreamJson(
		joinUrl(
			providerContext.baseUrl,
			`/${providerMapping.externalId}/${firstFrame ? "image-to-video" : "text-to-video"}`,
		),
		{
			method: "POST",
			headers: {
				Authorization: `Key ${providerContext.token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify(upstreamRequest),
		},
		providerContext,
	);
	const upstreamId = extractUpstreamVideoId(rawResponse);
	if (!upstreamId) {
		throw new HTTPException(502, {
			message: "fal video response did not include a request_id",
		});
	}
	// Queue completion is not generation success: the worker retrieves the result.
	const upstreamResponse = addRequestedVideoMetadata(
		{ ...rawResponse, status: "queued", seconds: durationSeconds },
		videoSize,
	);
	return { upstreamId, upstreamRequest, upstreamResponse };
}

async function createUpstreamVideoJob(
	providerContext: ProviderContext,
	providerMapping: ProviderModelMapping,
	videoSize: VideoSizeConfig,
	prompt: string,
	durationSeconds: number,
	includeAudio: boolean,
	inputMode: VideoInputMode,
	firstFrameInput: VideoImageInput | undefined,
	lastFrameInput: VideoImageInput | undefined,
	referenceImageInputs: VideoImageInput[],
	referenceVideoUrls: string[],
	referenceAudioUrls: string[],
	processedFirstFrame: ProcessedVideoImageInput | null,
	processedLastFrame: ProcessedVideoImageInput | null,
	processedReferenceImages: ProcessedVideoImageInput[],
	videoJobId: string,
	organizationId: string,
	projectId: string,
	sourceVideo: VideoSourceInput | null,
	organizationSafetyIdentifier: string,
	reasoningEffort?: "low" | "high",
	draft: VideoDraftOptions | null = null,
	seed?: number,
): Promise<{
	upstreamId: string;
	upstreamRequest: Record<string, unknown>;
	upstreamResponse: Record<string, unknown>;
	outputVideoSize?: VideoSizeConfig;
}> {
	switch (providerContext.providerId) {
		case "fal-ai":
			return await createFalVideoJob(
				providerContext,
				providerMapping,
				videoSize,
				prompt,
				durationSeconds,
				includeAudio,
				processedFirstFrame ?? processedReferenceImages[0] ?? null,
				processedLastFrame,
				reasoningEffort,
			);
		case "atlascloud":
			return await createAtlasCloudVideoJob(
				providerContext,
				providerMapping,
				videoSize,
				prompt,
				durationSeconds,
				includeAudio,
				firstFrameInput,
				lastFrameInput,
				referenceImageInputs,
				referenceVideoUrls,
				referenceAudioUrls,
				inputMode,
				draft,
				processedFirstFrame,
				processedLastFrame,
			);
		case "xai":
			return await createXaiVideoJob(
				providerContext,
				providerMapping,
				videoSize,
				prompt,
				durationSeconds,
				processedFirstFrame,
			);
		case "openai":
			return await createOpenAIVideoJob(
				providerContext,
				providerMapping,
				videoSize,
				prompt,
				durationSeconds,
				processedReferenceImages,
			);
		case "bytedance":
			return await createBytedanceVideoJob(
				providerContext,
				providerMapping,
				videoSize,
				prompt,
				durationSeconds,
				includeAudio,
				firstFrameInput,
				processedFirstFrame,
				processedLastFrame,
				processedReferenceImages,
				referenceVideoUrls,
				referenceAudioUrls,
				draft,
				seed,
			);
		case "google-vertex":
			return await createGoogleVertexVideoJob(
				providerContext,
				providerMapping,
				videoSize,
				prompt,
				durationSeconds,
				includeAudio,
				processedFirstFrame,
				processedLastFrame,
				processedReferenceImages,
				videoJobId,
				organizationId,
				projectId,
			);
		case "minimax":
			return await createMinimaxVideoJob(
				providerContext,
				providerMapping,
				videoSize,
				prompt,
				durationSeconds,
				processedFirstFrame,
				processedLastFrame,
			);
		case "alibaba":
			return await createAlibabaVideoJob(
				providerContext,
				providerMapping,
				videoSize,
				prompt,
				durationSeconds,
				includeAudio,
				processedFirstFrame,
				processedLastFrame,
				processedReferenceImages,
			);
		case "meta":
			return await createMetaVideoJob(
				providerContext,
				providerMapping,
				videoSize,
				prompt,
				durationSeconds,
				processedReferenceImages,
				organizationSafetyIdentifier,
			);
		case "google-ai-studio":
			return await createGoogleAiStudioVideoJob(
				providerContext,
				providerMapping,
				videoSize,
				prompt,
				durationSeconds,
				processedFirstFrame,
				processedLastFrame,
				processedReferenceImages,
				referenceVideoUrls,
				sourceVideo,
			);
		default:
			throw new HTTPException(500, {
				message: `Unsupported video provider: ${providerContext.providerId}`,
			});
	}
}

export const videos = new OpenAPIHono<ServerTypes>();

function getVideoFirstFrameInput(
	request: z.infer<typeof createVideoRequestSchema>,
): VideoImageInput | undefined {
	return request.image;
}

function getVideoLastFrameInput(
	request: z.infer<typeof createVideoRequestSchema>,
): VideoImageInput | undefined {
	return request.last_frame;
}

function getVideoReferenceImageInputs(
	request: z.infer<typeof createVideoRequestSchema>,
): VideoImageInput[] {
	if (request.reference_images) {
		return request.reference_images;
	}

	if (!request.input_reference) {
		return [];
	}

	return Array.isArray(request.input_reference)
		? request.input_reference
		: [request.input_reference];
}

function getVideoInputMode(
	request: z.infer<typeof createVideoRequestSchema>,
): VideoInputMode {
	if (request.draft_id !== undefined) {
		return "draft";
	}

	if (request.video !== undefined) {
		return "source";
	}

	if (request.image !== undefined || request.last_frame !== undefined) {
		return "frames";
	}

	if (
		request.reference_images !== undefined ||
		request.input_reference !== undefined ||
		request.reference_videos !== undefined ||
		request.reference_audios !== undefined
	) {
		return "reference";
	}

	return "none";
}

function getVideoReferenceVideoInputs(
	request: z.infer<typeof createVideoRequestSchema>,
): string[] {
	if (!request.reference_videos) {
		return [];
	}

	return request.reference_videos.map((referenceVideo) =>
		typeof referenceVideo === "string"
			? referenceVideo
			: referenceVideo.video_url,
	);
}

function getVideoReferenceAudioInputs(
	request: z.infer<typeof createVideoRequestSchema>,
): string[] {
	if (!request.reference_audios) {
		return [];
	}

	return request.reference_audios.map((referenceAudio) =>
		typeof referenceAudio === "string"
			? referenceAudio
			: referenceAudio.audio_url,
	);
}

function getVideoInputImageCount(
	inputMode: VideoInputMode,
	firstFrameInput: VideoImageInput | undefined,
	lastFrameInput: VideoImageInput | undefined,
	referenceImageInputs: VideoImageInput[],
): number {
	if (inputMode === "reference") {
		return referenceImageInputs.length;
	}

	if (inputMode === "frames") {
		return [firstFrameInput, lastFrameInput].filter(Boolean).length;
	}

	return 0;
}

function getVideoImageUrl(videoImage: VideoImageInput): string {
	return typeof videoImage === "string" ? videoImage : videoImage.image_url;
}

async function processVideoImageInput(
	videoImage: VideoImageInput | undefined,
	maxSizeMB = 20,
): Promise<ProcessedVideoImageInput | null> {
	if (videoImage === undefined) {
		return null;
	}

	const imageUrl = getVideoImageUrl(videoImage);
	if (!imageUrl) {
		throw new HTTPException(400, {
			message: "image must include a non-empty image URL",
		});
	}

	try {
		const { data, mimeType } = await processImageUrl(
			imageUrl,
			process.env.NODE_ENV === "production",
			maxSizeMB,
			null,
		);
		return {
			bytesBase64Encoded: data,
			mimeType,
		};
	} catch (error) {
		throw new HTTPException(400, {
			message:
				error instanceof Error
					? `Invalid image input: ${error.message}`
					: "Invalid image input",
		});
	}
}

async function processVideoImageInputs(
	videoImages: VideoImageInput[],
): Promise<ProcessedVideoImageInput[]> {
	return (
		await Promise.all(
			videoImages.map((videoImage) => processVideoImageInput(videoImage)),
		)
	).filter((image): image is ProcessedVideoImageInput => image !== null);
}

function videoDraftPolicyFingerprint(
	plan: TieredContentFilterPlan | null,
	imagesAllowed: boolean,
): string | null {
	if (!plan || (!plan.enforce && !plan.lowTrustImageGate)) {
		return null;
	}
	const thresholds = getContentFilterScoreThresholds();
	const policy = {
		provider: plan.provider,
		classifier: plan.classifier,
		internalScope: plan.internalScope,
		openaiScope: plan.openaiScope,
		moderateImages: plan.moderateImages && imagesAllowed,
		lowTrustImageGate: plan.lowTrustImageGate,
		blocking: plan.enforce
			? {
					level: plan.level,
					scoreThreshold:
						plan.level === "strict" ? thresholds.strict : thresholds.lenient,
					csamScoreThreshold: plan.csamScoreThreshold,
					// Only when set apart, so existing fingerprints stay valid.
					...(plan.csamBlockScoreThreshold !== undefined &&
					plan.csamBlockScoreThreshold !== plan.csamScoreThreshold
						? { csamBlockScoreThreshold: plan.csamBlockScoreThreshold }
						: {}),
					groups: plan.blockGroups ? [...plan.blockGroups].sort() : null,
					// Only when set, so existing fingerprints stay valid.
					...(plan.additionalBlockGroups
						? { additionalGroups: [...plan.additionalBlockGroups].sort() }
						: {}),
				}
			: null,
	};
	return createHash("sha256").update(JSON.stringify(policy)).digest("hex");
}
function buildVideoModerationMessages(
	prompt: string,
	images: Array<ProcessedVideoImageInput | null>,
): BaseMessage[] {
	return [
		{
			role: "user",
			content: [
				{ type: "text", text: prompt },
				...images
					.filter((image): image is ProcessedVideoImageInput => image !== null)
					.map((image) => ({
						type: "image_url" as const,
						image_url: {
							url: `data:${image.mimeType};base64,${image.bytesBase64Encoded}`,
						},
					})),
			],
		},
	];
}

/**
 * Whose credential a video attempt ran on. `usedMode` on the provider context
 * is already decided by whether the organization's own provider key served the
 * job, so it maps one-to-one onto the routing credential vocabulary.
 */
function videoCredentialSource(
	providerContext: ProviderContext,
): RoutingCredentialSource {
	return providerContext.usedMode === "api-keys" ? "byok" : "platform";
}

/**
 * Key identity for a video attempt, and only when the organization's own key
 * served it: `usedMode` is the same BYOK discriminator credentialSource uses,
 * so a platform credential contributes nothing here.
 */
function videoProviderKeyIdentity(providerContext: ProviderContext): {
	providerKeyId?: string;
	providerKeyLabel?: string;
} {
	if (providerContext.usedMode !== "api-keys") {
		return {};
	}
	return {
		providerKeyId: providerContext.providerKeyId,
		providerKeyLabel: providerContext.providerKeyLabel,
	};
}

function buildVideoClientErrorRoutingMetadata(
	routingMetadata: RoutingMetadata | undefined,
	providerContext: ProviderContext,
	modelId: string,
	statusCode: number,
	// Every attempt so far; without them this is a client error on one attempt.
	attempts?: RoutingAttempt[],
): RoutingMetadata | null {
	const errorType = attempts ? getErrorType(statusCode) : "client_error";
	const routing: RoutingAttempt[] = attempts ?? [
		{
			provider: providerContext.providerId,
			model: modelId,
			credentialSource: videoCredentialSource(providerContext),
			...videoProviderKeyIdentity(providerContext),
			status_code: statusCode,
			error_type: errorType,
			succeeded: false,
		},
	];

	if (!routingMetadata) {
		return {
			availableProviders: [providerContext.providerId],
			selectedProvider: providerContext.providerId,
			selectionReason: errorType,
			providerScores: [
				{
					providerId: providerContext.providerId,
					score: 0,
					price: 0,
					failed: true,
					status_code: statusCode,
					error_type: errorType,
				},
			],
			routing,
		};
	}

	return {
		...routingMetadata,
		selectedProvider: providerContext.providerId,
		routing,
		providerScores: routingMetadata.providerScores.map((score) =>
			score.providerId === providerContext.providerId
				? {
						...score,
						failed: true,
						status_code: statusCode,
						error_type: errorType,
					}
				: score,
		),
	};
}

async function insertVideoClientErrorLog(options: {
	request: CreateVideoRequest;
	requestId: string;
	apiKey: GatewayApiKey;
	project: InferSelectModel<typeof tables.project>;
	organization: InferSelectModel<typeof tables.organization>;
	normalizedModel: string;
	requestedProvider: string | undefined;
	providerContext: ProviderContext;
	upstreamModelName: string;
	routingMetadata: RoutingMetadata | undefined;
	statusCode: number;
	message: string;
	startedAt: number;
	// When the client got its response; defaults to now. Set it when the log is
	// written after background work, so that work stays out of the duration.
	endedAt?: number;
	// The provider's own moderation rejected the submission: a content filter
	// on a failed attempt, not a client error.
	providerContentFilter?: boolean;
	// Not about the request, or answered with rewritten text: the row keeps
	// what the upstream sent.
	upstreamFailure?: {
		finishReason: string;
		statusText: string;
		responseText: string;
		attempts: RoutingAttempt[];
	};
	// A gateway decision made before any provider attempt, e.g. a content
	// filter block: overrides the client_error classification and keeps the
	// routing metadata as routed instead of recording a failed attempt.
	outcome?: {
		finishReason: string;
		unifiedFinishReason: UnifiedFinishReason;
		hasError: boolean;
		internalContentFilter?: boolean;
		gatewayContentFilterEvaluation?: GatewayContentFilterEvaluation | null;
	};
}): Promise<void> {
	const { upstreamFailure } = options;
	const responseText = upstreamFailure?.responseText ?? options.message;
	const errorDetails = {
		statusCode: options.statusCode,
		statusText: upstreamFailure?.statusText ?? "Bad Request",
		responseText,
	};
	const redactDetails =
		!!upstreamFailure &&
		shouldRedactProviderError(options.providerContext.providerId);
	const clientSafetyParams = getClientSafetyIdentifierParams(options.request);
	const row: LogInsertData = {
		requestId: options.requestId,
		apiOrigin: "videos",
		params:
			clientSafetyParams.safety_identifier !== undefined
				? clientSafetyParams
				: null,
		organizationId: options.organization.id,
		projectId: options.project.id,
		apiKeyId: options.apiKey.id,
		endUserSessionId: options.apiKey.endUserSession?.id ?? null,
		endCustomerWalletId: options.apiKey.endCustomerWalletId ?? null,
		duration: Math.max(0, (options.endedAt ?? Date.now()) - options.startedAt),
		timeToFirstToken: null,
		timeToFirstReasoningToken: null,
		requestedModel: getFormattedRequestedVideoModel(
			options.normalizedModel,
			options.requestedProvider,
		),
		requestedProvider: options.requestedProvider ?? null,
		usedModel: getFormattedUsedVideoModel(
			options.providerContext.providerId,
			options.normalizedModel,
		),
		usedModelMapping: options.upstreamModelName,
		usedProvider: options.providerContext.providerId,
		responseSize: responseText.length,
		content: null,
		reasoningContent: null,
		finishReason:
			options.outcome?.finishReason ??
			upstreamFailure?.finishReason ??
			(options.providerContentFilter ? "content_filter" : "client_error"),
		unifiedFinishReason:
			options.outcome?.unifiedFinishReason ??
			(upstreamFailure
				? getUnifiedFinishReason(
						upstreamFailure.finishReason,
						options.providerContext.providerId,
					)
				: options.providerContentFilter
					? UnifiedFinishReason.CONTENT_FILTER
					: UnifiedFinishReason.CLIENT_ERROR),
		internalContentFilter: options.outcome?.internalContentFilter ?? null,
		gatewayContentFilterEvaluation:
			options.outcome?.gatewayContentFilterEvaluation ?? null,
		promptTokens: null,
		completionTokens: null,
		totalTokens: null,
		reasoningTokens: null,
		cachedTokens: null,
		cacheWriteTokens: null,
		messages:
			getEffectiveRetentionLevel(options.organization, options.apiKey) ===
			"retain"
				? [
						{
							role: "user",
							content: options.request.prompt,
						},
					]
				: null,
		hasError:
			options.outcome?.hasError ??
			(!!upstreamFailure || !options.providerContentFilter),
		errorDetails: redactDetails
			? redactErrorDetails(errorDetails)
			: errorDetails,
		...(redactDetails && { internalErrorDetails: errorDetails }),
		...(upstreamFailure && {
			errorCategory: getLogErrorCategory({
				hasError: true,
				finishReason: upstreamFailure.finishReason,
				usedProvider: options.providerContext.providerId,
				errorDetails,
			}),
		}),
		cost: 0,
		inputCost: 0,
		outputCost: 0,
		cachedInputCost: 0,
		cacheWriteInputCost: 0,
		requestCost: 0,
		webSearchCost: 0,
		contentFilterCost: null,
		imageInputTokens: null,
		imageOutputTokens: null,
		imageInputCost: null,
		imageOutputCost: null,
		audioInputTokens: null,
		audioInputCost: null,
		videoOutputCost: 0,
		estimatedCost: false,
		discount: null,
		pricingTier: null,
		requestedServiceTier: null,
		usedServiceTier: null,
		canceled: false,
		streamed: false,
		cached: false,
		mode: options.project.mode,
		usedMode: options.providerContext.usedMode,
		routingMetadata: options.outcome
			? (options.routingMetadata ?? null)
			: buildVideoClientErrorRoutingMetadata(
					options.routingMetadata,
					options.providerContext,
					options.normalizedModel,
					options.statusCode,
					upstreamFailure?.attempts,
				),
		processedAt: null,
		rawRequest: null,
		rawResponse: null,
		upstreamRequest: null,
		upstreamResponse: null,
		dataStorageCost: "0",
	};
	await db.insert(tables.log).values(fitLogColumns(row));
	markRequestLogged();
}

export const videoAssets = new OpenAPIHono<ServerTypes>();
videoAssets.get("/jobs/:video_id/content", async (c) => {
	const videoId = c.req.param("video_id");
	const token = c.req.query("token");
	if (!token || !verifyVideoJobContentAccessToken(token, videoId)) {
		throw new HTTPException(401, {
			message: "Unauthorized: Invalid or expired video access token.",
		});
	}
	const job = await db.query.videoJob.findFirst({
		where: { id: { eq: videoId } },
	});
	if (!job) {
		throw new HTTPException(404, { message: "Video content is not available" });
	}
	await screenGeneratedVideo(job, (signal) =>
		streamVideoJobContent(job, new Headers(), {
			markDownloaded: false,
			signal,
		}),
	);
	return await streamVideoJobContent(job, c.req.raw.headers);
});

videos.openapi(createVideo, async (c): Promise<any> => {
	const startedAt = Date.now();
	const { rawBody, request: parsedRequest } = await parseJsonBody(c);
	const requestContext = await requireRequestContext(c);
	const { apiKey, project, organization, wallet, requestId, routingCfg } =
		requestContext;
	c.header("x-request-id", requestId);

	if (organization.kind === "devpass" && organization.devPlan !== "none") {
		throw new HTTPException(403, {
			message:
				"Video generation is not available for coding plans. Coding plans only include text-based inference.",
		});
	}
	if (isZeroDataRetentionEnabled(organization, apiKey)) {
		throw new HTTPException(400, {
			message:
				"Video generation is unavailable while zero data retention is active because video jobs require temporary output storage.",
		});
	}

	const klingPreview = isKling45Preview(parsedRequest.model);
	const videoDraft =
		parsedRequest.draft_id === undefined
			? null
			: await requireVideoDraft(requestContext, parsedRequest.draft_id);
	const request: CreateVideoRequest = videoDraft
		? {
				...parsedRequest,
				prompt: videoDraft.job.prompt,
				seconds: videoDraft.durationSeconds,
			}
		: {
				...parsedRequest,
				prompt: parsedRequest.prompt ?? "",
				seconds: parsedRequest.seconds ?? (klingPreview ? 10 : 0),
			};

	const { normalizedModel, requestedProvider } = getVideoModel(request.model);
	const keySelection: VideoKeySelection = {
		organizationId: organization.id,
		model: normalizedModel,
		variant: getLicensedOrganizationEnvVariant(organization),
		rateLimitExemption: (provider) => ({
			explicitProvider: provider === requestedProvider,
		}),
	};
	const firstFrameInput = getVideoFirstFrameInput(request);
	const lastFrameInput = getVideoLastFrameInput(request);
	const referenceImageInputs = getVideoReferenceImageInputs(request);
	const referenceVideoInputs = getVideoReferenceVideoInputs(request);
	const referenceAudioInputs = getVideoReferenceAudioInputs(request);
	const inputMode = getVideoInputMode(request);
	const sourceVideoInput = getVideoSourceInput(request);
	const inputImageCount = getVideoInputImageCount(
		inputMode,
		firstFrameInput,
		lastFrameInput,
		referenceImageInputs,
	);
	const debugMode = isDebugMode(c);
	const noFallback = isNoFallbackEnabled(c);
	const xNoFallbackHeaderSet =
		c.req.raw.headers.has("x-no-fallback") ||
		c.req.raw.headers.has("X-No-Fallback");

	const modelInfo = models.find((model) => model.id === normalizedModel);
	if (!modelInfo) {
		throw new HTTPException(400, {
			message: `Model ${normalizedModel} not found`,
		});
	}

	// Sandbox wallets can only spend on free models (none for video), so reject
	// paid video generation from test-mode end-user sessions.
	assertTestWalletModelAllowed(wallet, modelInfo);

	if (
		"imageInputRequired" in modelInfo &&
		modelInfo.imageInputRequired &&
		inputMode === "none"
	) {
		throw new HTTPException(400, {
			message: `Model ${normalizedModel} requires an input image. Please provide an image using the "image" field.`,
		});
	}

	if (
		videoDraft &&
		(videoDraft.job.model !== normalizedModel ||
			(requestedProvider !== undefined &&
				requestedProvider !== videoDraft.job.usedProvider))
	) {
		throw new HTTPException(400, {
			message: `Draft ${videoDraft.job.id} was rendered with ${videoDraft.job.usedProvider}/${videoDraft.job.model}; send that model`,
		});
	}

	const requestedSize =
		request.size ??
		(klingPreview ? (request.draft ? "848x480" : "1920x1080") : undefined);
	const requestedVideoSize =
		requestedSize === undefined ? undefined : getVideoSizeConfig(requestedSize);
	const renderDraft =
		request.draft === true ||
		(klingPreview && !videoDraft && requestedVideoSize?.resolution === "480p");
	if (
		videoDraft &&
		klingPreview &&
		requestedVideoSize?.resolution !== "1080p"
	) {
		throw new HTTPException(400, {
			message: "Kling 4.5 Preview drafts can only be completed at 1080p",
		});
	}
	if (
		videoDraft &&
		!(
			requestedVideoSize &&
			VIDEO_DRAFT_FINAL_RESOLUTIONS.has(requestedVideoSize.resolution)
		)
	) {
		throw new HTTPException(400, {
			message:
				"Rendering a draft again needs a 1080p or 4K size, such as 1920x1080 or 3840x2160",
		});
	}
	if (
		request.draft === true &&
		requestedVideoSize &&
		requestedVideoSize.resolution !== "480p"
	) {
		throw new HTTPException(400, {
			message:
				"Drafts render at 480p; omit size or send a 480p size such as 854x480",
		});
	}
	// A draft rendered again bills the draft's reference videos too.
	const billedReferenceVideoCount =
		videoDraft?.referenceVideoCount ?? referenceVideoInputs.length;
	const videoDurationSeconds = getVideoDurationSeconds(
		modelInfo,
		request.seconds,
	);
	// An edit keeps the source's length and a lip-sync video follows its audio
	// (up to the model maximum), so reserve against the longest output.
	const outputLengthFollowsInput =
		sourceVideoInput?.task === "edit" ||
		modelInfo.providers.some(
			(provider) =>
				(provider as ProviderModelMapping).videoDurationFollowsAudio,
		);
	const estimatedDurationSeconds =
		videoDurationSeconds === VIDEO_AUTO_DURATION_SECONDS
			? ((modelInfo as ModelDefinition).maxVideoDurationSeconds ?? 0)
			: outputLengthFollowsInput
				? Math.max(
						videoDurationSeconds,
						(modelInfo as ModelDefinition).maxVideoDurationSeconds ?? 0,
					)
				: videoDurationSeconds;

	const iamValidation = await validateRequestModelAccess({
		apiKey,
		organizationId: project.organizationId,
		providerAccessRestriction: organization.providerAccessRestriction,
		requestedModel: normalizedModel,
		requestedProvider,
		activeModelInfo: modelInfo,
		clientIp: getClientIpFromRequest(c),
	});

	if (!iamValidation.allowed) {
		throw new HTTPException(403, {
			message: iamValidation.reason ?? "Access to this model is not allowed",
		});
	}

	// Unpinned video routing picks among the model's providers, so drop the ones
	// the staff-managed restriction denies. Orgs without one are unaffected.
	const { providerAccessRestriction } = organization;
	// Widen first: spreading the catalogue's literal union exceeds TS limits.
	const baseModelInfo: ModelDefinition = modelInfo;
	const accessModelInfo: ModelDefinition = providerAccessRestriction
		? {
				...baseModelInfo,
				providers: baseModelInfo.providers.filter((provider) =>
					isProviderMappingAllowedByRestriction(
						providerAccessRestriction,
						provider.providerId,
						modelInfo.id,
					),
				),
			}
		: modelInfo;

	// Enterprise provider compliance policy: restrict video routing to providers
	// that meet the org's policy, and block before dispatch if none qualify.
	const videoCompliancePolicy = getActiveCompliancePolicy(organization, apiKey);
	const retainVideoPayloads =
		getEffectiveRetentionLevel(organization, apiKey) === "retain";
	let complianceModelInfo: ModelDefinition = accessModelInfo;
	if (videoCompliancePolicy) {
		// A pinned provider is dispatched directly, so block it explicitly even
		// when the model has other compliant providers (mirrors the chat path).
		const pinnedBlocked =
			requestedProvider !== undefined &&
			!isProviderIdCompliant(requestedProvider, videoCompliancePolicy);
		// The policy's model lists block the model outright.
		const modelBlocked = !isModelIdCompliant(
			modelInfo.id,
			videoCompliancePolicy,
		);
		const compliantProviders = filterCompliantProviders(
			accessModelInfo.providers as ProviderModelMapping[],
			videoCompliancePolicy,
		);
		if (pinnedBlocked || modelBlocked || compliantProviders.length === 0) {
			await logComplianceBlock(project.organizationId, {
				apiKeyId: apiKey.id,
				model: normalizedModel,
			});
			throw new HTTPException(403, {
				message: complianceBlockMessage(normalizedModel),
			});
		}
		complianceModelInfo = { ...accessModelInfo, providers: compliantProviders };
	}

	if (request.seed !== undefined) {
		const providers = complianceModelInfo.providers.filter(
			(provider) =>
				provider.providerId === "bytedance" &&
				isBytedanceSeedance2Model(provider.externalId) &&
				(!requestedProvider || requestedProvider === provider.providerId),
		);
		if (providers.length === 0) {
			throw new HTTPException(400, {
				message: "seed is only supported for bytedance Seedance 2.x models",
			});
		}
		complianceModelInfo = { ...complianceModelInfo, providers };
	}

	if (request.reasoning_effort !== undefined) {
		const providers = complianceModelInfo.providers.filter(
			(provider) =>
				provider.providerId === "fal-ai" &&
				provider.externalId === "blackforestlabs/flux-3-max" &&
				(!requestedProvider || requestedProvider === provider.providerId),
		);
		if (providers.length === 0) {
			throw new HTTPException(400, {
				message:
					"reasoning_effort is only supported for fal-ai/flux-3-max video generation",
			});
		}
		complianceModelInfo = { ...complianceModelInfo, providers };
	}

	if (renderDraft || videoDraft) {
		const providers = complianceModelInfo.providers.filter(
			(provider) =>
				(provider as ProviderModelMapping).supportsVideoDraft === true &&
				(!requestedProvider || requestedProvider === provider.providerId) &&
				(!videoDraft || videoDraft.job.usedProvider === provider.providerId),
		);
		if (providers.length === 0) {
			throw new HTTPException(400, {
				message: `Model ${normalizedModel} does not support draft mode`,
			});
		}
		complianceModelInfo = { ...complianceModelInfo, providers };
	}

	// Omitted size and audio default to what the model's mappings can serve,
	// so a minimal request works on every video model.
	const defaultCandidateMappings = getCandidateVideoProviderMappings(
		complianceModelInfo,
		requestedProvider,
	);
	let videoSize =
		requestedVideoSize ??
		getVideoSizeConfig(
			request.draft === true
				? "854x480"
				: getDefaultVideoSize(defaultCandidateMappings, isSupportedVideoSize),
		);
	const includeAudio =
		videoDraft?.includeAudio ??
		request.audio ??
		getDefaultVideoAudio(defaultCandidateMappings);
	const draftOptions: VideoDraftOptions | null = videoDraft
		? {
				mode: "finalize",
				upstreamId: videoDraft.job.upstreamId,
				durationSeconds: videoDraft.durationSeconds,
				includeAudio: videoDraft.includeAudio,
				hasVideoInput: videoDraft.hasVideoInput,
			}
		: renderDraft
			? { mode: "draft" }
			: null;

	const {
		providerMapping,
		providerContext,
		upstreamModelName,
		routingMetadata,
		orderedMappings,
	} = await resolveVideoExecution(
		complianceModelInfo,
		requestedProvider,
		videoSize,
		videoDurationSeconds,
		inputMode,
		inputImageCount,
		referenceVideoInputs.length,
		referenceAudioInputs.length,
		includeAudio,
		project,
		keySelection,
		requestId,
		noFallback,
		xNoFallbackHeaderSet,
		routingCfg,
		videoDraft?.job,
	);

	const videoId = shortid();
	let selectedProviderMapping = providerMapping;
	let selectedProviderContext = providerContext;
	let selectedUpstreamModelName = upstreamModelName;
	let enrichedRoutingMetadata = routingMetadata;
	let processedFirstFrame: ProcessedVideoImageInput | null;
	let processedLastFrameInput: ProcessedVideoImageInput | null;
	let processedReferenceImages: ProcessedVideoImageInput[];
	try {
		const frameLimitMB = klingPreview
			? KLING_PREVIEW_FRAME_LIMIT_MB
			: undefined;
		processedFirstFrame = await processVideoImageInput(
			firstFrameInput,
			frameLimitMB,
		);
		processedLastFrameInput = await processVideoImageInput(
			lastFrameInput,
			frameLimitMB,
		);
		if (klingPreview) {
			const startRatio = validateKlingPreviewFrame(processedFirstFrame);
			const endRatio = validateKlingPreviewFrame(processedLastFrameInput);
			const ratio = videoDraft?.aspectRatio ?? startRatio ?? endRatio;
			if (ratio) {
				videoSize =
					getVideoSizeForRatio(providerMapping, videoSize, ratio) ?? videoSize;
			}
		}
		processedReferenceImages =
			await processVideoImageInputs(referenceImageInputs);
	} catch (error) {
		if (error instanceof HTTPException && error.status >= 400) {
			await insertVideoClientErrorLog({
				request,
				requestId,
				apiKey,
				project,
				organization,
				normalizedModel,
				requestedProvider,
				providerContext: selectedProviderContext,
				upstreamModelName: selectedUpstreamModelName,
				routingMetadata: enrichedRoutingMetadata,
				statusCode: error.status,
				message: error.message,
				startedAt,
			});
		}
		throw error;
	}

	// Tiered gateway content filter on the prompt and decoded image inputs,
	// keyed on the provider the job is about to be dispatched to. Fails open.
	// Only a verdict that can block is awaited; otherwise the classifier runs in
	// the background and its evaluation is stamped on the job once it settles.
	let contentFilterEvaluation: GatewayContentFilterEvaluation | null = null;
	let pendingContentFilterEvaluation: Promise<GatewayContentFilterEvaluation | null> | null =
		null;
	const moderationImages = [
		processedFirstFrame,
		processedLastFrameInput,
		...processedReferenceImages,
	];
	const videoContentFilterSettings = await getContentFilterSettings();
	const videoModerationMessages = buildVideoModerationMessages(
		request.prompt,
		moderationImages,
	);
	const videoContentFilterContext = {
		requestId,
		organizationId: organization.id,
		projectId: project.id,
		apiKeyId: apiKey.id,
	};
	// Image safety screens the frames before any classifier or the provider
	// sees them, like chat inputs. A draft rendered again reuses inputs that
	// were screened with the draft.
	const videoImageSafety = videoDraft
		? null
		: startImageSafetyScan({
				messages: videoModerationMessages,
				settings: videoContentFilterSettings,
				organization,
				context: videoContentFilterContext,
				// Zero data retention rejects video requests before this point.
				origin: {
					endpoint: "videos",
					model: normalizedModel,
					zeroDataRetention: false,
				},
				provider: selectedProviderContext.providerId,
				signal: c.req.raw.signal,
			});
	if (!videoDraft) {
		recordImageHashes({
			messages: videoModerationMessages,
			direction: "input",
			endpoint: "videos",
			settings: videoContentFilterSettings,
			organization,
			context: videoContentFilterContext,
			// Zero data retention rejects video requests before this point.
			zeroDataRetention: false,
		});
	}
	// Source and reference videos are screened only with video safety on.
	const inputVideoUrls = [
		...(sourceVideoInput ? [sourceVideoInput.url] : []),
		...referenceVideoInputs,
	];
	if (!videoDraft) {
		recordVideoHashes({
			videos: inputVideoUrls.map((url, index) => ({ index, url })),
			direction: "input",
			endpoint: "videos",
			settings: videoContentFilterSettings,
			organization,
			context: videoContentFilterContext,
			zeroDataRetention: false,
		});
	}
	if (
		!videoDraft &&
		inputVideoUrls.length > 0 &&
		isVideoSafetyActive(videoContentFilterSettings, organization)
	) {
		// A URL the guard refuses is rejected here, never forwarded because
		// its scan failed open. DNS gets the same bound as the scan.
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				Promise.all(inputVideoUrls.map((url) => assertSafeUserContentUrl(url))),
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(
						() =>
							reject(
								new HostResolutionError(
									"Video URL validation timed out",
									true,
									undefined,
								),
							),
						VIDEO_URL_VALIDATION_TIMEOUT_MS,
					);
				}),
			]);
		} catch (error) {
			// A resolver outage is ours to retry, not the caller's input to fix.
			throw new HTTPException(
				isTransientHostResolutionError(error) ? 503 : 400,
				{ message: `Invalid video URL: ${toError(error).message}` },
			);
		} finally {
			clearTimeout(timer);
		}
	}
	const videoInputSafety = videoDraft
		? null
		: startVideoSafetyScan({
				videos: inputVideoUrls.map((url, index) => ({ index, url })),
				preserveMessages: videoModerationMessages,
				settings: videoContentFilterSettings,
				organization,
				context: videoContentFilterContext,
				origin: {
					endpoint: "videos",
					model: normalizedModel,
					zeroDataRetention: false,
				},
				provider: selectedProviderContext.providerId,
				signal: c.req.raw.signal,
			});
	const [imageScreening, videoScreening] = await Promise.all([
		videoImageSafety?.blocking ? videoImageSafety.outcome : null,
		videoInputSafety?.blocking ? videoInputSafety.outcome : null,
	]);
	// A block wins over a failed scan of the other kind.
	const videoImageSafetyOutcome =
		[imageScreening, videoScreening].find(
			(outcome) => outcome?.action === "blocked",
		) ??
		[imageScreening, videoScreening].find(
			(outcome) => outcome?.action === "failed_closed",
		) ??
		null;
	if (
		videoImageSafetyOutcome?.action === "blocked" ||
		videoImageSafetyOutcome?.action === "failed_closed"
	) {
		const blocked = videoImageSafetyOutcome.action === "blocked";
		const message = blocked
			? GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE
			: videoImageSafetyOutcome === videoScreening
				? "Video screening is temporarily unavailable. Please retry shortly."
				: "Image screening is temporarily unavailable. Please retry shortly.";
		const status = blocked ? 403 : 503;
		// The screening answer never depends on the log write.
		await insertVideoClientErrorLog({
			request,
			requestId,
			apiKey,
			project,
			organization,
			normalizedModel,
			requestedProvider,
			providerContext: selectedProviderContext,
			upstreamModelName: selectedUpstreamModelName,
			routingMetadata: enrichedRoutingMetadata,
			statusCode: status,
			message,
			startedAt,
			...(blocked
				? {
						outcome: {
							finishReason: "llmgateway_content_filter",
							unifiedFinishReason: UnifiedFinishReason.CONTENT_FILTER,
							hasError: false,
							internalContentFilter: true,
							gatewayContentFilterEvaluation: null,
						},
					}
				: {}),
		}).catch((error: unknown) => {
			logger.error("Failed to log an image-safety rejection", toError(error), {
				requestId,
			});
		});
		throw new HTTPException(status, { message });
	}
	const contentFilterPlan =
		videoDraft && !klingPreview
			? null
			: await resolveTieredContentFilterPlan(
					organization,
					selectedProviderContext.providerId,
					videoContentFilterSettings,
					undefined,
					{
						hasImageInput:
							videoDraft?.hasImageInput ??
							moderationImages.some((image) => image !== null),
						generatesImages: false,
					},
				);
	const draftPolicy =
		klingPreview && draftOptions
			? videoDraftPolicyFingerprint(
					contentFilterPlan,
					isContentFilterClassifierCompliant("openai", videoCompliancePolicy),
				)
			: null;
	const canRecheckInputs =
		!videoDraft || (!videoDraft.hasImageInput && !!request.prompt);
	if (
		videoDraft &&
		!canRecheckInputs &&
		draftPolicy &&
		draftPolicy !== videoDraft.verifiedPolicy
	) {
		throw new HTTPException(403, {
			message:
				"The original inputs cannot be checked under the current content policy. Create a new draft.",
		});
	}
	if (contentFilterPlan && canRecheckInputs) {
		// Prompts must never reach a classifier's provider when the org's
		// compliance policy excludes it.
		const classifierAllowed = (classifier: ContentFilterClassifier) =>
			isContentFilterClassifierCompliant(classifier, videoCompliancePolicy);
		const started = await startTieredContentFilter({
			plan: contentFilterPlan,
			messages: videoModerationMessages,
			context: videoContentFilterContext,
			signal: c.req.raw.signal,
			imagesAllowed: classifierAllowed("openai"),
			classifierAllowed,
			imagesCleared: videoImageSafety?.imagesCleared,
			// Zero data retention rejects video requests before this point.
			origin: {
				endpoint: "videos",
				model: normalizedModel,
				zeroDataRetention: false,
			},
		});
		contentFilterEvaluation = started.outcome?.evaluation ?? null;
		pendingContentFilterEvaluation =
			started.pending?.then((outcome) => {
				contentFilterEvaluation =
					outcome?.evaluation ?? contentFilterEvaluation;
				return contentFilterEvaluation;
			}) ?? null;
	}
	if (
		contentFilterEvaluation &&
		isContentFilterBlocked(contentFilterEvaluation)
	) {
		const blockMessage = getContentFilterEvaluationMessage(
			contentFilterPlan,
			contentFilterEvaluation,
		);
		const endedAt = Date.now();
		const logBlocked = async (
			evaluation: GatewayContentFilterEvaluation | null,
		) =>
			await insertVideoClientErrorLog({
				request,
				requestId,
				apiKey,
				project,
				organization,
				normalizedModel,
				requestedProvider,
				providerContext: selectedProviderContext,
				upstreamModelName: selectedUpstreamModelName,
				routingMetadata: enrichedRoutingMetadata,
				statusCode: 403,
				message: blockMessage,
				startedAt,
				endedAt,
				outcome: {
					finishReason: "llmgateway_content_filter",
					unifiedFinishReason: UnifiedFinishReason.CONTENT_FILTER,
					hasError: false,
					internalContentFilter: true,
					gatewayContentFilterEvaluation: evaluation,
				},
			});
		if (pendingContentFilterEvaluation) {
			// Shadow verdicts are still running: log once they settle, without
			// holding the 403 for them.
			markRequestLogged();
			void trackPendingWork(
				pendingContentFilterEvaluation
					.then(logBlocked)
					.catch((error: unknown) => {
						logger.error("Failed to insert blocked video log", {
							requestId,
							error: toError(error),
						});
					}),
			);
		} else {
			await logBlocked(contentFilterEvaluation);
		}
		throw new HTTPException(403, { message: blockMessage });
	}

	if (
		videoDraft &&
		draftPolicy &&
		canRecheckInputs &&
		(!contentFilterEvaluation || contentFilterEvaluation.moderationFailed)
	) {
		throw new HTTPException(503, {
			message:
				"The draft could not be checked under the current content policy. Please try again later.",
		});
	}

	const routingAttempts: RoutingAttempt[] = [];
	const failedProviders = new Set<string>();
	const triedKeysByProvider = new Map<string, TriedVideoKeys>();
	let retryCount = 0;

	let upstreamId: string | undefined;
	let upstreamRequest: Record<string, unknown> | undefined;
	let upstreamResponse: Record<string, unknown> | undefined;
	// The frame a provider delivers when it overrides the requested shape.
	let outputVideoSize: VideoSizeConfig = videoSize;
	const payerId = wallet?.id ?? organization.id;
	// The credit gate and the job insert are not one statement, so a
	// submission counts itself in the payer's in-flight total before reading the
	// pending sum of job rows, and only drops out of it after its own row
	// exists (or it fails). A concurrent submission therefore sees this one in
	// one of the two and cannot pass on the same balance.
	let inFlightVideoReservationUsd = 0;
	const releaseInFlightVideoReservation = async () => {
		if (inFlightVideoReservationUsd > 0) {
			const releasedUsd = inFlightVideoReservationUsd;
			inFlightVideoReservationUsd = 0;
			await releaseVideoSubmission(payerId, releasedUsd);
		}
	};
	// Other requests of a wallet see its videos in its holds, and the reverse.
	// Written before the others are read, so one of two always sees the other.
	const walletWithHolds =
		wallet && isSpendCapEnabled() && isCappedOrg(organization)
			? { ...wallet, walletId: wallet.id }
			: null;
	let walletVideoHeld = false;
	const getVideoCreditShortfallForMapping = async (
		mapping: ProviderModelMapping,
	): Promise<VideoCreditShortfall | null> => {
		const estimatedUsd = estimateVideoSpendUsd(
			mapping,
			videoSize.resolution,
			estimatedDurationSeconds,
			inputImageCount,
			getVideoInputDurationUpperBound(
				mapping,
				modelInfo,
				billedReferenceVideoCount,
			),
		);
		await releaseInFlightVideoReservation();
		const inFlightTotalUsd = await reserveVideoSubmission(
			payerId,
			estimatedUsd,
		);
		inFlightVideoReservationUsd = estimatedUsd;
		let otherHoldsUsd = new Decimal(0);
		if (walletWithHolds) {
			walletVideoHeld = true;
			await holdWalletVideo(
				walletWithHolds,
				walletWithHolds,
				videoId,
				estimatedUsd,
				VIDEO_SUBMISSION_TTL_SECONDS * 1000,
			);
			otherHoldsUsd = await getWalletHeldUsd(walletWithHolds.id, {
				videos: false,
			});
		}
		const { runningUsd, walletUsd } = wallet
			? // One snapshot, so a video that finishes or is billed counts once.
				await db.transaction(
					async (tx) => ({
						runningUsd: await getPendingVideoReservationUsd(
							tx,
							organization.id,
							wallet.id,
						),
						walletUsd: await getAvailableWalletUsd(tx, wallet, otherHoldsUsd),
					}),
					{ isolationLevel: "repeatable read", accessMode: "read only" },
				)
			: {
					runningUsd: await getPendingVideoReservationUsd(
						db,
						organization.id,
						undefined,
					),
				};
		const pendingUsd =
			runningUsd + Math.max(0, inFlightTotalUsd - estimatedUsd);
		// Only its own balance pays for a wallet's video, no plan of the org.
		const shortfall = getVideoCreditShortfall(
			walletUsd === undefined
				? organization
				: { ...organization, credits: walletUsd, chatPlan: "none" },
			estimatedUsd,
			pendingUsd,
		);
		if (shortfall) {
			await releaseInFlightVideoReservation();
		}
		return shortfall;
	};

	// Video generation is the priciest endpoint per request, so the credits-billed
	// path gets the same per-org spend-cap gate as the other paid endpoints.
	// Exempt with a wallet: it must cover the estimate, so the org pays only what
	// a video costs beyond that, and the worker counts it.
	if (selectedProviderContext.usedMode === "credits" && !wallet) {
		await assertSpendLimit(c, organization, false);
	}

	try {
		for (;;) {
			// Gate on this mapping's estimated cost: a cheaper fallback provider may
			// still fit the remaining balance.
			const creditShortfall =
				selectedProviderContext.usedMode === "credits"
					? await getVideoCreditShortfallForMapping(selectedProviderMapping)
					: null;
			if (creditShortfall) {
				routingAttempts.push({
					provider: selectedProviderContext.providerId,
					model: modelInfo.id,
					credentialSource: videoCredentialSource(selectedProviderContext),
					...videoProviderKeyIdentity(selectedProviderContext),
					status_code: 402,
					error_type: "insufficient_credits",
					succeeded: false,
				});
				failedProviders.add(selectedProviderContext.providerId);

				const nextProvider =
					!requestedProvider && !noFallback && !videoDraft
						? selectNextProvider(
								enrichedRoutingMetadata?.providerScores ?? [],
								failedProviders,
								orderedMappings,
							)
						: null;
				if (!nextProvider) {
					throw getInsufficientVideoGenerationBalanceError(
						creditShortfall,
						wallet ? "wallet" : "organization",
					);
				}

				const nextMapping = orderedMappings.find(
					(mapping) =>
						mapping.providerId === nextProvider.providerId &&
						(mapping.region ?? undefined) === nextProvider.region,
				);
				if (!nextMapping) {
					throw getInsufficientVideoGenerationBalanceError(
						creditShortfall,
						wallet ? "wallet" : "organization",
					);
				}

				selectedProviderMapping = nextMapping;
				selectedProviderContext = await resolveProviderContext(
					nextMapping.providerId as Provider,
					project,
					keySelection,
					requestId,
				);
				// A hybrid project can fall back from a BYOK provider to a
				// credits-billed one mid-loop; re-apply the spend-cap gate the
				// pre-loop check only enforced for the initial provider.
				if (selectedProviderContext.usedMode === "credits" && !wallet) {
					await assertSpendLimit(c, organization, false);
				}
				selectedUpstreamModelName = getVideoUpstreamModelName(
					nextMapping.providerId as Provider,
					nextMapping.externalId,
					videoSize,
					inputMode,
				);
				continue;
			}

			if (
				isGoogleVertexVideoProvider(selectedProviderContext.providerId) &&
				!getVertexVideoOutputBucket(selectedProviderContext) &&
				getEffectiveRetentionLevel(organization, apiKey) === "none"
			) {
				const statusCode = 400;
				routingAttempts.push({
					provider: selectedProviderContext.providerId,
					model: modelInfo.id,
					credentialSource: videoCredentialSource(selectedProviderContext),
					...videoProviderKeyIdentity(selectedProviderContext),
					status_code: statusCode,
					error_type: "client_error",
					succeeded: false,
				});
				failedProviders.add(selectedProviderContext.providerId);

				const nextProvider =
					!requestedProvider && !noFallback && !videoDraft
						? selectNextProvider(
								enrichedRoutingMetadata?.providerScores ?? [],
								failedProviders,
								orderedMappings,
							)
						: null;
				if (!nextProvider) {
					throw new HTTPException(400, {
						message: getVertexInlineVideoRetentionMessage(
							selectedProviderContext,
						),
					});
				}

				const nextMapping = orderedMappings.find(
					(mapping) =>
						mapping.providerId === nextProvider.providerId &&
						(mapping.region ?? undefined) === nextProvider.region,
				);
				if (!nextMapping) {
					throw new HTTPException(400, {
						message: getVertexInlineVideoRetentionMessage(
							selectedProviderContext,
						),
					});
				}

				selectedProviderMapping = nextMapping;
				selectedProviderContext = await resolveProviderContext(
					nextMapping.providerId as Provider,
					project,
					keySelection,
					requestId,
				);
				// A hybrid project can fall back from a BYOK provider to a
				// credits-billed one mid-loop; re-apply the spend-cap gate the
				// pre-loop check only enforced for the initial provider.
				if (selectedProviderContext.usedMode === "credits" && !wallet) {
					await assertSpendLimit(c, organization, false);
				}
				selectedUpstreamModelName = getVideoUpstreamModelName(
					nextMapping.providerId as Provider,
					nextMapping.externalId,
					videoSize,
					inputMode,
				);
				continue;
			}

			try {
				const upstreamJob = await createUpstreamVideoJob(
					selectedProviderContext,
					selectedProviderMapping,
					videoSize,
					request.prompt,
					videoDurationSeconds,
					includeAudio,
					inputMode,
					firstFrameInput,
					lastFrameInput,
					referenceImageInputs,
					referenceVideoInputs,
					referenceAudioInputs,
					processedFirstFrame,
					processedLastFrameInput,
					processedReferenceImages,
					videoId,
					organization.id,
					project.id,
					sourceVideoInput,
					organization.safetyIdentifier,
					request.reasoning_effort,
					draftOptions,
					request.seed,
				);
				upstreamId = upstreamJob.upstreamId;
				upstreamRequest = upstreamJob.upstreamRequest;
				const finishedError = getFinishedVideoError(
					upstreamJob.upstreamResponse,
				);
				upstreamResponse = finishedError
					? {
							...upstreamJob.upstreamResponse,
							status: "failed",
							error: finishedError,
						}
					: upstreamJob.upstreamResponse;
				outputVideoSize = upstreamJob.outputVideoSize ?? videoSize;
				routingAttempts.push({
					provider: selectedProviderContext.providerId,
					model: modelInfo.id,
					credentialSource: videoCredentialSource(selectedProviderContext),
					...videoProviderKeyIdentity(selectedProviderContext),
					status_code: 200,
					error_type: "none",
					succeeded: true,
				});
				break;
			} catch (error) {
				const statusCode = error instanceof HTTPException ? error.status : 0;
				const { retryErrorType, finishReason } = classifyVideoError(
					error,
					videoCredentialSource(selectedProviderContext),
				);
				routingAttempts.push({
					provider: selectedProviderContext.providerId,
					model: modelInfo.id,
					credentialSource: videoCredentialSource(selectedProviderContext),
					...videoProviderKeyIdentity(selectedProviderContext),
					status_code: statusCode,
					error_type: getErrorType(statusCode),
					succeeded: false,
				});
				// Null when the upstream answer may reach the customer as it is.
				const accountError =
					error instanceof UpstreamVideoError
						? providerAccountErrorResponse({
								provider: selectedProviderContext.providerId,
								status: statusCode,
								statusText: error.upstream.statusText,
								responseText: error.upstream.responseText,
								upstreamHeaders: error.upstream.headers,
								finishReason,
								credentialSource: videoCredentialSource(
									selectedProviderContext,
								),
							})
						: null;
				const isUpstreamFailure =
					error instanceof UpstreamVideoError &&
					(accountError !== null ||
						isRetryableErrorType(finishReason) ||
						// The rejection log skips a content filter block sent as a 5xx.
						(statusCode >= 500 && finishReason === "content_filter"));
				const logFailedSubmission = async (failure: HTTPException) =>
					await insertVideoClientErrorLog({
						request,
						requestId,
						apiKey,
						project,
						organization,
						normalizedModel,
						requestedProvider,
						providerContext: selectedProviderContext,
						upstreamModelName: selectedUpstreamModelName,
						routingMetadata: enrichedRoutingMetadata,
						statusCode,
						message: failure.message,
						startedAt,
						providerContentFilter:
							failure.cause === PROVIDER_CONTENT_FILTER_CAUSE,
						...(isUpstreamFailure &&
							failure instanceof UpstreamVideoError && {
								upstreamFailure: {
									finishReason,
									statusText: failure.upstream.statusText,
									responseText: failure.upstream.responseText,
									attempts: [...routingAttempts],
								},
							}),
					});
				if (
					statusCode === 400 &&
					error instanceof HTTPException &&
					!isUpstreamFailure
				) {
					await logFailedSubmission(error);
				}
				// Nothing is left to try: answer the customer.
				const failSubmission = async (): Promise<Response> => {
					// The rejection log skips 5xx answers and only sees the response.
					if (isUpstreamFailure) {
						await logFailedSubmission(error).catch((logError: unknown) => {
							logger.error(
								"Failed to log a failed video submission",
								toError(logError),
								{ requestId },
							);
						});
					}
					if (!accountError) {
						throw error;
					}
					return c.json(
						accountError.body,
						accountError.status,
						accountError.headers,
					);
				};
				const blockedSafetyIdentifier =
					error instanceof HTTPException &&
					error.cause === SAFETY_IDENTIFIER_BLOCKED_CODE;
				if (blockedSafetyIdentifier) {
					reportBlockedSafetyIdentifier({
						organizationId: organization.id,
						projectId: project.id,
						apiKeyId: apiKey.id,
						requestId,
						usedProvider: selectedProviderContext.providerId,
						usedModel: selectedUpstreamModelName,
						sentSafetyIdentifier: sendsOrganizationSafetyIdentifier(
							selectedProviderContext,
						),
					});
				}
				// Only the draft's own credential can render it again.
				if (videoDraft) {
					return await failSubmission();
				}
				// Another key of the same provider first: a revoked or misconfigured
				// credential fails on its own. A Kling preview or fal-ai submission that was not
				// rejected outright may already have been charged. A blocked safety
				// identifier is never rotated: another key would evade the block.
				const rotateKey =
					klingPreview || selectedProviderContext.providerId === "fal-ai"
						? !blockedSafetyIdentifier &&
							(statusCode === 401 ||
								statusCode === 403 ||
								error instanceof ProviderKeyRateLimitError)
						: shouldRetryAlternateKey(
								retryErrorType,
								statusCode,
								error instanceof Error ? error.message : undefined,
							);
				if (rotateKey) {
					let triedKeys = triedKeysByProvider.get(
						selectedProviderContext.providerId,
					);
					if (!triedKeys) {
						triedKeys = { providerKeyIds: new Set(), envIndices: new Set() };
						triedKeysByProvider.set(
							selectedProviderContext.providerId,
							triedKeys,
						);
					}
					const alternateKeyContext = await resolveAlternateVideoKey(
						selectedProviderContext,
						triedKeys,
						project,
						keySelection,
						requestId,
					);
					if (alternateKeyContext) {
						selectedProviderContext = alternateKeyContext;
						// Hybrid mode falls back from the org's own key to a
						// credits-billed one once its keys are exhausted.
						if (selectedProviderContext.usedMode === "credits" && !wallet) {
							await assertSpendLimit(c, organization, false);
						}
						continue;
					}
				}

				failedProviders.add(selectedProviderContext.providerId);

				const remainingProviders = (
					enrichedRoutingMetadata?.providerScores ?? []
				)
					.map((score) => score.providerId)
					.filter((providerId) => !failedProviders.has(providerId)).length;
				if (
					// A failed/ambiguous submission may already have been charged.
					klingPreview ||
					selectedProviderContext.providerId === "fal-ai" ||
					!shouldRetryRequest({
						requestedProvider,
						noFallback,
						errorType: retryErrorType,
						retryCount,
						remainingProviders,
						usedProvider: selectedProviderContext.providerId,
						maxRetries: routingCfg.retry.maxRetries,
					})
				) {
					return await failSubmission();
				}

				const nextProvider = selectNextProvider(
					enrichedRoutingMetadata?.providerScores ?? [],
					failedProviders,
					orderedMappings,
				);

				if (!nextProvider) {
					return await failSubmission();
				}

				const nextMapping = orderedMappings.find(
					(mapping) =>
						mapping.providerId === nextProvider.providerId &&
						(mapping.region ?? undefined) === nextProvider.region,
				);
				if (!nextMapping) {
					return await failSubmission();
				}

				selectedProviderMapping = nextMapping;
				selectedProviderContext = await resolveProviderContext(
					nextMapping.providerId as Provider,
					project,
					keySelection,
					requestId,
				);
				// A hybrid project can fall back from a BYOK provider to a
				// credits-billed one mid-loop; re-apply the spend-cap gate the
				// pre-loop check only enforced for the initial provider.
				if (selectedProviderContext.usedMode === "credits" && !wallet) {
					await assertSpendLimit(c, organization, false);
				}
				selectedUpstreamModelName = getVideoUpstreamModelName(
					nextMapping.providerId as Provider,
					nextMapping.externalId,
					videoSize,
					inputMode,
				);
				retryCount++;
			}
		}

		if (!upstreamId || !upstreamRequest || !upstreamResponse) {
			throw new HTTPException(500, {
				message: "Video provider selection failed before job creation",
			});
		}

		if (enrichedRoutingMetadata) {
			enrichedRoutingMetadata = {
				...enrichedRoutingMetadata,
				selectedProvider: selectedProviderContext.providerId,
				routing: routingAttempts,
				providerScores: enrichedRoutingMetadata.providerScores.map((score) => {
					// A provider that succeeded on another key did not fail.
					const failedAttempt = routingAttempts.some(
						(attempt) =>
							attempt.provider === score.providerId && attempt.succeeded,
					)
						? undefined
						: routingAttempts
								.filter(
									(attempt) =>
										attempt.provider === score.providerId &&
										attempt.succeeded === false,
								)
								.at(-1);
					return failedAttempt
						? {
								...score,
								failed: true,
								status_code: failedAttempt.status_code,
								error_type: failedAttempt.error_type,
							}
						: score;
				}),
			};
		}
		const storageUri = extractStorageUri(upstreamResponse);
		const parsedStorageUri = parseGcsUri(storageUri);

		const initialStatus = normalizeVideoStatus(upstreamResponse.status);
		// See estimateVideoSpendUsd: stamped on the job, this counts against the
		// payer's credits until the worker finalizes the job. A failed job costs
		// nothing.
		const reservedUsd =
			selectedProviderContext.usedMode === "credits" &&
			initialStatus !== "failed"
				? estimateVideoSpendUsd(
						selectedProviderMapping,
						videoSize.resolution,
						estimatedDurationSeconds,
						inputImageCount,
						getVideoInputDurationUpperBound(
							selectedProviderMapping,
							modelInfo,
							billedReferenceVideoCount,
						),
					)
				: 0;
		// Reserve it against the org's spend-cap counters too, so concurrent
		// submissions see each other; the worker reconciles it to the actual billed
		// cost (refunding it entirely for failed jobs) at finalization. Wallet
		// spend is not org spend.
		const reservedSpendUsd = wallet ? 0 : reservedUsd;
		const airsideRoutingSnapshot = await getAirsideRoutingSnapshot(
			selectedProviderContext.providerId,
			normalizedModel,
		);
		const storedContentFilterEvaluation = contentFilterEvaluation;
		const clientSafetyParams = getClientSafetyIdentifierParams(request);
		if (walletWithHolds) {
			// Before the insert: from then on the worker may end the hold.
			await holdWalletVideo(
				walletWithHolds,
				walletWithHolds,
				videoId,
				reservedUsd,
				PENDING_VIDEO_RESERVATION_WINDOW_MS,
			);
		}
		const created = await storeAcceptedVideoJob({
			id: videoId,
			requestId,
			organizationId: organization.id,
			projectId: project.id,
			apiKeyId: apiKey.id,
			// Owner for per-end-user logging/isolation; null for normal developer
			// keys.
			endUserSessionId: apiKey.endUserSession?.id ?? null,
			endCustomerWalletId: apiKey.endCustomerWalletId ?? null,
			mode: project.mode,
			usedMode: selectedProviderContext.usedMode,
			model: normalizedModel,
			requestedProvider: requestedProvider ?? null,
			usedProvider: selectedProviderContext.providerId,
			usedModel: selectedUpstreamModelName,
			...airsideRoutingSnapshot,
			providerConfigIndex: selectedProviderContext.configIndex,
			managedProviderKeyId:
				selectedProviderContext.managedProviderKeyId ?? null,
			providerKeyId: selectedProviderContext.providerKeyId ?? null,
			upstreamId,
			prompt: retainVideoPayloads ? request.prompt : "",
			status: initialStatus,
			progress: extractProgress(upstreamResponse),
			error: clientFacingVideoJobError(
				{
					usedProvider: selectedProviderContext.providerId,
					usedMode: selectedProviderContext.usedMode,
				},
				initialStatus,
				upstreamResponse,
				"provider",
			),
			contentUrl: extractContentUrl(upstreamResponse),
			storageProvider: parsedStorageUri ? "gcs" : null,
			storageBucket: parsedStorageUri?.bucket ?? null,
			storageObjectPath: parsedStorageUri?.objectPath ?? null,
			storageUri,
			storageExpiresAt: null,
			contentType:
				typeof upstreamResponse.mime_type === "string"
					? upstreamResponse.mime_type
					: "video/mp4",
			completedAt:
				parseTimestamp(upstreamResponse.completed_at) ??
				(initialStatus === "failed" ? new Date() : null),
			expiresAt: parseTimestamp(upstreamResponse.expires_at),
			lastPolledAt: null,
			nextPollAt: new Date(),
			pollAttemptCount: 0,
			callbackUrl: request.callback_url ?? null,
			callbackSecret: request.callback_secret ?? null,
			callbackStatus: request.callback_url ? "pending" : "none",
			routingMetadata: enrichedRoutingMetadata ?? null,
			upstreamCreateResponse: {
				...upstreamResponse,
				llmgateway_video_env_sources: selectedProviderContext.envSources,
				llmgateway_requested_size: outputVideoSize.size,
				...(draftOptions || klingPreview
					? {
							llmgateway_video_credential_pin: videoCredentialPin(
								selectedProviderContext,
							),
						}
					: {}),
				llmgateway_requested_resolution: videoSize.resolution,
				llmgateway_requested_duration_seconds: videoDurationSeconds,
				llmgateway_input_image_count: inputImageCount,
				llmgateway_reference_video_count: billedReferenceVideoCount,
				...(draftOptions?.mode === "draft"
					? {
							llmgateway_video_draft: true,
							...(klingPreview
								? {
										llmgateway_verified_draft_policy:
											(storedContentFilterEvaluation?.action === "passed" ||
												storedContentFilterEvaluation?.action === "logged") &&
											!storedContentFilterEvaluation.moderationFailed
												? draftPolicy
												: null,
									}
								: {}),
							llmgateway_draft_managed_key:
								!!selectedProviderContext.managedProviderKeyId,
						}
					: {}),
				...(videoDraft ? { llmgateway_draft_id: videoDraft.job.id } : {}),
				llmgateway_reserved_spend_usd: reservedUsd,
				llmgateway_video_spend_tracking: klingPreview && reservedSpendUsd > 0,
				// Carried onto the job's log row (params) by the worker.
				...(clientSafetyParams.safety_identifier !== undefined
					? {
							llmgateway_safety_identifier:
								clientSafetyParams.safety_identifier,
						}
					: {}),
				// Carried onto the job's log row by the worker at finalization.
				...(storedContentFilterEvaluation
					? {
							llmgateway_content_filter_evaluation:
								storedContentFilterEvaluation,
						}
					: {}),
				...(debugMode && retainVideoPayloads
					? {
							llmgateway_raw_request: rawBody,
							llmgateway_upstream_request: upstreamRequest,
						}
					: {}),
			},
			upstreamStatusResponse: upstreamResponse,
		});
		walletVideoHeld = false;

		// After the insert: the job row is what tells the worker a reservation
		// exists to reconcile. A zero reservation (BYOK, wallet) records no spend
		// but still stamps org activity. recordSpend is fail-open, matching the
		// counters' overall best-effort semantics.
		if (klingPreview && reservedSpendUsd > 0) {
			await Promise.all([
				markOrgRequestActivity(organization.id),
				recordVideoJobSpend(created, reservedSpendUsd),
			]);
		} else {
			await recordSpend(organization.id, reservedSpendUsd);
		}
		// The worker writes the final log directly, outside gateway rate-limit accounting.
		const submittedKeyId =
			created.providerKeyId ?? created.managedProviderKeyId;
		if (submittedKeyId && !klingPreview) {
			await recordProviderKeyUsageById(submittedKeyId, 0, normalizedModel);
		}

		// A background evaluation (or shadow verdicts behind an inline one) that
		// settled after the insert is merged into the job row, where the worker
		// reads it at finalization.
		if (pendingContentFilterEvaluation) {
			void trackPendingWork(
				pendingContentFilterEvaluation
					.then(async (evaluation) => {
						if (!evaluation || evaluation === storedContentFilterEvaluation) {
							return;
						}
						await db
							.update(tables.videoJob)
							.set({
								upstreamCreateResponse: sql`${tables.videoJob.upstreamCreateResponse} || ${JSON.stringify({ llmgateway_content_filter_evaluation: evaluation })}::jsonb`,
							})
							.where(eq(tables.videoJob.id, created.id));
					})
					.catch((error: unknown) => {
						logger.error("Failed to store video content filter evaluation", {
							requestId,
							error: toError(error),
						});
					}),
			);
		}

		logger.info("Created video job", {
			videoId: created.id,
			upstreamId,
			projectId: project.id,
			organizationId: organization.id,
			model: normalizedModel,
			usedProvider: selectedProviderContext.providerId,
		});

		return c.json(await serializeVideoJob(created));
	} finally {
		if (walletWithHolds && walletVideoHeld) {
			await finishWalletVideo(walletWithHolds, videoId, 0);
		}
		await releaseInFlightVideoReservation();
	}
});

videos.openapi(getVideo, async (c): Promise<any> => {
	const context = await requireRequestContext(c, {
		enforceProjectBudget: false,
	});
	const { video_id: videoId } = c.req.valid("param");
	const job = await requireVideoJobForProject(context, videoId);
	const serialized = await serializeVideoJob(job);
	// A generated video that screening blocked is not offered for download.
	if (await isGeneratedVideoBlocked(job)) {
		return c.json({ ...serialized, content: undefined });
	}
	return c.json(serialized);
});

videos.openapi(getVideoLogContent, async (c) => {
	const { log_id: logId } = c.req.valid("param");
	const { token } = c.req.valid("query");
	if (!token || !verifyVideoContentAccessToken(token, logId)) {
		throw new HTTPException(401, {
			message: "Unauthorized: Invalid or expired video access token.",
		});
	}

	const videoJob = await findVideoJobCached(
		`videoJob:byLog:${logId}`,
		`video-job:by-log:${logId}`,
		eq(tables.videoJob.logId, logId),
	);
	if (!videoJob) {
		throw new HTTPException(404, {
			message: "Video content is not available",
		});
	}
	await screenGeneratedVideo(videoJob, (signal) =>
		streamVideoJobContent(videoJob, new Headers(), {
			markDownloaded: false,
			signal,
		}),
	);

	const directSourceUrl = await getVideoSourceUrlFromCacheOrJob(
		logId,
		videoJob,
	);
	if (directSourceUrl) {
		const response = await streamVideoFromUrl(
			directSourceUrl,
			c.req.raw.headers,
		);
		if (response.ok) {
			await markVideoDownloaded(logId);
		}
		return response;
	}

	if (videoJob.storageUri) {
		const signedUrl = await getExternalVideoContentUrl(videoJob);
		if (!signedUrl) {
			throw new HTTPException(404, {
				message: "Video content is not available",
			});
		}

		const response = await streamVideoFromUrl(
			signedUrl,
			c.req.raw.headers,
			videoJob.contentType,
		);
		if (response.ok) {
			await markVideoDownloaded(logId);
		}
		return response;
	}

	if (shouldProxyDirectUpstreamVideoContent(videoJob)) {
		const response = await streamDirectUpstreamVideoContent(
			videoJob,
			c.req.raw.headers,
		);
		if (response.ok) {
			await markVideoDownloaded(logId);
		}
		return response;
	}

	const inlineVideo = getInlineGoogleVertexVideoFromBodies([
		videoJob.upstreamStatusResponse,
		videoJob.upstreamCreateResponse,
	]);
	if (!inlineVideo) {
		throw new HTTPException(404, {
			message: "Video content is not available",
		});
	}

	await markVideoDownloaded(logId);
	return inlineVideoResponse(
		Uint8Array.from(Buffer.from(inlineVideo.bytesBase64Encoded, "base64")),
		inlineVideo.mimeType,
		c.req.raw.headers,
	);
});

videos.openapi(getVideoContent, async (c) => {
	const context = await requireRequestContext(c, {
		enforceProjectBudget: false,
	});
	const { video_id: videoId } = c.req.valid("param");
	const job = await requireVideoJobForProject(context, videoId);
	await screenGeneratedVideo(job, (signal) =>
		streamVideoJobContent(job, new Headers(), {
			markDownloaded: false,
			signal,
		}),
	);
	return await streamVideoJobContent(job, c.req.raw.headers);
});
function getGoogleAiStudioVideoResolution(
	videoSize: VideoSizeConfig,
): "360p" | "720p" | "1080p" | "4k" {
	switch (videoSize.resolution) {
		case "360p":
			return "360p";
		case "1080p":
			return "1080p";
		case "4k":
			return "4k";
		default:
			return "720p";
	}
}
async function createGoogleAiStudioVideoJob(
	providerContext: ProviderContext,
	providerMapping: ProviderModelMapping,
	videoSize: VideoSizeConfig,
	prompt: string,
	durationSeconds: number,
	firstFrame: ProcessedVideoImageInput | null,
	lastFrame: ProcessedVideoImageInput | null,
	referenceImages: ProcessedVideoImageInput[],
	referenceVideoUrls: string[],
	sourceVideo: VideoSourceInput | null,
): Promise<{
	upstreamId: string;
	upstreamRequest: Record<string, unknown>;
	upstreamResponse: Record<string, unknown>;
}> {
	const upstreamModelName = providerMapping.externalId;
	const imageParts = [firstFrame, lastFrame, ...referenceImages]
		.filter((image): image is ProcessedVideoImageInput => image !== null)
		.map((image) => ({
			type: "image",
			data: image.bytesBase64Encoded,
			mime_type: image.mimeType,
		}));
	// Google fetches the HTTPS URLs itself; still refuse internal targets.
	const videoUrls = [
		...(sourceVideo ? [sourceVideo.url] : []),
		...referenceVideoUrls,
	];
	for (const url of videoUrls) {
		try {
			await assertSafeUserContentUrl(url);
		} catch (error) {
			throw new HTTPException(400, {
				message: `Invalid video URL: ${toError(error).message}`,
			});
		}
	}
	const videoParts = videoUrls.map((uri) => ({ type: "video", uri }));
	// Frame tags tell the model the images are the opening/closing frames rather
	// than subject references.
	const frameTags = [
		firstFrame && !prompt.includes("<FIRST_FRAME>") ? "<FIRST_FRAME>" : null,
		lastFrame && !prompt.includes("<LAST_FRAME>") ? "<LAST_FRAME>" : null,
	].filter((tag): tag is string => tag !== null);
	const text =
		frameTags.length > 0 ? `${frameTags.join(" ")} ${prompt}` : prompt;
	const parts = [...imageParts, ...videoParts];
	const resolution = getGoogleAiStudioVideoResolution(videoSize);
	// Edit keeps the source's length and framing: Google rejects duration and
	// aspect_ratio for it. Extend inherits the source's framing.
	const responseFormat =
		sourceVideo?.task === "edit"
			? { type: "video", delivery: "uri", resolution }
			: sourceVideo?.task === "extend"
				? {
						type: "video",
						delivery: "uri",
						resolution,
						duration: `${durationSeconds}s`,
					}
				: {
						type: "video",
						delivery: "uri",
						aspect_ratio: getVertexAspectRatio(videoSize),
						resolution,
						duration: `${durationSeconds}s`,
					};
	const upstreamRequest: Record<string, unknown> = {
		model: upstreamModelName,
		input: parts.length > 0 ? [...parts, { type: "text", text }] : text,
		background: true,
		response_format: responseFormat,
		...(sourceVideo
			? { generation_config: { video_config: { task: sourceVideo.task } } }
			: {}),
	};

	const rawResponse = await fetchUpstreamJson(
		joinUrl(providerContext.baseUrl, "/v1beta/interactions"),
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-goog-api-key": providerContext.token,
				...getProviderHeaders("google-ai-studio", providerContext.token, {
					requestId: providerContext.requestId,
				}),
			},
			body: JSON.stringify(upstreamRequest),
		},
		providerContext,
	);

	const interactionId =
		typeof rawResponse.id === "string" && rawResponse.id.length > 0
			? rawResponse.id
			: null;
	if (!interactionId) {
		throw new HTTPException(502, {
			message:
				"Google AI Studio video response did not include an interaction id",
		});
	}

	return {
		upstreamId: interactionId,
		// Inline image bytes are not worth persisting on the job row.
		upstreamRequest: {
			...upstreamRequest,
			input:
				parts.length > 0
					? [
							...imageParts.map(({ type, mime_type }) => ({ type, mime_type })),
							...videoParts,
							{ type: "text", text },
						]
					: text,
		},
		upstreamResponse: addRequestedVideoMetadata(
			{
				...rawResponse,
				id: interactionId,
				model: upstreamModelName,
				// An edit keeps the source's length, which Google caps.
				duration:
					sourceVideo?.task === "edit"
						? GEMINI_OMNI_MAX_SOURCE_VIDEO_SECONDS
						: durationSeconds,
			},
			videoSize,
		),
	};
}
function getGoogleAiStudioVideoFileNameFromJob(
	job: VideoJobRecord,
): string | null {
	if (job.usedProvider !== "google-ai-studio") {
		return null;
	}
	return getGoogleAiStudioVideoFileName([job.upstreamStatusResponse]);
}
interface VideoSourceInput {
	url: string;
	task: "edit" | "extend";
}

function getVideoSourceInput(
	request: z.infer<typeof createVideoRequestSchema>,
): VideoSourceInput | null {
	if (!request.video) {
		return null;
	}
	return {
		url:
			typeof request.video === "string"
				? request.video
				: request.video.video_url,
		task: request.video_task ?? "edit",
	};
}
function isGoogleAiStudioVideoProvider(providerId: string): boolean {
	return providerId === "google-ai-studio";
}
function getVideoInputDurationUpperBound(
	mapping: ProviderModelMapping,
	modelInfo: ModelDefinition,
	referenceVideoCount: number,
): number {
	return estimateVideoInputDurationSeconds(
		mapping,
		referenceVideoCount > 0,
		modelInfo.maxVideoDurationSeconds,
	);
}
async function streamVideoJobContent(
	job: VideoJobRecord,
	headers: Headers,
	{
		markDownloaded = true,
		signal,
	}: { markDownloaded?: boolean; signal?: AbortSignal } = {},
): Promise<Response> {
	if (job.status !== "completed") {
		throw new HTTPException(409, {
			message: `Video is not ready yet. Current status: ${job.status}`,
		});
	}

	if (!job.contentUrl && !job.storageUri) {
		if (shouldProxyDirectUpstreamVideoContent(job)) {
			const logId = job.logId;
			const response = await streamDirectUpstreamVideoContent(
				job,
				headers,
				signal,
			);
			if (markDownloaded && logId && response.ok) {
				await markVideoDownloaded(logId);
			}
			return response;
		}

		const inlineVideo = getGoogleVertexInlineVideo(job);
		if (!inlineVideo) {
			throw new HTTPException(404, {
				message: "Video content is not available",
			});
		}

		const bytes = Uint8Array.from(
			Buffer.from(inlineVideo.bytesBase64Encoded, "base64"),
		);
		return inlineVideoResponse(bytes, inlineVideo.mimeType, headers);
	}

	const contentUrl = job.contentUrl ?? (await getExternalVideoContentUrl(job));
	if (!contentUrl) {
		const inlineVideo = getGoogleVertexInlineVideo(job);
		if (inlineVideo) {
			const bytes = Uint8Array.from(
				Buffer.from(inlineVideo.bytesBase64Encoded, "base64"),
			);
			return inlineVideoResponse(bytes, inlineVideo.mimeType, headers);
		}

		throw new HTTPException(404, {
			message: "Video content is not available",
		});
	}

	const logId = job.logId;
	const response = await streamVideoFromUrl(
		contentUrl,
		headers,
		job.contentType,
		signal,
	);
	if (markDownloaded && logId && response.ok) {
		await markVideoDownloaded(logId);
	}
	return response;
}
