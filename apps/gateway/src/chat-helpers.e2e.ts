import "dotenv/config";
import { describe, expect, it } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables, type ProviderKeyOptions } from "@llmgateway/db";
import {
	type ModelDefinition,
	getProviderDefinition,
	getProviderEnvVar,
	getRegionScopedProviderEnvValue,
	getSupportedServiceTiers,
	models,
	type ProviderModelMapping,
	type ReasoningEffort,
	providers,
	getConcurrentTestOptions,
	getTestOptions,
	expandAllProviderRegions,
	usesGatewayWebSearch,
} from "@llmgateway/models";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { uniqueId } from "@llmgateway/shared/random";

import {
	clearCache,
	waitForLogByRequestId,
} from "./test-utils/test-helpers.js";

export { getConcurrentTestOptions, getTestOptions };

// Helper function to generate unique request IDs for tests
export function generateTestRequestId(): string {
	return uniqueId("test");
}

export const fullMode = process.env.FULL_MODE;
export const logMode = process.env.LOG_MODE;

// Parse TEST_MODELS environment variable
// Supports optional region filter: "alibaba/deepseek-v3.2:cn-beijing"
export const testModelsEnv = process.env.TEST_MODELS;
export const specifiedModels = testModelsEnv
	? testModelsEnv.split(",").map((m) => m.trim())
	: null;

interface ParsedTestModel {
	providerId: string;
	modelId: string;
	region?: string;
}

function parseTestModel(spec: string): ParsedTestModel {
	const [providerModel, region] = spec.split(":");
	const [providerId, ...modelParts] = providerModel.split("/");
	return {
		providerId,
		modelId: modelParts.join("/"),
		region,
	};
}

const parsedTestModels = specifiedModels?.map(parseTestModel) ?? null;

/**
 * Check if a provider/model/region matches any TEST_MODELS entry.
 * "alibaba/model" matches all regions. "alibaba/model:cn-beijing" matches only that region.
 */
export function matchesTestModel(
	providerId: string,
	modelId: string,
	region?: string,
): boolean {
	if (!parsedTestModels) {
		return false;
	}
	return parsedTestModels.some(
		(t) =>
			t.providerId === providerId &&
			t.modelId === modelId &&
			(t.region === undefined || t.region === region),
	);
}

/**
 * Check if a model (any provider) matches any TEST_MODELS entry.
 */
function modelMatchesAnyTestModel(
	modelId: string,
	providers: ProviderModelMapping[],
): boolean {
	if (!parsedTestModels) {
		return false;
	}
	// Expand regions so "alibaba/model:cn-beijing" matches a nested region entry
	const expanded = expandAllProviderRegions(providers);
	return expanded.some((p) =>
		matchesTestModel(p.providerId, modelId, p.region),
	);
}

// Parse TEST_PROVIDERS environment variable (filter by provider name)
export const testProvidersEnv = process.env.TEST_PROVIDERS;
export const specifiedProviders = testProvidersEnv
	? testProvidersEnv.split(",").map((p) => p.trim())
	: null;

if (specifiedModels) {
	console.log(`TEST_MODELS specified: ${specifiedModels.join(", ")}`);
}
if (specifiedProviders) {
	console.log(`TEST_PROVIDERS specified: ${specifiedProviders.join(", ")}`);
}

/**
 * Check whether a single TEST_MODELS entry matches at least one real
 * provider/model mapping (regions expanded).
 */
function testModelMatchesAnyMapping(entry: ParsedTestModel): boolean {
	return models.some((model) => {
		if (model.id !== entry.modelId) {
			return false;
		}
		return expandAllProviderRegions(
			model.providers as ProviderModelMapping[],
		).some(
			(p) =>
				p.providerId === entry.providerId &&
				(entry.region === undefined || p.region === entry.region),
		);
	});
}

// Fail loudly if TEST_MODELS is set but some entries match zero mappings.
// Otherwise a typo'd model string silently runs no tests and "passes",
// giving a false sense of security.
if (specifiedModels && parsedTestModels) {
	const unmatched = specifiedModels.filter(
		(_, i) => !testModelMatchesAnyMapping(parsedTestModels[i]),
	);
	if (unmatched.length > 0) {
		throw new Error(
			`TEST_MODELS contains ${unmatched.length} entr${
				unmatched.length === 1 ? "y that matches" : "ies that match"
			} no provider/model mapping: ${unmatched.join(
				", ",
			)}. Check for typos (expected "provider/model" or "provider/model:region").`,
		);
	}
}

function hasAllRequiredProviderEnvVars(providerId: string): boolean {
	const def = getProviderDefinition(providerId);
	if (!def) {
		return false;
	}
	const required = def.env.required as Record<string, string | undefined>;
	for (const envVarName of Object.values(required)) {
		if (!envVarName) {
			continue;
		}
		if (!process.env[envVarName]) {
			return false;
		}
	}
	return true;
}

// Filter models based on test skip/only property
export const hasOnlyModels = models.some((model) =>
	model.providers.some(
		(provider: ProviderModelMapping) => provider.test === "only",
	),
);

// Log if we're using "only" mode
if (hasOnlyModels) {
	if (process.env.CI) {
		throw new Error(
			"Cannot use 'only' in test configuration when running in CI. Please remove 'only' from the test configuration and try again.",
		);
	}
	console.log(
		"Running in 'only' mode - only testing models marked with test: 'only'",
	);
}

