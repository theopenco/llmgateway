import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { app } from "@/app.js";
import {
	svgOptionsSchema,
	imageAnimationFields,
	imageMarkupSchema,
	validateImageAnimation,
} from "@/chat/schemas/completions.js";
import { createLogEntry } from "@/chat/tools/create-log-entry.js";
import {
	extractCustomHeaders,
	forwardedCustomHeaders,
} from "@/chat/tools/extract-custom-headers.js";
import { resolveAirsideModel } from "@/chat/tools/resolve-airside-model.js";
import { getAvailableCredits } from "@/chat/tools/resolve-provider-context.js";
import {
	assertApiKeyWithinUsageLimits,
	assertMemberProjectAccess,
	assertMemberWithinBudget,
	assertProjectWithinBudget,
} from "@/lib/api-key-usage-limits.js";
import { internalApiOriginHeaders } from "@/lib/api-origin.js";
import {
	findActiveProviderKeys,
	findApiKeyByToken,
	findOrganizationById,
	findProjectById,
} from "@/lib/cached-queries.js";
import { getEffectiveRetentionLevel } from "@/lib/compliance.js";
import { applyEndUserSession } from "@/lib/end-user-session.js";
import { rateLimitHeaders } from "@/lib/error-schemas.js";
import { standardErrorResponses } from "@/lib/error-schemas.js";
import { ExpectedHTTPException } from "@/lib/expected-http-exception.js";
import { extractApiToken, parseApiToken } from "@/lib/extract-api-token.js";
import { openInProcessJsonSlot } from "@/lib/in-process-json.js";
import { internalPrincipalHeaders } from "@/lib/internal-principal-headers.js";
import { calculateDataStorageCost, insertLog } from "@/lib/logs.js";
import { assertOrganizationUsable } from "@/lib/organization-access.js";
import { forwardRateLimitHeaders } from "@/lib/rate-limit-headers.js";
import { resolveRequestId } from "@/lib/request-id.js";
import {
	clientSafetyIdentifierFields,
	getClientSafetyIdentifierParams,
	formSafetyIdentifierFields,
} from "@/lib/safety-identifier.js";
import { validateModelOutput } from "@/lib/validate-model-output.js";
import { assertCreditsAvailable } from "@/speech/speech.js";

import {
	imageFormatFromBase64,
	logRefusedUrl,
	parseDataUrl,
	processImageUrl,
	setRefusedUrlOrganization,
} from "@llmgateway/actions";
import { logger, toError } from "@llmgateway/logger";
import { models, providers } from "@llmgateway/models";
import {
	assertSafeUserUrl,
	GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
	hasOtherUrlScheme,
} from "@llmgateway/shared";
import { parseDynamicRouteModel } from "@llmgateway/shared/dynamic-route";

import { isValidBase64ImageDataUrl } from "./data-url.js";
import {
	getImageConstraintError,
	parseImageModel,
} from "./image-constraints.js";

import type { ServerTypes } from "@/vars.js";
import type { ImageFormat } from "@llmgateway/actions";
import type { ProviderModelMapping } from "@llmgateway/models";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

const imageGenerationsRequestSchema = z
	.object({
		prompt: z.string().min(1).openapi({
			description: "A text description of the desired image(s).",
			example: "A white siamese cat",
		}),
		model: z.string().optional().default("auto").openapi({
			description:
				"The model to use for image generation. Defaults to auto which selects an appropriate image generation model.",
			example: "gemini-3.1-flash-image",
		}),
		n: z.number().int().min(1).max(10).optional().default(1).openapi({
			description:
				"The number of images to generate. Must be between 1 and 10.",
			example: 1,
		}),
		size: z.string().optional().openapi({
			description:
				"The size of the generated images. Supported sizes depend on the model and provider.",
			example: "1024x1024",
		}),
		quality: z
			.enum(["standard", "hd", "low", "medium", "high", "xhigh", "max", "auto"])
			.optional()
			.openapi({
				description:
					"The quality of the image that will be generated. Supported values depend on the model and provider.",
				example: "standard",
			}),
		response_format: z
			.literal("b64_json")
			.optional()
			.default("b64_json")
			.openapi({
				description:
					"The format in which the generated images are returned. Only b64_json is supported since images are generated via chat completions models.",
				example: "b64_json",
			}),
		style: z.enum(["vivid", "natural"]).optional().openapi({
			description: "The style of the generated images.",
			example: "vivid",
		}),
		aspect_ratio: z.string().optional().openapi({
			description:
				"The aspect ratio of the generated images (e.g. '1:1', '16:9', '4:3', '5:4'). Takes precedence over size if both are provided.",
			example: "16:9",
		}),
		complexity: z.enum(["low", "medium", "high"]).optional().openapi({
			description:
				"Image complexity for supported models. When omitted, the provider default applies.",
			example: "low",
		}),
		moderation: z.enum(["auto", "low"]).optional().openapi({
			description:
				"Content moderation strictness for models that support it (GPT Image). 'auto' applies the default filtering, 'low' is less restrictive. Ignored by models without a moderation control.",
			example: "low",
		}),
		background: z.enum(["transparent", "opaque", "auto"]).optional().openapi({
			description:
				"Background behavior for models with a native background control: GPT Image (OpenAI and Azure), Seedream 5.5, Gemini Nano Banana 3 and Qwen Image 3.5. `transparent` requires `png` output (or `webp` on GPT Image). QuiverAI Arrow receives it as a prompt hint. Ignored by other models.",
			example: "transparent",
		}),
		output_format: z
			.enum(["png", "jpeg", "webp", "svg", "gif"])
			.optional()
			.openapi({
				description:
					"The file format of the generated image for GPT Image models and Seedream 5.5 (`png` or `jpeg`). `svg` returns a base64-encoded SVG document in `b64_json`; it requires a model with SVG output (GPT Image 2.6, QuiverAI Arrow, or Gemini Nano Banana 3 for a layered SVG with editable text) and `n` of 1, and does not accept `output_compression`.",
				example: "svg",
			}),
		svg: svgOptionsSchema.nullable().optional().openapi({
			description:
				"SVG author model and reasoning settings. Required when the OpenAI account has SVG model selection enabled; otherwise omit it.",
		}),
		...imageAnimationFields,
		output_compression: z.number().int().min(0).max(100).optional().openapi({
			description:
				"Compression level (0-100) for `jpeg` and `webp` output on GPT Image models.",
			example: 80,
		}),
		service_tier: z
			.enum(["auto", "default", "flex", "priority"])
			.optional()
			.openapi({
				description:
					"Processing tier for the request, forwarded to the underlying chat completion. `flex` and `priority` are only accepted for provider/model mappings that support the tier; an unsupported tier returns a 400 `unsupported_service_tier` error.",
				example: "flex",
			}),
		...clientSafetyIdentifierFields,
	})
	.superRefine(validateImageAnimation);

type ImageGenerationsRequest = z.infer<typeof imageGenerationsRequestSchema>;

interface ImageClientErrorLogRequest {
	endpoint: "images.generations" | "images.edits";
	model?: string;
	prompt?: string;
	n?: number;
	size?: string;
	quality?: string;
	aspect_ratio?: string;
	moderation?: string;
	safety_identifier?: string;
}

interface ImageClientErrorLogContext {
	apiKey: NonNullable<Awaited<ReturnType<typeof findApiKeyByToken>>>;
	project: NonNullable<Awaited<ReturnType<typeof findProjectById>>>;
	organization: Awaited<ReturnType<typeof findOrganizationById>>;
	requestId: string;
	retentionLevel: "retain" | "none";
}

const imageTokensDetailsSchema = z.object({
	image_tokens: z.number(),
	text_tokens: z.number(),
});

