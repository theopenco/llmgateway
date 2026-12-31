import { isDeepStrictEqual } from "node:util";

import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { isUniqueViolation } from "@/lib/airside-access.js";
import {
	type AirsideRequester,
	archiveListingFilings,
	archivePriceFiling,
	finishApproval,
	preserveListingHistory,
	priceSnapshot,
	recordRelistRequest,
	relistHistory,
	requesterFields,
	settleApprovalHistory,
	syncInitialFilingMetadata,
} from "@/lib/airside-approval-records.js";
import { fileProviderKey } from "@/lib/airside-carrier-keys.js";
import {
	assertListingContextSize,
	assertListingMaxOutput,
} from "@/lib/airside-context-size.js";
import {
	assertDecisionMetadataEdit,
	assertDecisionPricing,
	assertDecisionProvider,
	assertListingKind,
	DECISION_LISTING_CHAT_FIELDS,
} from "@/lib/airside-decisions.js";
import { delistAirsideListing } from "@/lib/airside-delist.js";
import { AirsideError } from "@/lib/airside-errors.js";
import {
	filingSchema,
	type PriceFilingRow,
	pricingSchema,
	serializeFiling,
} from "@/lib/airside-filings.js";
import {
	assertNoCatalogueImageLimit,
	imageLimitSchema,
	serializeImageLimit,
	setCarrierImageLimit,
} from "@/lib/airside-image-limit.js";
import {
	type AirsideModelMetadataInput,
	currentMetadataFor,
	diffMetadataChanges,
	listingMetadataSnapshot,
	pickMetadataChanges,
	positiveInteger,
	quantizationValue,
	REASONING_EFFORT_VALUES,
	supportedToolChoicesValue,
	webSearchFormatValue,
} from "@/lib/airside-metadata.js";
import { effectiveClaimKind } from "@/lib/airside-profile.js";
import { lockRelistableListing } from "@/lib/airside-relist.js";
import {
	assertVerificationCredentialCurrent,
	buildVerificationTarget,
	type CapabilityOverrides,
	declaresPromptCaching,
	enqueueModelVerification,
	listingDeclaresPromptCaching,
	modelVerificationSchema,
	type ModelVerificationRow,
	pendingFiledCapabilities,
	pickCapabilities,
	resolveVerificationCredential,
	serializeVerification,
	verificationTargetCovers,
	verificationTargetsMatch,
} from "@/lib/model-verification.js";
import { notifyAirsideFiling } from "@/utils/discord.js";

import {
	DAILY_MODEL_VERIFICATION_PREFIX,
	hasMessageContentVerification,
	hasPostQuantumTlsVerification,
	isFullVerification,
	requiresInlineImages,
	setAirsideModelServing,
	staticCatalogueHasActiveMapping,
	syncAirsideModelMetadata,
	updateAirsideMappingPrices,
} from "@llmgateway/actions";
import { and, cdb, db, desc, eq, sql, tables } from "@llmgateway/db";
import {
	listingModelIdProblem,
	PROVIDER_API_FORMATS,
} from "@llmgateway/models";

import type { AirsidePreviewCheck } from "@/vars.js";
import type { CatalogueTransaction } from "@llmgateway/actions";
import type {
	ProviderModelVerificationTarget,
	SQLWrapper,
} from "@llmgateway/db";

const reasoningEffortsValue = z.array(z.enum(REASONING_EFFORT_VALUES)).max(7);
const providerApiFormatValue = z.enum(PROVIDER_API_FORMATS);

export const verificationMappingSchema = z.object({
	providerCompanyId: z.string(),
	providerId: z.string(),
	modelName: z.string().min(1).max(200),
	externalId: z.string().min(1).max(200).optional(),
	apiFormat: providerApiFormatValue.optional(),
	// Serves typed decisions on the carrier's `POST /v1/decisions` instead
	// of chat. Fixed once listed.
	decisions: z.boolean().optional(),
	streaming: z.boolean().optional(),
	vision: z.boolean().optional(),
	audio: z.boolean().optional(),
	tools: z.boolean().optional(),
	supportedToolChoices: supportedToolChoicesValue.nullish(),
	requiresBase64Images: z.boolean().optional(),
	jsonOutput: z.boolean().optional(),
	jsonOutputSchema: z.boolean().optional(),
	reasoning: z.boolean().optional(),
	reasoningMaxTokens: z.boolean().optional(),
	reasoningEfforts: reasoningEffortsValue.nullish(),
	webSearch: z.boolean().optional(),
	webSearchFormat: webSearchFormatValue.nullish(),
	contextSize: positiveInteger.nullish(),
	maxOutput: positiveInteger.nullish(),
	// Set when the listing declares a cached input price.
	promptCaching: z.boolean().optional(),
});

/** The capability subset a carrier can preflight before saving an edit. */
export const proposedCapabilitiesSchema = z.object({
	streaming: z.boolean().optional(),
	vision: z.boolean().optional(),
	audio: z.boolean().optional(),
	tools: z.boolean().optional(),
	supportedToolChoices: supportedToolChoicesValue.nullish(),
	requiresBase64Images: z.boolean().optional(),
	jsonOutput: z.boolean().optional(),
	jsonOutputSchema: z.boolean().optional(),
	reasoning: z.boolean().optional(),
	reasoningMaxTokens: z.boolean().optional(),
	reasoningEfforts: reasoningEffortsValue.nullish(),
	webSearch: z.boolean().optional(),
	webSearchFormat: webSearchFormatValue.nullish(),
	contextSize: positiveInteger.nullish(),
	maxOutput: positiveInteger.nullish(),
});

/** A new listing, submitted with the preflight it passed. */
export const createListingSchema = z
	.object({
		verificationId: z.string(),

		providerCompanyId: z.string(),
		providerId: z.string(),
		modelName: z.string().min(1).max(200),
		// Defaults to modelName. Immutable once listed.
		externalId: z.string().min(1).max(200).optional(),
		apiFormat: providerApiFormatValue.optional(),
		// Serves typed decisions on `POST /v1/decisions`.
		decisions: z.boolean().optional(),
		displayName: z.string().max(200).optional(),
		description: z.string().max(2000).optional(),
		quantization: quantizationValue.nullish(),
		family: z.string().min(1).max(100),
		contextSize: positiveInteger.optional(),
		maxOutput: positiveInteger.optional(),
		streaming: z.boolean().optional(),
		vision: z.boolean().optional(),
		audio: z.boolean().optional(),
		tools: z.boolean().optional(),
		supportedToolChoices: supportedToolChoicesValue.nullish(),
		requiresBase64Images: z.boolean().optional(),
		jsonOutput: z.boolean().optional(),
		jsonOutputSchema: z.boolean().optional(),
		reasoning: z.boolean().optional(),
		reasoningMaxTokens: z.boolean().optional(),
		reasoningEfforts: reasoningEffortsValue.nullish(),
		webSearch: z.boolean().optional(),
		webSearchFormat: webSearchFormatValue.nullish(),
		maxRpm: positiveInteger.optional(),
		maxRpd: positiveInteger.optional(),
		rateLimitScope: z.enum(["global", "per_org"]).optional(),
		rateLimitMode: z.enum(["strict", "soft"]).optional(),
		pricing: pricingSchema,
		note: z.string().max(1000).optional(),
	})
	.strict();