export const filteredModels: (typeof models)[number][] = models
	// Filter out auto/custom models
	.filter((model) => !["custom", "auto"].includes(model.id))
	// Filter out video-only, audio-only and transcription-only models (they use
	// dedicated endpoints — /v1/videos, /v1/audio/speech and
	// /v1/audio/transcriptions — not chat completions)
	.filter((model) => {
		const output = (model as ModelDefinition).output;
		if (!output || output.includes("text")) {
			return true;
		}
		return (
			!output.includes("video") &&
			!output.includes("audio") &&
			!output.includes("transcription")
		);
	})
	// Filter out OCR models (they use the dedicated /v1/ocr endpoint, not chat
	// completions, and are covered by ocr.e2e.ts)
	.filter(
		(model) =>
			!model.providers.some((p) => (p as ProviderModelMapping).ocr === true),
	)
	// Filter out embedding models (they use the dedicated /v1/embeddings
	// endpoint, not chat completions, and are covered by embeddings.e2e.ts)
	.filter(
		(model) =>
			!model.providers.some(
				(p) => (p as ProviderModelMapping).embeddings === true,
			),
	)
	// Filter out rerank models (they use the dedicated /v1/rerank
	// endpoint, not chat completions, and are covered by rerank.e2e.ts)
	.filter(
		(model) =>
			!model.providers.some((p) => (p as ProviderModelMapping).rerank === true),
	)
	// Filter out realtime and realtime transcription models (they are served
	// only by the /v1/realtime WebSocket and are covered by realtime.e2e.ts and
	// realtime-transcription.e2e.ts)
	.filter(
		(model) =>
			!model.providers.some(
				(p) =>
					(p as ProviderModelMapping).realtime === true ||
					(p as ProviderModelMapping).realtimeTranscription === true,
			),
	)
	// Filter out typed-decision models (they use the dedicated /v1/decisions
	// endpoint, not chat completions)
	.filter(
		(model) =>
			!model.providers.some(
				(p) => (p as ProviderModelMapping).decisions === true,
			),
	)
	// Filter out search models (they use the dedicated /v1/search endpoint,
	// not chat completions, and are covered by search.e2e.ts)
	.filter(
		(model) =>
			!model.providers.some((p) => (p as ProviderModelMapping).search === true),
	)
	// Filter out unstable models if not in full mode, unless they have test: "only" or are in TEST_MODELS
	// Note: This only filters models with model-level stability, not provider-level stability
	.filter((model) => {
		// Check only model-level stability, not provider-level
		const modelStability = (model as ModelDefinition).stability;
		const isUnstable =
			modelStability === "unstable" || modelStability === "experimental";

		if (!isUnstable) {
			return true;
		} // Non-unstable models are always included
		if (fullMode) {
			return true;
		} // In full mode, all models are included

		// For unstable models in non-full mode, include if:
		// 1. Any provider has test: "only"
		if (
			model.providers.some(
				(provider: ProviderModelMapping) => provider.test === "only",
			)
		) {
			return true;
		}

		// 2. Model is specified in TEST_MODELS or TEST_PROVIDERS
		if (specifiedProviders) {
			const modelInTestProviders = model.providers.some(
				(provider: ProviderModelMapping) =>
					specifiedProviders.includes(provider.providerId),
			);
			if (modelInTestProviders) {
				return true;
			}
		}
		if (specifiedModels) {
			const modelInTestModels = modelMatchesAnyTestModel(
				model.id,
				model.providers as ProviderModelMapping[],
			);
			if (modelInTestModels) {
				return true;
			}
		}

		return false; // Otherwise, exclude unstable models in non-full mode
	})
	// Filter out free models if not in full mode, unless they have test: "only" or are in TEST_MODELS/TEST_PROVIDERS
	.filter((model) => {
		const isFreeModel = (model as ModelDefinition).free;
		if (!isFreeModel) {
			return true;
		} // Non-free models are always included
		if (fullMode) {
			return true;
		} // In full mode, all models are included

		// For free models in non-full mode, include if:
		// 1. Any provider has test: "only"
		if (
			model.providers.some(
				(provider: ProviderModelMapping) => provider.test === "only",
			)
		) {
			return true;
		}

		// 2. Model is specified in TEST_MODELS or TEST_PROVIDERS
		if (specifiedProviders) {
			const modelInTestProviders = model.providers.some(
				(provider: ProviderModelMapping) =>
					specifiedProviders.includes(provider.providerId),
			);
			if (modelInTestProviders) {
				return true;
			}
		}
		if (specifiedModels) {
			const modelInTestModels = modelMatchesAnyTestModel(
				model.id,
				model.providers as ProviderModelMapping[],
			);
			if (modelInTestModels) {
				return true;
			}
		}

		return false; // Otherwise, exclude free models in non-full mode
	})
	// Enterprise-only models switch the shared test org to the enterprise plan
	// (see e2eOrgPlan), so they only run when explicitly selected.
	.filter(
		(model) =>
			!(model as ModelDefinition).enterpriseOnly ||
			specifiedModels !== null ||
			specifiedProviders !== null,
	)
	// Filter by TEST_MODELS or TEST_PROVIDERS if specified
	.filter((model) => {
		if (!specifiedModels && !specifiedProviders) {
			return true;
		}
		const expanded = expandAllProviderRegions(
			model.providers as ProviderModelMapping[],
		);
		return expanded.some((provider: ProviderModelMapping) => {
			if (specifiedProviders) {
				return specifiedProviders.includes(provider.providerId);
			}
			return matchesTestModel(provider.providerId, model.id, provider.region);
		});
	});

const e2eOrgPlan = filteredModels.some(
	(model) => (model as ModelDefinition).enterpriseOnly,
)
	? "enterprise"
	: "pro";