const imagesUsageSchema = z
	.object({
		input_tokens: z.number(),
		input_tokens_details: imageTokensDetailsSchema,
		output_tokens: z.number(),
		output_tokens_details: imageTokensDetailsSchema,
		total_tokens: z.number(),
		cost: z.number().nullable().optional().openapi({
			description: "Total cost of the request in USD.",
		}),
		cost_details: z
			.record(z.string(), z.number().nullable())
			.optional()
			.openapi({
				description:
					"Cost breakdown in USD, matching `usage.cost_details` on chat completions.",
			}),
	})
	.openapi({
		description: "Token usage and cost of the underlying generation.",
	});

type ImagesUsage = z.infer<typeof imagesUsageSchema>;

const imageGenerationsResponseSchema = z.object({
	created: z.number(),
	data: z.array(
		z.object({
			b64_json: z.string(),
			revised_prompt: z.string().optional(),
		}),
	),
	output_format: z.enum(["png", "jpeg", "webp", "svg", "gif"]).optional(),
	usage: imagesUsageSchema.optional(),
});

function buildImagesUsage(chatResponse: any): ImagesUsage | undefined {
	const usage = chatResponse?.usage;
	if (!usage || typeof usage !== "object") {
		return undefined;
	}

	const inputTokens = Number(usage.prompt_tokens ?? 0);
	const outputTokens = Number(usage.completion_tokens ?? 0);
	const inputImageTokens = Math.min(
		inputTokens,
		Number(usage.prompt_tokens_details?.image_tokens ?? 0),
	);
	const outputImageTokens = Math.min(
		outputTokens,
		Number(usage.completion_tokens_details?.image_tokens ?? 0),
	);

	return {
		input_tokens: inputTokens,
		input_tokens_details: {
			image_tokens: inputImageTokens,
			text_tokens: inputTokens - inputImageTokens,
		},
		output_tokens: outputTokens,
		output_tokens_details: {
			image_tokens: outputImageTokens,
			text_tokens: outputTokens - outputImageTokens,
		},
		total_tokens: Number(usage.total_tokens ?? inputTokens + outputTokens),
		...(usage.cost !== undefined && { cost: usage.cost }),
		...(usage.cost_details !== undefined && {
			cost_details: usage.cost_details,
		}),
	};
}

const generations = createRoute({
	operationId: "v1_images_generations",
	summary: "Create image",
	description:
		"Creates an image given a prompt. Internally routes to a chat completions model with image generation capabilities.",
	method: "post",
	path: "/generations",
	security: [
		{
			bearerAuth: [],
		},
	],
	request: {
		body: {
			content: {
				"application/json": {
					schema: imageGenerationsRequestSchema,
				},
			},
		},
	},
	responses: {
		200: {
			headers: rateLimitHeaders,
			content: {
				"application/json": {
					schema: imageGenerationsResponseSchema,
				},
			},
			description: "Image generation response.",
		},
		...standardErrorResponses(),
	},
});

/**
 * Normalize OpenAI's legacy DALL-E quality values ("standard", "hd") into the
 * GPT Image quality values for downstream provider request preparation.
 */
function normalizeQuality(
	quality: string | undefined,
): "low" | "medium" | "high" | "xhigh" | "max" | "auto" | undefined {
	if (!quality) {
		return undefined;
	}
	switch (quality) {
		case "standard":
			return "medium";
		case "hd":
			return "high";
		case "low":
		case "medium":
		case "high":
		case "xhigh":
		case "max":
		case "auto":
			return quality;
		default:
			return undefined;
	}
}

/**
 * Parse a size string like "1024x1024" into an aspect ratio string.
 */
function sizeToAspectRatio(size: string): string | undefined {
	const match = size.match(/^(\d+)x(\d+)$/);
	if (!match) {
		return undefined;
	}
	const w = Number(match[1]);
	const h = Number(match[2]);
	if (w === h) {
		return "1:1";
	}
	// Simplify common ratios
	if (w === 1792 && h === 1024) {
		return "7:4";
	}
	if (w === 1024 && h === 1792) {
		return "4:7";
	}
	if (w === 1536 && h === 1024) {
		return "3:2";
	}
	if (w === 1024 && h === 1536) {
		return "2:3";
	}
	// Fallback: return w:h
	return `${w}:${h}`;
}

/**
 * Build the prompt text for the chat completions model.
 * Incorporates quality and style hints so the model knows what to generate.
 */
function buildImagePrompt(
	request: ImageGenerationsRequest,
	backgroundInPrompt: boolean,
	countInPrompt: boolean,
): string {
	let prompt = `Generate an image based on the following description: ${request.prompt}`;

	if (request.style === "vivid") {
		prompt += "\n\nStyle: vivid, hyper-real, dramatic lighting and colors.";
	} else if (request.style === "natural") {
		prompt += "\n\nStyle: natural, realistic, organic look.";
	}

	if (request.quality === "hd" || request.quality === "high") {
		prompt += "\n\nQuality: high quality, detailed.";
	}

	if (
		backgroundInPrompt &&
		request.background &&
		request.background !== "auto"
	) {
		prompt += `\n\nBackground: ${request.background}.`;
	}

	if (countInPrompt && request.n && request.n > 1) {
		prompt += `\n\nGenerate ${request.n} different variations of this image.`;
	}

	return prompt;
}

/**
 * Extract images from a chat completions response.
 * Images can be in:
 * 1. choices[0].message.images[] - as ImageObject with image_url.url containing data:mime;base64,data
 * 2. choices[0].message.content - may contain base64 image data in some cases
 */
async function extractImagesFromChatResponse(
	chatResponse: any,
	prompt: string,
	model: string,
	retainPayloadLogs: boolean,
): Promise<Array<{ b64_json: string; revised_prompt?: string }>> {
	const imageObjects: Array<{
		b64_json: string;
		revised_prompt?: string;
	}> = [];

	const messageImages = chatResponse.choices?.[0]?.message?.images;
	if (
		messageImages &&
		Array.isArray(messageImages) &&
		messageImages.length > 0
	) {
		for (const img of messageImages) {
			const imageUrl = img.image_url?.url;
			if (imageUrl && typeof imageUrl === "string") {
				// Handle data URIs (e.g. Google/Gemini returns data:image/png;base64,...)
				const parsedDataUrl = parseDataUrl(imageUrl);
				if (parsedDataUrl && parsedDataUrl.isBase64 && parsedDataUrl.data) {
					imageObjects.push({
						b64_json: parsedDataUrl.data,
						revised_prompt: prompt,
					});
				} else if (
					imageUrl.startsWith("https://") ||
					imageUrl.startsWith("http://")
				) {
					// Handle URL-based images (e.g. Z.AI, Alibaba, ByteDance)
					try {
						const result = await processImageUrl(imageUrl);
						imageObjects.push({
							b64_json: result.data,
							revised_prompt: prompt,
						});
					} catch (error) {
						logger.warn("Images API - failed to fetch image from URL", {
							model,
							url: imageUrl.substring(0, 100),
							err: toError(error),
						});
					}
				}
			}
		}
	}

	if (imageObjects.length === 0) {
		const content = chatResponse.choices?.[0]?.message?.content;
		if (content && typeof content === "string") {
			const parts = content.split("data:image/");
			for (let i = 1; i < parts.length; i++) {
				const part = parts[i];
				const base64Marker = ";base64,";
				const markerIndex = part.indexOf(base64Marker);
				if (markerIndex === -1) {
					continue;
				}

				const base64Start = markerIndex + base64Marker.length;
				let end = base64Start;
				while (end < part.length) {
					const ch = part.charCodeAt(end);
					if (
						(ch >= 65 && ch <= 90) ||
						(ch >= 97 && ch <= 122) ||
						(ch >= 48 && ch <= 57) ||
						ch === 43 ||
						ch === 47 ||
						ch === 61
					) {
						end++;
					} else {
						break;
					}
				}

				const b64 = part.slice(base64Start, end);
				if (b64.length > 0) {
					imageObjects.push({
						b64_json: b64,
						revised_prompt: prompt,
					});
				}
			}
		}
	}

	if (imageObjects.length === 0) {
		// A content-filtered generation is an expected, user-caused outcome, not an
		// operational problem: the internal chat completions request already logged
		// the request with a content_filter finish reason (the provider's raw reason
		// is mapped to the OpenAI-canonical "content_filter" before it reaches here),
		// so there is nothing to warn about.
		if (chatResponse.choices?.[0]?.finish_reason === "content_filter") {
			// A gateway child-safety block fails like videos and embeddings, so the
			// client sees its help resources; other blocks return no images.
			if (
				chatResponse.choices[0].message?.content ===
				GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE
			) {
				throw new HTTPException(403, {
					message: GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
				});
			}
			return [];
		}

		logger.warn("Images API - no images found in chat completions response", {
			model,
			hasContent: !!chatResponse.choices?.[0]?.message?.content,
			hasImages: !!chatResponse.choices?.[0]?.message?.images,
			...(retainPayloadLogs && {
				contentPreview: chatResponse.choices?.[0]?.message?.content?.slice(
					0,
					200,
				),
			}),
		});
		throw new ExpectedHTTPException(500, {
			message:
				"The model did not generate any images. Try a different model with image generation capabilities (e.g., gemini-3.1-flash-image, gemini-3-pro-image).",
		});
	}

	return imageObjects;
}

