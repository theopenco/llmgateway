import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	imageLimitVerificationTarget,
	listingImageLimit,
	MAX_VERIFIED_CHAT_IMAGES,
	syncAirsideModelMetadata,
} from "@llmgateway/actions";
import { and, cdb, eq, gte, sql, tables } from "@llmgateway/db";
import { models as catalogueModels } from "@llmgateway/models";

import { AirsideError } from "./airside-errors.js";
import { enqueueModelVerification } from "./model-verification.js";

import type { ModelVerificationRow } from "./model-verification.js";
import type { AirsidePreviewCheck } from "@/vars.js";
import type { ProviderModelVerificationTarget } from "@llmgateway/db";
import type { ModelDefinition } from "@llmgateway/models";

type DraftModelRow = typeof tables.providerDraftModel.$inferSelect;

// Every test is a billed request, so a carrier gets a few a day.
export const IMAGE_LIMIT_TESTS_PER_LISTING = 5;
export const IMAGE_LIMIT_TESTS_PER_COMPANY = 20;
const TEST_WINDOW_MS = 24 * 60 * 60 * 1000;

export const carrierImageLimitValue = z
	.number()
	.int()
	.positive()
	.max(MAX_VERIFIED_CHAT_IMAGES);

export const imageLimitSchema = z.object({
	// The limit requests are held to, and who set it.
	inForce: z.number().nullable(),
	source: z.enum(["catalogue", "admin", "carrier"]).nullable(),
	// The carrier's own limit that last passed its test.
	carrier: z.number().nullable(),
	// The latest test of a carrier limit.
	test: z
		.object({
			value: z.number(),
			status: z.enum(["pending", "verified", "failed"]),
			error: z.string().nullable(),
			completedAt: z.string().nullable(),
		})
		.nullable(),
});

/** The model catalogue's own limit for a listing's mapping, if it has one. */
export function catalogueImageLimit(
	providerId: string,
	modelName: string,
): number | undefined {
	return (catalogueModels as readonly ModelDefinition[])
		.find((model) => model.id === modelName)
		?.providers.find((mapping) => mapping.providerId === providerId)
		?.maxChatInputImages;
}

/** The worker sync restores the catalogue's limit, so an edit would not last. */
export function assertNoCatalogueImageLimit(
	providerId: string,
	modelName: string,
) {
	const limit = catalogueImageLimit(providerId, modelName);
	if (limit !== undefined) {
		throw new AirsideError(
			"limit_set_by_catalogue",
			`Our model catalogue sets this limit to ${limit}.`,
			`The model catalogue sets this limit to ${limit}. Change it there.`,
		);
	}
}

export function serializeImageLimit(
	row: DraftModelRow & {
		imageLimitVerification?: ModelVerificationRow | null;
	},
): z.infer<typeof imageLimitSchema> {
	const run = row.imageLimitVerification;
	const value = run?.target.maxChatInputImages;
	const override = row.catalogueMetadata?.maxChatInputImages;
	const inForce = listingImageLimit(row) ?? null;
	let source: z.infer<typeof imageLimitSchema>["source"] = null;
	if (override !== undefined) {
		source =
			catalogueImageLimit(row.providerId, row.modelName) === undefined
				? "admin"
				: "catalogue";
	} else if (inForce !== null) {
		source = "carrier";
	}
	return {
		inForce,
		source,
		carrier: row.carrierMaxChatInputImages ?? null,
		test:
			run && value
				? {
						value,
						status:
							run.status === "passed"
								? "verified"
								: run.status === "failed"
									? "failed"
									: "pending",
						error:
							run.status === "failed"
								? (run.checks.find(
										(check) =>
											check.id === "image_limit" && check.status === "failed",
									)?.feedback ?? run.summary)
								: null,
						completedAt: run.completedAt?.toISOString() ?? null,
					}
				: null,
	};
}

async function assertTestAllowance(
	tx: Parameters<Parameters<typeof cdb.transaction>[0]>[0],
	model: DraftModelRow,
) {
	const runs = tables.providerModelVerification;
	const [used] = await tx
		.select({
			company: sql<number>`count(*)::int`,
			listing: sql<number>`count(*) FILTER (WHERE ${runs.draftModelId} = ${model.id})::int`,
		})
		.from(runs)
		.where(
			and(
				eq(runs.providerCompanyId, model.providerCompanyId),
				eq(runs.initiatedBy, "carrier"),
				gte(runs.createdAt, new Date(Date.now() - TEST_WINDOW_MS)),
				sql`${runs.target} ? 'onlyChecks'`,
			),
		)
		.$withCache(false);
	if (
		used.listing >= IMAGE_LIMIT_TESTS_PER_LISTING ||
		used.company >= IMAGE_LIMIT_TESTS_PER_COMPANY
	) {
		throw new HTTPException(429, {
			message: `Image limits can be tested ${IMAGE_LIMIT_TESTS_PER_LISTING} times per listing and ${IMAGE_LIMIT_TESTS_PER_COMPANY} times per company in 24 hours. Try again later.`,
		});
	}
}

