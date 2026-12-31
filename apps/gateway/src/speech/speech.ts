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
	getContentFilterEvaluationMessage,
	isContentFilterBlocked,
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
import { raceClientAbort, readErrorBody } from "@/lib/client-abort.js";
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
import { fetchProvider, fetchProviderIssuedUrl } from "@/lib/fetch-provider.js";
import { throwIamException, validateRequestModelAccess } from "@/lib/iam.js";
import {
	calculateDataStorageCost,
	insertLog as _insertLog,
	isContentFilterFinishReason,
} from "@/lib/logs.js";
import { assertOrganizationUsable } from "@/lib/organization-access.js";
import { parseBufferedResponse } from "@/lib/parse-buffered-response.js";
import { trackPendingWork } from "@/lib/pending-work.js";
import {
	PLATFORM_PROVIDER_ERROR_MESSAGE,
	platformEmbeddedErrorMessage,
	providerAccountErrorResponse,
} from "@/lib/provider-account-errors.js";
import { markRequestLogged } from "@/lib/request-log-context.js";
import { clientSafetyIdentifierFields } from "@/lib/safety-identifier.js";
import { assertSpendLimit } from "@/lib/spend-limit.js";
import { clientFacingUpstreamFailureMessage } from "@/lib/stealth-provider-errors.js";
import { createCombinedSignal, isTimeoutError } from "@/lib/timeout-config.js";
import { usageCost } from "@/lib/usage-cost.js";
import { toHttpsDashScopeResultUrl } from "@/speech/dashscope-result-url.js";
import { buildMusicRequestBody, extractMusicAudio } from "@/speech/music.js";
import {
	encodeSpeechEvents,
	prepareSpeechStream,
	isNonAudioSpeechResponse,
	speechPayloadPrefix,
	SpeechStreamError,
} from "@/speech/speech-stream.js";

import { RedirectError } from "@llmgateway/actions";
import {
	createUpstreamClientRequestId,
	getGoogleVertexPublisherModelPath,
	getOpenAiV1Prefix,
	getProviderHeaders,
	getUpstreamRequestId,
	managedCredentialOptions,
	providerKeyLabel,
	readProviderKey,
	trimTrailingSlashes,
} from "@llmgateway/actions";
import { shortid } from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";
import {
	ELEVENLABS_VOICE_IDS,
	models as modelDefinitions,
	resolveVertexTokenType,
} from "@llmgateway/models";
import { getClientIpFromRequest } from "@llmgateway/shared/client-ip";
import { isOwnMessage } from "@llmgateway/shared/customer-log";

import type { RoutingAttempt } from "@/chat/tools/retry-with-fallback.js";
import type { ServerTypes } from "@/vars.js";
import type { RoutingMetadata } from "@llmgateway/actions";
import type { InferSelectModel, tables } from "@llmgateway/db";
import type {
	ModelDefinition,
	ProviderModelMapping,
	VertexTokenType,
} from "@llmgateway/models";
import type { ContentFilterClassifier } from "@llmgateway/shared";
import type { RoutingCredentialSource } from "@llmgateway/shared/routing-telemetry";
import type { Context } from "hono";

const ELEVENLABS_VOICE_ID_PATTERN = /^[A-Za-z0-9]{20}$/;

function isElevenLabsVoiceAccessDenied(body: unknown): boolean {
	if (typeof body !== "object" || body === null || !("detail" in body)) {
		return false;
	}
	const { detail } = body;
	return (
		typeof detail === "object" &&
		detail !== null &&
		"code" in detail &&
		detail.code === "voice_access_denied"
	);
}

const speechRequestSchema = z.object({
	...clientSafetyIdentifierFields,
	model: z.string().openapi({
		description: "ID of the speech generation (text-to-speech) model to use.",
		example: "gemini-3.8-flash-tts",
	}),
	input: z.string().min(1).openapi({
		description: "The text to synthesize into speech.",
		example: "Hello, welcome to LLM Gateway!",
	}),
	stream_format: z.enum(["audio", "sse"]).optional().openapi({
		description:
			"Return binary audio (default) or `sse` speech events: `speech.audio.delta` events with base64 audio, then a `speech.audio.done` event whose `usage` carries the request's `cost`.",
	}),
	voice: z.string().optional().openapi({
		description:
			"The prebuilt voice to use. Defaults to the model's default voice when omitted.",
		example: "Kore",
	}),
	response_format: z
		.enum(["wav", "pcm", "mp3", "opus", "aac", "flac"])
		.optional()
		.openapi({
			description:
				"OpenAI speech supports mp3 (default), opus, aac, flac, wav and pcm. ElevenLabs supports mp3 (default), wav, pcm and opus. Gemini speech supports wav (default) and pcm. Mistral and DeepInfra support mp3 (default), wav, pcm, flac and opus. Qwen-Audio and Orpheus support wav only. Music returns mp3 on AI Studio and wav on Vertex.",
			example: "wav",
		}),
	speed: z.number().min(0.25).max(4).optional().openapi({
		description:
			"Playback speed hint forwarded to OpenAI, Azure and ElevenLabs. Gemini, Mistral, DeepInfra, Qwen-Audio and Orpheus speech ignore it.",
		example: 1,
	}),
	language: z.string().optional().openapi({
		description:
			"Language of `input` as an ISO 639-1 code. Used by Chatterbox Multilingual (default `en`); other models detect the language themselves and ignore it.",
		example: "en",
	}),
	instructions: z.string().optional().openapi({
		description:
			"Optional delivery style on supported models. Gemini 3.8 uses style metadata so the instruction is not spoken.",
		example: "Say in a warm, friendly tone",
	}),
});

type SpeechRequest = z.infer<typeof speechRequestSchema>;

interface SpeechErrorBody {
	error: {
		message: string;
		type: string;
		param: string | null;
		code: string;
	};
}

/** Minimal shape of a Gemini `generateContent` response part. */
interface GeminiPart {
	text?: string;
	inlineData?: { mimeType?: string; data?: string };
}

/** Minimal shape of the Gemini `generateContent` response we consume. */
interface GeminiResponse {
	promptFeedback?: { blockReason?: string };
	candidates?: Array<{
		content?: { parts?: GeminiPart[] };
		finishReason?: string;
	}>;
	usageMetadata?: {
		promptTokenCount?: number;
		candidatesTokenCount?: number;
	};
	error?: { message?: string };
}

/**
 * Minimal shape of the Alibaba DashScope non-streaming TTS response. The
 * synthesized audio is returned as a short-lived (24h) download URL. Usage
 * carries `characters` for character-billed models and input/output token
 * counts for token-billed ones (qwen-audio-3.1-tts-flash, -tts-next).
 */
interface DashScopeTtsResponse {
	output?: {
		audio?: { url?: string };
		finish_reason?: string;
	};
	message?: string;
	code?: string;
	usage?: {
		characters?: number;
		input_tokens?: number;
		output_tokens?: number;
	};
}

/** A DashScope usage count, or null when missing or malformed. */
function usageCount(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) && value >= 0
		? value
		: null;
}

async function downloadDashScopeAudio(
	dashScopeJson: DashScopeTtsResponse,
	controller: AbortController,
) {
	const audioUrl = dashScopeJson.output?.audio?.url;
	let out: Buffer | null = null;
	let downloadError: string | null = null;
	let downloadStatusCode: number | null = null;
	let redirectBlocked = false;
	if (typeof audioUrl === "string" && audioUrl) {
		try {
			const audioResponse = await fetchProviderIssuedUrl(
				toHttpsDashScopeResultUrl(audioUrl),
				{ signal: createCombinedSignal(controller) },
				"long",
			);
			if (audioResponse.ok) {
				const bytes = Buffer.from(await audioResponse.arrayBuffer());
				if (
					isNonAudioSpeechResponse(audioResponse) ||
					speechPayloadPrefix(bytes) !== "audio"
				) {
					downloadStatusCode = 502;
					downloadError = "Expected audio from provider";
				} else {
					out = bytes;
				}
			} else {
				await audioResponse.body?.cancel();
				downloadStatusCode = audioResponse.status;
				downloadError = `Audio download failed with status ${audioResponse.status}`;
			}
		} catch (error) {
			redirectBlocked = error instanceof RedirectError;
			downloadError = error instanceof Error ? error.message : String(error);
		}
	}

	return {
		out,
		downloadError,
		downloadStatusCode,
		redirectBlocked,
		dashScopeJson,
	};
}