function forwardHeaders(
	c: Context,
	mostImages: number,
): Record<string, string> {
	const noFallbackHeader =
		c.req.raw.headers.get("x-no-fallback") ??
		c.req.raw.headers.get("X-No-Fallback");

	return {
		"Content-Type": "application/json",
		Authorization: c.req.header("Authorization") ?? "",
		"x-api-key": c.req.header("x-api-key") ?? "",
		"User-Agent": c.req.header("User-Agent") ?? "",
		"x-request-id": resolveRequestId(c),
		"x-source": c.req.header("x-source") ?? "",
		"x-debug": c.req.header("x-debug") ?? "",
		...(noFallbackHeader !== null ? { "x-no-fallback": noFallbackHeader } : {}),
		"HTTP-Referer": c.req.header("HTTP-Referer") ?? "",
		...internalApiOriginHeaders("images", { mostImages }),
		...internalPrincipalHeaders(c.req.raw.headers),
		...forwardedCustomHeaders(c.req.raw.headers),
	};
}

function resolveImageRequestModel(model: string | undefined): string {
	return !model || model === "auto" || model === "llmgateway/auto"
		? "gemini-3-pro-image"
		: model;
}

function getStringProperty(
	value: Record<string, unknown>,
	key: string,
): string | undefined {
	const property = value[key];
	return typeof property === "string" ? property : undefined;
}

function getNumberProperty(
	value: Record<string, unknown>,
	key: string,
): number | undefined {
	const property = value[key];
	return typeof property === "number" ? property : undefined;
}

function buildImageClientErrorLogRequest(
	endpoint: ImageClientErrorLogRequest["endpoint"],
	rawBody: unknown,
): ImageClientErrorLogRequest {
	if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
		return { endpoint };
	}

	const body = rawBody as Record<string, unknown>;
	return {
		endpoint,
		model: getStringProperty(body, "model"),
		prompt: getStringProperty(body, "prompt"),
		n: getNumberProperty(body, "n"),
		size: getStringProperty(body, "size"),
		quality: getStringProperty(body, "quality"),
		aspect_ratio: getStringProperty(body, "aspect_ratio"),
		moderation: getStringProperty(body, "moderation"),
		...getClientSafetyIdentifierParams(body),
	};
}

function getStatusText(status: number): string {
	switch (status) {
		case 400:
			return "Bad Request";
		case 401:
			return "Unauthorized";
		case 403:
			return "Forbidden";
		case 404:
			return "Not Found";
		case 413:
			return "Payload Too Large";
		case 415:
			return "Unsupported Media Type";
		case 422:
			return "Unprocessable Entity";
		case 429:
			return "Too Many Requests";
		default:
			return "Client Error";
	}
}

function createImageClientErrorLogContextResolver(
	c: Context,
): () => Promise<ImageClientErrorLogContext | null> {
	let logContextPromise: Promise<ImageClientErrorLogContext | null> | null =
		null;

	return async () => {
		logContextPromise ??= resolveImageClientErrorLogContext(c);
		return await logContextPromise;
	};
}

async function resolveImageClientErrorLogContext(
	c: Context,
): Promise<ImageClientErrorLogContext | null> {
	const token = parseApiToken(c);
	if (!token) {
		return null;
	}

	const apiKey = await findApiKeyByToken(token);
	if (!apiKey || apiKey.status !== "active") {
		return null;
	}

	const project = await findProjectById(apiKey.projectId);
	if (!project || project.status === "deleted") {
		return null;
	}

	const organization = await findOrganizationById(project.organizationId);

	setRefusedUrlOrganization(project.organizationId);
	const requestId = resolveRequestId(c);

	return {
		apiKey,
		project,
		organization,
		requestId,
		retentionLevel: getEffectiveRetentionLevel(organization, apiKey),
	};
}

// Checks the caller in the order of the sibling endpoints, before the request's
// images are loaded. No image model is free, so the budgets apply without
// exemption.
async function assertCallerMayEdit(c: Context) {
	const apiKey = await findApiKeyByToken(extractApiToken(c));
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

	const project = await findProjectById(apiKey.projectId);
	if (!project) {
		throw new HTTPException(500, { message: "Could not find project" });
	}
	if (project.status === "deleted") {
		throw new HTTPException(410, {
			message: "Project has been archived and is no longer accessible",
		});
	}
	await assertMemberProjectAccess(apiKey, project.organizationId);
	await assertMemberWithinBudget(apiKey.createdBy, project.organizationId);
	assertApiKeyWithinUsageLimits(apiKey);
	await assertProjectWithinBudget(project, apiKey);

	const organization = await findOrganizationById(project.organizationId);
	if (!organization) {
		throw new HTTPException(500, { message: "Could not find organization" });
	}
	assertOrganizationUsable(organization);
	return {
		apiKey,
		...(await applyEndUserSession(c, apiKey, project, organization)),
	};
}

// Refuses an edit nobody can pay for, by the rules the chat handler applies to
// the provider it picks. The provider is not known yet here, so one own key for
// any provider of the model counts, or any own key when the model is unknown.
async function assertEditCanBePaid(
	c: Context,
	model: string,
	{
		apiKey,
		project,
		organization,
		wallet,
	}: Awaited<ReturnType<typeof assertCallerMayEdit>>,
): Promise<void> {
	const keys =
		project.mode === "credits"
			? []
			: await findActiveProviderKeys(project.organizationId);
	let hasOwnKey = keys.length > 0;
	if (hasOwnKey) {
		const { modelId } = parseImageModel(model);
		const modelInfo = models.find((m) => m.id === modelId);
		if (modelInfo && modelId !== "auto" && modelId !== "custom") {
			const airside = await resolveAirsideModel(model);
			const candidates =
				airside?.modelInfoResult.activeProviders ?? modelInfo.providers;
			const providerIds = new Set<string>(candidates.map((p) => p.providerId));
			hasOwnKey = keys.some((key) => providerIds.has(key.provider));
		}
	}

	if (!hasOwnKey) {
		if (project.mode === "api-keys") {
			throw new HTTPException(400, {
				message:
					"No API key set for a provider of this model. Please add a provider key in your settings or add credits and switch to credits or hybrid mode.",
			});
		}
		const hybrid = project.mode === "hybrid";
		await assertCreditsAvailable(
			c,
			organization,
			{ free: false },
			hybrid
				? "No API key set for provider and organization has insufficient credits"
				: `Organization ${organization.id} has insufficient credits`,
			(renewalDate) =>
				`${hybrid ? "No API key set for provider. " : ""}Dev Plan credit limit reached. Upgrade your plan or wait for renewal on ${renewalDate}.`,
			wallet !== null,
		);
	}

	if (
		getEffectiveRetentionLevel(organization, apiKey) === "retain" &&
		getAvailableCredits(organization).totalAvailableCredits <= 0
	) {
		throw new HTTPException(402, {
			message:
				"Organization has insufficient credits for data retention. Data retention requires credits for storage costs ($0.01 per 1M tokens). Please add credits or disable data retention in organization settings.",
		});
	}
}