export const modelSchema = z.object({
	quantization: quantizationValue.nullable(),
	id: z.string(),
	providerCompanyId: z.string(),
	providerId: z.string(),
	modelName: z.string(),
	// The id sent to the provider's API; fixed at registration or import.
	externalId: z.string(),
	apiFormat: providerApiFormatValue,
	// A decision model, served on `/v1/decisions`; fixed at registration.
	decisions: z.boolean(),
	displayName: z.string().nullable(),
	description: z.string().nullable(),
	family: z.string().nullable(),
	contextSize: z.number().nullable(),
	maxOutput: z.number().nullable(),
	streaming: z.boolean(),
	vision: z.boolean(),
	audio: z.boolean(),
	tools: z.boolean(),
	// Accepted tool_choice modes; null = all of them.
	supportedToolChoices: supportedToolChoicesValue.nullable(),
	// Images go upstream as data URLs; the gateway inlines image URLs.
	requiresBase64Images: z.boolean(),
	jsonOutput: z.boolean(),
	jsonOutputSchema: z.boolean(),
	reasoning: z.boolean(),
	reasoningMaxTokens: z.boolean(),
	// Supported unified reasoning_effort tiers; null = unsupported.
	reasoningEfforts: z.array(z.enum(REASONING_EFFORT_VALUES)).nullable(),
	webSearch: z.boolean(),
	webSearchFormat: webSearchFormatValue.nullable(),
	// Carrier-managed request caps; admin rate limits take precedence.
	maxRpm: z.number().nullable(),
	maxRpd: z.number().nullable(),
	// "global" = one counter across all organizations, "per_org" = one each.
	rateLimitScope: z.enum(["global", "per_org"]),
	// "soft" lets a session already pinned to this listing keep it past the cap.
	rateLimitMode: z.enum(["strict", "soft"]),
	status: z.enum(["draft", "active", "rejected", "delisted"]),
	// Set while an active listing is paused by the carrier.
	pausedAt: z.string().nullable(),
	delistedAt: z.string().nullable(),
	delistReason: z.enum(["removed", "claim_revoked", "admin"]).nullable(),
	// Set while a relist request awaits LLM Gateway review.
	relistRequestedAt: z.string().nullable(),
	// The last rejected relist request's review.
	relistReviewedAt: z.string().nullable(),
	relistReviewNote: z.string().nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
	currentPricing: filingSchema.nullable(),
	pendingFiling: filingSchema.nullable(),
	latestVerification: modelVerificationSchema.nullable(),
	// Images one chat request may carry.
	imageLimit: imageLimitSchema,
	inferenceProof: z
		.object({
			status: z.enum(tables.INFERENCE_PROOF_STATUSES),
			checkpoint: z.string(),
			commitment: z.string(),
			probeCount: z.number(),
			createdAt: z.string(),
			proofLatencyMs: z.number().nullable(),
			passed: z.number(),
			total: z.number(),
		})
		.nullable(),
});

export type DraftModelRow = typeof tables.providerDraftModel.$inferSelect;

function verificationTarget(
	body: z.infer<typeof verificationMappingSchema>,
): ProviderModelVerificationTarget {
	return buildVerificationTarget(body);
}

/**
 * The target for a listing's own row, optionally with the capabilities a
 * carrier is proposing but has not filed yet. The pair (provider, model,
 * upstream id, protocol) always comes from the row — only capabilities differ.
 */
function draftVerificationTarget(
	model: DraftModelRow,
	proposed: CapabilityOverrides = {},
	promptCaching = false,
): ProviderModelVerificationTarget {
	// `null` is a meaningful proposal for the list-valued fields ("no
	// restriction" / "parameter unsupported"), so they fall back on undefined
	// only, not on nullish.
	return verificationTarget({
		providerCompanyId: model.providerCompanyId,
		providerId: model.providerId,
		modelName: model.modelName,
		externalId: model.externalId,
		apiFormat: model.apiFormat,
		decisions: model.decisions,
		streaming: proposed.streaming ?? model.streaming,
		vision: proposed.vision ?? model.vision,
		audio: proposed.audio ?? model.audio,
		tools: proposed.tools ?? model.tools,
		supportedToolChoices:
			proposed.supportedToolChoices === undefined
				? model.supportedToolChoices
				: proposed.supportedToolChoices,
		requiresBase64Images:
			proposed.requiresBase64Images ?? model.requiresBase64Images,
		jsonOutput: proposed.jsonOutput ?? model.jsonOutput,
		jsonOutputSchema: proposed.jsonOutputSchema ?? model.jsonOutputSchema,
		reasoning: proposed.reasoning ?? model.reasoning,
		reasoningMaxTokens: proposed.reasoningMaxTokens ?? model.reasoningMaxTokens,
		reasoningEfforts: ((proposed.reasoningEfforts === undefined
			? model.reasoningEfforts
			: proposed.reasoningEfforts) ?? null) as
			(typeof REASONING_EFFORT_VALUES)[number][] | null,
		webSearch: proposed.webSearch ?? model.webSearch,
		webSearchFormat:
			proposed.webSearchFormat === undefined
				? model.webSearchFormat
				: proposed.webSearchFormat,
		contextSize:
			proposed.contextSize === undefined
				? model.contextSize
				: proposed.contextSize,
		maxOutput:
			proposed.maxOutput === undefined ? model.maxOutput : proposed.maxOutput,
		promptCaching,
	});
}

