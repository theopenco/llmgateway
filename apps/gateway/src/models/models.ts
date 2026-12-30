import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { airsideListingToModelDefinition } from "@/chat/tools/resolve-airside-model.js";
import { listAirsidePairs } from "@/lib/cached-queries.js";
import {
	rateLimitHeaders,
	standardErrorResponses,
} from "@/lib/error-schemas.js";
import {
	filterEuResidentCandidates,
	isEuGatewayMode,
	isEuResidentCandidate,
} from "@/lib/eu-mode.js";
import {
	filterAccessibleModels,
	getModelsAccess,
} from "@/models/model-access.js";

import { DbCircuitOpenError } from "@llmgateway/cache";
import { getEffectiveProviders, loadDiscountResolver } from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";
import {
	expandProviderRegions,
	getModelLevelLimits,
	getProviderDefinition,
	getVirtualAliasName,
	models as modelsList,
	providers,
	supportsWebSearch,
	webSearchListPrice,
	type PeakPricing,
	type PricingTier,
	type ProviderModelMapping,
	type ModelDefinition,
	getInferenceLocation,
	INFERENCE_LOCATIONS,
} from "@llmgateway/models";

import type { ServerTypes } from "@/vars.js";
import type { RouteConfig } from "@hono/zod-openapi";

const inferenceLocationSchema = z.enum(INFERENCE_LOCATIONS).openapi({
	description:
		"Where the deployment runs inference. `global` means no geographic guarantee.",
});

export const modelsApi = new OpenAPIHono<ServerTypes>();

const tokenRatesSchema = z.object({
	prompt: z.string(),
	completion: z.string(),
	input_cache_read: z.string().optional(),
});

const pricingTierSchema = z.object({
	name: z.string(),
	up_to_tokens: z.number().nullable().openapi({
		description:
			"Largest prompt size, in tokens, billed at this tier's rates. null for the open-ended top tier.",
	}),
	prompt: z.string(),
	completion: z.string(),
	input_cache_read: z.string().optional(),
	input_cache_read_explicit: z.string().optional(),
	input_cache_write: z.string().optional(),
	input_cache_write_1h: z.string().optional(),
	peak: z
		.object({ peak: tokenRatesSchema, off_peak: tokenRatesSchema })
		.optional()
		.openapi({
			description:
				"Peak and off-peak rates for this tier, on the schedule in the enclosing `peak` object.",
		}),
});

const peakPricingSchema = z.object({
	peak: tokenRatesSchema,
	off_peak: tokenRatesSchema,
	hours_utc: z.array(z.tuple([z.number(), z.number()])).openapi({
		description:
			"Peak hours as half-open [start, end) UTC hour ranges; every other hour is off-peak.",
	}),
	off_peak_days_utc: z.array(z.number()).optional().openapi({
		description: "UTC weekdays billed off-peak all day (Sunday = 0).",
	}),
});

const pricingSchema = z.object({
	prompt: z.string(),
	completion: z.string(),
	image: z.string().optional(),
	image_output: z.string().optional(),
	image_input_cache_read: z.string().optional(),
	image_input_tokens_by_resolution: z.record(z.string(), z.number()).optional(),
	image_output_tokens_by_resolution: z
		.record(z.string(), z.number())
		.optional()
		.openapi({
			description:
				"Output tokens billed per generated image by resolution; multiply by `image_output` for the per-image price.",
		}),
	input_audio: z.string().optional(),
	input_audio_cache_read: z.string().optional(),
	output_audio: z.string().optional(),
	input_character: z.string().optional(),
	input_text_item: z.string().optional(),
	video_output: z.string().optional(),
	per_second: z.record(z.string(), z.string()).optional(),
	per_image: z.record(z.string(), z.string()).optional(),
	per_input_image: z.string().optional(),
	free_input_images: z.number().int().optional().openapi({
		description:
			"Input images per request billed at $0 before per_input_image applies.",
	}),
	request: z.string().optional(),
	request_unit: z.enum(["request", "search_unit"]).optional().openapi({
		description:
			"What `request` is charged per when not per request. `search_unit`: one rerank query against up to 100 document chunks of 512 tokens.",
	}),
	input_cache_read: z.string().optional(),
	input_cache_read_explicit: z.string().optional().openapi({
		description:
			"Cache read rate when the request marked content with `cache_control`; otherwise `input_cache_read` applies.",
	}),
	input_cache_write: z.string().optional(),
	input_cache_write_1h: z.string().optional(),
	web_search: z.string().optional(),
	content_filter: z.string().optional(),
	ocr_page: z.string().optional(),
	input_audio_hour: z.string().optional(),
	tiers: z.array(pricingTierSchema).optional().openapi({
		description:
			"Context-length pricing tiers in ascending order. The request's prompt size selects the tier, whose rates replace the base rates.",
	}),
	peak: peakPricingSchema.optional().openapi({
		description: "Time-of-day rates that replace the base token rates.",
	}),
	discount: z.string().optional().openapi({
		description:
			"Active discount as a fraction of the listed prices (0.3 = 30% off). The listed prices are before discount. With an API key, includes the organization's own discounts.",
	}),
});

const regionSchema = z.object({
	id: z.string(),
	pricing: pricingSchema.optional(),
	context_length: z.number().optional(),
	max_output: z.number().optional(),
	streaming: z.union([z.boolean(), z.literal("only")]),
	inference_location: inferenceLocationSchema,
});

const serviceTierSchema = z.object({
	id: z.string().openapi({ description: "Value to pass as `service_tier`." }),
	name: z.string(),
	multiplier: z.number().openapi({
		description: "Multiplier applied to the standard token prices.",
	}),
	description: z.string().optional(),
});