// Defense in depth: the chat handler already blocks image-emitting models on
// dev plans, but the images endpoints should reject dev-plan orgs directly,
// matching the sibling endpoints (embeddings, speech, videos, ...). Requests
// whose credentials cannot be resolved fall through so the chat handler
// produces the canonical auth error.
async function assertNotDevPlan(
	getLogContext: () => Promise<ImageClientErrorLogContext | null>,
): Promise<void> {
	const logContext = await getLogContext();
	const organization = logContext?.organization;
	if (organization?.kind === "devpass" && organization.devPlan !== "none") {
		throw new HTTPException(403, {
			message:
				"Image generation is not available for coding plans. Coding plans only include text-based inference.",
		});
	}
}

async function logImageClientError(
	c: Context,
	getLogContext: () => Promise<ImageClientErrorLogContext | null>,
	request: ImageClientErrorLogRequest,
	status: number,
	message: string,
	startedAt: number,
): Promise<void> {
	if (status < 400 || status >= 500) {
		return;
	}

	try {
		const logContext = await getLogContext();
		if (!logContext) {
			return;
		}

		const requestedModel = request.model ?? "auto";
		const usedModel = resolveImageRequestModel(request.model);
		const responseText = message;
		const imageConfig =
			request.aspect_ratio ||
			request.size ||
			request.quality ||
			request.moderation
				? {
						...(request.aspect_ratio && { aspect_ratio: request.aspect_ratio }),
						...(request.size && { image_size: request.size }),
						...(request.quality && { image_quality: request.quality }),
						...(request.moderation && { moderation: request.moderation }),
					}
				: undefined;

		await insertLog(
			{
				...createLogEntry({
					requestId: logContext.requestId,
					project: logContext.project,
					apiKey: logContext.apiKey,
					usedModel,
					usedProvider: "llmgateway",
					requestedModel,
					messages: [
						{
							role: "user",
							content: request.prompt ?? "",
						},
					],
					source: c.req.header("x-source") ?? undefined,
					apiOrigin: "images",
					customHeaders: extractCustomHeaders(c),
					debugMode: false,
					userAgent: c.req.header("user-agent"),
					imageConfig,
					rawRequest: { safety_identifier: request.safety_identifier },
				}),
				duration: Date.now() - startedAt,
				timeToFirstToken: null,
				timeToFirstReasoningToken: null,
				responseSize: responseText.length,
				content: null,
				reasoningContent: null,
				finishReason: "client_error",
				promptTokens: null,
				completionTokens: null,
				totalTokens: null,
				reasoningTokens: null,
				cachedTokens: null,
				cacheWriteTokens: null,
				hasError: true,
				streamed: false,
				canceled: false,
				errorDetails: {
					statusCode: status,
					statusText: getStatusText(status),
					responseText,
				},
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
				cost: 0,
				estimatedCost: false,
				discount: null,
				pricingTier: null,
				requestedServiceTier: null,
				usedServiceTier: null,
				dataStorageCost: calculateDataStorageCost(null, null, null, null),
				cached: false,
				tools: null,
				toolResults: null,
				toolChoice: null,
			},
			{ retentionLevel: logContext.retentionLevel },
		);
	} catch (error) {
		logger.warn("Images API - failed to log client error", {
			err: toError(error),
		});
	}
}

function parseImageModelRef(model: string): {
	providerId: string | undefined;
	modelId: string;
} {
	const slashIdx = model.indexOf("/");
	if (slashIdx <= 0) {
		return { providerId: undefined, modelId: model };
	}
	const modelKey = model.slice(slashIdx + 1);
	return {
		providerId: model.slice(0, slashIdx),
		modelId: modelKey.includes(":")
			? modelKey.slice(0, modelKey.lastIndexOf(":"))
			: modelKey,
	};
}

function providerMappings(modelId: string): ProviderModelMapping[] {
	return (models.find((m) => m.id === modelId)?.providers ??
		[]) as ProviderModelMapping[];
}

const svgOutputModelIds = models
	.filter((m) => providerMappings(m.id).some((p) => p.svgOutput === true))
	.map((m) => m.id);

// SVG output is only served by mappings declaring `svgOutput`. A model
// requested without a provider prefix must declare it on every active mapping,
// so routing cannot land on one that rejects the format.
function everyMappingDeclares(
	model: string,
	flag: "svgOutput" | "svgOnly",
): boolean {
	const { providerId, modelId } = parseImageModelRef(model);
	const now = new Date();
	const mappings = providerMappings(modelId).filter(
		(p) =>
			(!providerId || p.providerId === providerId) &&
			(!p.deactivatedAt || p.deactivatedAt > now),
	);
	return mappings.length > 0 && mappings.every((p) => p[flag] === true);
}

// A model that only draws SVG returns it without being asked.
function defaultOutputFormat(
	request: Pick<ImageGenerationsRequest, "output_format">,
	model: string,
): void {
	if (everyMappingDeclares(model, "svgOnly")) {
		request.output_format ??= "svg";
	}
}

function getSvgOutputError(
	request: Pick<
		ImageGenerationsRequest,
		"output_format" | "svg" | "output_compression"
	> & { n?: number },
	model: string,
): string | undefined {
	if (request.output_format !== "svg") {
		if (everyMappingDeclares(model, "svgOnly")) {
			return `Model ${model} returns only SVG. Omit output_format or set it to "svg".`;
		}
		return request.svg ? "svg requires output_format=svg." : undefined;
	}
	if (!everyMappingDeclares(model, "svgOutput")) {
		return `Model ${model} does not support SVG output. Use one of: ${svgOutputModelIds.join(", ")}.`;
	}
	if ((request.n ?? 1) !== 1) {
		return "SVG output supports only n=1.";
	}
	if (request.output_compression !== undefined) {
		return "output_compression is not supported with SVG output.";
	}
	return undefined;
}

// Reject non-image models up front. Image generation forwards to
// /v1/chat/completions (which accepts text and image models), so without this
// guard a text-only model would be forwarded and produce a chat completion the
// images endpoint can't turn into an image. Unknown catalogue models are left
// to the chat handler to reject as "model not found", but dynamic routes and
// custom-provider model strings must be rejected here: the chat handler would
// happily route them, and the images endpoints do not support dynamic routes
// or custom providers.
function assertImageModel(model: string): void {
	if (parseDynamicRouteModel(model) !== undefined) {
		throw new HTTPException(400, {
			message:
				"Dynamic routes are not supported for image generation. Request an image generation model directly.",
		});
	}
	const slashIdx = model.indexOf("/");
	// A prefix that is not a known catalogue provider would be classified as a
	// custom provider by the chat handler (see parseModelInput); custom
	// providers are not supported for image generation. Checked before the
	// catalogue lookup so a custom provider reusing a catalogue model name
	// (e.g. "myproxy/gemini-3-pro-image") is still rejected.
	if (slashIdx > 0) {
		const providerCandidate = model.slice(0, slashIdx);
		if (!providers.some((p) => p.id === providerCandidate)) {
			throw new HTTPException(400, {
				message: `Unknown provider ${providerCandidate}. Custom providers are not supported for image generation.`,
			});
		}
	}
	let modelKey = slashIdx > 0 ? model.slice(slashIdx + 1) : model;
	if (modelKey === "auto" || modelKey === "custom") {
		return;
	}
	// Provider-prefixed models may carry a ":region" suffix (see
	// parseModelInput); strip it so the catalogue lookup still matches.
	if (slashIdx > 0 && modelKey.includes(":")) {
		modelKey = modelKey.slice(0, modelKey.lastIndexOf(":"));
	}
	const modelInfo = models.find((m) => m.id === modelKey);
	if (modelInfo) {
		validateModelOutput(modelInfo, modelKey, ["image"]);
	}
	// Unknown catalogue models fall through so the chat handler rejects them
	// with its canonical "model not found" error.
}

