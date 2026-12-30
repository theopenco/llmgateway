import {
	and,
	eq,
	isNull,
	or,
	providerKeyAllowsModel,
	tables,
} from "@llmgateway/db";

import { providerVerificationCredentialFingerprint } from "./airside-verification-credential.js";
import { narrowManagedKeysToRegion } from "./provider-key/region.js";

import type { db, ProviderModelVerificationTarget } from "@llmgateway/db";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface AirsideProofBinding {
	proofMappingId: string;
	providerKeyId: string;
	target: Pick<
		ProviderModelVerificationTarget,
		"providerId" | "modelName" | "externalId" | "credentialFingerprint"
	>;
}

export async function lockAirsideProofDeployment(
	tx: Transaction,
	{ proofMappingId, providerKeyId, target }: AirsideProofBinding,
) {
	const {
		model,
		provider,
		providerDraftModel: listing,
		providerClaim: carrier,
		providerKey: key,
		modelProviderMapping: mapping,
	} = tables;
	const [current] = await tx
		.select({
			key,
			output: model.output,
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
		.innerJoin(model, eq(model.id, mapping.modelId))
		.innerJoin(provider, eq(provider.id, mapping.providerId))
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
				eq(mapping.decisions, false),
				or(
					isNull(mapping.apiFormat),
					eq(mapping.apiFormat, "openai-chat-completions"),
				),
				eq(model.status, "active"),
				eq(provider.status, "active"),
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
		!current.output.includes("text") ||
		!providerKeyAllowsModel(current.key.allowedModels, target.modelName) ||
		!narrowManagedKeysToRegion([current.key], target.providerId, undefined)
			.length ||
		providerVerificationCredentialFingerprint(current.key, current.baseUrl) !==
			target.credentialFingerprint
	) {
		return null;
	}
	return current;
}