function hasInlineAudio(
	part: GeminiPart,
): part is GeminiPart & { inlineData: { data: string; mimeType?: string } } {
	return typeof part?.inlineData?.data === "string";
}

function extractUpstreamErrorMessage(value: unknown, fallback: string): string {
	if (typeof value === "string" && value) {
		return value;
	}
	if (value && typeof value === "object") {
		const message = (value as { error?: { message?: unknown } }).error?.message;
		if (typeof message === "string" && message) {
			return message;
		}
		// Mistral puts the message at the top level.
		const topLevelMessage = (value as { message?: unknown }).message;
		if (typeof topLevelMessage === "string" && topLevelMessage) {
			return topLevelMessage;
		}
		// DeepInfra: a string, or a list of validation errors.
		const { detail } = value as { detail?: unknown };
		const detailMessage = Array.isArray(detail)
			? (detail[0] as { msg?: unknown } | undefined)?.msg
			: detail;
		if (typeof detailMessage === "string" && detailMessage) {
			return detailMessage;
		}
	}
	return fallback;
}

const PROVIDER_BASE_URL_DEFAULTS: Partial<Record<string, string>> = {
	"google-ai-studio": "https://generativelanguage.googleapis.com",
	"google-vertex": "https://aiplatform.googleapis.com",
	openai: "https://api.openai.com",
	elevenlabs: "https://api.elevenlabs.io",
	groq: "https://api.groq.com/openai",
	alibaba: "https://dashscope-intl.aliyuncs.com",
	"together-ai": "https://api.together.ai",
	mistral: "https://api.mistral.ai",
	deepinfra: "https://api.deepinfra.com/v1/openai",
};

const SUPPORTED_PROVIDERS = new Set([
	"google-ai-studio",
	"google-vertex",
	"openai",
	"azure",
	"elevenlabs",
	"alibaba",
	"groq",
	"together-ai",
	"mistral",
	"deepinfra",
]);

// Response formats Gemini can satisfy. Gemini emits raw PCM, so the gateway can
// only return PCM directly or wrapped in a WAV container.
const GOOGLE_RESPONSE_FORMATS = new Set(["wav", "pcm"]);

// OpenAI's speech endpoint returns the audio already encoded in the requested
// format, so all of its formats pass straight through.
const OPENAI_RESPONSE_FORMATS = new Set([
	"mp3",
	"opus",
	"aac",
	"flac",
	"wav",
	"pcm",
]);

const OPENAI_CONTENT_TYPES: Record<string, string> = {
	mp3: "audio/mpeg",
	opus: "audio/opus",
	aac: "audio/aac",
	flac: "audio/flac",
	wav: "audio/wav",
	pcm: "audio/pcm",
};

// ElevenLabs returns the audio already encoded in the requested format. It does
// not support aac/flac, but adds first-class WAV (RIFF-wrapped) output, so the
// gateway can pass every supported format straight through.
const ELEVENLABS_RESPONSE_FORMATS = new Set(["mp3", "wav", "pcm", "opus"]);

// Maps the gateway's generic response_format to the concrete ElevenLabs
// `output_format` query value (codec + sample rate + bitrate). WAV and PCM use
// 32 kHz — the highest rate available across all paid plans (and free), since
// the 44.1 kHz WAV/PCM variants are gated behind the Pro tier.
const ELEVENLABS_OUTPUT_FORMATS: Record<string, string> = {
	mp3: "mp3_44100_128",
	wav: "wav_32000",
	pcm: "pcm_32000",
	opus: "opus_48000_128",
};

// Alibaba's non-streaming DashScope TTS endpoint returns a URL to a WAV file,
// so the gateway can only serve WAV for Qwen TTS models.
const ALIBABA_RESPONSE_FORMATS = new Set(["wav"]);

// Groq serves OpenAI's speech API, but its Orpheus models only emit WAV.
const GROQ_RESPONSE_FORMATS = new Set(["wav"]);

// Together serves OpenAI's speech API; its TTS models emit MP3, WAV and raw PCM.
const TOGETHER_RESPONSE_FORMATS = new Set(["mp3", "wav", "pcm"]);

// Mistral returns the audio base64-encoded in JSON, already in the requested format.
const MISTRAL_RESPONSE_FORMATS = new Set(["mp3", "wav", "pcm", "flac", "opus"]);

const DEEPINFRA_RESPONSE_FORMATS = new Set([
	"mp3",
	"wav",
	"pcm",
	"flac",
	"opus",
]);

/** Audio returned base64-encoded in JSON by Mistral and DeepInfra's native API. */
interface Base64SpeechResponse {
	/** Mistral. */
	audio_data?: unknown;
	/** DeepInfra: a `data:audio/...;base64,` URL. */
	audio?: unknown;
}

const WAV_HEADER_BYTES = 44;

/**
 * Convert little-endian 32-bit float PCM (Mistral's `pcm`) to the signed
 * 16-bit little-endian samples `pcm` returns on every other speech model.
 */
function float32PcmToInt16(pcm: Buffer): Buffer {
	const samples = Math.floor(pcm.length / 4);
	const out = Buffer.alloc(samples * 2);
	for (let i = 0; i < samples; i++) {
		const sample = Math.max(-1, Math.min(1, pcm.readFloatLE(i * 4)));
		const scale = sample < 0 ? 0x8000 : 0x7fff;
		out.writeInt16LE(Math.round(sample * scale) || 0, i * 2);
	}
	return out;
}

/**
 * Wrap raw signed 16-bit little-endian PCM samples in a minimal WAV container
 * so callers receive a directly playable file. Gemini returns mono PCM at the
 * sample rate encoded in the inlineData mimeType (e.g. `audio/L16;rate=24000`).
 */
function pcmToWav(
	pcm: Buffer,
	sampleRate: number,
	channels = 1,
	bitsPerSample = 16,
): Buffer {
	const byteRate = (sampleRate * channels * bitsPerSample) / 8;
	const blockAlign = (channels * bitsPerSample) / 8;
	const header = Buffer.alloc(44);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + pcm.length, 4);
	header.write("WAVE", 8);
	header.write("fmt ", 12);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(channels, 22);
	header.writeUInt32LE(sampleRate, 24);
	header.writeUInt32LE(byteRate, 28);
	header.writeUInt16LE(blockAlign, 32);
	header.writeUInt16LE(bitsPerSample, 34);
	header.write("data", 36);
	header.writeUInt32LE(pcm.length, 40);
	return Buffer.concat([header, pcm]);
}

/**
 * Return the PCM samples of a RIFF/WAVE buffer, or undefined when `buf` is not
 * a WAV file. Gemini 3.8 TTS returns complete WAV files for unary requests,
 * while earlier models return headerless `audio/L16`.
 */
function extractWavPcm(buf: Buffer): Buffer | undefined {
	if (
		buf.length < 12 ||
		buf.toString("ascii", 0, 4) !== "RIFF" ||
		buf.toString("ascii", 8, 12) !== "WAVE"
	) {
		return undefined;
	}
	let offset = 12;
	while (offset + 8 <= buf.length) {
		const chunkId = buf.toString("ascii", offset, offset + 4);
		const chunkSize = buf.readUInt32LE(offset + 4);
		const start = offset + 8;
		if (chunkId === "data") {
			return buf.subarray(start, Math.min(start + chunkSize, buf.length));
		}
		offset = start + chunkSize + (chunkSize % 2);
	}
	return undefined;
}

function parseSampleRate(mimeType: string | undefined): number {
	const match = mimeType?.match(/rate=(\d+)/);
	const rate = match ? Number(match[1]) : NaN;
	return Number.isFinite(rate) && rate > 0 ? rate : 24000;
}

function toArrayBuffer(buf: Buffer): ArrayBuffer {
	return buf.buffer.slice(
		buf.byteOffset,
		buf.byteOffset + buf.byteLength,
	) as ArrayBuffer;
}

/** Audio generated in one piece, returned as `stream_format: "sse"` events. */
function speechEventsResponse(
	c: Context<ServerTypes>,
	audio: Buffer,
	requestId: string,
	usage: object,
): Response {
	return c.body(
		toArrayBuffer(Buffer.from(encodeSpeechEvents(audio, usage))),
		200,
		{
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-store",
			"x-request-id": requestId,
		},
	);
}

function findSpeechMapping(modelId: string): {
	mapping: ProviderModelMapping;
	modelDef: ModelDefinition;
	modelDefId: string;
	explicitProvider: boolean;
} | null {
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
			if (!candidate.speechGenerations) {
				continue;
			}
			if (requestedProvider && candidate.providerId !== requestedProvider) {
				continue;
			}
			if (model.id === modelKey) {
				return {
					mapping: candidate,
					modelDef: model,
					modelDefId: model.id,
					explicitProvider: requestedProvider !== undefined,
				};
			}
		}
	}
	return null;
}