// Provider error bodies can echo the prompt, so the message only reaches the
// application log when the organization retains payloads.
async function forwardToChatCompletions(
	c: Context,
	chatRequest: Record<string, unknown>,
	mostImages: number,
	retainPayloadLogs: boolean,
): Promise<any> {
	// The chat handler hands its result over in-process instead of
	// serializing a multi-MB image response that would be parsed right here.
	const slot = openInProcessJsonSlot();
	let response: Response;
	let captured: unknown;
	try {
		response = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: { ...forwardHeaders(c, mostImages), ...slot.headers },
			body: JSON.stringify(chatRequest),
		});
	} finally {
		captured = slot.take();
	}
	forwardRateLimitHeaders(c, response);

	if (!response.ok) {
		const errorData = await response.text();
		let errorMessage = `Image generation failed with status ${response.status}`;
		let errorType: string | undefined;
		try {
			const parsed = JSON.parse(errorData);
			errorMessage = parsed?.error?.message ?? parsed?.message ?? errorMessage;
			errorType =
				(typeof parsed?.error?.type === "string"
					? parsed.error.type
					: undefined) ??
				(typeof parsed?.error?.code === "string"
					? parsed.error.code
					: undefined);
		} catch {
			// use default message
		}

		// The internal chat completions handler retries and tracks unrecovered
		// provider failures (rate limits, upstream 5xx, connection resets) itself,
		// then returns them as an HTTP 500 with an upstream/gateway finish reason
		// (e.g. "Error from provider zai: 429 ..."). Re-throwing that verbatim as a
		// 500 makes app.onError log it as a backend "HTTP 500 exception" alert, even
		// though it is a provider-side gateway error, not an application bug. Re-map
		// those to 502 so onError labels them as an upstream gateway error and logs
		// at warn. Genuine backend 500s carry no provider signal and stay 500.
		const isProviderError =
			errorType === "upstream_error" ||
			errorType === "gateway_error" ||
			errorType === "error" ||
			errorMessage.startsWith("Error from provider");
		const status =
			response.status === 500 && isProviderError ? 502 : response.status;

		if (status === 502 || status === 503 || status === 504) {
			logger.warn("Images API - upstream provider error", {
				status,
				originalStatus: response.status,
				errorType,
				...(retainPayloadLogs && { message: errorMessage }),
			});
		} else {
			logger.warn("Images API - chat completions request failed", {
				status,
				statusText: response.statusText,
				errorType,
			});
		}

		throw new HTTPException(status as ContentfulStatusCode, {
			message: errorMessage,
		});
	}

	if (captured !== undefined) {
		return captured;
	}

	try {
		const responseText = await response.text();
		return JSON.parse(responseText);
	} catch (error) {
		logger.error("Images API - failed to parse chat completions response", {
			err: toError(error),
		});
		throw new HTTPException(500, {
			message: "Failed to parse image generation response",
		});
	}
}

export const images = new OpenAPIHono<ServerTypes>();

images.openapi(generations, async (c): Promise<any> => {
	const startedAt = Date.now();
	const getLogContext = createImageClientErrorLogContextResolver(c);

	// Manual request parsing with better error handling
	let rawBody: unknown;
	try {
		rawBody = await c.req.json();
	} catch {
		await logImageClientError(
			c,
			getLogContext,
			{ endpoint: "images.generations" },
			400,
			"Invalid JSON in request body",
			startedAt,
		);
		throw new HTTPException(400, {
			message: "Invalid JSON in request body",
		});
	}

	// Validate against schema
	const validationResult = imageGenerationsRequestSchema.safeParse(rawBody);
	if (!validationResult.success) {
		const message = `Invalid request parameters: ${validationResult.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join(", ")}`;
		await logImageClientError(
			c,
			getLogContext,
			buildImageClientErrorLogRequest("images.generations", rawBody),
			400,
			message,
			startedAt,
		);
		throw new HTTPException(400, {
			message,
		});
	}

	const request = validationResult.data;

	await assertNotDevPlan(getLogContext);

	const model = resolveImageRequestModel(request.model);

	assertImageModel(model);

	defaultOutputFormat(request, model);
	const svgOutputError = getSvgOutputError(request, model);
	if (svgOutputError) {
		await logImageClientError(
			c,
			getLogContext,
			buildImageClientErrorLogRequest("images.generations", rawBody),
			400,
			svgOutputError,
			startedAt,
		);
		throw new HTTPException(400, { message: svgOutputError });
	}

	const constraintError = getImageConstraintError(model, {
		size: request.size,
		aspectRatio: request.aspect_ratio,
		quality: normalizeQuality(request.quality),
		n: request.n,
		inputImageCount: 0,
	});
	if (constraintError) {
		await logImageClientError(
			c,
			getLogContext,
			buildImageClientErrorLogRequest("images.generations", rawBody),
			400,
			constraintError,
			startedAt,
		);
		throw new HTTPException(400, { message: constraintError });
	}

	// Build the chat completions request
	const chatPrompt = buildImagePrompt(
		request,
		everyMappingDeclares(model, "svgOnly"),
		countGoesInPrompt(model),
	);
	const aspectRatio =
		request.aspect_ratio ??
		(request.size ? sizeToAspectRatio(request.size) : undefined);

	const chatRequest: Record<string, unknown> = {
		model,
		messages: [
			{
				role: "user",
				content: chatPrompt,
			},
		],
		// Do not stream - we need the full response to extract images
		stream: false,
		// Logged by the chat handler; never forwarded upstream.
		...getClientSafetyIdentifierParams(request),
	};

	if (request.service_tier) {
		chatRequest.service_tier = request.service_tier;
	}

	const normalizedQuality = normalizeQuality(request.quality);

	// Pass image configuration if we have an aspect ratio, size, quality, or n > 1
	if (
		aspectRatio ||
		request.size ||
		normalizedQuality ||
		request.moderation ||
		request.complexity ||
		request.background ||
		request.output_format ||
		request.output_compression !== undefined ||
		request.n > 1
	) {
		chatRequest.image_config = {
			...(aspectRatio && { aspect_ratio: aspectRatio }),
			...(request.size && { image_size: request.size }),
			...(normalizedQuality && { image_quality: normalizedQuality }),
			...(request.moderation && { moderation: request.moderation }),
			...(request.complexity && { complexity: request.complexity }),
			...(request.frame_count !== undefined && {
				frame_count: request.frame_count,
			}),
			...(request.frame_duration_ms !== undefined && {
				frame_duration_ms: request.frame_duration_ms,
			}),
			...(request.background && { background: request.background }),
			...(request.output_format && { output_format: request.output_format }),
			...(request.svg && { svg: request.svg }),
			...(request.output_compression !== undefined && {
				output_compression: request.output_compression,
			}),
			n: request.n,
		};
	}

	logger.debug("Images API - forwarding to chat completions", {
		model: request.model,
		size: request.size,
		quality: normalizedQuality,
		n: request.n,
	});

	const retainPayloadLogs =
		(await getLogContext())?.retentionLevel === "retain";
	const chatResponse = await forwardToChatCompletions(
		c,
		chatRequest,
		request.n,
		retainPayloadLogs,
	);

	const imageObjects = svgDocumentsFirst(
		await extractImagesFromChatResponse(
			chatResponse,
			request.prompt,
			request.model,
			retainPayloadLogs,
		),
		request.output_format,
	);

	// Truncate to the requested number of images
	const truncatedImages = imageObjects.slice(0, request.n);

	// Build the OpenAI-compatible images response
	const usage = buildImagesUsage(chatResponse);
	const imagesResponse: z.infer<typeof imageGenerationsResponseSchema> = {
		created: Math.floor(Date.now() / 1000),
		data: truncatedImages,
		...(usage && { usage }),
	};
	if (request.output_format) {
		const outputFormat = nativeOutputOptionProviders.has(
			chatResponse.metadata?.used_provider,
		)
			? request.output_format
			: deliveredImageFormat(truncatedImages);
		if (outputFormat) {
			imagesResponse.output_format = outputFormat;
		}
	}

	logger.debug("Images API - returning response", {
		imageCount: truncatedImages.length,
		model: request.model,
	});

	return c.json(imagesResponse);
});