/** Spares the endpoint a test nobody waits for and frees the listing's slot. */
async function cancelQueuedTest(
	tx: Parameters<Parameters<typeof cdb.transaction>[0]>[0],
	verificationId: string | null,
) {
	if (!verificationId) {
		return;
	}
	const run = await tx.query.providerModelVerification.findFirst({
		where: { id: { eq: verificationId }, status: { eq: "queued" } },
	});
	if (!run) {
		return;
	}
	const reason = "Cancelled: the image limit was removed.";
	await tx
		.update(tables.providerModelVerification)
		.set({
			status: "failed",
			checks: run.checks.map((check) => ({
				...check,
				status: "skipped" as const,
				feedback: reason,
			})),
			summary: reason,
			completedAt: new Date(),
		})
		.where(
			and(
				eq(tables.providerModelVerification.id, run.id),
				// The worker may have claimed it since the read.
				eq(tables.providerModelVerification.status, "queued"),
			),
		);
}

/**
 * Sets the carrier's own image limit. A number only queues a test request with
 * that many images; the worker puts it in force when the test passes, and the
 * old limit serves until then. Null removes the limit at once.
 */
export async function setCarrierImageLimit(
	model: DraftModelRow,
	maxChatInputImages: number | null,
	target: ProviderModelVerificationTarget,
	userId: string,
	beforeClear?: AirsidePreviewCheck<"image">,
): Promise<DraftModelRow> {
	// cdb: the gateway caches listing resolution off these tables.
	return await cdb.transaction(async (tx) => {
		// Serializes the company's requests, so the allowance cannot be raced.
		await tx
			.select({ id: tables.providerCompany.id })
			.from(tables.providerCompany)
			.where(eq(tables.providerCompany.id, model.providerCompanyId))
			.for("no key update")
			.$withCache(false);
		const [locked] = await tx
			.select()
			.from(tables.providerDraftModel)
			.where(eq(tables.providerDraftModel.id, model.id))
			.for("no key update")
			.$withCache(false);
		if (locked && beforeClear) {
			const testId = locked.imageLimitVerificationId;
			const verification = tables.providerModelVerification;
			const [run] = testId
				? await tx
						.select()
						.from(verification)
						.where(eq(verification.id, testId))
						.for("share")
						.$withCache(false)
				: [];
			const { carrier, test } = serializeImageLimit({
				...locked,
				imageLimitVerification: run,
			});
			await beforeClear(tx, {
				status: locked.status,
				currentLimit: carrier,
				testId,
				test: test && { value: test.value, status: test.status },
			});
		}
		if (!locked || locked.status === "delisted") {
			throw new AirsideError(
				"model_delisted",
				"A delisted model cannot be changed. Request a relist first.",
				"Delisted models cannot be edited.",
			);
		}
		let imageLimitVerificationId: string | null = null;
		if (maxChatInputImages !== null) {
			// Deleting a draft deletes its runs, which the allowance counts. Active
			// listings are only ever delisted, so theirs stay.
			if (locked.status !== "active") {
				throw new AirsideError(
					"model_not_active",
					"Only an active model takes an image limit.",
					"An image limit can be set once the listing is active.",
				);
			}
			await assertTestAllowance(tx, locked);
			const run = await enqueueModelVerification(
				{
					providerCompanyId: locked.providerCompanyId,
					draftModelId: locked.id,
					target: imageLimitVerificationTarget(target, maxChatInputImages),
					requestedBy: userId,
				},
				tx,
			);
			imageLimitVerificationId = run.id;
		}
		const [updated] = await tx
			.update(tables.providerDraftModel)
			.set({
				imageLimitVerificationId,
				...(maxChatInputImages === null
					? { carrierMaxChatInputImages: null, imageLimitFingerprint: null }
					: {}),
			})
			.where(eq(tables.providerDraftModel.id, locked.id))
			.returning();
		if (maxChatInputImages === null) {
			await syncAirsideModelMetadata(updated, tx);
			// After the mappings, the order the daily scheduler takes.
			await cancelQueuedTest(tx, locked.imageLimitVerificationId);
		}
		return updated;
	});
}