export const testModels = filteredModels
	// If any model has test: "only", only include those models
	.filter((model) => {
		if (hasOnlyModels) {
			return model.providers.some(
				(provider: ProviderModelMapping) => provider.test === "only",
			);
		}
		return true;
	})
	.flatMap((model) => {
		const testCases = [];

		if (process.env.TEST_ALL_VARIATIONS) {
			// test canonical model without a specific provider
			testCases.push({
				model: model.id,
				providers: expandAllProviderRegions(
					model.providers as ProviderModelMapping[],
				).filter((provider: ProviderModelMapping) => provider.test !== "skip"),
			});
		}

		// Create entries for provider-specific requests using provider/model format
		// Expand regions so each provider:region combo becomes a separate test case
		const expandedProviders = expandAllProviderRegions(
			model.providers as ProviderModelMapping[],
		);
		for (const provider of expandedProviders) {
			// Skip deactivated provider mappings
			if (provider.deactivatedAt && new Date() > provider.deactivatedAt) {
				continue;
			}

			// Skip deprecated provider mappings
			if (provider.deprecatedAt && new Date() > provider.deprecatedAt) {
				continue;
			}

			// Filter by TEST_MODELS or TEST_PROVIDERS if specified
			if (specifiedModels || specifiedProviders) {
				if (specifiedProviders) {
					if (!specifiedProviders.includes(provider.providerId)) {
						continue;
					}
				} else {
					if (
						!matchesTestModel(provider.providerId, model.id, provider.region)
					) {
						continue;
					}
				}
				// TEST_MODELS/TEST_PROVIDERS takes precedence over test: "skip"
			} else {
				// Skip providers marked with test: "skip" (only when TEST_MODELS/TEST_PROVIDERS is not specified)
				if (provider.test === "skip") {
					continue;
				}

				// Skip providers whose required env vars aren't set (no creds to hit them)
				if (
					provider.test !== "only" &&
					!hasAllRequiredProviderEnvVars(provider.providerId)
				) {
					continue;
				}
			}

			// Skip unstable providers if not in full mode, unless they have test: "only" or are in TEST_MODELS/TEST_PROVIDERS
			if (
				(provider.stability === "unstable" ||
					provider.stability === "experimental") &&
				!fullMode
			) {
				// Allow if provider has test: "only"
				if (provider.test !== "only") {
					if (specifiedProviders) {
						if (!specifiedProviders.includes(provider.providerId)) {
							continue;
						}
					} else if (specifiedModels) {
						if (
							!matchesTestModel(provider.providerId, model.id, provider.region)
						) {
							continue;
						}
					} else {
						continue;
					}
				}
			}

			// If we have any "only" providers, skip those not marked as "only"
			if (hasOnlyModels && provider.test !== "only") {
				continue;
			}

			testCases.push({
				model: `${provider.providerId}/${model.id}${provider.region ? `:${provider.region}` : ""}`,
				providers: [provider],
				originalModel: model.id, // Keep track of the original model for reference
			});
		}

		return testCases;
	});

export const providerModels = filteredModels
	// If any model has test: "only", only include those models
	.filter((model) => {
		if (hasOnlyModels) {
			return model.providers.some(
				(provider: ProviderModelMapping) => provider.test === "only",
			);
		}
		return true;
	})
	.flatMap((model) => {
		const testCases = [];

		// Expand regions so each provider:region combo becomes a separate test case
		const expandedProviders = expandAllProviderRegions(
			model.providers as ProviderModelMapping[],
		);
		for (const provider of expandedProviders) {
			// Skip deactivated provider mappings
			if (provider.deactivatedAt && new Date() > provider.deactivatedAt) {
				continue;
			}

			// Skip deprecated provider mappings
			if (provider.deprecatedAt && new Date() > provider.deprecatedAt) {
				continue;
			}

			// Filter by TEST_MODELS or TEST_PROVIDERS if specified
			if (specifiedModels || specifiedProviders) {
				if (specifiedProviders) {
					if (!specifiedProviders.includes(provider.providerId)) {
						continue;
					}
				} else {
					if (
						!matchesTestModel(provider.providerId, model.id, provider.region)
					) {
						continue;
					}
				}
				// TEST_MODELS/TEST_PROVIDERS takes precedence over test: "skip"
			} else {
				// Skip providers marked with test: "skip" (only when TEST_MODELS/TEST_PROVIDERS is not specified)
				if (provider.test === "skip") {
					continue;
				}

				// Skip providers whose required env vars aren't set (no creds to hit them)
				if (
					provider.test !== "only" &&
					!hasAllRequiredProviderEnvVars(provider.providerId)
				) {
					continue;
				}

				// Skip unstable providers if not in full mode, unless they have test: "only"
				if (
					(provider.stability === "unstable" ||
						provider.stability === "experimental") &&
					!fullMode
				) {
					// Allow if provider has test: "only"
					if (provider.test !== "only") {
						continue;
					}
				}
			}

			// If we have any "only" providers, skip those not marked as "only"
			if (hasOnlyModels && provider.test !== "only") {
				continue;
			}

			testCases.push({
				model: `${provider.providerId}/${model.id}${provider.region ? `:${provider.region}` : ""}`,
				provider,
				originalModel: model.id, // Keep track of the original model for reference
			});
		}

		return testCases;
	});

// Embedding models are excluded from filteredModels above (they use the
// dedicated /v1/embeddings endpoint). Build a separate list of embedding
// provider/model mappings for embeddings.e2e.ts, applying the same
// TEST_MODELS/TEST_PROVIDERS, deactivation, env-var, and stability filters.
export const embeddingModels = models
	.filter((model) => !["custom", "auto"].includes(model.id))
	.filter((model) =>
		model.providers.some(
			(provider: ProviderModelMapping) => provider.embeddings === true,
		),
	)
	// If any model has test: "only", only include those models
	.filter((model) => {
		if (hasOnlyModels) {
			return model.providers.some(
				(provider: ProviderModelMapping) => provider.test === "only",
			);
		}
		return true;
	})
	.flatMap((model) => {
		const testCases = [];
		const expandedProviders = expandAllProviderRegions(
			model.providers as ProviderModelMapping[],
		);
		for (const provider of expandedProviders) {
			if (!provider.embeddings) {
				continue;
			}

			// Skip deactivated / deprecated provider mappings
			if (provider.deactivatedAt && new Date() > provider.deactivatedAt) {
				continue;
			}
			if (provider.deprecatedAt && new Date() > provider.deprecatedAt) {
				continue;
			}

			if (specifiedModels || specifiedProviders) {
				if (specifiedProviders) {
					if (!specifiedProviders.includes(provider.providerId)) {
						continue;
					}
				} else {
					if (
						!matchesTestModel(provider.providerId, model.id, provider.region)
					) {
						continue;
					}
				}
				// TEST_MODELS/TEST_PROVIDERS takes precedence over test: "skip"
			} else {
				if (provider.test === "skip") {
					continue;
				}
				if (
					provider.test !== "only" &&
					!hasAllRequiredProviderEnvVars(provider.providerId)
				) {
					continue;
				}
				if (
					(provider.stability === "unstable" ||
						provider.stability === "experimental") &&
					!fullMode &&
					provider.test !== "only"
				) {
					continue;
				}
			}

			// If we have any "only" providers, skip those not marked as "only"
			if (hasOnlyModels && provider.test !== "only") {
				continue;
			}

			testCases.push({
				model: `${provider.providerId}/${model.id}${provider.region ? `:${provider.region}` : ""}`,
				provider,
				originalModel: model.id,
			});
		}
		return testCases;
	});