// --- Image Edits Endpoint ---

const imageEditImageInputSchema = z.object({
	image_url: z.string().openapi({
		description: "A fully qualified HTTPS URL or base64-encoded data URL.",
		example: "https://example.com/source-image.png",
	}),
});

const imageEditsRequestSchema = z
	.object({
		images: z.array(imageEditImageInputSchema).min(1).max(16).openapi({
			description:
				"Input image references to edit. Provide image_url as HTTPS URL or data URL.",
		}),
		prompt: z.string().min(1).openapi({
			description: "A text description of the desired image edit.",
			example: "Add a watercolor effect to this image",
		}),
		background: z.enum(["transparent", "opaque", "auto"]).optional().openapi({
			description:
				"Background behavior for generated image output. OpenAI and Azure GPT Image models apply it natively and reject it when unsupported; `transparent` requires `png` or `webp` output. Seedream 5.5 applies it natively; `transparent` requires `png`. Gemini Nano Banana 3 applies it natively: `transparent` returns a PNG, `auto` a PNG or JPEG. Qwen Image 3.5 returns an RGBA PNG for `transparent`. Other providers only receive it as a prompt hint.",
			example: "transparent",
		}),
		input_fidelity: z.enum(["high", "low"]).optional().openapi({
			description: "Controls fidelity to the original input image(s).",
			example: "high",
		}),
		model: z.string().optional().openapi({
			description: "The model to use for image editing.",
			example: "gemini-3-pro-image",
		}),
		n: z.number().int().min(1).max(10).optional().openapi({
			description: "The number of edited images to generate.",
			example: 1,
		}),
		...imageAnimationFields,
		markup: imageMarkupSchema.optional(),
		output_compression: z.number().int().min(0).max(100).optional().openapi({
			description: "Compression level for jpeg or webp output.",
			example: 100,
		}),
		output_format: z
			.enum(["png", "jpeg", "webp", "svg", "gif"])
			.optional()
			.openapi({
				description:
					"Output image format. `svg` returns a base64-encoded SVG document in `b64_json`; it requires a model with SVG output (GPT Image 2.6, QuiverAI Arrow, or Gemini Nano Banana 3 for a layered SVG with editable text) and `n` of 1, and does not accept `output_compression`.",
				example: "png",
			}),
		svg: svgOptionsSchema.nullable().optional().openapi({
			description:
				"SVG author model and reasoning settings. Required when the OpenAI account has SVG model selection enabled; otherwise omit it.",
		}),
		quality: z
			.enum(["low", "medium", "high", "xhigh", "max", "auto"])
			.optional()
			.openapi({
				description: "Output quality for image models.",
				example: "high",
			}),
		size: z.string().optional().openapi({
			description:
				"Requested output image size. Supported values depend on the model and provider.",
			example: "1024x1024",
		}),
		aspect_ratio: z.string().optional().openapi({
			description:
				"The aspect ratio of the edited images (e.g. '1:1', '16:9', '4:3', '5:4'). Takes precedence over size-derived defaults.",
			example: "16:9",
		}),
		complexity: z.enum(["low", "medium", "high"]).optional().openapi({
			description:
				"Image complexity for supported models. When omitted, the provider default applies.",
			example: "low",
		}),
		moderation: z.enum(["auto", "low"]).optional().openapi({
			description:
				"Content moderation strictness for models that support it (GPT Image). 'auto' applies the default filtering, 'low' is less restrictive. Ignored by models without a moderation control.",
			example: "low",
		}),
		service_tier: z
			.enum(["auto", "default", "flex", "priority"])
			.optional()
			.openapi({
				description:
					"Processing tier for the request, forwarded to the underlying chat completion. `flex` and `priority` are only accepted for provider/model mappings that support the tier; an unsupported tier returns a 400 `unsupported_service_tier` error.",
				example: "flex",
			}),
		...clientSafetyIdentifierFields,
	})
	.superRefine(validateImageAnimation);

type ImageEditsRequest = z.infer<typeof imageEditsRequestSchema>;

const imageEditsResponseSchema = imageGenerationsResponseSchema.extend({
	background: z.enum(["transparent", "opaque"]).optional(),
	output_format: z.enum(["png", "webp", "jpeg", "svg", "gif"]).optional(),
	quality: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
	size: z.string().optional(),
});

const edits = createRoute({
	operationId: "v1_images_edits",
	summary: "Edit image",
	description:
		"Creates an edited image from one or more source images and a prompt.",
	method: "post",
	path: "/edits",
	security: [
		{
			bearerAuth: [],
		},
	],
	request: {
		body: {
			content: {
				"application/json": {
					schema: imageEditsRequestSchema,
				},
			},
		},
	},
	responses: {
		200: {
			headers: rateLimitHeaders,
			content: {
				"application/json": {
					schema: imageEditsResponseSchema,
				},
			},
			description: "Image edit response.",
		},
		...standardErrorResponses(),
	},
});

function isValidHttpsUrl(value: string): boolean {
	try {
		const parsed = new URL(value);
		return parsed.protocol === "https:";
	} catch {
		return false;
	}
}

function isSupportedInputImageUrl(value: string): boolean {
	return isValidHttpsUrl(value) || isValidBase64ImageDataUrl(value);
}

/**
 * Convert a File object (from multipart form data) to a base64 data URI.
 */
async function fileToDataUri(file: File): Promise<string> {
	const base64 = Buffer.from(await file.arrayBuffer()).toString("base64");
	const mimeType = file.type || "image/png";
	return `data:${mimeType};base64,${base64}`;
}

const nativeOutputOptionProviders = new Set(["openai", "azure"]);

function deliveredImageFormat(
	images: Array<{ b64_json: string }>,
): ImageFormat | undefined {
	const formats = new Set(
		images.map((img) => imageFormatFromBase64(img.b64_json)),
	);
	const [format] = formats;
	return formats.size === 1 ? format : undefined;
}

// A layered SVG response carries the SVG document and a raster preview; an
// SVG request is answered with the document.
function svgDocumentsFirst<T extends { b64_json: string }>(
	images: T[],
	outputFormat: string | undefined,
): T[] {
	if (outputFormat !== "svg") {
		return images;
	}
	const isSvg = (img: T) => imageFormatFromBase64(img.b64_json) === "svg";
	return [...images.filter(isSvg), ...images.filter((img) => !isSvg(img))];
}

function routesOnlyToNativeOutputOptionProviders(model: string): boolean {
	const slashIdx = model.indexOf("/");
	if (slashIdx > 0) {
		return nativeOutputOptionProviders.has(model.slice(0, slashIdx));
	}
	const modelInfo = models.find((m) => m.id === model);
	return (
		modelInfo !== undefined &&
		modelInfo.providers.every((p) =>
			nativeOutputOptionProviders.has(p.providerId),
		)
	);
}

// Meta's Images API (Muse Image 2) takes `output_format` as a request field
// and has no compression control. Muse Image 1 runs on the Responses API,
// where neither is a field.
function isMetaImagesApiMapping(mapping: ProviderModelMapping): boolean {
	return (
		mapping.providerId === "meta" &&
		mapping.imageGenerations === true &&
		mapping.supportsResponsesApi !== true
	);
}