export async function assertCreditsAvailable(
	c: Context,
	organization: InferSelectModel<typeof tables.organization>,
	modelDef: Pick<ModelDefinition, "free">,
	insufficientCreditsMessage: string,
	devPlanCreditLimitMessage: (renewalDate: string) => string,
	walletFunded: boolean = false,
) {
	if (walletFunded) {
		// The mirrored wallet balance must never borrow parent plan credits.
		if (new Decimal(organization.credits ?? "0").gt(0) || modelDef.free) {
			return;
		}
		throw new HTTPException(402, {
			message: "End-user wallet has insufficient credits",
		});
	}
	await assertSpendLimit(c, organization, modelDef.free === true);

	const {
		devPlanCreditsRemaining,
		chatPlanCreditsRemaining,
		totalAvailableCredits,
	} = getAvailableCredits(organization);

	if (totalAvailableCredits > 0 || modelDef.free) {
		return;
	}

	if (
		organization.chatPlan !== "none" &&
		chatPlanCreditsRemaining <= 0 &&
		devPlanCreditsRemaining <= 0
	) {
		const renewalDate = organization.chatPlanExpiresAt
			? new Date(organization.chatPlanExpiresAt).toLocaleDateString()
			: "your next billing date";
		throw new HTTPException(402, {
			message: `Chat Plan credit limit reached. Upgrade your plan or wait for renewal on ${renewalDate}.`,
		});
	}

	if (organization.devPlan !== "none" && devPlanCreditsRemaining <= 0) {
		const renewalDate = organization.devPlanExpiresAt
			? new Date(organization.devPlanExpiresAt).toLocaleDateString()
			: "your next billing date";
		throw new HTTPException(402, {
			message: devPlanCreditLimitMessage(renewalDate),
		});
	}

	throw new HTTPException(402, { message: insufficientCreditsMessage });
}

export const speech = new OpenAPIHono<ServerTypes>();

const createSpeech = createRoute({
	operationId: "v1_audio_speech",
	summary: "Create speech",
	description:
		"Generates audio from input text (text-to-speech). Returns the audio file as binary data.",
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
					schema: speechRequestSchema,
				},
			},
		},
	},
	responses: {
		200: {
			headers: rateLimitHeaders,
			content: {
				"audio/wav": { schema: z.any() },
				"audio/mpeg": { schema: z.any() },
				"application/octet-stream": { schema: z.any() },
				"text/event-stream": { schema: z.any() },
			},
			description: "Generated audio.",
		},
		...standardErrorResponses(),
	},
});