// Typed-decision models are excluded from filteredModels above (they use the
// dedicated /v1/decisions endpoint). Build a separate list of decision
// provider/model mappings for decisions.e2e.ts, applying the same filters as
// embeddingModels.
export const decisionModels = models
	.filter((model) => !["custom", "auto"].includes(model.id))
	.filter((model) =>
		model.providers.some(
			(provider: ProviderModelMapping) => provider.decisions === true,
		),
	)
	// If any model has test: "only", only include those models
	.filter((model) => {
		if (hasOnlyModels) {
			return model.providers.some(
				(provider: ProviderModelMapping) => provider.test === "only",
			);
		}
		return true;
	})
	.flatMap((model) => {
		const testCases = [];
		const expandedProviders = expandAllProviderRegions(
			model.providers as ProviderModelMapping[],
		);
		for (const provider of expandedProviders) {
			if (!provider.decisions) {
				continue;
			}

			// Skip deactivated / deprecated provider mappings
			if (provider.deactivatedAt && new Date() > provider.deactivatedAt) {
				continue;
			}
			if (provider.deprecatedAt && new Date() > provider.deprecatedAt) {
				continue;
			}

			if (specifiedModels || specifiedProviders) {
				if (specifiedProviders) {
					if (!specifiedProviders.includes(provider.providerId)) {
						continue;
					}
				} else {
					if (
						!matchesTestModel(provider.providerId, model.id, provider.region)
					) {
						continue;
					}
				}
				// TEST_MODELS/TEST_PROVIDERS takes precedence over test: "skip"
			} else {
				if (provider.test === "skip") {
					continue;
				}
				if (
					provider.test !== "only" &&
					!hasAllRequiredProviderEnvVars(provider.providerId)
				) {
					continue;
				}
				if (
					(provider.stability === "unstable" ||
						provider.stability === "experimental") &&
					!fullMode &&
					provider.test !== "only"
				) {
					continue;
				}
			}

			// If we have any "only" providers, skip those not marked as "only"
			if (hasOnlyModels && provider.test !== "only") {
				continue;
			}

			testCases.push({
				model: `${provider.providerId}/${model.id}${provider.region ? `:${provider.region}` : ""}`,
				provider,
				originalModel: model.id,
			});
		}
		return testCases;
	});

// Speech generation (text-to-speech) models are excluded from filteredModels
// above (audio-only output, served by the dedicated /v1/audio/speech endpoint).
// Build a separate list of speech provider/model mappings for speech.e2e.ts,
// applying the same TEST_MODELS/TEST_PROVIDERS, deactivation, env-var, and
// stability filters as embeddingModels.
export const speechModels = models
	.filter((model) => !["custom", "auto"].includes(model.id))
	.filter((model) =>
		model.providers.some(
			(provider: ProviderModelMapping) => provider.speechGenerations === true,
		),
	)
	// If any model has test: "only", only include those models
	.filter((model) => {
		if (hasOnlyModels) {
			return model.providers.some(
				(provider: ProviderModelMapping) => provider.test === "only",
			);
		}
		return true;
	})
	.flatMap((model) => {
		const testCases = [];
		const expandedProviders = expandAllProviderRegions(
			model.providers as ProviderModelMapping[],
		);
		for (const provider of expandedProviders) {
			if (!provider.speechGenerations) {
				continue;
			}

			// Skip deactivated / deprecated provider mappings
			if (provider.deactivatedAt && new Date() > provider.deactivatedAt) {
				continue;
			}
			if (provider.deprecatedAt && new Date() > provider.deprecatedAt) {
				continue;
			}

			if (specifiedModels || specifiedProviders) {
				if (specifiedProviders) {
					if (!specifiedProviders.includes(provider.providerId)) {
						continue;
					}
				} else {
					if (
						!matchesTestModel(provider.providerId, model.id, provider.region)
					) {
						continue;
					}
				}
				// TEST_MODELS/TEST_PROVIDERS takes precedence over test: "skip"
			} else {
				if (provider.test === "skip") {
					continue;
				}
				if (
					provider.test !== "only" &&
					!hasAllRequiredProviderEnvVars(provider.providerId)
				) {
					continue;
				}
				if (
					(provider.stability === "unstable" ||
						provider.stability === "experimental") &&
					!fullMode &&
					provider.test !== "only"
				) {
					continue;
				}
			}

			// If we have any "only" providers, skip those not marked as "only"
			if (hasOnlyModels && provider.test !== "only") {
				continue;
			}

			testCases.push({
				model: `${provider.providerId}/${model.id}${provider.region ? `:${provider.region}` : ""}`,
				provider,
				originalModel: model.id,
			});
		}
		return testCases;
	});