function activeMappings(model: string): ProviderModelMapping[] {
	const { providerId, modelId } = parseImageModelRef(model);
	const now = new Date();
	return providerMappings(modelId).filter(
		(p) =>
			(!providerId || p.providerId === providerId) &&
			(!p.deactivatedAt || p.deactivatedAt > now),
	);
}

// Whether every active mapping the request can route to handles the output
// encoding (format and compression) outside the prompt. Such a model would
// otherwise read the hint as part of the image description.
function routesOnlyToOutputEncodingFields(model: string): boolean {
	if (routesOnlyToNativeOutputOptionProviders(model)) {
		return true;
	}
	const mappings = activeMappings(model);
	return (
		mappings.length > 0 &&
		mappings.every(
			(p) =>
				nativeOutputOptionProviders.has(p.providerId) ||
				isMetaImagesApiMapping(p),
		)
	);
}

// Mappings that declare `maxImagesPerRequest` are sent `n` as a field. A prompt
// that also asks for `n` variations makes each image a collage of them.
function countGoesInPrompt(model: string): boolean {
	const mappings = activeMappings(model);
	return (
		mappings.length === 0 ||
		mappings.some((p) => p.maxImagesPerRequest === undefined)
	);
}

function buildEditPrompt(
	request: ImageEditsRequest,
	nativeOutputOptions: boolean,
	outputEncodingFields: boolean,
	countInPrompt: boolean,
): string {
	let prompt = `Edit the provided image(s) based on the following description: ${request.prompt}`;

	if (!nativeOutputOptions && request.background === "transparent") {
		prompt += "\n\nBackground: transparent.";
	} else if (!nativeOutputOptions && request.background === "opaque") {
		prompt += "\n\nBackground: opaque.";
	}

	if (request.input_fidelity === "high") {
		prompt += "\n\nFidelity: preserve details from the source image(s).";
	}

	if (request.quality === "high") {
		prompt += "\n\nQuality: high quality, detailed.";
	} else if (request.quality === "low") {
		prompt += "\n\nQuality: prioritize speed over detail.";
	}

	if (!outputEncodingFields && request.output_format) {
		prompt += `\n\nOutput format: ${request.output_format}.`;
	}

	if (!outputEncodingFields && request.output_compression !== undefined) {
		prompt += `\n\nOutput compression: ${request.output_compression}.`;
	}

	if (countInPrompt && request.n && request.n > 1) {
		prompt += `\n\nGenerate ${request.n} different variations of this edit.`;
	}

	return prompt;
}

/**
 * Parse a multipart/form-data request into the internal ImageEditsRequest format.
 */
async function parseMultipartEditsRequest(
	c: Context,
): Promise<ImageEditsRequest> {
	const body = await c.req.parseBody({ all: true });

	const prompt = body["prompt"];
	const promptValue = Array.isArray(prompt) ? prompt[0] : prompt;
	if (!promptValue || typeof promptValue !== "string") {
		throw new HTTPException(400, {
			message: "prompt is required",
		});
	}

	// Support "image", "image[]" (ChatWise sends this), and "file" field names
	const imageField = body["image"] ?? body["image[]"] ?? body["file"];
	const imageFile = Array.isArray(imageField) ? imageField[0] : imageField;
	if (!imageFile || !(imageFile instanceof File)) {
		throw new HTTPException(400, {
			message: "image file is required for multipart/form-data requests",
		});
	}

	const images: Array<{ image_url: string }> = [];
	images.push({ image_url: await fileToDataUri(imageFile) });

	const maskField = body["mask"];
	const maskFile = Array.isArray(maskField) ? maskField[0] : maskField;
	if (maskFile instanceof File) {
		images.push({ image_url: await fileToDataUri(maskFile) });
	}

	const rawRequest: Record<string, unknown> = {
		images,
		prompt: promptValue,
	};

	const modelField = body["model"];
	const modelValue = Array.isArray(modelField) ? modelField[0] : modelField;
	if (typeof modelValue === "string" && modelValue) {
		rawRequest.model = modelValue;
	}
	const nField = body["n"];
	const nValue = Array.isArray(nField) ? nField[0] : nField;
	if (typeof nValue === "string" && nValue) {
		const n = parseInt(nValue, 10);
		if (!isNaN(n)) {
			rawRequest.n = n;
		}
	}
	for (const name of [
		"size",
		"quality",
		"moderation",
		"complexity",
		"background",
		"output_format",
	]) {
		const field = body[name];
		const value = Array.isArray(field) ? field[0] : field;
		if (typeof value === "string" && value) {
			rawRequest[name] = value;
		}
	}
	const compressionField = body["output_compression"];
	const compressionValue = Array.isArray(compressionField)
		? compressionField[0]
		: compressionField;
	if (typeof compressionValue === "string" && compressionValue) {
		rawRequest.output_compression = Number(compressionValue);
	}

	for (const name of ["frame_count", "frame_duration_ms"]) {
		const field = body[name];
		const value = Array.isArray(field) ? field[0] : field;
		if (typeof value === "string" && value) {
			rawRequest[name] = Number(value);
		}
	}
	const svgModel = body["svg[model]"];
	const svgEffort = body["svg[reasoning][effort]"];
	if (svgModel !== undefined || svgEffort !== undefined) {
		rawRequest.svg = {
			model: Array.isArray(svgModel) ? svgModel[0] : svgModel,
			...(svgEffort !== undefined && {
				reasoning: {
					effort: Array.isArray(svgEffort) ? svgEffort[0] : svgEffort,
				},
			}),
		};
	}
	for (const [name, value] of Object.entries(
		formSafetyIdentifierFields(body),
	)) {
		if (typeof value === "string") {
			rawRequest[name] = value;
		}
	}
	const markupField = body["markup"];
	const markupFile = Array.isArray(markupField) ? markupField[0] : markupField;
	if (markupFile !== undefined) {
		if (!(markupFile instanceof File) || maskFile instanceof File) {
			throw new HTTPException(400, {
				message: "markup must be a PNG file and cannot be combined with mask.",
			});
		}
		rawRequest.markup = { image_url: await fileToDataUri(markupFile) };
	}
	const validationResult = imageEditsRequestSchema.safeParse(rawRequest);
	if (!validationResult.success) {
		throw new HTTPException(400, {
			message: `Invalid request parameters: ${validationResult.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join(", ")}`,
		});
	}

	return validationResult.data;
}

/**
 * Shared processing logic for image edits (used by both JSON and multipart handlers).
 */