const reasoningEffortSchema = z.enum([
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);

const stabilitySchema = z.enum(["stable", "beta", "unstable", "experimental"]);

const modelSchema = z.object({
	id: z.string(),
	name: z.string(),
	display_name: z.string().openapi({
		description:
			"Human-readable model label, mirroring `name`. Anthropic-format clients such as Claude Code read this field when populating their model picker from gateway model discovery.",
	}),
	aliases: z.array(z.string()).optional(),
	virtual_model_target: z.string().optional().openapi({
		description:
			"Set on virtual alias entries (e.g. `…-latest`): the model id this alias currently serves. The entry mirrors that model, and requests naming the alias route and bill against it.",
	}),
	created: z.number().optional(),
	description: z.string().optional(),
	family: z.string(),
	architecture: z.object({
		input_modalities: z.array(
			z.enum(["text", "image", "video", "embedding", "audio"]),
		),
		output_modalities: z.array(
			z.enum([
				"text",
				"image",
				"video",
				"embedding",
				"audio",
				"ocr",
				"transcription",
				"rerank",
				"decision",
				"search",
			]),
		),
		tokenizer: z.string().optional(),
	}),
	top_provider: z.object({
		is_moderated: z.boolean(),
	}),
	providers: z.array(
		z.object({
			providerId: z.string(),
			externalId: z.string(),
			supportedVideoSizes: z.array(z.string()).optional(),
			supportsVideoAudio: z.boolean().optional(),
			supportsVideoWithoutAudio: z.boolean().optional(),
			supported_video_durations_seconds: z.array(z.number()).optional(),
			supported_video_durations_seconds_image_to_video: z
				.array(z.number())
				.optional(),
			supports_video_start_frame: z.boolean().optional().openapi({
				description:
					"Whether `image` (a starting frame) is accepted for image-to-video generation.",
			}),
			supports_video_end_frame: z.boolean().optional().openapi({
				description:
					"Whether `last_frame` is accepted. Kling 4.5 Preview also accepts it without `image`.",
			}),
			supports_video_draft: z.boolean().optional().openapi({
				description:
					"Whether `draft: true` renders a 480p draft for later completion with `draft_id`. Final resolutions depend on the model.",
			}),
			supported_image_sizes: z.array(z.string()).optional().openapi({
				description:
					"`WIDTHxHEIGHT` values accepted as image `size`. Exhaustive unless `supports_custom_image_size` is true, in which case these are presets covering common aspect ratios.",
			}),
			supports_custom_image_size: z.boolean().optional().openapi({
				description:
					"Whether other `WIDTHxHEIGHT` sizes are accepted, within limits the provider enforces.",
			}),
			supported_aspect_ratios: z.array(z.string()).optional().openapi({
				description:
					"Values honoured as `aspect_ratio`. Omitted when the mapping ignores `aspect_ratio` and is shaped by `size`.",
			}),
			supported_image_resolutions: z.array(z.string()).optional().openapi({
				description:
					"Resolution tiers accepted as image `size`, such as `1K`, `2K` or `4K`.",
			}),
			supported_image_qualities: z.array(z.string()).optional().openapi({
				description:
					"Values accepted as image `quality`. Omitted when the model has no quality control.",
			}),
			max_input_images: z.number().optional().openapi({
				description:
					"Maximum input images per request: reference or source images for image models, `reference_images` for video models. 0 when none are accepted.",
			}),
			max_images_per_request: z.number().optional().openapi({
				description:
					"Maximum `n` for image generation. Omitted when the provider has no fixed limit.",
			}),
			supports_transparent_background: z.boolean().optional().openapi({
				description:
					'Whether `background: "transparent"` returns an image with transparency.',
			}),
			supports_image_edit: z.boolean().optional().openapi({
				description:
					"Whether input images are accepted, on `/v1/images/edits` or as image parts in chat.",
			}),
			pricing: pricingSchema.optional(),
			regions: z.array(regionSchema).optional().openapi({
				description:
					"Regional deployments with their effective pricing and limits, which replace the base values on this entry when that region serves the request.",
			}),
			inference_locations: z.array(inferenceLocationSchema).openapi({
				description:
					"Distinct inference locations of this entry and its `regions`. A request without a region suffix counts as `global`.",
			}),
			service_tiers: z.array(serviceTierSchema).optional(),
			service_tier_regions: z.array(z.string()).optional().openapi({
				description:
					"Regions where `service_tiers` apply. Omitted when they apply in every region.",
			}),
			context_length: z.number().optional(),
			streaming: z.union([z.boolean(), z.literal("only")]),
			vision: z.boolean(),
			audio: z.boolean().optional(),
			document: z.boolean().optional(),
			realtime: z.boolean().optional().openapi({
				description:
					"Whether this mapping is served via a realtime WebSocket endpoint instead of /v1/chat/completions.",
			}),
			realtime_protocol: z.literal("live").optional().openapi({
				description:
					'Realtime wire protocol. "live" mappings are served via the /v1/live/sessions WebSocket (OpenAI Live API); otherwise /v1/realtime.',
			}),
			cancellation: z.boolean(),
			tools: z.boolean(),
			parallelToolCalls: z.boolean(),
			supported_tool_choices: z
				.array(z.enum(["auto", "none", "required", "function"]))
				.optional(),
			json_output: z.boolean().optional(),
			structured_outputs: z.boolean().optional(),
			web_search: z.boolean().optional().openapi({
				description:
					"Whether a web_search tool works on this mapping, through the provider's native search or a gateway-run search.",
			}),
			web_search_native: z.boolean().optional().openapi({
				description:
					"Whether the provider runs the search itself (native web search). When false and web_search is true, LLM Gateway runs the search with your organization's search engine.",
			}),
			web_search_forced_only: z.boolean().optional().openapi({
				description:
					'Whether native search on this mapping only runs when the request requires it with tool_choice: {"type": "web_search"}. A merely offered web_search tool is routed to another mapping.',
			}),
			verbosity: z.boolean().optional(),
			reasoning: z.boolean(),
			reasoning_efforts: z.array(reasoningEffortSchema).optional().openapi({
				description:
					"Exact reasoning_effort values this provider mapping accepts, in ascending order of effort. Omitted when the supported values are not declared for the mapping.",
			}),
			reasoning_modes: z
				.array(z.enum(["standard", "pro"]))
				.optional()
				.openapi({
					description:
						"Exact reasoning.mode values this provider mapping accepts. Omitted when the mapping accepts no explicit mode.",
				}),
			reasoning_max_tokens: z.boolean().optional().openapi({
				description: "Whether reasoning.max_tokens sets an explicit budget.",
			}),
			min_cacheable_tokens: z.number().optional().openapi({
				description:
					"Minimum prompt length (in tokens) the provider requires before a prompt-cache write can occur. cache_control markers on shorter prompts are accepted but silently not cached by the provider.",
			}),
			max_output: z.number().optional().openapi({
				description:
					"Maximum output tokens this provider mapping accepts as max_tokens; larger requests are rejected with HTTP 400. Omitted when the mapping declares no limit (any max_tokens is accepted).",
			}),
			max_temperature: z.number().optional(),
			supports_n: z.boolean().optional(),
			max_n: z.number().optional(),
			quantization: z
				.enum(["int4", "int8", "fp4", "fp6", "fp8", "fp16", "bf16", "fp32"])
				.optional(),
			supported_voices: z.array(z.string()).optional(),
			supported_parameters: z.array(z.string()).optional(),
			stability: stabilitySchema.optional(),
			deprecated_at: z.string().optional(),
			deactivated_at: z.string().optional(),
		}),
	),
	pricing: pricingSchema.extend({
		internal_reasoning: z.string(),
	}),
	context_length: z.number().optional(),
	max_output: z.number().optional().openapi({
		description:
			"Largest max_tokens value guaranteed to be accepted regardless of which provider mapping serves the request (the minimum across still-servable mappings that declare a limit; deactivated mappings are excluded). Omitted when no such mapping declares one.",
	}),
	per_request_limits: z.record(z.string(), z.string()).optional(),
	supported_parameters: z.array(z.string()).optional(),
	json_output: z.boolean(),
	structured_outputs: z.boolean(),
	free: z.boolean().optional(),
	image_input_required: z.boolean().optional(),
	deprecated_at: z.string().optional(),
	deactivated_at: z.string().optional(),
	stability: stabilitySchema.optional(),
});

const listModelsResponseSchema = z.object({
	data: z.array(modelSchema),
});

export type ListModelsResponse = z.infer<typeof listModelsResponseSchema>;

function inputModalitiesFor(providers: readonly ProviderModelMapping[]) {
	const modalities: ("text" | "image" | "audio" | "video")[] = ["text"];
	if (providers.some((p) => p.vision)) {
		modalities.push("image");
	}
	if (providers.some((p) => p.audio)) {
		modalities.push("audio");
	}
	if (providers.some((p) => p.videoInput)) {
		modalities.push("video");
	}
	return modalities;
}

const modelsSecurity: RouteConfig["security"] = [{}, { bearerAuth: [] }];

const listModels = createRoute({
	operationId: "v1_models",
	summary: "Models",
	description:
		"List the public model catalogue without authentication. With an API key, return only models and provider mappings allowed by its organization compliance policy, IAM rules, and project access, including accessible custom models. Set include_restricted=true to return the public catalogue regardless of these restrictions.",
	security: modelsSecurity,
	method: "get",
	path: "/",
	request: {
		query: z.object({
			include_restricted: z
				.string()
				.optional()
				.transform((val) => val === "true")
				.describe(
					"Return the public catalogue instead of the authenticated caller's accessible models. Other query filters still apply. Does not grant permission to call restricted models or include private custom models.",
				)
				.openapi({ example: "false" }),
			include_deactivated: z
				.string()
				.optional()
				.transform((val) => val === "true")
				.describe("Include deactivated models in the response")
				.openapi({ example: "false" }),
			exclude_deprecated: z
				.string()
				.optional()
				.transform((val) => val === "true")
				.describe("Exclude deprecated models from the response")
				.openapi({ example: "false" }),
			no_training: z
				.string()
				.optional()
				.transform((val) => val === "true")
				.describe(
					"Only return models and provider mappings whose provider does not train on API data. Without an API key this describes LLM Gateway's own provider keys; with one, a provider that would run on your own key is left out when your account there decides about training.",
				)
				.openapi({ example: "false" }),
			mapped: z
				.string()
				.optional()
				.transform((val) => val === "true")
				.describe(
					"Return one entry per provider mapping with `provider/model-id` ids (the gateway's provider-pinned request format) instead of one aggregated entry per model. Each entry carries that specific mapping's pricing, context length, and capabilities.",
				)
				.openapi({ example: "false" }),
		}),
	},
	responses: {
		200: {
			headers: rateLimitHeaders,
			content: {
				"application/json": {
					schema: listModelsResponseSchema,
				},
			},
			description: "List of available models",
		},
		...standardErrorResponses(),
	},
});

modelsApi.openapi(listModels, async (c): Promise<any> => {
	try {
		c.header("Vary", "Authorization, x-api-key", { append: true });
		const access = await getModelsAccess(c);
		const query = c.req.valid("query");
		const includeDeactivated = query.include_deactivated || false;
		const excludeDeprecated = query.exclude_deprecated || false;
		const noTraining = query.no_training || false;
		const mapped = query.mapped || false;
		const currentDate = new Date();
		const discountResolverPromise = loadDiscountResolver(
			access?.organization.id ?? null,
		);

		// Set of provider ids that do not train on API data
		const noTrainingProviderIds = new Set(
			(await getEffectiveProviders())
				.filter((p) => p.dataPolicy?.apiTraining === false)
				.map((p) => p.id),
		);

		// Airside-owned canonical mappings join the static model metadata. The
		// materialized row is authoritative for its provider/model pair, so a
		// pair taken out of service drops its static mapping too.
		const airsidePairs = await listAirsidePairs();
		const airsideDefinitions = airsidePairs.listings.map(
			(listed) => airsideListingToModelDefinition(listed).modelInfo,
		);
		const allCatalogueModels: ModelDefinition[] = modelsList.map((model) => {
			const unlistedProviderIds = airsidePairs.unlisted
				.filter((pair) => pair.modelId === model.id)
				.map((pair) => pair.providerId);
			return unlistedProviderIds.length > 0
				? ({
						...model,
						providers: model.providers.filter(
							(provider) => !unlistedProviderIds.includes(provider.providerId),
						),
					} as ModelDefinition)
				: model;
		});
		const modelIndexById = new Map<string, number>();
		allCatalogueModels.forEach((model, index) => {
			modelIndexById.set(model.id, index);
			if ("aliases" in model) {
				for (const alias of (model.aliases as readonly string[] | undefined) ??
					[]) {
					modelIndexById.set(alias, index);
				}
			}
		});
		for (const airsideModel of airsideDefinitions) {
			const existingIndex = modelIndexById.get(airsideModel.id);
			if (existingIndex === undefined) {
				modelIndexById.set(airsideModel.id, allCatalogueModels.length);
				allCatalogueModels.push(airsideModel);
				continue;
			}
			const existing = allCatalogueModels[existingIndex];
			const airsideMapping = airsideModel.providers[0];
			allCatalogueModels[existingIndex] = {
				...existing,
				providers: [
					...existing.providers.filter(
						(provider) => provider.providerId !== airsideMapping.providerId,
					),
					airsideMapping,
				],
			} as ModelDefinition;
		}

		// When requested, keep only provider mappings whose provider does not
		// train on API data before judging deactivation and deprecation.
		const trainingFilteredModels = noTraining
			? allCatalogueModels.map((model: ModelDefinition) => ({
					...model,
					providers: model.providers.filter((provider) =>
						noTrainingProviderIds.has(provider.providerId),
					),
				}))
			: allCatalogueModels;

		// EU mode lists only mappings with an EU-resident deployment (their
		// non-EU regions are dropped in serializeProviderMapping).
		const regionFilteredModels = isEuGatewayMode()
			? trainingFilteredModels.map((model: ModelDefinition) => ({
					...model,
					providers: model.providers.filter((provider) =>
						expandProviderRegions(provider).some((mapping) =>
							isEuResidentCandidate(mapping),
						),
					),
				}))
			: trainingFilteredModels;

		// Filter models based on deactivation and deprecation status of their provider mappings
		let filteredModels = regionFilteredModels.filter(
			(model: ModelDefinition) => {
				// Every mapping belonged to a listing that is out of service.
				if (model.providers.length === 0) {
					return false;
				}

				// Check if all provider mappings are deactivated
				const allDeactivated = model.providers.every(
					(provider) =>
						(provider as ProviderModelMapping).deactivatedAt &&
						currentDate > (provider as ProviderModelMapping).deactivatedAt!,
				);

				// Filter out models where all providers are deactivated (unless explicitly included)
				if (!includeDeactivated && allDeactivated) {
					return false;
				}

				// Check if all provider mappings are deprecated
				const allDeprecated = model.providers.every(
					(provider) =>
						(provider as ProviderModelMapping).deprecatedAt &&
						currentDate > (provider as ProviderModelMapping).deprecatedAt!,
				);

				// Filter out models where all providers are deprecated if requested
				if (excludeDeprecated && allDeprecated) {
					return false;
				}

				return true;
			},
		);

		if (access && !query.include_restricted) {
			filteredModels = await filterAccessibleModels(filteredModels, access, {
				mapped,
				noTraining,
				includeDeactivated,
				excludeDeprecated,
				currentDate,
			});
		}

		// Deactivated mappings can no longer be billed, so they carry no discount.
		const discountResolver = await discountResolverPromise;
		const discountOf =
			(model: ModelDefinition) =>
			(provider: ProviderModelMapping): string | undefined => {
				if (provider.deactivatedAt && currentDate > provider.deactivatedAt) {
					return undefined;
				}
				const { discount } = discountResolver(provider.providerId, model.id);
				return Number(discount) > 0 ? discount : undefined;
			};

		// Mapped view: one entry per provider mapping, addressed the way the
		// gateway accepts provider-pinned requests (`provider/model-id`). The
		// deactivation/deprecation filters apply per mapping here — a mapping
		// drops out on its own rather than only once the whole model flips.
		if (mapped) {
			const mappedData = filteredModels.flatMap((model: ModelDefinition) =>
				model.providers
					.filter((provider) => {
						if (
							!includeDeactivated &&
							provider.deactivatedAt &&
							currentDate > provider.deactivatedAt
						) {
							return false;
						}
						if (
							excludeDeprecated &&
							provider.deprecatedAt &&
							currentDate > provider.deprecatedAt
						) {
							return false;
						}
						return true;
					})
					.flatMap((provider: ProviderModelMapping) => {
						const providerDef = providers.find(
							(p) => p.id === provider.providerId,
						);
						const discount = discountOf(model)(provider);
						// Same rule as the model-level view, so a pinned entry never
						// advertises a cap above its window or ignores its regions.
						const limits = getModelLevelLimits([provider], currentDate);
						const name = `${model.name ?? model.id} (${providerDef?.name ?? provider.providerId})`;

						const outputModalities: (
							| "text"
							| "image"
							| "video"
							| "embedding"
							| "audio"
							| "ocr"
							| "transcription"
							| "rerank"
							| "decision"
							| "search"
						)[] = model.output ?? ["text"];

						const entry = {
							id:
								provider.providerId === "custom"
									? model.id
									: `${provider.providerId}/${model.id}`,
							name,
							display_name: name,
							aliases: model.aliases?.map(
								(alias) => `${provider.providerId}/${alias}`,
							),
							created: model.releasedAt
								? Math.floor(model.releasedAt.getTime() / 1000)
								: undefined,
							description:
								model.description ??
								`${model.id} served by ${provider.providerId}`,
							family: model.family,
							architecture: {
								input_modalities: inputModalitiesFor([provider]),
								output_modalities: outputModalities,
								tokenizer: "GPT",
							},
							top_provider: {
								is_moderated: true,
							},
							providers: [serializeProviderMapping(provider, model, discount)],
							pricing: modelLevelPricing(
								hasPricing(provider) ? provider : undefined,
								discount,
							),
							context_length: limits.contextLength,
							max_output: limits.maxOutput,
							per_request_limits: getPerRequestLimits(model),
							supported_parameters: getSupportedParametersFromModel({
								...model,
								providers: [provider],
							}),
							json_output: provider.jsonOutput === true,
							structured_outputs: provider.jsonOutputSchema === true,
							free: model.free ?? false,
							image_input_required: model.imageInputRequired,
							deprecated_at: provider.deprecatedAt?.toISOString(),
							deactivated_at: provider.deactivatedAt?.toISOString(),
							stability: provider.stability ?? model.stability,
						};
						return withVirtualAliasEntries(entry, model.id, {
							idPrefix: `${provider.providerId}/`,
							nameSuffix: ` (${providerDef?.name ?? provider.providerId})`,
						});
					}),
			);

			return c.json({ data: mappedData });
		}

		const modelData = filteredModels.flatMap((model: ModelDefinition) => {
			// Determine output modalities from the model definition or default to
			// text only. These mirror the model catalog 1:1 (including "ocr") so
			// third-party clients can reference the same modality taxonomy.
			const outputModalities: (
				| "text"
				| "image"
				| "video"
				| "embedding"
				| "audio"
				| "ocr"
				| "transcription"
				| "rerank"
				| "decision"
				| "search"
			)[] = model.output ?? ["text"];

			// Source the model-level pricing from the cheapest provider mapping
			// that is actually serving the model (not deactivated/deprecated),
			// after discounts, so the root pricing reflects the best price a
			// caller can get.
			const modelDiscountOf = discountOf(model);
			const pricingProvider = pickPricingProvider(
				model.providers,
				currentDate,
				modelDiscountOf,
			);
			const modelLimits = getModelLevelLimits(model.providers, currentDate);

			const entry = {
				id: model.id,
				name: model.name ?? model.id,
				display_name: model.name ?? model.id,
				aliases: model.aliases,
				created: model.releasedAt
					? Math.floor(model.releasedAt.getTime() / 1000)
					: undefined,
				description:
					model.description ??
					`${model.id} provided by ${model.providers.map((p) => p.providerId).join(", ")}`,
				family: model.family,
				architecture: {
					input_modalities: inputModalitiesFor(model.providers),
					output_modalities: outputModalities,
					tokenizer: "GPT", // TODO: Should come from model definitions when available
				},
				top_provider: {
					is_moderated: true,
				},
				providers: model.providers.map((provider: ProviderModelMapping) =>
					serializeProviderMapping(provider, model, modelDiscountOf(provider)),
				),
				pricing: modelLevelPricing(
					pricingProvider,
					pricingProvider ? modelDiscountOf(pricingProvider) : undefined,
				),
				context_length: modelLimits.contextLength,
				max_output: modelLimits.maxOutput,
				per_request_limits: getPerRequestLimits(model),
				// Get supported parameters from model definitions with fallback to defaults
				supported_parameters: getSupportedParametersFromModel(model),
				// A deactivated mapping can no longer serve requests, so the
				// JSON capabilities advertised at the model level must come
				// from mappings that can actually be routed to — the same
				// deactivation filter used for pricing and max_output.
				// Deprecated mappings remain routable and keep contributing.
				json_output: (model.providers as ProviderModelMapping[])
					.filter((p) => !(p.deactivatedAt && currentDate > p.deactivatedAt))
					.some((p) => p.jsonOutput === true),
				structured_outputs: (model.providers as ProviderModelMapping[])
					.filter((p) => !(p.deactivatedAt && currentDate > p.deactivatedAt))
					.some((p) => p.jsonOutputSchema === true),
				free: model.free ?? false,
				image_input_required: model.imageInputRequired,
				// A model is only deprecated/deactivated once EVERY provider mapping
				// is — the same `.every()` semantics used for filtering above. Report
				// the date the model fully deprecates/deactivates (when its last
				// remaining mapping does), and only when every mapping carries a date;
				// if any mapping has none, the model never fully deprecates/deactivates.
				deprecated_at: getModelLevelDate(
					model.providers.map((p) => (p as ProviderModelMapping).deprecatedAt),
				),
				deactivated_at: getModelLevelDate(
					model.providers.map((p) => (p as ProviderModelMapping).deactivatedAt),
				),
				stability: model.stability,
			};
			return withVirtualAliasEntries(entry, model.id);
		});

		return c.json({ data: modelData });
	} catch (error) {
		if (error instanceof HTTPException || error instanceof DbCircuitOpenError) {
			throw error;
		}
		logger.error("Error in models endpoint", toError(error));
		throw new HTTPException(500, { message: "Internal server error" });
	}
});

// Virtual aliases (`aliasesAreVirtual`, e.g. "…-latest") per catalogue model.
// Routing accepts them like model ids, resolving each to the first model that
// lists it unless it is itself a model id (`getVirtualModelTarget`).
const virtualAliasesByModelId = (() => {
	const modelIds = new Set<string>(modelsList.map((model) => model.id));
	const claimed = new Set<string>();
	const owned = new Map<string, string[]>();
	for (const model of modelsList as readonly ModelDefinition[]) {
		if (!model.aliasesAreVirtual) {
			continue;
		}
		for (const alias of model.aliases ?? []) {
			if (modelIds.has(alias) || claimed.has(alias)) {
				continue;
			}
			claimed.add(alias);
			owned.set(model.id, [...(owned.get(model.id) ?? []), alias]);
		}
	}
	return owned;
})();

// The entry followed by a copy per virtual alias of its model, so clients can
// discover and select the alias like any other model. Mirrors the models
// directory (`expandVirtualModels`), but named after the alias
// (`getVirtualAliasName`) so name-based UIs can tell it from its target.
function withVirtualAliasEntries<T extends { id: string; name: string }>(
	entry: T,
	modelId: string,
	{ idPrefix = "", nameSuffix = "" } = {},
): (T & { virtual_model_target?: string })[] {
	const aliases = virtualAliasesByModelId.get(modelId) ?? [];
	return [
		entry,
		...aliases.map((alias) => {
			const name = `${getVirtualAliasName(alias)}${nameSuffix}`;
			return {
				...entry,
				id: `${idPrefix}${alias}`,
				name,
				display_name: name,
				aliases: undefined,
				virtual_model_target: entry.id,
			};
		}),
	];
}

// Serialize a provider mapping into the public `providers` entry shape shared
// by the aggregated and mapped views.
function serializeProviderMapping(
	provider: ProviderModelMapping,
	model: ModelDefinition,
	discount: string | undefined,
) {
	const providerDef = getProviderDefinition(provider.providerId);
	const supportedTierIds = new Set(provider.serviceTiers ?? []);
	const serviceTiers = (providerDef?.serviceTiers ?? [])
		.filter((tier) => supportedTierIds.has(tier.id))
		.map((tier) => ({
			id: tier.id,
			name: tier.name,
			multiplier: provider.serviceTierMultipliers?.[tier.id] ?? tier.multiplier,
			description: tier.description,
		}));
	const allExpanded = expandProviderRegions(provider);
	const regions = filterEuResidentCandidates(allExpanded.slice(1));
	// EU mode: only EU-resident deployments (the region-less root never is).
	const expanded = filterEuResidentCandidates(allExpanded);

	return {
		providerId: provider.providerId,
		externalId: provider.externalId,
		supportedVideoSizes: provider.supportedVideoSizes,
		supportsVideoAudio: provider.supportsVideoAudio,
		supportsVideoWithoutAudio: provider.supportsVideoWithoutAudio,
		supported_video_durations_seconds: provider.supportedVideoDurationsSeconds,
		supported_video_durations_seconds_image_to_video:
			provider.supportedVideoDurationsSecondsImageToVideo,
		supports_video_start_frame: provider.supportsVideoStartFrame,
		supports_video_end_frame: provider.supportsVideoEndFrame,
		supports_video_draft: provider.supportsVideoDraft,
		supported_image_sizes: provider.supportedImageSizes,
		supports_custom_image_size: provider.supportsCustomImageSize,
		supported_aspect_ratios: provider.supportedAspectRatios,
		supported_image_resolutions: provider.supportedImageResolutions,
		supported_image_qualities: provider.supportedImageQualities,
		max_input_images: provider.maxInputImages,
		max_images_per_request: provider.maxImagesPerRequest,
		supports_transparent_background: provider.supportsTransparentBackground,
		supports_image_edit: provider.supportsImageEdit,
		pricing: hasPricing(provider)
			? buildPricingFields(provider, discount)
			: undefined,
		regions:
			regions.length > 0
				? regions.map((region) => ({
						id: region.region!,
						pricing: hasPricing(region)
							? buildPricingFields(region, discount)
							: undefined,
						context_length: region.contextSize,
						max_output: region.maxOutput,
						streaming: region.streaming,
						inference_location: getInferenceLocation(
							region.providerId,
							region.region,
						),
					}))
				: undefined,
		inference_locations: [
			...new Set(
				expanded.map((entry) =>
					getInferenceLocation(entry.providerId, entry.region),
				),
			),
		],
		service_tiers: serviceTiers.length > 0 ? serviceTiers : undefined,
		service_tier_regions:
			serviceTiers.length > 0 && provider.serviceTierRegions?.length
				? provider.serviceTierRegions
				: undefined,
		context_length: provider.contextSize,
		streaming: provider.streaming,
		vision: provider.vision ?? false,
		audio: provider.audio,
		document: provider.document,
		realtime: provider.realtime === true ? true : undefined,
		realtime_protocol: provider.realtimeProtocol,
		cancellation: providerDef?.cancellation ?? false,
		tools: provider.tools ?? false,
		parallelToolCalls: provider.parallelToolCalls ?? false,
		supported_tool_choices: provider.supportedToolChoices?.length
			? provider.supportedToolChoices
			: undefined,
		json_output: provider.jsonOutput,
		structured_outputs: provider.jsonOutputSchema,
		web_search: supportsWebSearch(provider),
		web_search_native: provider.webSearch === true,
		web_search_forced_only:
			provider.webSearch === true && provider.webSearchForcedOnly === true,
		verbosity: provider.verbosity,
		reasoning: provider.reasoning ?? false,
		reasoning_efforts: provider.reasoningEfforts,
		reasoning_modes: provider.reasoningModes,
		reasoning_max_tokens: provider.reasoningMaxTokens,
		min_cacheable_tokens: provider.minCacheableTokens,
		max_output: provider.maxOutput,
		max_temperature: provider.maxTemperature,
		supports_n: provider.supportsN,
		max_n: provider.maxN,
		quantization: provider.quantization,
		supported_voices: provider.supportedVoices,
		supported_parameters: provider.supportedParameters,
		stability: provider.stability ?? model.stability,
		deprecated_at: provider.deprecatedAt?.toISOString(),
		deactivated_at: provider.deactivatedAt?.toISOString(),
	};
}

// Collapse the per-provider-mapping deprecation/deactivation dates into a single
// model-level date. A model is only considered deprecated/deactivated once every
// mapping is, so return the latest date (when the last mapping flips) and only
// when every mapping has one. If any mapping has no date, the model never fully
// flips, so return undefined.
function getModelLevelDate(dates: (Date | undefined)[]): string | undefined {
	if (dates.length === 0 || dates.some((d) => d === undefined)) {
		return undefined;
	}

	return (dates as Date[])
		.reduce((latest, d) => (d.getTime() > latest.getTime() ? d : latest))
		.toISOString();
}

// Whether a provider mapping carries any pricing information at all.
function hasPricing(p: ProviderModelMapping): boolean {
	return (
		p.inputPrice !== undefined ||
		p.outputPrice !== undefined ||
		p.imageInputPrice !== undefined ||
		p.imageOutputPrice !== undefined ||
		p.inputCharacterPrice !== undefined ||
		p.videoOutputPrice !== undefined ||
		p.perSecondPrice !== undefined ||
		p.perImagePrice !== undefined ||
		p.requestPrice !== undefined ||
		p.ocrPagePrice !== undefined ||
		p.inputAudioHourPrice !== undefined ||
		p.pricingTiers !== undefined ||
		p.peakPricing !== undefined
	);
}

// Build the public pricing object for a provider mapping. Used both for the
// per-provider pricing and (with a representative mapping) the model-level
// pricing, so the two expose the same level of detail. A missing mapping or
// missing field defaults to "0".
function buildPricingFields(
	p: ProviderModelMapping | undefined,
	discount?: string,
) {
	return {
		prompt: p?.inputPrice?.toString() ?? "0",
		completion: p?.outputPrice?.toString() ?? "0",
		image: p?.imageInputPrice?.toString() ?? "0",
		image_output: p?.imageOutputPrice?.toString(),
		image_input_cache_read: p?.cachedImageInputPrice?.toString(),
		image_input_tokens_by_resolution: p?.imageInputTokensByResolution,
		image_output_tokens_by_resolution: p?.imageOutputTokensByResolution,
		input_audio: p?.inputAudioPrice?.toString(),
		input_audio_cache_read: p?.cachedInputAudioPrice?.toString(),
		output_audio: p?.outputAudioPrice?.toString(),
		input_character: p?.inputCharacterPrice?.toString(),
		input_text_item: p?.inputTextItemPrice?.toString(),
		video_output: p?.videoOutputPrice?.toString(),
		per_second: stringifyPrices(p?.perSecondPrice),
		per_image: stringifyPrices(p?.perImagePrice),
		per_input_image: p?.perInputImagePrice?.toString(),
		free_input_images: p?.freeInputImages,
		request: p?.requestPrice?.toString() ?? "0",
		request_unit: p?.requestPriceUnit,
		input_cache_read: p?.cachedInputPrice?.toString() ?? "0",
		input_cache_read_explicit: p?.cacheReadInputPrice?.toString(),
		input_cache_write: p?.cacheWriteInputPrice?.toString() ?? "0",
		input_cache_write_1h: p?.cacheWriteInputPrice1h?.toString() ?? "0",
		web_search: p ? webSearchListPrice(p) : undefined,
		content_filter: p?.contentFilterPrice?.toString(),
		ocr_page: p?.ocrPagePrice?.toString(),
		input_audio_hour: p?.inputAudioHourPrice?.toString(),
		tiers: p?.pricingTiers?.map(serializePricingTier),
		peak: p?.peakPricing ? serializePeakPricing(p.peakPricing) : undefined,
		discount,
	};
}

function stringifyPrices(
	prices: Record<string, string> | undefined,
): Record<string, string> | undefined {
	return prices
		? Object.fromEntries(
				Object.entries(prices).map(([key, price]) => [key, price.toString()]),
			)
		: undefined;
}

function serializeTokenRates(rates: PeakPricing["peak"]) {
	return {
		prompt: rates.inputPrice.toString(),
		completion: rates.outputPrice.toString(),
		input_cache_read: rates.cachedInputPrice?.toString(),
	};
}

function serializePricingTier(tier: PricingTier) {
	return {
		name: tier.name,
		// JSON has no Infinity; the open-ended top tier serializes as null.
		up_to_tokens: Number.isFinite(tier.upToTokens) ? tier.upToTokens : null,
		prompt: tier.inputPrice.toString(),
		completion: tier.outputPrice.toString(),
		input_cache_read: tier.cachedInputPrice?.toString(),
		input_cache_read_explicit: tier.cacheReadInputPrice?.toString(),
		input_cache_write: tier.cacheWriteInputPrice?.toString(),
		input_cache_write_1h: tier.cacheWriteInputPrice1h?.toString(),
		peak: tier.peakPricing
			? {
					peak: serializeTokenRates(tier.peakPricing.peak),
					off_peak: serializeTokenRates(tier.peakPricing.offPeak),
				}
			: undefined,
	};
}

function serializePeakPricing(peakPricing: PeakPricing) {
	return {
		peak: serializeTokenRates(peakPricing.peak),
		off_peak: serializeTokenRates(peakPricing.offPeak),
		hours_utc: peakPricing.hoursUtc.map(([start, end]): [number, number] => [
			start,
			end,
		]),
		off_peak_days_utc: peakPricing.offPeakDaysUtc
			? [...peakPricing.offPeakDaysUtc]
			: undefined,
	};
}

// Model-level pricing always carries internal_reasoning. web_search is listed
// only for models that can search.
function modelLevelPricing(
	p: ProviderModelMapping | undefined,
	discount: string | undefined,
) {
	return {
		...buildPricingFields(p, discount),
		internal_reasoning: "0",
	};
}

// A single comparable cost for a provider mapping, used to pick the cheapest
// one. Token-priced models compare on input + output price; models priced by
// other units (OCR per page, video per second, per request, image) fall back to
// those. Lower is cheaper; a mapping with no comparable price sorts last.
function pricingScore(p: ProviderModelMapping): number {
	const input = p.inputPrice !== undefined ? Number(p.inputPrice) : undefined;
	const output =
		p.outputPrice !== undefined ? Number(p.outputPrice) : undefined;
	const tokenScore =
		input !== undefined || output !== undefined
			? (input ?? 0) + (output ?? 0)
			: undefined;
	// Only a positive token price is authoritative: per-unit-priced mappings
	// (image, video, OCR, request) declare token prices as "0", so a zero
	// token score must fall through to the per-unit branches below.
	if (tokenScore !== undefined && tokenScore > 0) {
		return tokenScore;
	}
	if (p.ocrPagePrice !== undefined) {
		return Number(p.ocrPagePrice);
	}
	if (p.inputAudioHourPrice !== undefined) {
		return Number(p.inputAudioHourPrice);
	}
	if (p.inputCharacterPrice !== undefined) {
		return Number(p.inputCharacterPrice);
	}
	if (p.perSecondPrice) {
		const values = Object.values(p.perSecondPrice).map(Number);
		return values.length > 0 ? Math.min(...values) : Infinity;
	}
	if (p.perImagePrice) {
		const values = Object.values(p.perImagePrice).map(Number);
		return values.length > 0 ? Math.min(...values) : Infinity;
	}
	if (p.requestPrice !== undefined) {
		return Number(p.requestPrice);
	}
	if (p.imageInputPrice !== undefined) {
		return Number(p.imageInputPrice);
	}
	return tokenScore ?? Infinity;
}

// Pick the provider mapping that represents the model-level pricing: the
// cheapest mapping after discounts that is neither deactivated nor deprecated
// as of `currentDate`, so the reported pricing reflects the best price a caller can
// actually get. Only fall back to deactivated/deprecated mappings when no
// active mapping has pricing. Ties keep the earlier mapping in definition order.
function pickPricingProvider(
	providerMappings: ProviderModelMapping[],
	currentDate: Date,
	discountOf: (p: ProviderModelMapping) => string | undefined,
): ProviderModelMapping | undefined {
	const isActive = (p: ProviderModelMapping) =>
		!(p.deactivatedAt && currentDate > p.deactivatedAt) &&
		!(p.deprecatedAt && currentDate > p.deprecatedAt);

	const score = (p: ProviderModelMapping) =>
		pricingScore(p) * (1 - Number(discountOf(p) ?? 0));

	const cheapest = (candidates: ProviderModelMapping[]) =>
		candidates.reduce<ProviderModelMapping | undefined>(
			(best, p) => (best === undefined || score(p) < score(best) ? p : best),
			undefined,
		);

	const active = providerMappings.filter((p) => isActive(p) && hasPricing(p));
	if (active.length > 0) {
		return cheapest(active);
	}

	return cheapest(providerMappings.filter((p) => hasPricing(p)));
}

function getPerRequestLimits(
	model: ModelDefinition,
): Record<string, string> | undefined {
	const limits: Record<string, string> = {};

	if (model.maxVideoDurationSeconds !== undefined) {
		limits.max_video_duration_seconds =
			model.maxVideoDurationSeconds.toString();
	}

	return Object.keys(limits).length > 0 ? limits : undefined;
}

// Helper function to determine supported parameters from model definitions
// Falls back to common default parameters if not explicitly defined
function getSupportedParametersFromModel(model: ModelDefinition): string[] {
	// Start with explicit supported parameters if any provider defines them
	for (const provider of model.providers) {
		const supportedParameters = provider.supportedParameters;
		if (supportedParameters && supportedParameters.length > 0) {
			const params = [...supportedParameters];
			// If any provider supports reasoning, expose the reasoning parameter
			if (model.providers.some((p) => p?.reasoning)) {
				if (!params.includes("reasoning")) {
					params.push("reasoning");
				}
			}
			return params;
		}
	}

	// Check if model is in the Anthropic family (which doesn't support frequency/presence penalty)
	const isAnthropicModel = model.family === "anthropic";

	// Default common parameters that most models support
	// Note: frequency_penalty, presence_penalty and seed are NOT supported by Anthropic's Messages API
	const defaultCommonParams = isAnthropicModel
		? [
				"temperature",
				"max_tokens",
				"top_p",
				"stop",
				"response_format",
				"tools",
				"tool_choice",
			]
		: [
				"temperature",
				"max_tokens",
				"top_p",
				"frequency_penalty",
				"presence_penalty",
				"stop",
				"seed",
				"response_format",
				"tools",
				"tool_choice",
			];

	// The Responses API has no stop/seed, so mappings routed there drop them.
	const routesToResponsesApi = model.providers.some(
		(p) => p?.supportsResponsesApi === true,
	);

	// If no provider has explicit supported parameters, return defaults
	const params = defaultCommonParams.filter(
		(param) => !routesToResponsesApi || (param !== "stop" && param !== "seed"),
	);
	if (model.providers.some((p) => p?.reasoning)) {
		params.push("reasoning");
	}
	return params;
}