// Transcription (speech-to-text) models are likewise excluded from
// filteredModels (transcription-only output, served by the dedicated
// /v1/audio/transcriptions endpoint). Build a separate list of transcription
// provider/model mappings for transcriptions.e2e.ts, applying the same
// TEST_MODELS/TEST_PROVIDERS, deactivation, env-var, and stability filters as
// speechModels.
export const transcriptionModels = models
	.filter((model) => !["custom", "auto"].includes(model.id))
	.filter((model) =>
		model.providers.some(
			(provider: ProviderModelMapping) => provider.transcriptions === true,
		),
	)
	// If any model has test: "only", only include those models
	.filter((model) => {
		if (hasOnlyModels) {
			return model.providers.some(
				(provider: ProviderModelMapping) => provider.test === "only",
			);
		}
		return true;
	})
	.flatMap((model) => {
		const testCases = [];
		const expandedProviders = expandAllProviderRegions(
			model.providers as ProviderModelMapping[],
		);
		for (const provider of expandedProviders) {
			if (!provider.transcriptions) {
				continue;
			}

			// Skip deactivated / deprecated provider mappings
			if (provider.deactivatedAt && new Date() > provider.deactivatedAt) {
				continue;
			}
			if (provider.deprecatedAt && new Date() > provider.deprecatedAt) {
				continue;
			}

			if (specifiedModels || specifiedProviders) {
				if (specifiedProviders) {
					if (!specifiedProviders.includes(provider.providerId)) {
						continue;
					}
				} else {
					if (
						!matchesTestModel(provider.providerId, model.id, provider.region)
					) {
						continue;
					}
				}
				// TEST_MODELS/TEST_PROVIDERS takes precedence over test: "skip"
			} else {
				if (provider.test === "skip") {
					continue;
				}
				if (
					provider.test !== "only" &&
					!hasAllRequiredProviderEnvVars(provider.providerId)
				) {
					continue;
				}
				if (
					(provider.stability === "unstable" ||
						provider.stability === "experimental") &&
					!fullMode &&
					provider.test !== "only"
				) {
					continue;
				}
			}

			// If we have any "only" providers, skip those not marked as "only"
			if (hasOnlyModels && provider.test !== "only") {
				continue;
			}

			testCases.push({
				model: `${provider.providerId}/${model.id}${provider.region ? `:${provider.region}` : ""}`,
				provider,
				originalModel: model.id,
			});
		}
		return testCases;
	});

// Realtime transcription mappings are served by the /v1/realtime WebSocket
// (transcription sessions), so they get their own list for
// realtime-transcription.e2e.ts, applying the same TEST_MODELS/TEST_PROVIDERS,
// deactivation, env-var, and stability filters as transcriptionModels.
export const realtimeTranscriptionModels = realtimeTestCases(
	(provider) =>
		provider.realtimeTranscription === true &&
		provider.providerId !== "elevenlabs",
);

// ElevenLabs Scribe Live sessions speak ElevenLabs' own realtime protocol.
export const elevenLabsRealtimeTranscriptionModels = realtimeTestCases(
	(provider) =>
		provider.realtimeTranscription === true &&
		provider.providerId === "elevenlabs",
);

// Speech-to-speech realtime mappings that speak the OpenAI realtime protocol
// to the client, for realtime.e2e.ts. Gemini Live sessions use Google's own
// protocol and are not covered there.
export const realtimeModels = realtimeTestCases(
	(provider) =>
		provider.realtime === true &&
		provider.realtimeProtocol === undefined &&
		provider.providerId !== "google-ai-studio",
);

// OpenAI Live mappings, served by /v1/live/sessions, for live.e2e.ts.
export const liveModels = realtimeTestCases(
	(provider) =>
		provider.realtime === true && provider.realtimeProtocol === "live",
);

function realtimeTestCases(
	selects: (provider: ProviderModelMapping) => boolean,
) {
	return models
		.filter((model) => !["custom", "auto"].includes(model.id))
		.filter((model) =>
			(model.providers as ProviderModelMapping[]).some(selects),
		)
		.filter((model) => {
			if (hasOnlyModels) {
				return model.providers.some(
					(provider: ProviderModelMapping) => provider.test === "only",
				);
			}
			return true;
		})
		.flatMap((model) => {
			const testCases = [];
			const expandedProviders = expandAllProviderRegions(
				model.providers as ProviderModelMapping[],
			);
			for (const provider of expandedProviders) {
				if (!selects(provider)) {
					continue;
				}
				if (provider.deactivatedAt && new Date() > provider.deactivatedAt) {
					continue;
				}
				if (
					!specifiedModels &&
					!specifiedProviders &&
					provider.deprecatedAt &&
					new Date() > provider.deprecatedAt
				) {
					continue;
				}
				if (specifiedModels || specifiedProviders) {
					if (specifiedProviders) {
						if (!specifiedProviders.includes(provider.providerId)) {
							continue;
						}
					} else {
						if (
							!matchesTestModel(provider.providerId, model.id, provider.region)
						) {
							continue;
						}
					}
				} else {
					if (provider.test === "skip") {
						continue;
					}
					if (
						provider.test !== "only" &&
						!hasAllRequiredProviderEnvVars(provider.providerId)
					) {
						continue;
					}
					if (
						(provider.stability === "unstable" ||
							provider.stability === "experimental") &&
						!fullMode &&
						provider.test !== "only"
					) {
						continue;
					}
				}
				if (hasOnlyModels && provider.test !== "only") {
					continue;
				}
				testCases.push({
					model: `${provider.providerId}/${model.id}${provider.region ? `:${provider.region}` : ""}`,
					provider,
					originalModel: model.id,
				});
			}
			return testCases;
		});
}