async function processImageEdit(
	c: Context,
	getLogContext: () => Promise<ImageClientErrorLogContext | null>,
	request: ImageEditsRequest,
	startedAt = Date.now(),
) {
	const logRequest: ImageClientErrorLogRequest = {
		endpoint: "images.edits",
		model: request.model,
		prompt: request.prompt,
		n: request.n,
		size: request.size,
		quality: request.quality,
		aspect_ratio: request.aspect_ratio,
		moderation: request.moderation,
	};

	const caller = await assertCallerMayEdit(c);
	await assertNotDevPlan(getLogContext);

	// Validate the model before fetching any source images so a request that is
	// guaranteed to be rejected (dynamic route, custom provider, text model)
	// does not trigger outbound image fetches first.
	const model = resolveImageRequestModel(request.model);

	assertImageModel(model);
	defaultOutputFormat(request, model);
	const svgOutputError = getSvgOutputError(request, model);
	if (svgOutputError) {
		await logImageClientError(
			c,
			getLogContext,
			logRequest,
			400,
			svgOutputError,
			startedAt,
		);
		throw new HTTPException(400, { message: svgOutputError });
	}
	const constraintError = getImageConstraintError(model, {
		size: request.size === "auto" ? undefined : request.size,
		aspectRatio: request.aspect_ratio,
		quality: normalizeQuality(request.quality),
		n: request.n ?? 1,
		inputImageCount: request.images.length,
	});
	if (constraintError) {
		await logImageClientError(
			c,
			getLogContext,
			logRequest,
			400,
			constraintError,
			startedAt,
		);
		throw new HTTPException(400, { message: constraintError });
	}
	if (request.markup && !routesOnlyToNativeOutputOptionProviders(model)) {
		throw new HTTPException(400, {
			message: "markup requires an OpenAI or Azure image model.",
		});
	}
	await assertEditCanBePaid(c, model, caller);

	const { imageResults, imageCount } = await (async () => {
		try {
			const imageUrls: string[] = [];
			for (const [index, image] of request.images.entries()) {
				if (
					!isSupportedInputImageUrl(image.image_url) &&
					!hasOtherUrlScheme(image.image_url)
				) {
					throw new HTTPException(400, {
						message: `images[${index}].image_url must be an https URL or a base64 data URL`,
					});
				}
				imageUrls.push(image.image_url);
			}

			const isProd = process.env.NODE_ENV === "production";
			const imageResults = await Promise.all(
				imageUrls.map(async (url, index) => {
					try {
						if (hasOtherUrlScheme(url)) {
							assertSafeUserUrl(url);
						}
						return await processImageUrl(url, isProd);
					} catch (error) {
						logRefusedUrl(error);
						const errorMessage =
							error instanceof Error
								? error.message
								: "Failed to process image input";
						throw new HTTPException(400, {
							message: `images[${index}].image_url is invalid: ${errorMessage}`,
						});
					}
				}),
			);
			return { imageResults, imageCount: imageUrls.length };
		} catch (error) {
			if (
				error instanceof HTTPException &&
				error.status >= 400 &&
				error.status < 500
			) {
				await logImageClientError(
					c,
					getLogContext,
					logRequest,
					error.status,
					error.message,
					startedAt,
				);
			}
			throw error;
		}
	})();

	const contentParts: Array<Record<string, unknown>> = [];

	for (const img of imageResults) {
		contentParts.push({
			type: "image_url",
			image_url: {
				url: `data:${img.mimeType};base64,${img.data}`,
			},
		});
	}

	const chatPrompt = buildEditPrompt(
		request,
		routesOnlyToNativeOutputOptionProviders(model),
		routesOnlyToOutputEncodingFields(model),
		countGoesInPrompt(model),
	);
	contentParts.push({
		type: "text",
		text: chatPrompt,
	});

	const requestedSize = request.size === "auto" ? undefined : request.size;
	const aspectRatio =
		request.aspect_ratio ??
		(requestedSize ? sizeToAspectRatio(requestedSize) : undefined);

	const chatRequest: Record<string, unknown> = {
		model,
		messages: [
			{
				role: "user",
				content: contentParts,
			},
		],
		stream: false,
		// Logged by the chat handler; never forwarded upstream.
		...getClientSafetyIdentifierParams(request),
	};

	if (request.service_tier) {
		chatRequest.service_tier = request.service_tier;
	}

	const normalizedEditQuality = normalizeQuality(request.quality);

	if (
		aspectRatio ||
		requestedSize ||
		(request.n !== undefined && request.n > 1) ||
		request.output_format ||
		request.output_compression !== undefined ||
		request.background ||
		normalizedEditQuality ||
		request.moderation ||
		request.complexity ||
		request.markup ||
		request.svg
	) {
		chatRequest.image_config = {
			...(aspectRatio && { aspect_ratio: aspectRatio }),
			...(requestedSize && { image_size: requestedSize }),
			...(normalizedEditQuality && { image_quality: normalizedEditQuality }),
			...(request.moderation && { moderation: request.moderation }),
			...(request.complexity && { complexity: request.complexity }),
			...(request.frame_count !== undefined && {
				frame_count: request.frame_count,
			}),
			...(request.frame_duration_ms !== undefined && {
				frame_duration_ms: request.frame_duration_ms,
			}),
			...(request.markup && { markup: request.markup }),
			...(request.background && { background: request.background }),
			...(request.n !== undefined && { n: request.n }),
			...(request.output_format && { output_format: request.output_format }),
			...(request.svg && { svg: request.svg }),
			...(request.output_compression !== undefined && {
				output_compression: request.output_compression,
			}),
		};
	}

	logger.debug("Images Edit API - forwarding to chat completions", {
		model,
		imageCount,
		n: request.n,
		size: request.size,
		aspectRatio: request.aspect_ratio,
		quality: request.quality,
		outputFormat: request.output_format,
	});

	const retainPayloadLogs =
		(await getLogContext())?.retentionLevel === "retain";
	const chatResponse = await forwardToChatCompletions(
		c,
		chatRequest,
		request.n ?? 1,
		retainPayloadLogs,
	);

	const imageObjects = svgDocumentsFirst(
		await extractImagesFromChatResponse(
			chatResponse,
			request.prompt,
			model,
			retainPayloadLogs,
		),
		request.output_format,
	);

	const truncatedImages = imageObjects.slice(0, request.n ?? 1);
	const usage = buildImagesUsage(chatResponse);
	const imagesResponse: z.infer<typeof imageEditsResponseSchema> = {
		created: Math.floor(Date.now() / 1000),
		data: truncatedImages,
		...(usage && { usage }),
	};

	if (nativeOutputOptionProviders.has(chatResponse.metadata?.used_provider)) {
		if (request.background && request.background !== "auto") {
			imagesResponse.background = request.background;
		}
		if (request.output_format) {
			imagesResponse.output_format = request.output_format;
		}
	} else if (request.output_format) {
		const deliveredFormat = deliveredImageFormat(truncatedImages);
		if (
			deliveredFormat &&
			(deliveredFormat !== "svg" || request.output_format === "svg")
		) {
			imagesResponse.output_format = deliveredFormat;
		}
	}
	if (request.quality && request.quality !== "auto") {
		imagesResponse.quality = request.quality;
	}
	if (requestedSize) {
		imagesResponse.size = requestedSize;
	}

	logger.debug("Images Edit API - returning response", {
		imageCount: truncatedImages.length,
		model,
	});

	return c.json(imagesResponse, 200);
}

// Multipart/form-data handler for OpenAI-compatible clients (must be before openapi route)
images.post("/edits", async (c, next) => {
	const startedAt = Date.now();
	const contentType = c.req.header("Content-Type") ?? "";
	if (!contentType.includes("multipart/form-data")) {
		return await next();
	}

	const getLogContext = createImageClientErrorLogContextResolver(c);
	let request: ImageEditsRequest;
	try {
		request = await parseMultipartEditsRequest(c);
	} catch (error) {
		if (error instanceof HTTPException && error.status >= 400) {
			await logImageClientError(
				c,
				getLogContext,
				{ endpoint: "images.edits" },
				error.status,
				error.message,
				startedAt,
			);
		}
		throw error;
	}

	return await processImageEdit(c, getLogContext, request, startedAt);
});

images.openapi(edits, async (c): Promise<any> => {
	const startedAt = Date.now();
	const getLogContext = createImageClientErrorLogContextResolver(c);
	let rawBody: unknown;
	try {
		rawBody = await c.req.json();
	} catch {
		await logImageClientError(
			c,
			getLogContext,
			{ endpoint: "images.edits" },
			400,
			"Invalid JSON in request body",
			startedAt,
		);
		throw new HTTPException(400, {
			message: "Invalid JSON in request body",
		});
	}

	const validationResult = imageEditsRequestSchema.safeParse(rawBody);
	if (!validationResult.success) {
		const message = `Invalid request parameters: ${validationResult.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join(", ")}`;
		await logImageClientError(
			c,
			getLogContext,
			buildImageClientErrorLogRequest("images.edits", rawBody),
			400,
			message,
			startedAt,
		);
		throw new HTTPException(400, {
			message,
		});
	}

	return await processImageEdit(
		c,
		getLogContext,
		validationResult.data,
		startedAt,
	);
});