async function handleSpeech(c: Context<ServerTypes>): Promise<Response> {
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
			} satisfies SpeechErrorBody,
			400,
		);
	}

	const validationResult = speechRequestSchema.safeParse(rawBody);
	if (!validationResult.success) {
		return c.json(
			{
				error: {
					message: `Invalid request parameters: ${validationResult.error.issues
						.map((issue) => `${issue.path.join(".")}: ${issue.message}`)
						.join(", ")}`,
					type: "invalid_request_error",
					param: null,
					code: "invalid_parameters",
				},
			} satisfies SpeechErrorBody,
			400,
		);
	}

	const request: SpeechRequest = validationResult.data;
	const requestedModel = request.model;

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

	if (apiKey.keyType === "platform_publishable") {
		throw new HTTPException(401, {
			message:
				"Publishable keys cannot call speech directly. Mint an end-user session token first.",
		});
	}

	const match = findSpeechMapping(requestedModel);
	if (!match) {
		return c.json(
			{
				error: {
					message: `Speech generation model not found: ${requestedModel}`,
					type: "invalid_request_error",
					param: "model",
					code: "model_not_found",
				},
			} satisfies SpeechErrorBody,
			400,
		);
	}

	const { mapping, modelDef, modelDefId, explicitProvider } = match;
	assertEuResidentCandidate(requestedModel, mapping);
	const upstreamModel = mapping.externalId;
	const providerId = mapping.providerId;
	// Azure, Groq, Together and DeepInfra serve OpenAI's speech API.
	const isGroq = providerId === "groq";
	const isTogether = providerId === "together-ai";
	const isDeepInfra = providerId === "deepinfra";
	// DeepInfra's OpenAI endpoint ignores the language, so models that need one
	// go through its native inference API.
	const isDeepInfraNative =
		isDeepInfra && mapping.supportedSpeechLanguages !== undefined;
	const isOpenAI =
		providerId === "openai" ||
		providerId === "azure" ||
		isGroq ||
		isTogether ||
		(isDeepInfra && !isDeepInfraNative);
	const isElevenLabs = providerId === "elevenlabs";
	const isAlibaba = providerId === "alibaba";
	const isMistral = providerId === "mistral";
	const isBase64Json = isMistral || isDeepInfraNative;
	const isGoogleVertex = providerId === "google-vertex";
	// Lyria returns encoded audio: WAV from Vertex `:predict`, MP3 from the
	// AI Studio Interactions API.
	const musicFormat = mapping.musicGenerations
		? isGoogleVertex
			? "wav"
			: "mp3"
		: undefined;
	// OpenAI and ElevenLabs both return audio already encoded in the requested
	// format and bill independently of Gemini's inline-PCM path.
	const isEncodedPassthrough = isOpenAI || isElevenLabs;
	// OpenAI models split into two billing/transport modes:
	//   - character-billed (tts-1, tts-1-hd): plain binary response, no usage.
	//   - token-billed (gpt-4o-mini-tts): request stream_format=sse so the
	//     speech.audio.done event reports input/output token usage exactly.
	const billByCharacters =
		isOpenAI && mapping.inputCharacterPrice !== undefined;
	const useSse = isOpenAI && !billByCharacters;
	// Every model streams speech events on request; they end with a
	// `speech.audio.done` event carrying usage and cost.
	const clientSse = request.stream_format === "sse";

	if (!SUPPORTED_PROVIDERS.has(providerId)) {
		return c.json(
			{
				error: {
					message: `Speech generation is not supported for provider ${providerId}.`,
					type: "invalid_request_error",
					param: "model",
					code: "unsupported_provider",
				},
			} satisfies SpeechErrorBody,
			400,
		);
	}

	const responseFormat =
		request.response_format ??
		musicFormat ??
		((isEncodedPassthrough && !isGroq) || isBase64Json ? "mp3" : "wav");
	const allowedFormats = musicFormat
		? new Set([musicFormat])
		: isGroq
			? GROQ_RESPONSE_FORMATS
			: isTogether
				? TOGETHER_RESPONSE_FORMATS
				: isDeepInfra
					? DEEPINFRA_RESPONSE_FORMATS
					: isMistral
						? MISTRAL_RESPONSE_FORMATS
						: isOpenAI
							? OPENAI_RESPONSE_FORMATS
							: isElevenLabs
								? ELEVENLABS_RESPONSE_FORMATS
								: isAlibaba
									? ALIBABA_RESPONSE_FORMATS
									: GOOGLE_RESPONSE_FORMATS;
	if (!allowedFormats.has(responseFormat)) {
		return c.json(
			{
				error: {
					message: musicFormat
						? `Unsupported response_format '${responseFormat}'. ${modelDefId} only supports '${musicFormat}'.`
						: isGroq
							? `Unsupported response_format '${responseFormat}'. Groq speech models only support 'wav'.`
							: isTogether
								? `Unsupported response_format '${responseFormat}'. Together speech models support 'mp3', 'wav' and 'pcm'.`
								: isMistral
									? `Unsupported response_format '${responseFormat}'. Mistral speech models support 'mp3', 'wav', 'pcm', 'flac' and 'opus'.`
									: isDeepInfra
										? `Unsupported response_format '${responseFormat}'. DeepInfra speech models support 'mp3', 'wav', 'pcm', 'flac' and 'opus'.`
										: isOpenAI
											? `Unsupported response_format '${responseFormat}'.`
											: isElevenLabs
												? `Unsupported response_format '${responseFormat}'. ElevenLabs supports 'mp3', 'wav', 'pcm' and 'opus'.`
												: isAlibaba
													? `Unsupported response_format '${responseFormat}'. Qwen TTS models only support 'wav'.`
													: `Unsupported response_format '${responseFormat}'. Gemini speech models only support 'wav' and 'pcm'.`,
					type: "invalid_request_error",
					param: "response_format",
					code: "unsupported_response_format",
				},
			} satisfies SpeechErrorBody,
			400,
		);
	}

	// Prompt-driven models take no preset voice: the voice is described in
	// `instructions`, which becomes part of the upstream prompt. An empty
	// `voice` counts as omitted.
	if (mapping.speechTextPrompt && request.voice) {
		return c.json(
			{
				error: {
					message: `Model ${modelDefId} has no preset voices. Describe the voice in 'instructions' instead.`,
					type: "invalid_request_error",
					param: "voice",
					code: "unsupported_voice",
				},
			} satisfies SpeechErrorBody,
			400,
		);
	}

	const supportedVoices = mapping.supportedVoices ?? [];
	// ElevenLabs also accepts any raw voice id (e.g. from its voice library);
	// the upstream rejects ids the key cannot use.
	const isRawElevenLabsVoiceId =
		isElevenLabs &&
		request.voice !== undefined &&
		ELEVENLABS_VOICE_ID_PATTERN.test(request.voice);
	// The same voice can be spelled differently per provider (`vivian` on
	// Together, `Vivian` on DeepInfra): match any case, send the mapping's own.
	const requestedVoice = request.voice?.toLowerCase();
	const presetVoice = supportedVoices.find(
		(name) => name.toLowerCase() === requestedVoice,
	);
	if (
		request.voice !== undefined &&
		supportedVoices.length > 0 &&
		presetVoice === undefined &&
		!isRawElevenLabsVoiceId
	) {
		return c.json(
			{
				error: {
					message: `Unsupported voice '${request.voice}' for model ${modelDefId}. Supported voices: ${supportedVoices.join(", ")}.`,
					type: "invalid_request_error",
					param: "voice",
					code: "unsupported_voice",
				},
			} satisfies SpeechErrorBody,
			400,
		);
	}
	const speechLanguages = mapping.supportedSpeechLanguages;
	if (
		request.language !== undefined &&
		speechLanguages &&
		!speechLanguages.includes(request.language)
	) {
		return c.json(
			{
				error: {
					message: `Unsupported language '${request.language}' for model ${modelDefId}. Supported languages: ${speechLanguages.join(", ")}.`,
					type: "invalid_request_error",
					param: "language",
					code: "unsupported_language",
				},
			} satisfies SpeechErrorBody,
			400,
		);
	}
	const voice =
		presetVoice ??
		request.voice ??
		supportedVoices[0] ??
		(isOpenAI ? "alloy" : "Kore");

	const requestStartedAt = Date.now();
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
	const normalizedMessages = [
		{ role: "user" as const, content: request.input },
	];

	const baseProject = await findProjectById(apiKey.projectId);
	if (!baseProject) {
		throw new HTTPException(500, { message: "Could not find project" });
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
		throw new HTTPException(500, { message: "Could not find organization" });
	}
	assertOrganizationUsable(baseOrganization);

	// SDK sessions use platform credentials and bill only their bound wallet.
	const { project, organization, wallet } = await applyEndUserSession(
		c,
		apiKey,
		baseProject,
		baseOrganization,
	);
	assertTestWalletModelAllowed(wallet, modelDef);

	if (organization.kind === "devpass" && organization.devPlan !== "none") {
		throw new HTTPException(403, {
			message:
				"Speech generation is not available for coding plans. Coding plans only include text-based inference.",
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

	// Enterprise provider compliance policy: speech resolves to a single
	// provider, so block before sending if it doesn't meet the org's policy.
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

	const selectionReason = explicitProvider
		? "direct-provider-specified"
		: "single-provider-available";
	const routingAttempts: RoutingAttempt[] = [];
	const buildSpeechRoutingMetadata = (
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

	const retryProject = {
		mode: project.mode,
		organizationId: project.organizationId,
	};
	const retryOrganization = organization;

	// Which env-var variant (`__ENTERPRISE` / `__PLANS` overrides) applies to
	// this org's env-credential reads. Undefined = base vars only.
	const envVariant = getLicensedOrganizationEnvVariant(retryOrganization);

	// Gemini 3.8 TTS reads `text` verbatim, so instructions go in
	// `speechMetadata.style` rather than being spoken as a prefix.
	const googleTextPart = mapping.speechStyleMetadata
		? {
				text: request.input,
				...(request.instructions
					? { speechMetadata: { style: request.instructions } }
					: {}),
			}
		: {
				text: request.instructions
					? `${request.instructions}: ${request.input}`
					: request.input,
			};

	const upstreamRequestBody: Record<string, unknown> = isOpenAI
		? {
				model: upstreamModel,
				input: request.input,
				voice,
				response_format: responseFormat,
				// DeepInfra accepts `speed` but ignores it.
				...(request.speed !== undefined && !isGroq && !isDeepInfra
					? { speed: request.speed }
					: {}),
				// `instructions` and SSE streaming only apply to gpt-4o-mini-tts;
				// tts-1/tts-1-hd reject both.
				...(useSse && request.instructions
					? { instructions: request.instructions }
					: {}),
				...(useSse ? { stream_format: "sse" } : {}),
			}
		: isMistral
			? {
					// Mistral takes the preset voice slug as `voice_id` and rejects
					// `speed`; it has no `instructions` equivalent yet.
					model: upstreamModel,
					input: request.input,
					voice_id: voice,
					response_format: responseFormat,
				}
			: isDeepInfraNative
				? {
						text: request.input,
						language_id: request.language ?? speechLanguages?.[0],
						response_format: responseFormat,
					}
				: isElevenLabs
					? {
							// The voice id is encoded in the URL path; the output format is a
							// query param. `speed` is forwarded via voice_settings when set.
							text: request.input,
							model_id: upstreamModel,
							...(request.speed !== undefined
								? { voice_settings: { speed: request.speed } }
								: {}),
						}
					: isAlibaba
						? mapping.speechTextPrompt
							? {
									// DashScope audio generation (qwen-audio-3.1-tts-next): a single
									// `text_prompt` describes the voice and carries the lines; it
									// rejects `voice` and `text`. Without `instructions` the input is
									// the whole prompt (plain text is read verbatim), so callers can
									// also write scene or multi-speaker prompts.
									model: upstreamModel,
									input: {
										text_prompt: request.instructions
											? `Speaker: ${request.instructions}. Lines: "${request.input}"`
											: request.input,
										format: responseFormat,
										sample_rate: 24000,
										channels: 1,
									},
								}
							: {
									// DashScope SpeechSynthesizer shape: format and sample rate live
									// inside `input`. Language is auto-detected; `speed`, and
									// `instructions` before Qwen-Audio-4, are not forwarded, matching
									// the tts-1 behavior of forwarding only what the model accepts.
									model: upstreamModel,
									input: {
										text: request.input,
										voice,
										format: responseFormat,
										sample_rate: 24000,
										...(mapping.speechInstruction && request.instructions
											? { instruction: request.instructions }
											: {}),
									},
								}
						: musicFormat
							? buildMusicRequestBody(
									isGoogleVertex,
									upstreamModel,
									request.instructions
										? `${request.instructions}: ${request.input}`
										: request.input,
								)
							: {
									contents: [{ role: "user", parts: [googleTextPart] }],
									generationConfig: {
										responseModalities: ["AUDIO"],
										speechConfig: {
											voiceConfig: {
												prebuiltVoiceConfig: { voiceName: voice },
											},
										},
									},
								};

	interface SpeechAttempt {
		providerKey: InferSelectModel<typeof tables.providerKey> | undefined;
		/** Platform-managed credential when one served this attempt. */
		managedKey: InferSelectModel<typeof tables.providerKey> | undefined;
		usedToken: string;
		configIndex: number;
		envVarName: string | undefined;
		upstreamUrl: string;
		tenantBaseUrl: string | null;
		vertexTokenType?: VertexTokenType;
		/** Request body sent upstream; Azure keys may rename the model. */
		requestBody: Record<string, unknown>;
	}

	async function resolveAttempt(): Promise<SpeechAttempt> {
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
			await assertCreditsAvailable(
				c,
				retryOrganization,
				modelDef,
				`Organization ${retryOrganization.id} has insufficient credits`,
				(renewalDate) =>
					`Dev Plan credit limit reached. Upgrade your plan or wait for renewal on ${renewalDate}.`,
				wallet !== null,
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
				await assertCreditsAvailable(
					c,
					retryOrganization,
					modelDef,
					"No API key set for provider and organization has insufficient credits",
					(renewalDate) =>
						`No API key set for provider. Dev Plan credit limit reached. Upgrade your plan or wait for renewal on ${renewalDate}.`,
					wallet !== null,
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
			throw new HTTPException(500, { message: "No token" });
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
						PROVIDER_BASE_URL_DEFAULTS[providerId]),
		);
		if (!resolvedBaseUrl) {
			throw new HTTPException(500, {
				message: `No base URL set for provider: ${providerId}`,
			});
		}

		const elevenLabsOutputFormat =
			ELEVENLABS_OUTPUT_FORMATS[responseFormat] ?? "mp3_44100_128";
		// ElevenLabs voices are addressed by id. Resolve our friendly voice name
		// to the upstream id, falling back to the raw value so callers may also
		// pass a voice id directly.
		const elevenLabsVoiceId = ELEVENLABS_VOICE_IDS[voice] ?? voice;

		let upstreamUrl: string;
		let vertexTokenType: VertexTokenType | undefined;
		if (isDeepInfraNative) {
			upstreamUrl = `${resolvedBaseUrl.replace(/\/v1\/openai$/, "")}/v1/inference/${upstreamModel}`;
		} else if (isDeepInfra) {
			// The base URL already ends in /v1/openai.
			upstreamUrl = `${resolvedBaseUrl}/audio/speech`;
		} else if (isOpenAI) {
			upstreamUrl = `${resolvedBaseUrl}${getOpenAiV1Prefix(providerId)}/audio/speech`;
		} else if (isElevenLabs) {
			upstreamUrl = `${resolvedBaseUrl}/v1/text-to-speech/${encodeURIComponent(elevenLabsVoiceId)}?output_format=${elevenLabsOutputFormat}`;
		} else if (isAlibaba) {
			upstreamUrl = `${resolvedBaseUrl}/api/v1/services/audio/tts/SpeechSynthesizer`;
		} else if (isMistral) {
			upstreamUrl = `${resolvedBaseUrl}/v1/audio/speech`;
		} else if (isGoogleVertex) {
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
				throw new HTTPException(500, {
					message:
						"Google Vertex requires a project ID. Set LLM_GOOGLE_CLOUD_PROJECT or configure google_vertex_project_id on the provider key.",
				});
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
			upstreamUrl = `${resolvedBaseUrl}${getGoogleVertexPublisherModelPath(upstreamModel, vertexProjectId, vertexRegion)}:${musicFormat ? "predict" : "generateContent"}${vertexAuthQuery}`;
		} else if (musicFormat) {
			upstreamUrl = `${resolvedBaseUrl}/v1beta/interactions?key=${encodeURIComponent(usedToken)}`;
		} else {
			upstreamUrl = `${resolvedBaseUrl}/v1beta/models/${upstreamModel}:generateContent?key=${encodeURIComponent(usedToken)}`;
		}

		return {
			providerKey,
			managedKey,
			usedToken,
			configIndex,
			envVarName,
			upstreamUrl,
			tenantBaseUrl: providerKey?.baseUrl ?? null,
			vertexTokenType,
			requestBody:
				providerId === "azure"
					? {
							...upstreamRequestBody,
							model: getAzureUpstreamModel(credential, upstreamModel),
						}
					: upstreamRequestBody,
		};
	}

	async function resolveNextAttempt(
		failedAttempt: SpeechAttempt,
	): Promise<SpeechAttempt | null> {
		failedKeys.remember(providerId, undefined, {
			envVarName: failedAttempt.envVarName,
			configIndex: failedAttempt.configIndex,
			providerKeyId:
				failedAttempt.providerKey?.id ?? failedAttempt.managedKey?.id,
		});
		try {
			const next = await resolveAttempt();
			if (
				next.usedToken === failedAttempt.usedToken &&
				next.envVarName === failedAttempt.envVarName &&
				next.configIndex === failedAttempt.configIndex &&
				next.providerKey?.id === failedAttempt.providerKey?.id
			) {
				return null;
			}
			return next;
		} catch {
			return null;
		}
	}

	let attempt: SpeechAttempt = await resolveAttempt();

	const describeAttempt = (
		current: SpeechAttempt,
		upstreamClientRequestId?: string | null,
	) => {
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
			usedApiKeyHash: getApiKeyFingerprint(current.usedToken),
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
				apiOrigin: "speech",
				customHeaders,
				debugMode,
				userAgent,
				rawRequest: rawBody,
				upstreamRequest: current.requestBody,
				upstreamClientRequestId,
			}),
		};
	};

	// Tiered gateway content filter on the input text, keyed on the provider the
	// request is routed to; same semantics as chat completions.
	let tieredContentFilter: TieredContentFilterOutcome = null;
	let pendingTieredContentFilter: Promise<TieredContentFilterOutcome> | null =
		null;
	const tieredContentFilterPlan = await resolveTieredContentFilterPlan(
		organization,
		providerId,
		await getContentFilterSettings(),
	);
	if (tieredContentFilterPlan) {
		// Prompts never reach a classifier's provider when the org's compliance
		// policy excludes it.
		const compliancePolicy = getActiveCompliancePolicy(organization, apiKey);
		const classifierAllowed = (classifier: ContentFilterClassifier) =>
			isContentFilterClassifierCompliant(classifier, compliancePolicy);
		const started = await startTieredContentFilter({
			plan: tieredContentFilterPlan,
			// `instructions` reaches the provider too (as a directive or inside the
			// prompt), so it is moderated along with `input`.
			messages: request.instructions
				? [
						{
							role: "user" as const,
							content: `${request.instructions}\n\n${request.input}`,
						},
					]
				: normalizedMessages,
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
				endpoint: "speech",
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
		markRequestLogged(logData.id);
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

	if (
		tieredContentFilter &&
		isContentFilterBlocked(tieredContentFilter.evaluation)
	) {
		const blockMessage = getContentFilterEvaluationMessage(
			tieredContentFilterPlan,
			tieredContentFilter.evaluation,
		);
		const blocked = describeAttempt(attempt);
		try {
			await insertLog(
				{
					...blocked.baseLogEntry,
					id: finalLogId,
					routingMetadata: buildSpeechRoutingMetadata(
						blocked.usedApiKeyHash,
						blocked.credentialSource,
						blocked.usedProviderKey,
					),
					duration: Date.now() - requestStartedAt,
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

	let streamingResponse = false;
	const controller = new AbortController();
	// Once streaming, prepareSpeechStream handles a disconnect itself.
	const onAbort = () => {
		if (!streamingResponse) {
			controller.abort();
		}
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

			let upstreamResponse: Response;
			const fetchSignal = createCombinedSignal(controller);
			let fetchError: Error | null = null;
			let upstreamText = "";
			let parsedJson: unknown;
			let responseFinishedAt: number | undefined;
			let dashScope:
				Awaited<ReturnType<typeof downloadDashScopeAudio>> | undefined;
			const startedAt = Date.now();
			try {
				upstreamResponse = await fetchProvider(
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
						signal: fetchSignal,
					},
					attempt.tenantBaseUrl,
					"long",
				);
				const unexpectedAudioType =
					isEncodedPassthrough && isNonAudioSpeechResponse(upstreamResponse);
				if (
					!upstreamResponse.ok ||
					unexpectedAudioType ||
					!isEncodedPassthrough
				) {
					if (!upstreamResponse.ok || unexpectedAudioType) {
						const errorBody = await readErrorBody(
							upstreamResponse,
							c.req.raw.signal,
							controller,
						);
						if (errorBody === null) {
							controller.signal.throwIfAborted();
						}
						upstreamText = errorBody ?? "";
					} else {
						upstreamText = await raceClientAbort(
							upstreamResponse.text(),
							c.req.raw.signal,
							controller,
						);
					}
					responseFinishedAt = Date.now();
					const parsed = parseBufferedResponse(
						upstreamResponse,
						upstreamText,
						() => !isEncodedPassthrough,
						"Expected an audio response from provider",
					);
					upstreamResponse = parsed.response;
					parsedJson = parsed.json;
					if (upstreamResponse.ok && isAlibaba) {
						dashScope = await raceClientAbort(
							downloadDashScopeAudio(
								parsedJson as DashScopeTtsResponse,
								controller,
							),
							c.req.raw.signal,
							controller,
						);
						controller.signal.throwIfAborted();
						responseFinishedAt = Date.now();
					}
				}
			} catch (error) {
				const isCanceled = controller.signal.aborted;
				const isTimeout = isTimeoutError(error);
				const isNetworkError =
					error instanceof TypeError ||
					(error instanceof Error && error.name === "AbortError");
				if (!isCanceled && !isTimeout && !isNetworkError) {
					throw error;
				}
				fetchError = error instanceof Error ? error : new Error(String(error));
				upstreamResponse = undefined as unknown as Response;
			}

			if (fetchError !== null) {
				const isCanceled = controller.signal.aborted;
				const isTimeout = isTimeoutError(fetchError);
				const duration = Date.now() - startedAt;

				// A client-initiated abort is not the provider key's fault, so don't
				// penalize key health for it.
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
						routingMetadata: buildSpeechRoutingMetadata(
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
						} satisfies SpeechErrorBody,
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
								credentialSource,
							),
							type: isTimeout ? "upstream_timeout" : "upstream_error",
							param: null,
							code: isTimeout ? "timeout" : "fetch_failed",
						},
					} satisfies SpeechErrorBody,
					isTimeout ? 504 : 502,
				);
			}

			const duration = (responseFinishedAt ?? Date.now()) - startedAt;
			const upstreamRequestId = getUpstreamRequestId(
				providerId,
				upstreamResponse.headers,
			);

			if (!upstreamResponse.ok) {
				const responseSize = upstreamText.length;
				const upstreamJson = parsedJson;
				const status = upstreamResponse.status;
				// A voice the key cannot use is a request error, not a bad key.
				const voiceAccessDenied =
					isElevenLabs &&
					status === 403 &&
					isElevenLabsVoiceAccessDenied(upstreamJson);
				const reportsKeyHealth = !voiceAccessDenied;
				if (reportsKeyHealth && attempt.envVarName !== undefined) {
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
				if (reportsKeyHealth && trackedKeyHealthId) {
					reportTrackedKeyError(
						trackedKeyHealthId,
						status,
						upstreamText,
						upstreamModel,
					);
				}

				const finishReason = getFinishReasonFromError(status, upstreamText);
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
						routingMetadata: buildSpeechRoutingMetadata(
							usedApiKeyHash,
							credentialSource,
							usedProviderKey,
						),
						duration,
						timeToFirstToken: null,
						timeToFirstReasoningToken: null,
						responseSize,
						content: null,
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
					// Our default voice or voice name mapping is ours to fix.
					requestedResourceDenied: voiceAccessDenied && isRawElevenLabsVoiceId,
				});
				if (accountError) {
					return c.json(
						accountError.body,
						accountError.status,
						accountError.headers,
					);
				}

				const errorType =
					finishReason === "client_error"
						? "invalid_request_error"
						: "upstream_error";
				const normalizedUpstreamError: SpeechErrorBody = {
					error: {
						message: extractUpstreamErrorMessage(
							upstreamJson,
							upstreamResponse.statusText || "Upstream error",
						),
						type: errorType,
						param: null,
						code: errorType,
					},
				};

				return c.json(
					normalizedUpstreamError,
					status as 400 | 401 | 403 | 404 | 410 | 429 | 500 | 502 | 503 | 504,
				);
			}

			// HTTP 200 — the credential worked.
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

			// OpenAI and ElevenLabs return the audio already encoded in the
			// requested format. ElevenLabs bills by input characters, matching the
			// binary (non-SSE) OpenAI path below.
			if (isEncodedPassthrough) {
				const upstreamType = upstreamResponse.headers.get("content-type");
				const generic =
					upstreamType?.split(";")[0].trim().toLowerCase() ===
					"application/octet-stream";
				const contentType = clientSse
					? "text/event-stream"
					: useSse || generic || !upstreamType
						? (OPENAI_CONTENT_TYPES[responseFormat] ?? "audio/mpeg")
						: upstreamType;
				streamingResponse = true;
				const passthroughCosts = (
					billable: boolean,
					inputTokens: number | null,
					outputTokens: number | null,
				) => {
					const inputCost = !billable
						? new Decimal(0)
						: useSse
							? new Decimal(
									inputTokens ?? Math.ceil(request.input.length / 4),
								).mul(mapping.inputPrice ?? "0")
							: new Decimal(request.input.length).mul(
									mapping.inputCharacterPrice ?? "0",
								);
					const outputCost = new Decimal(outputTokens ?? 0).mul(
						mapping.outputAudioPrice ?? mapping.outputPrice ?? "0",
					);
					const requestCost = new Decimal(
						billable ? (mapping.requestPrice ?? "0") : "0",
					);
					return {
						inputCost,
						outputCost,
						requestCost,
						cost: inputCost.plus(outputCost).plus(requestCost).toNumber(),
					};
				};
				// Absent when the app is called in-process instead of through the
				// Node server.
				const outgoing = (
					c.env as { outgoing?: { destroy: () => unknown } } | undefined
				)?.outgoing;
				try {
					const body = await prepareSpeechStream({
						response: upstreamResponse,
						upstreamSse: useSse,
						pcm: responseFormat === "pcm",
						clientSse,
						signal: fetchSignal,
						clientSignal: c.req.raw.signal,
						abort: () => controller.abort(),
						interrupt: outgoing ? () => outgoing.destroy() : undefined,
						// The completion event reports what the stream is billed: it
						// carries audio, so it is billable.
						completedUsage: (inputTokens, outputTokens) => {
							const costs = passthroughCosts(true, inputTokens, outputTokens);
							return {
								...(useSse
									? {
											input_tokens: inputTokens,
											output_tokens: outputTokens,
											total_tokens:
												inputTokens !== null && outputTokens !== null
													? inputTokens + outputTokens
													: null,
										}
									: { input_characters: request.input.length }),
								...usageCost(costs.cost, {
									input_cost: costs.inputCost.toNumber(),
									output_cost: costs.outputCost.toNumber(),
									request_cost: costs.requestCost.toNumber(),
								}),
							};
						},
						onSettled: async (stats) => {
							c.req.raw.signal.removeEventListener("abort", onAbort);
							const deadlineExpired =
								stats.error !== null && isTimeoutError(stats.error);
							const canceled =
								stats.canceled ||
								(deadlineExpired && stats.completedAt !== null);
							const timedOut = deadlineExpired && !canceled;
							const hasError =
								stats.error !== null &&
								(!canceled ||
									(useSse &&
										(stats.inputTokens === null ||
											stats.outputTokens === null)));
							const finishReason = canceled
								? "canceled"
								: timedOut
									? "timeout"
									: hasError
										? "upstream_error"
										: "stop";
							const billable =
								stats.audioBytes > 0 ||
								stats.inputTokens !== null ||
								stats.outputTokens !== null;
							const { inputCost, outputCost, requestCost, cost } =
								passthroughCosts(
									billable,
									stats.inputTokens,
									stats.outputTokens,
								);
							const totalTokens =
								stats.inputTokens !== null || stats.outputTokens !== null
									? (stats.inputTokens ?? 0) + (stats.outputTokens ?? 0)
									: null;
							if (hasError) {
								logger.warn("Speech API - no audio in SSE stream", {
									requestId,
									model: upstreamModel,
									...(retentionLevel === "retain" && {
										sseError: stats.error?.message,
									}),
								});
							}
							routingAttempts.push(
								buildRoutingAttempt(
									providerId,
									modelDefId,
									timedOut ? 504 : hasError ? 502 : upstreamResponse.status,
									hasError ? "upstream_error" : "none",
									!hasError,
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
									routingMetadata: {
										...buildSpeechRoutingMetadata(
											usedApiKeyHash,
											credentialSource,
											usedProviderKey,
										),
										...(stats.backpressured && {
											providerTimingUnavailable: true,
										}),
									},
									duration: (stats.completedAt ?? Date.now()) - startedAt,
									timeToFirstToken:
										stats.backpressured || stats.firstAudioAt === null
											? null
											: stats.firstAudioAt - startedAt,
									timeToFirstReasoningToken: null,
									responseSize: stats.responseBytes,
									content: stats.audioBytes
										? "[audio: " +
											stats.audioBytes +
											" bytes, " +
											contentType +
											"]"
										: null,
									reasoningContent: null,
									finishReason,
									promptTokens: stats.inputTokens?.toString() ?? null,
									completionTokens: stats.outputTokens?.toString() ?? null,
									totalTokens: totalTokens?.toString() ?? null,
									reasoningTokens: null,
									cachedTokens: null,
									hasError,
									streamed: true,
									canceled,
									errorDetails: stats.error
										? {
												statusCode: timedOut ? 504 : canceled ? 499 : 502,
												statusText: finishReason,
												responseText: stats.error.message.slice(0, 2000),
											}
										: null,
									inputCost: inputCost.toNumber(),
									outputCost: outputCost.toNumber(),
									cachedInputCost: 0,
									requestCost: requestCost.toNumber(),
									webSearchCost: 0,
									imageInputTokens: null,
									imageOutputTokens: null,
									imageInputCost: null,
									imageOutputCost: null,
									cost,
									estimatedCost:
										useSse &&
										(stats.inputTokens === null || stats.outputTokens === null),
									discount: null,
									pricingTier: null,
									dataStorageCost: calculateDataStorageCost(
										stats.inputTokens,
										null,
										stats.outputTokens,
										null,
										retentionLevel,
									),
									cached: false,
									toolResults: null,
								},
								{ retentionLevel },
							);
						},
					});
					return c.newResponse(body, 200, {
						"Content-Type": contentType,
						"Cache-Control": "no-store",
						"X-Accel-Buffering": "no",
						"x-request-id": requestId,
					});
				} catch (error) {
					const { message } = toError(error);
					const providerError =
						error instanceof SpeechStreamError
							? error.providerError
							: undefined;
					return c.json(
						{
							error: {
								message:
									credentialSource === "byok" || isOwnMessage(502, message)
										? message
										: providerError
											? (platformEmbeddedErrorMessage({
													provider: providerId,
													error: providerError,
													responseText: JSON.stringify(providerError),
													credentialSource,
												}) ?? message)
											: PLATFORM_PROVIDER_ERROR_MESSAGE,
								type: "upstream_error",
								param: null,
								code: "no_audio",
							},
						} satisfies SpeechErrorBody,
						isTimeoutError(error) ? 504 : 502,
					);
				}
			}

			// Mistral and DeepInfra's native API return the encoded audio
			// base64-encoded in JSON and bill per input character (Unicode code
			// point).
			if (isBase64Json) {
				const speechJson = parsedJson as Base64SpeechResponse | undefined;
				const audioData = isMistral
					? speechJson?.audio_data
					: speechJson?.audio;
				const decoded = decodeBase64(
					typeof audioData === "string"
						? audioData.replace(/^data:[^,]*,/, "")
						: undefined,
				);
				const audio =
					decoded && speechPayloadPrefix(decoded, true) !== "invalid"
						? isMistral && responseFormat === "pcm"
							? float32PcmToInt16(decoded)
							: decoded
						: undefined;
				// A WAV header alone (44 bytes) carries no samples.
				const minAudioBytes = responseFormat === "wav" ? WAV_HEADER_BYTES : 0;
				const billable = audio !== undefined && audio.length > minAudioBytes;
				const characters = Array.from(request.input).length;
				const inputCostDecimal = billable
					? new Decimal(characters).mul(mapping.inputCharacterPrice ?? "0")
					: new Decimal(0);
				const requestCostDecimal = new Decimal(
					billable ? (mapping.requestPrice ?? "0") : "0",
				);
				const inputCost = inputCostDecimal.toNumber();
				const requestCost = requestCostDecimal.toNumber();
				const cost = inputCostDecimal.plus(requestCostDecimal).toNumber();
				const contentType =
					OPENAI_CONTENT_TYPES[responseFormat] ?? "audio/mpeg";
				if (!billable) {
					logger.warn("Speech API - no audio in JSON response", {
						requestId,
						model: upstreamModel,
					});
				}

				routingAttempts.push(
					buildRoutingAttempt(
						providerId,
						modelDefId,
						billable ? upstreamResponse.status : 502,
						billable ? "none" : "upstream_error",
						billable,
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
						routingMetadata: buildSpeechRoutingMetadata(
							usedApiKeyHash,
							credentialSource,
							usedProviderKey,
						),
						duration,
						timeToFirstToken: null,
						timeToFirstReasoningToken: null,
						responseSize: billable ? audio.length : upstreamText.length,
						content: billable
							? `[audio: ${audio.length} bytes, ${contentType}]`
							: null,
						reasoningContent: null,
						finishReason: billable ? "stop" : "upstream_error",
						promptTokens: null,
						completionTokens: null,
						totalTokens: null,
						reasoningTokens: null,
						cachedTokens: null,
						hasError: !billable,
						streamed: false,
						canceled: false,
						errorDetails: billable
							? null
							: {
									statusCode: 502,
									statusText: "no_audio",
									responseText: upstreamText.slice(0, 2000),
								},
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

				if (!billable) {
					return c.json(
						{
							error: {
								message: "The model did not return any audio.",
								type: "upstream_error",
								param: null,
								code: "no_audio",
							},
						} satisfies SpeechErrorBody,
						502,
					);
				}
				if (clientSse) {
					return speechEventsResponse(c, audio, requestId, {
						input_characters: characters,
						...usageCost(cost, {
							input_cost: inputCost,
							request_cost: requestCost,
						}),
					});
				}
				return c.body(toArrayBuffer(audio), 200, {
					"Content-Type": contentType,
					"Content-Length": String(audio.length),
					"x-request-id": requestId,
				});
			}

			// Alibaba (DashScope): the non-streaming TTS response carries a
			// short-lived URL to the synthesized WAV file, which the gateway
			// downloads and returns as binary. Character-priced models bill
			// DashScope's reported character count (each CJK character counts as
			// two, SSML tags are excluded); token-priced models bill its reported
			// input and output tokens.
			if (dashScope) {
				const {
					out,
					downloadError,
					downloadStatusCode,
					redirectBlocked,
					dashScopeJson,
				} = dashScope;
				if (out === null || out.length === 0) {
					const errorStatusCode = redirectBlocked
						? 400
						: (downloadStatusCode ?? 502);
					logger.warn("Speech API - no audio in DashScope response", {
						requestId,
						model: upstreamModel,
						downloadError,
					});
					routingAttempts.push(
						buildRoutingAttempt(
							providerId,
							modelDefId,
							errorStatusCode,
							redirectBlocked ? "client_error" : "upstream_error",
							false,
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
							routingMetadata: buildSpeechRoutingMetadata(
								usedApiKeyHash,
								credentialSource,
								usedProviderKey,
							),
							duration,
							timeToFirstToken: null,
							timeToFirstReasoningToken: null,
							responseSize: upstreamText.length,
							content: null,
							reasoningContent: null,
							finishReason: redirectBlocked ? "client_error" : "upstream_error",
							promptTokens: null,
							completionTokens: null,
							totalTokens: null,
							reasoningTokens: null,
							cachedTokens: null,
							hasError: true,
							streamed: false,
							canceled: false,
							errorDetails: {
								statusCode: errorStatusCode,
								statusText: redirectBlocked ? "Bad Request" : "no_audio",
								responseText: (downloadError ?? upstreamText).slice(0, 2000),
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
					return c.json(
						{
							error: {
								message:
									downloadError !== null
										? clientFacingUpstreamFailureMessage(
												providerId,
												"Failed to download synthesized audio",
												downloadError,
												credentialSource,
											)
										: ((dashScopeJson.message
												? platformEmbeddedErrorMessage({
														provider: providerId,
														error: { ...dashScopeJson },
														responseText: upstreamText,
														credentialSource,
													})
												: null) ??
											dashScopeJson.message ??
											"The model did not return any audio. The content may have been filtered."),
								type: redirectBlocked ? "client_error" : "upstream_error",
								param: null,
								code: redirectBlocked ? "unexpected_redirect" : "no_audio",
							},
						} satisfies SpeechErrorBody,
						redirectBlocked ? 400 : 502,
					);
				}

				const billByTokens = mapping.inputCharacterPrice === undefined;
				const usage = dashScopeJson.usage;
				const characters =
					usageCount(usage?.characters) ?? request.input.length;
				const inputTokens = billByTokens
					? usageCount(usage?.input_tokens)
					: null;
				const outputTokens = billByTokens
					? usageCount(usage?.output_tokens)
					: null;
				const totalTokens =
					inputTokens !== null || outputTokens !== null
						? (inputTokens ?? 0) + (outputTokens ?? 0)
						: null;
				const inputCostDecimal = billByTokens
					? new Decimal(inputTokens ?? 0).mul(mapping.inputPrice ?? "0")
					: new Decimal(characters).mul(mapping.inputCharacterPrice ?? "0");
				const outputCostDecimal = new Decimal(outputTokens ?? 0).mul(
					mapping.outputAudioPrice ?? mapping.outputPrice ?? "0",
				);
				const requestCostDecimal = new Decimal(mapping.requestPrice ?? "0");
				const inputCost = inputCostDecimal.toNumber();
				const outputCost = outputCostDecimal.toNumber();
				const requestCost = requestCostDecimal.toNumber();
				const cost = inputCostDecimal
					.plus(outputCostDecimal)
					.plus(requestCostDecimal)
					.toNumber();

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
						routingMetadata: buildSpeechRoutingMetadata(
							usedApiKeyHash,
							credentialSource,
							usedProviderKey,
						),
						duration,
						timeToFirstToken: null,
						timeToFirstReasoningToken: null,
						responseSize: out.length,
						content: `[audio: ${out.length} bytes, audio/wav]`,
						reasoningContent: null,
						finishReason: "stop",
						promptTokens: inputTokens?.toString() ?? null,
						completionTokens: outputTokens?.toString() ?? null,
						totalTokens: totalTokens?.toString() ?? null,
						reasoningTokens: null,
						cachedTokens: null,
						hasError: false,
						streamed: false,
						canceled: false,
						errorDetails: null,
						inputCost,
						outputCost,
						cachedInputCost: 0,
						requestCost,
						webSearchCost: 0,
						imageInputTokens: null,
						imageOutputTokens: null,
						imageInputCost: null,
						imageOutputCost: null,
						cost,
						estimatedCost:
							billByTokens && (inputTokens === null || outputTokens === null),
						discount: null,
						pricingTier: null,
						dataStorageCost: calculateDataStorageCost(
							inputTokens,
							null,
							outputTokens,
							null,
							retentionLevel,
						),
						cached: false,
						toolResults: null,
					},
					{ retentionLevel },
				);

				if (clientSse) {
					return speechEventsResponse(
						c,
						out,
						requestId,
						billByTokens
							? {
									input_tokens: inputTokens,
									output_tokens: outputTokens,
									total_tokens: totalTokens,
									...usageCost(cost, {
										input_cost: inputCost,
										output_cost: outputCost,
										request_cost: requestCost,
									}),
								}
							: {
									input_characters: characters,
									...usageCost(cost, {
										input_cost: inputCost,
										request_cost: requestCost,
									}),
								},
					);
				}
				return c.body(toArrayBuffer(out), 200, {
					"Content-Type": "audio/wav",
					"Content-Length": String(out.length),
					"x-request-id": requestId,
				});
			}

			// Google (AI Studio or Vertex): parse the inline PCM audio from the
			// JSON generateContent response — both return the same shape. Lyria
			// returns encoded audio in a `:predict` or Interactions response.
			const responseSize = upstreamText.length;

			const upstreamJson = (parsedJson ?? {}) as GeminiResponse;

			const parts = upstreamJson.candidates?.[0]?.content?.parts ?? [];
			const audioPart = Array.isArray(parts)
				? parts.find(hasInlineAudio)
				: undefined;
			const musicAudio = musicFormat ? extractMusicAudio(parsedJson) : null;
			const base64Audio: string | undefined = musicAudio
				? musicAudio.data
				: audioPart?.inlineData.data;
			const audioMimeType: string | undefined = musicAudio
				? musicAudio.mimeType
				: audioPart?.inlineData.mimeType;

			const audio = decodeBase64(base64Audio);
			const wavPcm = audio && extractWavPcm(audio);
			if (
				!audio ||
				wavPcm?.length === 0 ||
				speechPayloadPrefix(audio, true) === "invalid" ||
				(audioMimeType !== undefined &&
					(typeof audioMimeType !== "string" ||
						!/^(?:audio\/|application\/octet-stream\b)/i.test(audioMimeType)))
			) {
				const providerReason =
					upstreamJson.promptFeedback?.blockReason ??
					upstreamJson.candidates?.[0]?.finishReason;
				const finishReason = isContentFilterFinishReason(
					providerReason,
					providerId,
				)
					? "content_filter"
					: "upstream_error";
				logger.warn("Speech API - no audio in response", {
					requestId,
					model: upstreamModel,
					finishReason,
				});

				routingAttempts.push(
					buildRoutingAttempt(
						providerId,
						modelDefId,
						upstreamResponse.status,
						finishReason,
						false,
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
						routingMetadata: buildSpeechRoutingMetadata(
							usedApiKeyHash,
							credentialSource,
							usedProviderKey,
						),
						duration,
						timeToFirstToken: null,
						timeToFirstReasoningToken: null,
						responseSize,
						content: null,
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
							statusText: "no_audio",
							responseText: upstreamText.slice(0, 2000),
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

				return c.json(
					{
						error: {
							message:
								"The model did not return any audio. The content may have been filtered.",
							type: "upstream_error",
							param: null,
							code: "no_audio",
						},
					} satisfies SpeechErrorBody,
					500,
				);
			}

			const pcm = wavPcm ?? audio;
			const sampleRate = parseSampleRate(audioMimeType);
			const out =
				responseFormat === "pcm"
					? pcm
					: musicAudio || wavPcm
						? audio
						: pcmToWav(pcm, sampleRate);
			const contentType =
				responseFormat === "pcm"
					? "audio/pcm"
					: responseFormat === "mp3"
						? "audio/mpeg"
						: "audio/wav";

			const usage = upstreamJson.usageMetadata ?? {};
			const promptTokens = musicAudio
				? musicAudio.inputTokens
				: typeof usage.promptTokenCount === "number"
					? usage.promptTokenCount
					: null;
			const audioOutputTokens = musicAudio
				? musicAudio.outputTokens
				: typeof usage.candidatesTokenCount === "number"
					? usage.candidatesTokenCount
					: null;

			const inputCostDecimal = new Decimal(promptTokens ?? 0).mul(
				mapping.inputPrice ?? "0",
			);
			const outputCostDecimal = new Decimal(audioOutputTokens ?? 0).mul(
				mapping.outputAudioPrice ?? mapping.outputPrice ?? "0",
			);
			const requestCostDecimal = new Decimal(mapping.requestPrice ?? "0");
			const inputCost = inputCostDecimal.toNumber();
			const outputCost = outputCostDecimal.toNumber();
			const requestCost = requestCostDecimal.toNumber();
			const cost = inputCostDecimal
				.plus(outputCostDecimal)
				.plus(requestCostDecimal)
				.toNumber();
			const totalTokens =
				promptTokens !== null || audioOutputTokens !== null
					? (promptTokens ?? 0) + (audioOutputTokens ?? 0)
					: null;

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
					routingMetadata: buildSpeechRoutingMetadata(
						usedApiKeyHash,
						credentialSource,
						usedProviderKey,
					),
					duration,
					timeToFirstToken: null,
					timeToFirstReasoningToken: null,
					responseSize: out.length,
					content: `[audio: ${out.length} bytes, ${audioMimeType ?? "audio/wav"}]`,
					reasoningContent: null,
					finishReason: "stop",
					promptTokens: promptTokens !== null ? promptTokens.toString() : null,
					completionTokens:
						audioOutputTokens !== null ? audioOutputTokens.toString() : null,
					totalTokens: totalTokens !== null ? totalTokens.toString() : null,
					reasoningTokens: null,
					cachedTokens: null,
					hasError: false,
					streamed: false,
					canceled: false,
					errorDetails: null,
					inputCost,
					outputCost,
					cachedInputCost: 0,
					requestCost,
					webSearchCost: 0,
					imageInputTokens: null,
					imageOutputTokens: null,
					imageInputCost: null,
					imageOutputCost: null,
					cost,
					// Lyria bills a flat price per track; tokens are informational.
					estimatedCost:
						!musicAudio &&
						(promptTokens === null || audioOutputTokens === null),
					discount: null,
					pricingTier: null,
					dataStorageCost: calculateDataStorageCost(
						promptTokens,
						null,
						audioOutputTokens,
						null,
						retentionLevel,
					),
					cached: false,
					toolResults: null,
				},
				{ retentionLevel },
			);

			if (clientSse) {
				return speechEventsResponse(c, out, requestId, {
					input_tokens: promptTokens,
					output_tokens: audioOutputTokens,
					total_tokens: totalTokens,
					...usageCost(cost, {
						input_cost: inputCost,
						output_cost: outputCost,
						request_cost: requestCost,
					}),
				});
			}
			return c.body(toArrayBuffer(out), 200, {
				"Content-Type": contentType,
				"Content-Length": String(out.length),
				"x-request-id": requestId,
			});
		}
	} finally {
		if (!streamingResponse) {
			c.req.raw.signal.removeEventListener("abort", onAbort);
		}
	}
}

speech.openapi(createSpeech, handleSpeech);