// Rerank models are excluded from filteredModels above (they use the
// dedicated /v1/rerank endpoint). Build a separate list of rerank
// provider/model mappings for rerank.e2e.ts, applying the same
// TEST_MODELS/TEST_PROVIDERS, deactivation, env-var, and stability filters
// as embeddingModels.
export const rerankModels = models
	.filter((model) => !["custom", "auto"].includes(model.id))
	.filter((model) =>
		model.providers.some(
			(provider: ProviderModelMapping) => provider.rerank === true,
		),
	)
	// If any model has test: "only", only include those models
	.filter((model) => {
		if (hasOnlyModels) {
			return model.providers.some(
				(provider: ProviderModelMapping) => provider.test === "only",
			);
		}
		return true;
	})
	.flatMap((model) => {
		const testCases = [];
		const expandedProviders = expandAllProviderRegions(
			model.providers as ProviderModelMapping[],
		);
		for (const provider of expandedProviders) {
			if (!provider.rerank) {
				continue;
			}

			// Skip deactivated / deprecated provider mappings
			if (provider.deactivatedAt && new Date() > provider.deactivatedAt) {
				continue;
			}
			if (provider.deprecatedAt && new Date() > provider.deprecatedAt) {
				continue;
			}

			if (specifiedModels || specifiedProviders) {
				if (specifiedProviders) {
					if (!specifiedProviders.includes(provider.providerId)) {
						continue;
					}
				} else {
					if (
						!matchesTestModel(provider.providerId, model.id, provider.region)
					) {
						continue;
					}
				}
			} else {
				if (provider.test === "skip") {
					continue;
				}
				if (
					provider.test !== "only" &&
					!hasAllRequiredProviderEnvVars(provider.providerId)
				) {
					continue;
				}
				if (
					(provider.stability === "unstable" ||
						provider.stability === "experimental") &&
					!fullMode &&
					provider.test !== "only"
				) {
					continue;
				}
			}

			// If we have any "only" providers, skip those not marked as "only"
			if (hasOnlyModels && provider.test !== "only") {
				continue;
			}

			testCases.push({
				model: `${provider.providerId}/${model.id}${provider.region ? `:${provider.region}` : ""}`,
				provider,
				originalModel: model.id,
			});
		}
		return testCases;
	});

// Search models use the dedicated /v1/search endpoint, so they are excluded
// from filteredModels above. Built with the same filters as rerankModels.
export const searchModels = models
	.filter((model) => !["custom", "auto"].includes(model.id))
	.filter((model) =>
		model.providers.some(
			(provider: ProviderModelMapping) => provider.search === true,
		),
	)
	// If any model has test: "only", only include those models
	.filter((model) => {
		if (hasOnlyModels) {
			return model.providers.some(
				(provider: ProviderModelMapping) => provider.test === "only",
			);
		}
		return true;
	})
	.flatMap((model) => {
		const testCases = [];
		const expandedProviders = expandAllProviderRegions(
			model.providers as ProviderModelMapping[],
		);
		for (const provider of expandedProviders) {
			if (!provider.search) {
				continue;
			}

			// Skip deactivated / deprecated provider mappings
			if (provider.deactivatedAt && new Date() > provider.deactivatedAt) {
				continue;
			}
			if (provider.deprecatedAt && new Date() > provider.deprecatedAt) {
				continue;
			}

			if (specifiedModels || specifiedProviders) {
				if (specifiedProviders) {
					if (!specifiedProviders.includes(provider.providerId)) {
						continue;
					}
				} else {
					if (
						!matchesTestModel(provider.providerId, model.id, provider.region)
					) {
						continue;
					}
				}
			} else {
				if (provider.test === "skip") {
					continue;
				}
				if (
					provider.test !== "only" &&
					!hasAllRequiredProviderEnvVars(provider.providerId)
				) {
					continue;
				}
				if (
					(provider.stability === "unstable" ||
						provider.stability === "experimental") &&
					!fullMode &&
					provider.test !== "only"
				) {
					continue;
				}
			}

			// If we have any "only" providers, skip those not marked as "only"
			if (hasOnlyModels && provider.test !== "only") {
				continue;
			}

			testCases.push({
				model: `${provider.providerId}/${model.id}${provider.region ? `:${provider.region}` : ""}`,
				provider,
				originalModel: model.id,
			});
		}
		return testCases;
	});

// OCR models use the dedicated /v1/ocr endpoint, so they are excluded from
// filteredModels above. Build a separate list for ocr.e2e.ts with the same
// TEST_MODELS/TEST_PROVIDERS, deactivation, env-var, and stability filters as
// rerankModels. The OCR mappings are marked test: "skip" in the catalogue, so
// this list is empty unless TEST_MODELS names one of them.
export const ocrModels = models
	.filter((model) => !["custom", "auto"].includes(model.id))
	.filter((model) =>
		model.providers.some(
			(provider: ProviderModelMapping) => provider.ocr === true,
		),
	)
	// If any model has test: "only", only include those models
	.filter((model) => {
		if (hasOnlyModels) {
			return model.providers.some(
				(provider: ProviderModelMapping) => provider.test === "only",
			);
		}
		return true;
	})
	.flatMap((model) => {
		const testCases = [];
		const expandedProviders = expandAllProviderRegions(
			model.providers as ProviderModelMapping[],
		);
		for (const provider of expandedProviders) {
			if (!provider.ocr) {
				continue;
			}

			// Skip deactivated / deprecated provider mappings
			if (provider.deactivatedAt && new Date() > provider.deactivatedAt) {
				continue;
			}
			if (provider.deprecatedAt && new Date() > provider.deprecatedAt) {
				continue;
			}

			if (specifiedModels || specifiedProviders) {
				if (specifiedProviders) {
					if (!specifiedProviders.includes(provider.providerId)) {
						continue;
					}
				} else {
					if (
						!matchesTestModel(provider.providerId, model.id, provider.region)
					) {
						continue;
					}
				}
			} else {
				if (provider.test === "skip") {
					continue;
				}
				if (
					provider.test !== "only" &&
					!hasAllRequiredProviderEnvVars(provider.providerId)
				) {
					continue;
				}
				if (
					(provider.stability === "unstable" ||
						provider.stability === "experimental") &&
					!fullMode &&
					provider.test !== "only"
				) {
					continue;
				}
			}

			// If we have any "only" providers, skip those not marked as "only"
			if (hasOnlyModels && provider.test !== "only") {
				continue;
			}

			testCases.push({
				model: `${provider.providerId}/${model.id}${provider.region ? `:${provider.region}` : ""}`,
				provider,
				originalModel: model.id,
			});
		}
		return testCases;
	});

