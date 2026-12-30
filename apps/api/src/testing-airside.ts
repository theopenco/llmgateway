import { createAirsideKey } from "@/lib/airside-api-keys.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, shortid, tables } from "@llmgateway/db";

import type { AirsideActor } from "@/lib/airside-api-keys.js";

/** Strings that must never leave through the public Airside API. */
export function secretsOf(company: SeededCompany): string[] {
	return [
		company.upstreamKey,
		company.accountNumber,
		company.wireReference,
		`${company.id} Bank`,
	];
}

export type SeededCompany = Awaited<ReturnType<typeof seedAirsideCompany>>;

/**
 * An Airside company with an active provider and one of everything the public
 * API shows: a live listing, a draft, filings, a preflight, a payout statement
 * and billing details.
 */
export async function seedAirsideCompany({
	ownerId,
	providerId,
}: {
	ownerId: string;
	providerId: string;
}) {
	const id = `company-${shortid()}`;
	const upstreamKey = `upstream-${shortid(30)}`;
	const accountNumber = `acct-${shortid(20)}`;
	const wireReference = `wire-${shortid(20)}`;
	const listingId = `listing-${shortid()}`;
	const draftId = `draft-${shortid()}`;
	const modelId = `${providerId}-live-1`;
	await db.insert(tables.providerCompany).values({ id, name: `${id} Inc` });
	await db
		.insert(tables.providerCompanyMember)
		.values({ providerCompanyId: id, userId: ownerId, role: "owner" });
	const upstreamKeyId = `carrier-key-${shortid()}`;
	await db.insert(tables.providerKey).values({
		id: upstreamKeyId,
		provider: providerId,
		managed: true,
		carrierSubmitted: true,
		...encryptProviderKeyForStorage(upstreamKey, upstreamKeyId, null),
	});
	const [claim] = await db
		.insert(tables.providerClaim)
		.values({
			providerCompanyId: id,
			providerId,
			matchedDomain: "example.com",
			status: "active",
			billingMode: "payout",
			providerKeyId: upstreamKeyId,
		})
		.returning();
	await db.insert(tables.providerCompanyBillingDetails).values({
		providerCompanyId: id,
		legalName: `${id} Legal`,
		addressLine1: "1 Test Street",
		city: "Testville",
		country: "US",
		paymentMethod: "ach",
		bankLocation: "us",
		accountHolderName: `${id} Holder`,
		bankName: `${id} Bank`,
		accountNumberKind: "account_number",
		accountNumberCiphertext: accountNumber,
		accountNumberLast4: "4242",
	});
	const listing = {
		providerCompanyId: id,
		providerId,
		apiFormat: "openai-chat-completions" as const,
		family: "example",
		contextSize: 128_000,
	};
	await db.insert(tables.providerDraftModel).values([
		{
			...listing,
			id: listingId,
			modelName: modelId,
			externalId: modelId,
			status: "active",
		},
		{
			...listing,
			id: draftId,
			modelName: `${providerId}-draft-1`,
			externalId: `${providerId}-draft-1`,
			status: "draft",
		},
	]);
	const [liveFiling, draftFiling] = await db
		.insert(tables.providerPriceFiling)
		.values([
			{
				draftModelId: listingId,
				providerCompanyId: id,
				kind: "initial" as const,
				inputPrice: "0.5e-6",
				outputPrice: "1.5e-6",
				status: "approved" as const,
				reviewedAt: new Date(),
			},
			{
				draftModelId: draftId,
				providerCompanyId: id,
				kind: "initial" as const,
				inputPrice: "0.5e-6",
				outputPrice: "1.5e-6",
			},
		])
		.returning();
	const [preflight] = await db
		.insert(tables.providerModelVerification)
		.values({
			id: `preflight-${shortid()}`,
			providerCompanyId: id,
			draftModelId: listingId,
			target: {
				providerId,
				modelName: modelId,
				externalId: modelId,
				apiFormat: "openai-chat-completions",
				streaming: true,
				vision: false,
				audio: false,
				tools: false,
				supportedToolChoices: null,
				jsonOutput: false,
				jsonOutputSchema: false,
				reasoning: false,
				reasoningMaxTokens: false,
				reasoningEfforts: null,
				webSearch: false,
				contextSize: 128_000,
				maxOutput: null,
			},
			checks: [{ id: "basic", label: "Basic completion", status: "passed" }],
			status: "passed",
			completedAt: new Date(),
		})
		.returning();
	const [payout] = await db
		.insert(tables.airsidePayoutStatement)
		.values({
			providerCompanyId: id,
			providerId,
			periodStart: new Date("2026-11-01T00:00:00Z"),
			periodEnd: new Date("2026-12-01T00:00:00Z"),
			grossAmount: "100",
			gatewayFeeAmount: "20",
			status: "paid",
			paidAt: new Date("2026-12-02T00:00:00Z"),
			paymentReference: wireReference,
		})
		.returning();
	return {
		id,
		providerId,
		claimId: claim.id,
		listingId,
		draftId,
		modelId,
		liveFilingId: liveFiling.id,
		draftFilingId: draftFiling.id,
		preflightId: preflight.id,
		payoutId: payout.id,
		upstreamKey,
		upstreamKeyId,
		accountNumber,
		wireReference,
		ownerId,
	};
}

/** A key of `company`, created by its owner. */
export async function seedAirsideKey(
	company: Pick<SeededCompany, "id" | "ownerId">,
	access: AirsideActor["access"] = "read_write",
	expiresAt: Date | null = null,
) {
	const { row, token } = await createAirsideKey({
		providerCompanyId: company.id,
		userId: company.ownerId,
		name: `${access} key`,
		access,
		expiresAt,
	});
	return { id: row.id, token };
}

/** Lets the company's fares skip review, in the console and through the API. */
export async function setAutoApprove(company: SeededCompany): Promise<void> {
	await db
		.update(tables.providerClaim)
		.set({ autoApproveFares: true, autoApproveApiFares: true })
		.where(eq(tables.providerClaim.id, company.claimId));
}

/** Two requests, one failed, for each `provider/model[:region]` in one hour. */
export async function seedTraffic(
	providerId: string,
	hourTimestamp: Date,
	models: string[],
): Promise<void> {
	await db.insert(tables.projectHourlyModelStats).values(
		models.map((usedModel) => ({
			projectId: "test-project-id",
			hourTimestamp,
			usedModel,
			usedProvider: providerId,
			requestCount: 2,
			upstreamErrorCount: 1,
			cost: 0.25,
		})),
	);
}