function modelEvidence() {
	return {
		inferenceProofs: {
			where: {
				createdAt: { gte: new Date(Date.now() - 86_400_000) },
			},
			orderBy: { createdAt: "desc" },
			limit: 17,
		},
		modelVerifications: {
			where: {
				RAW: (run: { target: SQLWrapper }) => isFullVerification(run.target),
			},
			orderBy: { createdAt: "desc" },
			limit: 1,
		},
		imageLimitVerification: true,
	} as const;
}
function summarizeInferenceProofs(
	proofs: (typeof tables.providerInferenceProof.$inferSelect)[] = [],
) {
	const cutoff = Date.now() - 4_200_000;
	const latest = proofs[0];
	if (!latest) {
		return null;
	}
	const {
		status,
		checkpoint,
		commitment,
		probeCount,
		createdAt,
		proofLatencyMs,
	} = latest;
	const groups = proofs.filter(
		(p) =>
			p.commitment === commitment &&
			p.checkpoint === checkpoint &&
			p.status !== "pending" &&
			p.completedAt !== null,
	);
	return {
		status:
			status === "pending" && createdAt.getTime() < cutoff
				? ("unavailable" as const)
				: status,
		checkpoint,
		commitment,
		probeCount,
		createdAt: createdAt.toISOString(),
		proofLatencyMs,
		passed: groups.filter((p) => p.status === "passed").length,
		total: groups.length,
	};
}