// Log the number of test models after filtering
console.log(`Testing ${testModels.length} model configurations`);
console.log(`Testing ${providerModels.length} provider model configurations`);
console.log(`Testing ${embeddingModels.length} embedding model configurations`);
console.log(`Testing ${speechModels.length} speech model configurations`);
console.log(
	`Testing ${transcriptionModels.length} transcription model configurations`,
);
console.log(`Testing ${rerankModels.length} rerank model configurations`);
console.log(`Testing ${searchModels.length} search model configurations`);
console.log(`Testing ${ocrModels.length} ocr model configurations`);

export const streamingModels = testModels.filter((m) =>
	m.providers.some((p: ProviderModelMapping) => p.streaming !== false),
);

export const reasoningModels = testModels.filter((m) =>
	m.providers.some((p: ProviderModelMapping) => p.reasoning === true),
);

export const thinkingDisabledForcedToolChoiceModels = testModels.filter((m) =>
	m.providers.some(
		(p: ProviderModelMapping) =>
			p.reasoningEfforts?.includes("none") &&
			(["required", "function"] as const).every((mode) =>
				p.supportedToolChoicesWithThinkingDisabled?.includes(mode),
			),
	),
);

// Efforts are forwarded to providers as-is and rejected when unsupported, so
// tests must send an effort the mapping declares. Prefers "medium" and falls
// back to the strongest declared tier.
export function getSupportedReasoningEffort(
	providers: ProviderModelMapping[] | undefined,
): ReasoningEffort {
	const efforts = providers?.find(
		(p) => p.reasoning === true,
	)?.reasoningEfforts;
	if (!efforts || efforts.includes("medium")) {
		return "medium";
	}
	for (const effort of ["high", "low", "minimal", "xhigh", "max"] as const) {
		if (efforts.includes(effort)) {
			return effort;
		}
	}
	return "medium";
}

// One test case per (reasoning model, declared effort) so every effort tier a
// mapping declares via `reasoningEfforts` is exercised against the endpoint.
// Only expanded in FULL_MODE — it multiplies each mapping by its effort count.
export const reasoningEffortModels = fullMode
	? reasoningModels.flatMap((m) =>
			(
				m.providers.find((p: ProviderModelMapping) => p.reasoning === true)
					?.reasoningEfforts ?? []
			).map((effort) => ({ model: m.model, effort })),
		)
	: [];

/**
 * One case per (provider mapping, reasoning mode) the catalogue declares in
 * `reasoningModes`, so a mapping that accepts `reasoning.mode` (e.g. OpenAI
 * Pro) is exercised against the real upstream. Provider-pinned entries only:
 * the modes are a per-mapping property.
 */
export const reasoningModeModels = fullMode
	? testModels.flatMap((m) =>
			m.originalModel
				? m.providers.flatMap((p: ProviderModelMapping) =>
						(p.reasoningModes ?? []).map((mode) => ({ model: m.model, mode })),
					)
				: [],
		)
	: [];

export const verbosityModels = testModels.filter((m) =>
	m.providers.some((p: ProviderModelMapping) => p.verbosity === true),
);

/**
 * One case per (provider mapping, service tier) the catalogue declares, so a
 * mapping that opts into Flex/Priority is exercised against the real upstream.
 * Only provider-pinned entries are used — the tier is a per-mapping property,
 * and the tests pin the provider with x-no-fallback so an upstream that rejects
 * the tier surfaces instead of falling back.
 */
export const serviceTierModels = testModels.flatMap((m) =>
	m.originalModel
		? m.providers.flatMap((p: ProviderModelMapping) =>
				getSupportedServiceTiers(
					m.originalModel as string,
					p.providerId,
					p.region ?? null,
				).map((tier) => ({
					model: m.model,
					serviceTier: tier.id,
					multiplier: tier.multiplier,
					mapping: p,
				})),
			)
		: [],
);

export const streamingReasoningModels = reasoningModels.filter((m) =>
	m.providers.some((p: ProviderModelMapping) => p.streaming !== false),
);

export const toolCallModels = testModels
	.filter((m) =>
		m.providers.some((p: ProviderModelMapping) => p.tools === true),
	)
	// Exclude novita/minimax-m2.1 due to model variability in tool calling
	.filter((m) => m.model !== "novita/minimax-m2.1");

export const streamingToolCallModels = toolCallModels.filter((m) =>
	m.providers.some((p: ProviderModelMapping) => p.streaming !== false),
);

export const imageModels = testModels.filter((m) => {
	const model = models.find((mo) => m.originalModel === mo.id);
	return (model as ModelDefinition).output?.includes("image");
});

export const streamingImageModels = imageModels.filter((m) =>
	m.providers.some((p: ProviderModelMapping) => p.streaming !== false),
);

// Mappings without native search get gateway-run search, the same for every
// model, so one text model per provider covers it.
export const gatewayWebSearchModels = testModels.filter((m, i, all) => {
	const isGatewaySearched = (o: (typeof all)[number]) =>
		o.providers.length === 1 &&
		usesGatewayWebSearch(o.providers[0]) &&
		!imageModels.includes(o);
	return (
		isGatewaySearched(m) &&
		all.findIndex(
			(o) =>
				isGatewaySearched(o) &&
				o.providers[0].providerId === m.providers[0].providerId,
		) === i
	);
});

export const webSearchModels = [
	...testModels.filter((m) =>
		m.providers.some((p: ProviderModelMapping) => p.webSearch === true),
	),
	...gatewayWebSearchModels,
];

export const streamingWebSearchModels = webSearchModels.filter((m) =>
	m.providers.some((p: ProviderModelMapping) => p.streaming !== false),
);

export const jsonOutputModels = testModels.filter((m) =>
	m.providers.some((p: ProviderModelMapping) => p.jsonOutput === true),
);

export const streamingJsonOutputModels = jsonOutputModels.filter((m) =>
	m.providers.some((p: ProviderModelMapping) => p.streaming !== false),
);

export const jsonSchemaOutputModels = testModels.filter((m) =>
	m.providers.some((p: ProviderModelMapping) => p.jsonOutputSchema === true),
);

export const streamingJsonSchemaOutputModels = jsonSchemaOutputModels.filter(
	(m) => m.providers.some((p: ProviderModelMapping) => p.streaming !== false),
);

export async function createProviderKey(
	provider: string,
	token: string,
	keyType: "api-keys" | "credits" = "api-keys",
	baseUrl?: string,
	options?: ProviderKeyOptions,
) {
	const keyId =
		keyType === "credits" ? `env-${provider}` : `provider-key-${provider}`;
	await db
		.insert(tables.providerKey)
		.values({
			id: keyId,
			...encryptProviderKeyForStorage(token, keyId, "org-id"),
			provider: provider.replace("env-", ""), // Remove env- prefix for the provider field
			organizationId: "org-id",
			baseUrl,
			options,
		})
		.onConflictDoUpdate({
			target: tables.providerKey.id,
			set: {
				...encryptProviderKeyForStorage(token, keyId, "org-id"),
				baseUrl,
				options,
			},
		});
}

export function validateResponse(json: any) {
	expect(json).toHaveProperty("choices.[0].message.content");

	expect(json).toHaveProperty("usage.prompt_tokens");
	expect(json).toHaveProperty("usage.completion_tokens");
	expect(json).toHaveProperty("usage.total_tokens");
}

export async function validateLogByRequestId(requestId: string) {
	const log = await waitForLogByRequestId(requestId);

	if (logMode) {
		console.log("log", JSON.stringify(log, null, 2));
	}

	expect(log.usedProvider).toBeTruthy();
	expect(log.errorDetails).toBeNull();
	expect(log.finishReason).not.toBeNull();
	expect(log.unifiedFinishReason).not.toBeNull();
	expect(log.unifiedFinishReason).toBeTruthy();
	expect(log.usedModel).toBeTruthy();
	expect(log.requestedModel).toBeTruthy();

	return log;
}

export async function beforeAllHook() {
	await clearCache({ keepLogQueue: true });

	// Set up shared test data that all tests can use - use ON CONFLICT DO NOTHING to avoid duplicate key errors
	await db
		.insert(tables.user)
		.values({
			id: "user-id",
			name: "user",
			email: "user",
		})
		.onConflictDoNothing();

	await db
		.insert(tables.organization)
		.values({
			id: "org-id",
			name: "Test Organization",
			billingEmail: "user@test.com",
			plan: e2eOrgPlan,
			retentionLevel: "retain",
			credits: "100",
		})
		.onConflictDoUpdate({
			target: tables.organization.id,
			set: {
				retentionLevel: "retain",
				plan: e2eOrgPlan,
				credits: "100",
			},
		});

	await db
		.insert(tables.userOrganization)
		.values({
			id: "user-org-id",
			userId: "user-id",
			organizationId: "org-id",
		})
		.onConflictDoNothing();

	await db
		.insert(tables.project)
		.values({
			id: "project-id",
			name: "Test Project",
			organizationId: "org-id",
			mode: "api-keys",
		})
		.onConflictDoNothing();

	await db
		.insert(tables.apiKey)
		.values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		})
		.onConflictDoNothing();

	// Set up provider keys for all providers
	for (const provider of providers) {
		const envVarName = getProviderEnvVar(provider.id);
		const envVarValue = envVarName ? process.env[envVarName] : undefined;
		const baseUrlEnvName =
			(provider.env.required as Record<string, string | undefined>).baseUrl ??
			(provider.env.optional as Record<string, string | undefined> | undefined)
				?.baseUrl;
		const baseUrlValue = baseUrlEnvName
			? process.env[baseUrlEnvName]
			: undefined;
		const providerOptions = providerEnvOptionsForTests(provider.id);
		if (envVarValue) {
			await createProviderKey(
				provider.id,
				envVarValue,
				"api-keys",
				baseUrlValue,
				providerOptions,
			);
			await createProviderKey(
				provider.id,
				envVarValue,
				"credits",
				baseUrlValue,
				providerOptions,
			);
		}
	}
}

function providerEnvOptionsForTests(
	providerId: string,
): ProviderKeyOptions | undefined {
	if (providerId === "azure" && process.env.LLM_AZURE_RESOURCE) {
		return { azure_resource: process.env.LLM_AZURE_RESOURCE };
	}
	if (providerId === "alibaba") {
		// BYOK keys never read env vars at request time, so a workspace-scoped
		// region (Frankfurt) is only reachable when the seeded key carries the
		// workspace id the way a real credential would.
		const workspaceId = getRegionScopedProviderEnvValue(
			"alibaba",
			"workspaceId",
			"eu-frankfurt",
		);
		return workspaceId ? { alibaba_workspace_id: workspaceId } : undefined;
	}
	if (providerId === "google-vertex" && process.env.LLM_GOOGLE_CLOUD_PROJECT) {
		// Without a project the API key falls back to the project-less express
		// path, which Google pins to us-central1; global-only models 404 there.
		return { google_vertex_project_id: process.env.LLM_GOOGLE_CLOUD_PROJECT };
	}
	if (
		providerId === "azure-anthropic" &&
		process.env.LLM_AZURE_ANTHROPIC_RESOURCE
	) {
		return {
			azure_anthropic_resource: process.env.LLM_AZURE_ANTHROPIC_RESOURCE,
		};
	}
	if (providerId === "cloudflare" && process.env.LLM_CLOUDFLARE_ACCOUNT_ID) {
		return { cloudflare_account_id: process.env.LLM_CLOUDFLARE_ACCOUNT_ID };
	}
	return undefined;
}

export async function beforeEachHook() {
	await clearCache({ keepLogQueue: true });
}

describe("e2e", getConcurrentTestOptions(), () => {
	it("empty", () => {
		expect(true).toBe(true);
	});
});