export function serializeModel(
	row: DraftModelRow & {
		priceFilings?: PriceFilingRow[];
		modelVerifications?: ModelVerificationRow[];
		imageLimitVerification?: ModelVerificationRow | null;
		inferenceProofs?: (typeof tables.providerInferenceProof.$inferSelect)[];
	},
) {
	const filings = [...(row.priceFilings ?? [])].sort(
		(a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
	);
	const approved = filings.find((f) => f.status === "approved");
	const pending = filings.find((f) => f.status === "pending");
	return {
		id: row.id,
		providerCompanyId: row.providerCompanyId,
		providerId: row.providerId,
		modelName: row.modelName,
		externalId: row.externalId,
		apiFormat: row.apiFormat,
		decisions: row.decisions,
		displayName: row.displayName,
		description: row.description,
		quantization: row.quantization,
		family: row.family,
		contextSize: row.contextSize,
		maxOutput: row.maxOutput,
		streaming: row.streaming,
		vision: row.vision,
		audio: row.audio,
		tools: row.tools,
		supportedToolChoices: row.supportedToolChoices ?? null,
		requiresBase64Images: row.requiresBase64Images,
		jsonOutput: row.jsonOutput,
		jsonOutputSchema: row.jsonOutputSchema,
		reasoning: row.reasoning,
		reasoningMaxTokens: row.reasoningMaxTokens,
		reasoningEfforts: (row.reasoningEfforts ?? null) as
			(typeof REASONING_EFFORT_VALUES)[number][] | null,
		webSearch: row.webSearch,
		webSearchFormat: row.webSearchFormat ?? null,
		maxRpm: row.maxRpm,
		maxRpd: row.maxRpd,
		rateLimitScope: row.rateLimitScope,
		rateLimitMode: row.rateLimitMode,
		status: row.status,
		pausedAt: row.pausedAt ? row.pausedAt.toISOString() : null,
		delistedAt: row.delistedAt ? row.delistedAt.toISOString() : null,
		delistReason: row.delistReason,
		relistRequestedAt: row.relistRequestedAt
			? row.relistRequestedAt.toISOString()
			: null,
		relistReviewedAt: row.relistReviewedAt
			? row.relistReviewedAt.toISOString()
			: null,
		relistReviewNote: row.relistReviewNote,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
		currentPricing: approved ? serializeFiling(approved) : null,
		pendingFiling: pending ? serializeFiling(pending) : null,
		imageLimit: serializeImageLimit(row),
		inferenceProof: summarizeInferenceProofs(row.inferenceProofs),
		latestVerification: (() => {
			const latest = [...(row.modelVerifications ?? [])].sort(
				(a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
			)[0];
			return latest ? serializeVerification(latest) : null;
		})(),
	};
}

export async function serializeModelById(row: DraftModelRow) {
	const withRelations = await db.query.providerDraftModel.findFirst({
		where: { id: { eq: row.id } },
		with: {
			priceFilings: { orderBy: { createdAt: "desc", id: "desc" } },
			...modelEvidence(),
		},
	});
	// The fresh row wins: the worker may have settled a test since the write.
	return serializeModel({ ...row, ...withRelations });
}

/** A listing with its test results, optionally only if `providerCompanyId` owns it. */
export async function findListing(id: string, providerCompanyId?: string) {
	const model = await db.query.providerDraftModel.findFirst({
		where: {
			id: { eq: id },
			...(providerCompanyId === undefined
				? {}
				: { providerCompanyId: { eq: providerCompanyId } }),
		},
		with: modelEvidence(),
	});
	if (!model) {
		throw new HTTPException(404, { message: "Model not found" });
	}
	return model;
}

export type Listing = Awaited<ReturnType<typeof findListing>>;

/** The company's listings with their prices and test results. */
export async function findCompanyListings(
	providerCompanyId: string,
	ids?: string[],
) {
	return await db.query.providerDraftModel.findMany({
		where: {
			providerCompanyId: { eq: providerCompanyId },
			...(ids ? { id: { in: ids } } : {}),
		},
		with: {
			priceFilings: { orderBy: { createdAt: "desc", id: "desc" } },
			...modelEvidence(),
		},
		orderBy: { createdAt: "desc" },
	});
}

/** New listings need a catalogue-style model id that is not a virtual alias. */
function assertModelId(modelName: string) {
	const problem = listingModelIdProblem(modelName);
	if (problem) {
		throw new HTTPException(400, { message: problem });
	}
}

/**
 * Gate for anything that puts claims about a model in front of us: the
 * model's latest preflight must have passed and prove `required`. Only claims
 * beyond what the listing already proved need this; narrowing never does.
 * A daily re-check tests the live listing, so it only counts when it covers
 * `required`; otherwise it would shadow the carrier's preflight of an edit.
 */
async function requirePassingPreflight(
	model: DraftModelRow,
	required: ProviderModelVerificationTarget,
	since: Date | null,
	action: string,
) {
	const dailyIds = `${DAILY_MODEL_VERIFICATION_PREFIX}%`;
	const carrierRun = await db.query.providerModelVerification.findFirst({
		where: {
			draftModelId: { eq: model.id },
			id: { notLike: dailyIds },
			RAW: (run) => isFullVerification(run.target),
			...(since ? { createdAt: { gte: since } } : {}),
		},
		orderBy: { createdAt: "desc" },
	});
	const dailyRuns = await db.query.providerModelVerification.findMany({
		columns: { id: true, target: true },
		where: {
			draftModelId: { eq: model.id },
			id: { like: dailyIds },
			...(carrierRun
				? { createdAt: { gt: carrierRun.createdAt } }
				: since
					? { createdAt: { gte: since } }
					: {}),
		},
		orderBy: { createdAt: "desc" },
	});
	const coveringDaily = dailyRuns.find((run) =>
		verificationTargetCovers(run.target, required),
	);
	const latest = coveringDaily
		? await db.query.providerModelVerification.findFirst({
				where: { id: { eq: coveringDaily.id } },
			})
		: carrierRun;
	if (latest?.status === "queued" || latest?.status === "running") {
		throw new AirsideError(
			"preflight_running",
			"A preflight of this model is still running. Wait until it has finished.",
			`Preflight is still running — ${action} once it passes.`,
		);
	}
	if (
		latest?.status !== "passed" ||
		!verificationTargetCovers(latest.target, required) ||
		!hasMessageContentVerification(required, latest.checks) ||
		!hasPostQuantumTlsVerification(latest.checks)
	) {
		throw new AirsideError(
			"preflight_required",
			"Run a preflight of the model with these capabilities and let it pass first.",
			`Run preflight on this model as you are submitting it, and let it pass, before you ${action}.`,
		);
	}
	await assertVerificationCredentialCurrent(latest.target);
}

/** Queues the preflight of a model that is not listed yet. */
export async function queueNewListingPreflight(
	userId: string,
	body: z.infer<typeof verificationMappingSchema> & {
		pricing: z.infer<typeof pricingSchema>;
		providerApiKey?: string;
	},
) {
	assertModelId(body.modelName);
	const claim = await db.query.providerClaim.findFirst({
		where: {
			providerCompanyId: { eq: body.providerCompanyId },
			providerId: { eq: body.providerId },
			status: { eq: "active" },
		},
	});
	if (!claim) {
		throw new AirsideError(
			"provider_not_active",
			"Your company does not run this provider at the moment.",
			"The provider must have an active claim before verification.",
		);
	}
	if (staticCatalogueHasActiveMapping(body.providerId, body.modelName)) {
		throw new AirsideError(
			"model_in_catalogue",
			"Our catalogue already has this model for the provider. Import it in the console.",
			"This provider mapping is already in the catalogue.",
		);
	}
	const duplicate = await db.query.providerDraftModel.findFirst({
		where: {
			providerId: { eq: body.providerId },
			modelName: { eq: body.modelName },
			status: { ne: "delisted" },
		},
		columns: { id: true },
	});
	if (duplicate) {
		throw new AirsideError(
			"model_exists",
			"A model with this ID is already listed for the provider.",
			"A model with this name is already listed for the provider.",
		);
	}
	assertDecisionProvider(body.providerId, body.decisions ?? false);
	await assertListingKind(body.modelName, body.decisions ?? false);
	const target = { ...verificationTarget(body), pricing: body.pricing };
	if (body.providerApiKey) {
		if (effectiveClaimKind(claim) !== "custom" || claim.providerKeyId) {
			throw new HTTPException(400, {
				message:
					"A provider key is already configured — replace it under Settings.",
			});
		}
		await cdb.transaction(async (tx) => {
			await fileProviderKey(tx, claim, body.providerApiKey!, userId);
		});
		const refreshed = await db.query.providerClaim.findFirst({
			where: { id: { eq: claim.id } },
		});
		claim.pendingProviderKeyId = refreshed!.pendingProviderKeyId;
	}
	await resolveVerificationCredential(target, claim);
	let verification: ModelVerificationRow;
	try {
		verification = await db.transaction(async (tx) => {
			await tx
				.select({ id: tables.providerCompany.id })
				.from(tables.providerCompany)
				.where(eq(tables.providerCompany.id, body.providerCompanyId))
				.for("update")
				// A cached read would skip the row lock entirely.
				.$withCache(false);
			const activeVerifications =
				await tx.query.providerModelVerification.findMany({
					where: {
						providerCompanyId: { eq: body.providerCompanyId },
						status: { in: ["queued", "running"] },
					},
					columns: { target: true },
				});
			if (
				activeVerifications.some((active) =>
					verificationTargetsMatch(active.target, target),
				)
			) {
				throw new AirsideError(
					"preflight_running",
					"A preflight of this model is still running. Wait until it has finished.",
					"This model verification is already in progress.",
				);
			}
			return await enqueueModelVerification(
				{
					providerCompanyId: body.providerCompanyId,
					target,

					requestedBy: userId,
				},
				tx,
			);
		});
	} catch (error) {
		if (isUniqueViolation(error)) {
			throw new AirsideError(
				"preflight_running",
				"A preflight of this model is still running. Wait until it has finished.",
				"This model verification is already in progress.",
			);
		}
		throw error;
	}
	return serializeVerification(verification);
}

/** Queues a preflight of a listing, optionally with capabilities it would gain. */
export async function queueListingPreflight(
	userId: string,
	model: DraftModelRow,
	proposed?: z.infer<typeof proposedCapabilitiesSchema>,
) {
	// Delisted models verify too: a passing run is what relisting requires.
	if (model.status === "delisted" && proposed) {
		throw new AirsideError(
			"model_delisted",
			"A delisted model is tested as it was listed. Leave out `proposed`.",
			"A delisted model is verified as it was listed.",
		);
	}
	const claim = await db.query.providerClaim.findFirst({
		where: {
			providerCompanyId: { eq: model.providerCompanyId },
			providerId: { eq: model.providerId },
			status: { eq: "active" },
		},
	});
	if (!claim) {
		throw new AirsideError(
			"provider_not_active",
			"Your company does not run this provider at the moment.",
			"The provider must have an active claim before verification.",
		);
	}
	// Without an explicit proposal, verify what the listing currently claims —
	// including a capability edit still awaiting review.
	const target = draftVerificationTarget(
		model,
		{
			...(await pendingFiledCapabilities(model.id)),
			...proposed,
		},
		await listingDeclaresPromptCaching(model.id),
	);
	await resolveVerificationCredential(target, claim);
	let verification: ModelVerificationRow;
	try {
		verification = await enqueueModelVerification({
			providerCompanyId: model.providerCompanyId,
			draftModelId: model.id,
			target,

			requestedBy: userId,
		});
	} catch (error) {
		if (isUniqueViolation(error)) {
			throw new AirsideError(
				"preflight_running",
				"A preflight of this model is still running. Wait until it has finished.",
				"A verification for this mapping is already in progress.",
			);
		}
		throw error;
	}
	return serializeVerification(verification);
}

/** Drafts a listing and files its launch prices for approval. */
export async function createListing(
	requester: AirsideRequester,
	body: z.infer<typeof createListingSchema>,
) {
	assertModelId(body.modelName);
	const claim = await db.query.providerClaim.findFirst({
		where: {
			providerCompanyId: { eq: body.providerCompanyId },
			providerId: { eq: body.providerId },
			status: { in: ["pending", "active"] },
		},
	});
	if (!claim) {
		throw new AirsideError(
			"provider_not_active",
			"Your company does not run this provider at the moment.",
			"This provider is not claimed by the company.",
		);
	}
	if (claim.status !== "active") {
		throw new AirsideError(
			"provider_not_active",
			"Your company does not run this provider at the moment.",
			"This carrier claim is still under review — models can be listed once it is approved.",
		);
	}

	if (staticCatalogueHasActiveMapping(body.providerId, body.modelName)) {
		throw new AirsideError(
			"model_in_catalogue",
			"Our catalogue already has this model for the provider. Import it in the console.",
			"This model is already in the LLM Gateway catalogue for the provider — import your catalogue models instead of re-listing them.",
		);
	}

	const duplicate = await db.query.providerDraftModel.findFirst({
		where: {
			providerId: { eq: body.providerId },
			modelName: { eq: body.modelName },
			status: { ne: "delisted" },
		},
	});
	if (duplicate) {
		throw new AirsideError(
			"model_exists",
			"A model with this ID is already listed for the provider.",
			"A model with this name is already listed for the provider.",
		);
	}
	assertDecisionProvider(body.providerId, body.decisions ?? false);
	await assertListingKind(body.modelName, body.decisions ?? false);
	assertDecisionPricing(body.decisions ?? false, body.pricing);
	await assertListingContextSize(
		body.modelName,
		body.providerId,
		body.contextSize,
	);
	assertListingMaxOutput(body.modelName, body.maxOutput, body.contextSize);
	const verification = await db.query.providerModelVerification.findFirst({
		where: { id: { eq: body.verificationId } },
	});
	if (
		!verification ||
		verification.providerCompanyId !== body.providerCompanyId ||
		verification.draftModelId !== null
	) {
		throw new AirsideError(
			"not_found",
			"Preflight not found",
			"Verification not found for this new mapping.",
		);
	}
	if (verification.status !== "passed") {
		throw new AirsideError(
			"preflight_required",
			"The preflight has not passed. Submit the model once its `status` is `passed`.",
			"The mapping must pass verification before it can be submitted.",
		);
	}
	if (verification.submittedAt) {
		throw new AirsideError(
			"preflight_used",
			"This preflight was already used to submit a model. Run a new one.",
			"This verification has already been used.",
		);
	}
	// A cached input price is a claim the preflight has to prove.
	const target = verificationTarget({
		...body,
		promptCaching: declaresPromptCaching(body.pricing),
	});
	if (
		!verificationTargetsMatch(verification.target, target) ||
		!hasMessageContentVerification(target, verification.checks) ||
		!hasPostQuantumTlsVerification(verification.checks)
	) {
		throw new AirsideError(
			"preflight_mismatch",
			"The preflight tested other capabilities or caching. Run one with the values you submit.",
			"The mapping changed after verification. Run verification again.",
		);
	}
	await assertVerificationCredentialCurrent(verification.target);

	// cdb: the gateway caches airside model lookups; writes must invalidate.
	const created = await cdb
		.transaction(async (tx) => {
			const [model] = await tx
				.insert(tables.providerDraftModel)
				.values({
					providerCompanyId: body.providerCompanyId,
					providerId: body.providerId,
					modelName: body.modelName,
					externalId: body.externalId ?? body.modelName,
					apiFormat: body.apiFormat ?? "openai-chat-completions",
					displayName: body.displayName ?? null,
					description: body.description ?? null,
					quantization: body.quantization ?? null,
					family: body.family,
					contextSize: body.contextSize ?? null,
					maxOutput: body.maxOutput ?? null,
					streaming: body.streaming ?? true,
					vision: body.vision ?? false,
					audio: body.audio ?? false,
					tools: body.tools ?? false,
					supportedToolChoices: body.supportedToolChoices ?? null,
					// Also set when the preflight ran inline-only or its vision
					// check saw an image URL refused: neither proved URLs work.
					requiresBase64Images:
						!body.decisions &&
						(body.requiresBase64Images === true ||
							verification.target.requiresBase64Images === true ||
							requiresInlineImages(verification.checks)),
					jsonOutput: body.jsonOutput ?? false,
					jsonOutputSchema: body.jsonOutputSchema ?? false,
					reasoning: body.reasoning ?? false,
					reasoningMaxTokens: body.reasoningMaxTokens ?? false,
					reasoningEfforts: body.reasoningEfforts ?? null,
					webSearch: body.webSearch ?? false,
					webSearchFormat: body.webSearchFormat ?? null,
					maxRpm: body.maxRpm ?? null,
					maxRpd: body.maxRpd ?? null,
					rateLimitScope: body.rateLimitScope ?? "global",
					rateLimitMode: body.rateLimitMode ?? "strict",
					createdBy: requester.userId,
					...(body.decisions
						? {
								decisions: true,
								apiFormat: "openai-chat-completions" as const,
								...DECISION_LISTING_CHAT_FIELDS,
							}
						: {}),
				})
				.returning();
			const [filing] = await tx
				.insert(tables.providerPriceFiling)
				.values({
					draftModelId: model.id,
					providerCompanyId: body.providerCompanyId,
					kind: "initial",
					metadata: listingMetadataSnapshot(model),
					inputPrice: body.pricing.inputPrice,
					outputPrice: body.pricing.outputPrice,
					cachedInputPrice: body.pricing.cachedInputPrice ?? null,
					requestPrice: body.pricing.requestPrice ?? null,
					regionPrices: body.pricing.regionPrices?.length
						? body.pricing.regionPrices
						: null,
					...(await requesterFields(tx, requester)),
					note: body.note ?? null,
				})
				.returning();
			const submittedAt = new Date();
			const consumed = await tx
				.update(tables.providerModelVerification)
				.set({ draftModelId: model.id, submittedAt })
				.where(
					and(
						eq(tables.providerModelVerification.id, verification.id),
						eq(tables.providerModelVerification.status, "passed"),
						sql`${tables.providerModelVerification.submittedAt} IS NULL`,
					),
				)
				.returning({ id: tables.providerModelVerification.id });
			if (consumed.length === 0) {
				throw new AirsideError(
					"preflight_used",
					"This preflight was already used to submit a model. Run a new one.",
					"This verification has already been used.",
				);
			}
			return {
				...model,
				priceFilings: [filing],
				modelVerifications: [
					{ ...verification, draftModelId: model.id, submittedAt },
				],
			};
		})
		.catch((err: unknown) => {
			// The partial unique index on live (provider, model) rows backstops
			// the pre-check against a concurrent create.
			if (isUniqueViolation(err)) {
				throw new AirsideError(
					"model_exists",
					"A model with this ID is already listed for the provider.",
					"A model with this name is already listed for the provider.",
				);
			}
			throw err;
		});

	await Promise.all([
		notifyAirsideFiling({
			kind: "initial",
			id: created.priceFilings[0].id,
			providerId: created.providerId,
			modelName: created.modelName,
		}),
	]);
	return serializeModel(created);
}

/**
 * Changes a listing's metadata: a draft in place, a live listing through a
 * filing that an admin approves.
 */
export async function updateListing(
	requester: AirsideRequester,
	model: Listing,
	body: AirsideModelMetadataInput,
	beforeUpdate?: AirsidePreviewCheck<"metadata">,
) {
	const { id } = model;
	async function checkStatus(tx: CatalogueTransaction) {
		const listing = tables.providerDraftModel;
		const [locked] = await tx
			.select({ status: listing.status })
			.from(listing)
			.where(eq(listing.id, id))
			.for("update")
			.$withCache(false);
		if (!locked) {
			throw new HTTPException(404, { message: "Model not found" });
		}
		await beforeUpdate?.(tx, locked);
		if (locked.status !== model.status) {
			throw new AirsideError(
				"conflict",
				"The listing changed while you were editing. Reload and try again.",
			);
		}
	}
	if (model.status === "delisted") {
		throw new AirsideError(
			"model_delisted",
			"A delisted model cannot be changed. Request a relist first.",
			"Delisted models cannot be edited.",
		);
	}
	const changes = pickMetadataChanges(body);
	const updates = diffMetadataChanges(model, changes);
	assertDecisionMetadataEdit(model.decisions, updates);
	// Any edit must leave the listing with an acceptable window, so listings
	// filed before the check get fixed the next time they change.
	if (Object.keys(updates).length > 0) {
		const contextSize =
			"contextSize" in updates ? updates.contextSize : model.contextSize;
		await assertListingContextSize(
			model.modelName,
			model.providerId,
			contextSize,
		);
		assertListingMaxOutput(
			model.modelName,
			"maxOutput" in updates ? updates.maxOutput : model.maxOutput,
			contextSize,
		);
	}
	// Claiming more than the listing does — a new capability, a higher
	// limit, extra modes — needs a passing preflight of the edit. The review
	// can rerun it; narrowing and non-capability edits need none.
	const required = draftVerificationTarget(model, pickCapabilities(updates));
	if (!verificationTargetCovers(draftVerificationTarget(model), required)) {
		await requirePassingPreflight(model, required, null, "save");
	}
	if (model.status === "active") {
		// Live listings only change through review: file the diff alongside
		// the current prices so the filing row is self-describing.
		const filings = await db.query.providerPriceFiling.findMany({
			where: { draftModelId: { eq: id } },
			orderBy: { createdAt: "desc" },
		});
		const pending = filings.find((f) => f.status === "pending");
		if (pending && pending.kind !== "metadata") {
			throw new AirsideError(
				"filing_pending",
				"A filing for this model is already under review. Wait for our decision.",
				"A fare filing for this model is already pending review.",
			);
		}
		// A new save replaces the pending change rather than queueing behind
		// it; saving the live values back withdraws it.
		if (Object.keys(updates).length === 0) {
			if (pending && Object.keys(changes).length > 0) {
				const withdrawn = await cdb.transaction(async (tx) => {
					if (beforeUpdate) {
						await checkStatus(tx);
					}
					const [deleted] = await tx
						.delete(tables.providerPriceFiling)
						.where(
							and(
								eq(tables.providerPriceFiling.id, pending.id),
								eq(tables.providerPriceFiling.status, "pending"),
							),
						)
						.returning();
					if (deleted) {
						await archivePriceFiling(tx, model, deleted, requester);
					}
					return deleted;
				});
				if (!withdrawn) {
					throw new AirsideError(
						"conflict",
						"We decided on the open filing while your request ran. Read the model again and retry.",
						"The pending change was reviewed in the meantime — reload and edit again.",
					);
				}
				return serializeModel({
					...model,
					priceFilings: filings.filter((f) => f.id !== pending.id),
				});
			}
			if (beforeUpdate) {
				await cdb.transaction(checkStatus);
			}
			return serializeModel({ ...model, priceFilings: filings });
		}
		const current = filings.find((f) => f.status === "approved");
		if (!current) {
			throw new AirsideError(
				"no_approved_prices",
				"This model has no approved prices yet.",
				"This listing has no approved pricing to file against.",
			);
		}
		if (pending) {
			const [replaced] = await cdb.transaction(async (tx) => {
				if (beforeUpdate) {
					await checkStatus(tx);
				}
				const [prior] = await tx
					.select()
					.from(tables.providerPriceFiling)
					.where(
						and(
							eq(tables.providerPriceFiling.id, pending.id),
							eq(tables.providerPriceFiling.status, "pending"),
						),
					)
					.for("update")
					.$withCache(false);
				if (!prior) {
					return [];
				}
				if (isDeepStrictEqual(prior.metadata, updates)) {
					return [prior];
				}
				await tx
					.delete(tables.providerPriceFiling)
					.where(eq(tables.providerPriceFiling.id, prior.id));
				await archivePriceFiling(tx, model, prior, requester);
				return await tx
					.insert(tables.providerPriceFiling)
					.values({
						...priceSnapshot(prior),
						draftModelId: id,
						providerCompanyId: model.providerCompanyId,
						kind: "metadata",
						metadata: updates,
						historyOldValue: { ...currentMetadataFor(model, updates) },
						...(await requesterFields(tx, requester)),
					})
					.returning();
			});
			if (!replaced) {
				throw new AirsideError(
					"conflict",
					"We decided on the open filing while your request ran. Read the model again and retry.",
					"The pending change was reviewed in the meantime — reload and edit again.",
				);
			}
			if (replaced.id !== pending.id) {
				await notifyAirsideFiling({
					kind: "metadata",
					id: replaced.id,
					providerId: model.providerId,
					modelName: model.modelName,
				});
			}
			return serializeModel({
				...model,
				priceFilings: filings.map((f) => (f.id === pending.id ? replaced : f)),
			});
		}
		const insert = async (
			target: Pick<CatalogueTransaction, "insert" | "select">,
		) =>
			await target
				.insert(tables.providerPriceFiling)
				.values({
					draftModelId: id,
					providerCompanyId: model.providerCompanyId,
					kind: "metadata",
					inputPrice: current.inputPrice,
					outputPrice: current.outputPrice,
					cachedInputPrice: current.cachedInputPrice,
					requestPrice: current.requestPrice,
					regionPrices: current.regionPrices,
					metadata: updates,
					historyOldValue: { ...currentMetadataFor(model, updates) },
					...(await requesterFields(target, requester)),
				})
				.returning()
				.catch((err: unknown) => {
					if (isUniqueViolation(err)) {
						throw new AirsideError(
							"filing_pending",
							"A filing for this model is already under review. Wait for our decision.",
							"A filing for this model is already pending review.",
						);
					}
					throw err;
				});
		const filing = beforeUpdate
			? await cdb.transaction(async (tx) => {
					await checkStatus(tx);
					return await insert(tx);
				})
			: await insert(db);
		await notifyAirsideFiling({
			kind: "metadata",
			id: filing[0].id,
			providerId: model.providerId,
			modelName: model.modelName,
		});
		return serializeModel({
			...model,
			priceFilings: [...filings, ...filing],
		});
	}
	// An empty diff is a no-op, not a drizzle "No values to set" 500.
	if (Object.keys(updates).length === 0) {
		if (beforeUpdate) {
			await cdb.transaction(checkStatus);
		}
		const unchangedFilings = await db.query.providerPriceFiling.findMany({
			where: { draftModelId: { eq: id } },
		});
		return serializeModel({ ...model, priceFilings: unchangedFilings });
	}
	const updated = await cdb.transaction(async (tx) => {
		await checkStatus(tx);
		const [row] = await tx
			.update(tables.providerDraftModel)
			.set(updates)
			.where(eq(tables.providerDraftModel.id, id))
			.returning();
		if (!row) {
			throw new HTTPException(404, { message: "Model not found" });
		}
		await syncInitialFilingMetadata(tx, row);
		// Active listings mirror non-pricing edits straight into the catalogue.
		await syncAirsideModelMetadata(row, tx);
		return row;
	});
	const filings = await db.query.providerPriceFiling.findMany({
		where: { draftModelId: { eq: id } },
	});
	return serializeModel({
		...model,
		...updated,
		priceFilings: filings,
	});
}

/** Tests and sets how many images one request may carry; null removes the limit. */
export async function updateListingImageLimit(
	userId: string,
	model: DraftModelRow,
	maxChatInputImages: number | null,
	beforeClear?: AirsidePreviewCheck<"image">,
) {
	assertNoCatalogueImageLimit(model.providerId, model.modelName);
	const target = draftVerificationTarget(model);
	if (maxChatInputImages !== null) {
		if (!model.vision || model.decisions) {
			throw new AirsideError(
				"invalid_request",
				"Only chat models with `vision` take an image limit.",
				"Only chat listings with vision take an image limit.",
			);
		}
		const claim = await db.query.providerClaim.findFirst({
			where: {
				providerCompanyId: { eq: model.providerCompanyId },
				providerId: { eq: model.providerId },
				status: { eq: "active" },
			},
		});
		if (!claim) {
			throw new AirsideError(
				"provider_not_active",
				"Your company does not run this provider at the moment.",
				"The provider must have an active claim before verification.",
			);
		}
		await resolveVerificationCredential(target, claim);
	}
	let updated: DraftModelRow;
	try {
		updated = await setCarrierImageLimit(
			model,
			maxChatInputImages,
			target,
			userId,
			beforeClear,
		);
	} catch (error) {
		if (isUniqueViolation(error)) {
			throw new AirsideError(
				"preflight_running",
				"A preflight of this model is still running. Wait until it has finished.",
				"A verification for this mapping is already in progress. Set the limit once it finishes.",
			);
		}
		throw error;
	}
	return await serializeModelById(updated);
}

/** Removes a draft; takes a live listing out of service. */
export async function removeListing(
	requester: AirsideRequester,
	model: DraftModelRow,
	beforeRemove?: (
		tx: CatalogueTransaction,
		status: string | null,
	) => Promise<void>,
) {
	const { id } = model;
	if (model.status === "draft" || model.status === "rejected") {
		await cdb.transaction(async (tx) => {
			const [locked] = await tx
				.select()
				.from(tables.providerDraftModel)
				.where(eq(tables.providerDraftModel.id, id))
				.for("update")
				.$withCache(false);
			await beforeRemove?.(tx, locked?.status ?? null);
			if (
				!locked ||
				(locked.status !== "draft" && locked.status !== "rejected")
			) {
				throw new AirsideError(
					"conflict",
					"The model changed while your request ran. Read it again and retry.",
					"The listing changed in the meantime — reload.",
				);
			}
			await archiveListingFilings(tx, locked, requester);
			await tx
				.delete(tables.providerDraftModel)
				.where(eq(tables.providerDraftModel.id, id));
		});
		return "deleted" as const;
	}
	if (model.status !== "delisted" || beforeRemove) {
		await cdb.transaction(
			async (tx) =>
				await delistAirsideListing(
					tx,
					model,
					"removed",
					requester.userId,
					requester.apiKeyId,
					beforeRemove,
				),
		);
	}
	return "delisted" as const;
}

/** Files a request to return a delisted model to service. */
export async function requestRelist(
	requester: AirsideRequester,
	model: DraftModelRow,
) {
	const { id } = model;
	const row = await cdb.transaction(async (tx) => {
		const { locked } = await lockRelistableListing(
			tx,
			model,
			async (locked) => {
				if (locked.relistRequestedAt) {
					throw new AirsideError(
						"relist_pending",
						"A relist request for this model is already under review.",
					);
				}
				// The endpoint may have changed while the model was off the board.
				await requirePassingPreflight(
					locked,
					draftVerificationTarget(locked),
					locked.delistedAt,
					"request a relist",
				);
			},
		);
		await settleApprovalHistory(tx, relistHistory(locked).subject);
		await preserveListingHistory(tx, locked, "relisting");
		const [requested] = await tx
			.update(tables.providerDraftModel)
			.set({
				relistRequestedAt: new Date(),
				relistRequestedBy: requester.userId,
				relistReviewedAt: null,
				relistReviewNote: null,
			})
			.where(eq(tables.providerDraftModel.id, id))
			.returning();
		await recordRelistRequest(tx, requested, requester);
		return requested;
	});
	await notifyAirsideFiling({
		kind: "relist",
		id: row.id,
		providerId: row.providerId,
		modelName: row.modelName,
	});
	return await serializeModelById(row);
}

export async function withdrawRelistRequest(
	requester: AirsideRequester,
	id: string,
	beforeWithdraw?: AirsidePreviewCheck<"withdraw">,
) {
	const row = await cdb.transaction(async (tx) => {
		const [locked] = await tx
			.select()
			.from(tables.providerDraftModel)
			.where(eq(tables.providerDraftModel.id, id))
			.for("update")
			.$withCache(false);
		await beforeWithdraw?.(tx, {
			requestedAt: locked?.relistRequestedAt?.toISOString() ?? null,
		});
		if (!locked?.relistRequestedAt || locked.status !== "delisted") {
			throw new AirsideError(
				"no_relist_request",
				"This model has no relist request under review.",
			);
		}
		const { subject, prior } = relistHistory(locked);
		await settleApprovalHistory(tx, subject);
		const [updated] = await tx
			.update(tables.providerDraftModel)
			.set({ relistRequestedAt: null, relistRequestedBy: null })
			.where(eq(tables.providerDraftModel.id, id))
			.returning();
		await finishApproval(
			tx,
			subject,
			{
				status: "withdrawn",
				decidedAt: new Date(),
				decisionMode: "withdrawn",
				withdrawnBy: requester.userId,
				withdrawnViaApiKeyId: requester.apiKeyId,
			},
			prior,
		);
		return updated;
	});
	return await serializeModelById(row);
}

/** Takes a live listing out of service, or returns it, without review. */
export async function setListingPaused(
	id: string,
	paused: boolean,
	beforePause?: AirsidePreviewCheck<"pause">,
) {
	// cdb: the gateway caches listing resolution off the mapping table. The
	// row lock serializes against a concurrent approval re-materializing it.
	const updated = await cdb.transaction(async (tx) => {
		const [locked] = await tx
			.select()
			.from(tables.providerDraftModel)
			.where(eq(tables.providerDraftModel.id, id))
			.for("update")
			.$withCache(false);
		if (locked) {
			await beforePause?.(tx, {
				status: locked.status,
				pausedAt: locked.pausedAt?.toISOString() ?? null,
			});
		}
		if (!locked || locked.status !== "active") {
			throw new AirsideError(
				"model_not_active",
				"Only an active model can be paused or resumed.",
				"Only models in service can be paused or resumed.",
			);
		}
		if (!!locked.pausedAt === paused) {
			throw paused
				? new AirsideError("already_paused", "This model is already paused.")
				: new AirsideError("not_paused", "This model is not paused.");
		}
		const [row] = await tx
			.update(tables.providerDraftModel)
			.set({ pausedAt: paused ? new Date() : null })
			.where(eq(tables.providerDraftModel.id, id))
			.returning();
		await setAirsideModelServing(row, !paused, tx);
		return row;
	});
	return await serializeModelById(updated);
}

/** Drops an offered region at once, through a filing that is born approved. */
export async function removeListingRegion(
	requester: AirsideRequester,
	model: DraftModelRow,
	region: string,
	beforeRemove?: (
		tx: CatalogueTransaction,
		current: PriceFilingRow | undefined,
		status?: DraftModelRow["status"],
	) => Promise<void>,
) {
	const { id } = model;
	// cdb: the gateway caches these tables for listing resolution. The model
	// row is locked so a concurrent filing or second region removal serializes
	// behind this write instead of resurrecting the removed region from a
	// stale read of the approved filing.
	const filingId = await cdb.transaction(async (tx) => {
		const [locked] = await tx
			.select()
			.from(tables.providerDraftModel)
			.where(eq(tables.providerDraftModel.id, id))
			.for("update")
			// A cached read would skip the row lock entirely.
			.$withCache(false);
		if (locked && locked.status !== "active") {
			await beforeRemove?.(tx, undefined, locked.status);
		}
		if (!locked || locked.status !== "active") {
			throw new AirsideError(
				"model_not_active",
				"Only an active model can drop a region.",
				"Only active listings can drop a region — edit the pending filing instead.",
			);
		}
		const filings = await tx
			.select()
			.from(tables.providerPriceFiling)
			.where(eq(tables.providerPriceFiling.draftModelId, id))
			.orderBy(desc(tables.providerPriceFiling.createdAt))
			.$withCache(false);
		if (filings.some((filing) => filing.status === "pending")) {
			throw new AirsideError(
				"filing_pending",
				"A filing for this model is already under review. Wait for our decision.",
				"A filing for this model is already pending review.",
			);
		}
		const current = filings.find((filing) => filing.status === "approved");
		const remaining = (current?.regionPrices ?? []).filter(
			(entry) => entry.region !== region,
		);
		await beforeRemove?.(tx, current);
		if (!current || remaining.length === (current.regionPrices ?? []).length) {
			throw new AirsideError(
				"not_found",
				"The model has no prices for this region.",
				"This region is not part of the listing's pricing.",
			);
		}
		const [filing] = await tx
			.insert(tables.providerPriceFiling)
			.values({
				draftModelId: id,
				providerCompanyId: locked.providerCompanyId,
				kind: "update",
				inputPrice: current.inputPrice,
				outputPrice: current.outputPrice,
				cachedInputPrice: current.cachedInputPrice,
				requestPrice: current.requestPrice,
				regionPrices: remaining.length > 0 ? remaining : null,
				historyOldValue: priceSnapshot(current),
				autoApproved: true,
				...(await requesterFields(tx, requester)),
				status: "approved",
				reviewNote: `Auto-approved: region '${region}' removed by the carrier`,
				reviewedAt: new Date(),
			})
			.returning();
		await updateAirsideMappingPrices(locked, filing, tx);
		return filing.id;
	});
	return { model: await serializeModelById(model), filingId };
}
