import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { adminMiddleware, getAdminRole } from "@/middleware/admin.js";
import { createRoute } from "@/utils/create-route.js";

import { logPlatformAuditEvent } from "@llmgateway/audit";
import {
	and,
	count,
	db,
	desc,
	eq,
	gt,
	invalidateOrganizationsCache,
	isNotNull,
	isNull,
	lt,
	not,
	or,
	sql,
	tables,
	type SQL,
} from "@llmgateway/db";
import { CONTENT_FILTER_BLOCK_GROUPS } from "@llmgateway/shared";
import {
	getReportedFlaggedPayloadExpiry,
	getReportedLegalHoldUntil,
	parsePayloadClassifier,
} from "@llmgateway/shared/flagged-payload";
import {
	decryptFlaggedPayload,
	decryptFlaggedPayloadImages,
} from "@llmgateway/shared/flagged-payload-crypto";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

/**
 * Trust & safety access to request payloads the gateway content filter
 * preserved (`content_filter_flagged_payload`). Full-access admins only — the
 * admin middleware refuses support and viewer on these paths, and every
 * handler checks again. Every access writes a platform audit entry first, so
 * nothing is returned without one.
 */
export const adminFlaggedPayloads = new OpenAPIHono<ServerTypes>();

adminFlaggedPayloads.use("/*", adminMiddleware);

const RESOURCE_TYPE = "content_filter_flagged_payload";
const payload = tables.contentFilterFlaggedPayload;

function requireFullAccessAdmin(c: Context<ServerTypes>) {
	const user = c.get("user");
	if (!user || getAdminRole(user) !== "admin") {
		throw new HTTPException(403, {
			message: "Flagged payloads require full admin access",
		});
	}
	return user;
}

const flaggedPayloadSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	requestId: z.string(),
	organizationId: z.string(),
	organizationName: z.string().nullable(),
	organizationBillingEmail: z.string().nullable(),
	projectId: z.string(),
	apiKeyId: z.string(),
	endpoint: z.string(),
	provider: z.string(),
	model: z.string().nullable(),
	classifier: z.string(),
	// A shadow classifier's verdict, standing in for the deciding one's.
	decidedByFallback: z.boolean(),
	tier: z.number(),
	level: z.string(),
	action: z.string(),
	matchedGroups: z.array(z.string()),
	matchedCategories: z.array(z.string()),
	categoryScores: z.record(z.string(), z.number()),
	// Null on rows flagged before the inputs were recorded.
	matchedInputTypes: z.array(z.enum(["text", "image"])).nullable(),
	categoryInputTypes: z
		.record(z.string(), z.array(z.enum(["text", "image"])))
		.nullable(),
	payloadBytes: z.number(),
	payloadTruncated: z.boolean(),
	imageCount: z.number(),
	// SHA-256, MD5 and PDQ of each image; null on rows flagged before they
	// were recorded. Older rows have no `md5`.
	imageHashes: z
		.array(
			z.object({
				index: z.number(),
				media: z.literal("video").optional(),
				sha256: z.string().optional(),
				md5: z.string().optional(),
				urlSha256: z.string().optional(),
				mimeType: z.string().optional(),
				bytes: z.number().optional(),
				pdq: z.string().optional(),
				pdqQuality: z.number().optional(),
				stored: z.boolean(),
				error: z.string().optional(),
			}),
		)
		.nullable(),
	// The image bytes are kept, encrypted (OpenAI scored a minor signal, or
	// image or video screening flagged one).
	imagesStored: z.boolean(),
	expiresAt: z.string(),
	reportedAt: z.string().nullable(),
	reportReference: z.string().nullable(),
	reportedByUserId: z.string().nullable(),
	// End of the organization's legal hold; null when none was ever placed.
	organizationLegalHoldUntil: z.string().nullable(),
});

const payloadPartSchema = z.object({
	type: z.string(),
	text: z.string().optional(),
	url: z.string().optional(),
	urlSha256: z.string().optional(),
	sha256: z.string().optional(),
	mimeType: z.string().optional(),
	bytes: z.number().optional(),
	filename: z.string().optional(),
	fileId: z.string().optional(),
	name: z.string().optional(),
	input: z.unknown().optional(),
	content: z.unknown().optional(),
	originalType: z.string().optional(),
});

const decryptedPayloadSchema = z.object({
	version: z.number(),
	droppedMessages: z.number(),
	messages: z.array(
		z.object({
			role: z.string(),
			name: z.string().optional(),
			content: z.union([z.string(), z.array(payloadPartSchema)]),
			toolCalls: z
				.array(z.object({ name: z.string(), arguments: z.string() }))
				.optional(),
		}),
	),
});

const metadataColumns = {
	id: payload.id,
	createdAt: payload.createdAt,
	requestId: payload.requestId,
	organizationId: payload.organizationId,
	organizationName: tables.organization.name,
	organizationBillingEmail: tables.organization.billingEmail,
	projectId: payload.projectId,
	apiKeyId: payload.apiKeyId,
	endpoint: payload.endpoint,
	provider: payload.provider,
	model: payload.model,
	classifier: payload.classifier,
	tier: payload.tier,
	level: payload.level,
	action: payload.action,
	matchedGroups: payload.matchedGroups,
	matchedCategories: payload.matchedCategories,
	categoryScores: payload.categoryScores,
	matchedInputTypes: payload.matchedInputTypes,
	categoryInputTypes: payload.categoryInputTypes,
	payloadBytes: payload.payloadBytes,
	payloadTruncated: payload.payloadTruncated,
	imageCount: payload.imageCount,
	imageHashes: payload.imageHashes,
	imagesStored: sql<boolean>`${payload.imagesCiphertext} is not null`,
	expiresAt: payload.expiresAt,
	reportedAt: payload.reportedAt,
	reportReference: payload.reportReference,
	reportedByUserId: payload.reportedByUserId,
	organizationLegalHoldUntil: tables.organization.legalHoldUntil,
};

type MetadataRow = Awaited<ReturnType<typeof findMetadata>>;

function serialize(row: MetadataRow): z.infer<typeof flaggedPayloadSchema> {
	return {
		...row,
		...parsePayloadClassifier(row.classifier),
		createdAt: row.createdAt.toISOString(),
		expiresAt: row.expiresAt.toISOString(),
		reportedAt: row.reportedAt?.toISOString() ?? null,
		organizationLegalHoldUntil:
			row.organizationLegalHoldUntil?.toISOString() ?? null,
	};
}

async function findMetadata(id: string) {
	const [row] = await db
		.select(metadataColumns)
		.from(payload)
		.leftJoin(
			tables.organization,
			eq(tables.organization.id, payload.organizationId),
		)
		.where(eq(payload.id, id))
		.limit(1);
	if (!row) {
		throw new HTTPException(404, { message: "Flagged payload not found" });
	}
	return row;
}

/**
 * - text_only: matched on text, no image in the request.
 * - image_attached: matched on text, an image attached but not matched.
 * - image: matched on an image.
 * - not_recorded: rows from before input types were recorded.
 */
const FLAG_SOURCES = [
	"text_only",
	"image_attached",
	"image",
	"not_recorded",
] as const;

function flagSourceCondition(source: (typeof FLAG_SOURCES)[number]): SQL {
	const matchedImage = sql`${payload.matchedInputTypes} @> '["image"]'::jsonb`;
	switch (source) {
		case "image":
			return matchedImage;
		case "not_recorded":
			return isNull(payload.matchedInputTypes);
		case "image_attached":
			return and(
				isNotNull(payload.matchedInputTypes),
				not(matchedImage),
				gt(payload.imageCount, 0),
			)!;
		case "text_only":
			return and(
				isNotNull(payload.matchedInputTypes),
				not(matchedImage),
				eq(payload.imageCount, 0),
			)!;
	}
}

const listFlaggedPayloads = createRoute({
	method: "get",
	path: "/content-filter/flagged-payloads",
	request: {
		query: z.object({
			organizationId: z.string().optional(),
			reported: z.enum(["true", "false"]).optional(),
			group: z.enum(CONTENT_FILTER_BLOCK_GROUPS).optional(),
			provider: z.string().trim().min(1).optional(),
			model: z.string().trim().min(1).optional(),
			// What the deciding classifier matched on (see FLAG_SOURCES).
			source: z.enum(FLAG_SOURCES).optional(),
			limit: z.coerce.number().int().min(1).max(100).default(50).optional(),
			offset: z.coerce.number().int().min(0).default(0).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						items: z.array(flaggedPayloadSchema),
						total: z.number(),
						limit: z.number(),
						offset: z.number(),
					}),
				},
			},
			description: "Preserved flagged payloads, newest first, metadata only.",
		},
	},
});

adminFlaggedPayloads.openapi(listFlaggedPayloads, async (c) => {
	const user = requireFullAccessAdmin(c);
	const query = c.req.valid("query");
	const limit = query.limit ?? 50;
	const offset = query.offset ?? 0;

	const conditions: SQL[] = [];
	if (query.organizationId) {
		conditions.push(eq(payload.organizationId, query.organizationId));
	}
	if (query.reported === "true") {
		conditions.push(isNotNull(payload.reportedAt));
	} else if (query.reported === "false") {
		conditions.push(isNull(payload.reportedAt));
	}
	if (query.group) {
		conditions.push(
			sql`${payload.matchedGroups} @> ${JSON.stringify([query.group])}::jsonb`,
		);
	}
	if (query.provider) {
		conditions.push(eq(payload.provider, query.provider));
	}
	if (query.model) {
		conditions.push(eq(payload.model, query.model));
	}
	if (query.source) {
		conditions.push(flagSourceCondition(query.source));
	}
	const where = conditions.length > 0 ? and(...conditions) : undefined;

	await logPlatformAuditEvent({
		userId: user.id,
		action: "content_filter_flagged_payload.list",
		resourceType: RESOURCE_TYPE,
		metadata: {
			actorEmail: user.email,
			...(query.organizationId ? { organizationId: query.organizationId } : {}),
			filters: {
				limit,
				offset,
				...(query.reported ? { reported: query.reported } : {}),
				...(query.group ? { group: query.group } : {}),
				...(query.provider ? { provider: query.provider } : {}),
				...(query.model ? { model: query.model } : {}),
				...(query.source ? { source: query.source } : {}),
			},
		},
	});

	const [[totalRow], rows] = await Promise.all([
		db.select({ total: count() }).from(payload).where(where),
		db
			.select(metadataColumns)
			.from(payload)
			.leftJoin(
				tables.organization,
				eq(tables.organization.id, payload.organizationId),
			)
			.where(where)
			.orderBy(desc(payload.createdAt), desc(payload.id))
			.limit(limit)
			.offset(offset),
	]);

	return c.json({
		items: rows.map(serialize),
		total: totalRow?.total ?? 0,
		limit,
		offset,
	});
});

const getFlaggedPayload = createRoute({
	method: "get",
	path: "/content-filter/flagged-payloads/{id}",
	request: { params: z.object({ id: z.string() }) },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						item: flaggedPayloadSchema,
						payload: decryptedPayloadSchema,
					}),
				},
			},
			description: "One flagged payload, decrypted. Audit-logged.",
		},
		404: { description: "Flagged payload not found." },
	},
});

adminFlaggedPayloads.openapi(getFlaggedPayload, async (c) => {
	const user = requireFullAccessAdmin(c);
	const { id } = c.req.valid("param");
	const item = await findMetadata(id);

	await logPlatformAuditEvent({
		userId: user.id,
		action: "content_filter_flagged_payload.view",
		resourceType: RESOURCE_TYPE,
		resourceId: id,
		metadata: { actorEmail: user.email, organizationId: item.organizationId },
	});

	const [row] = await db
		.select({ ciphertext: payload.payloadCiphertext })
		.from(payload)
		.where(eq(payload.id, id))
		.limit(1);
	if (!row) {
		throw new HTTPException(404, { message: "Flagged payload not found" });
	}
	const decrypted = decryptedPayloadSchema.parse(
		JSON.parse(decryptFlaggedPayload(row.ciphertext, id, item.organizationId)),
	);

	c.header("Cache-Control", "no-store");
	return c.json({ item: serialize(item), payload: decrypted });
});

const flaggedPayloadImagesSchema = z.object({
	version: z.number(),
	images: z.array(
		z.object({ index: z.number(), mimeType: z.string(), data: z.string() }),
	),
});

const getFlaggedPayloadImage = createRoute({
	method: "get",
	path: "/content-filter/flagged-payloads/{id}/images/{index}",
	request: {
		params: z.object({
			id: z.string(),
			index: z.coerce.number().int().min(0),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						index: z.number(),
						mimeType: z.string(),
						// Base64 image bytes.
						data: z.string(),
					}),
				},
			},
			description: "One preserved image, decrypted. Audit-logged.",
		},
		404: { description: "Flagged payload or image not found." },
	},
});

adminFlaggedPayloads.openapi(getFlaggedPayloadImage, async (c) => {
	const user = requireFullAccessAdmin(c);
	const { id, index } = c.req.valid("param");
	const item = await findMetadata(id);

	await logPlatformAuditEvent({
		userId: user.id,
		action: "content_filter_flagged_payload.view_image",
		resourceType: RESOURCE_TYPE,
		resourceId: id,
		metadata: {
			actorEmail: user.email,
			organizationId: item.organizationId,
			imageIndex: index,
		},
	});

	const [row] = await db
		.select({ ciphertext: payload.imagesCiphertext })
		.from(payload)
		.where(eq(payload.id, id))
		.limit(1);
	if (!row?.ciphertext) {
		throw new HTTPException(404, {
			message: "No images kept for this payload",
		});
	}
	const { images } = flaggedPayloadImagesSchema.parse(
		JSON.parse(
			decryptFlaggedPayloadImages(row.ciphertext, id, item.organizationId),
		),
	);
	const image = images.find((candidate) => candidate.index === index);
	if (!image) {
		throw new HTTPException(404, { message: "Image not kept" });
	}

	c.header("Cache-Control", "no-store");
	return c.json(image);
});

const reportFlaggedPayload = createRoute({
	method: "post",
	path: "/content-filter/flagged-payloads/{id}/report",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						// NCMEC CyberTipline report number or another reference.
						reportReference: z.string().trim().min(1).max(200),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ item: flaggedPayloadSchema }),
				},
			},
			description:
				"Marked as reported; kept for one year after the first report.",
		},
		404: { description: "Flagged payload not found." },
	},
});

adminFlaggedPayloads.openapi(reportFlaggedPayload, async (c) => {
	const user = requireFullAccessAdmin(c);
	const { id } = c.req.valid("param");
	const { reportReference } = c.req.valid("json");
	const existing = await findMetadata(id);

	// The first report date anchors the one-year hold on the payload and the
	// organization; a later call only updates the reference and never shortens
	// either.
	const reportedAt = existing.reportedAt ?? new Date();
	const legalHoldUntil = getReportedLegalHoldUntil(
		reportedAt,
		existing.organizationLegalHoldUntil,
	);

	await logPlatformAuditEvent({
		userId: user.id,
		action: "content_filter_flagged_payload.report",
		resourceType: RESOURCE_TYPE,
		resourceId: id,
		metadata: {
			actorEmail: user.email,
			organizationId: existing.organizationId,
			reportReference,
			legalHoldUntil: legalHoldUntil.toISOString(),
		},
	});

	await db.transaction(async (tx) => {
		const reported = await tx
			.update(payload)
			.set({
				reportedAt,
				reportReference,
				reportedByUserId: existing.reportedByUserId ?? user.id,
				expiresAt: getReportedFlaggedPayloadExpiry(
					reportedAt,
					existing.expiresAt,
				),
			})
			.where(eq(payload.id, id))
			.returning({ id: payload.id });
		// Expiry can delete the payload after the read above; place no hold for
		// a report that was not recorded.
		if (reported.length === 0) {
			throw new HTTPException(404, { message: "Flagged payload not found" });
		}
		await tx
			.update(tables.organization)
			.set({ legalHoldUntil })
			.where(
				and(
					eq(tables.organization.id, existing.organizationId),
					or(
						isNull(tables.organization.legalHoldUntil),
						lt(tables.organization.legalHoldUntil, legalHoldUntil),
					),
				),
			);
	});
	await invalidateOrganizationsCache([existing.organizationId]);

	return c.json({ item: serialize(await findMetadata(id)) });
});

const LEGAL_HOLD_MAX_YEARS = 10;

const extendLegalHold = createRoute({
	method: "post",
	path: "/organizations/{orgId}/legal-hold",
	request: {
		params: z.object({ orgId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						until: z.string().datetime({ offset: true }),
						reason: z.string().trim().min(1).max(500),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ legalHoldUntil: z.string() }),
				},
			},
			description: "Legal hold placed or extended.",
		},
		400: { description: "The date does not extend the current hold." },
		404: { description: "Organization not found." },
	},
});

/**
 * Places or extends an organization's legal hold. Extension only: a hold is
 * never shortened or lifted early, it lapses at `legalHoldUntil`.
 */
adminFlaggedPayloads.openapi(extendLegalHold, async (c) => {
	const user = requireFullAccessAdmin(c);
	const { orgId } = c.req.valid("param");
	const { until, reason } = c.req.valid("json");
	const legalHoldUntil = new Date(until);

	const org = await db.query.organization.findFirst({
		where: { id: { eq: orgId } },
		columns: { id: true, legalHoldUntil: true },
	});
	if (!org) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	const now = new Date();
	const floor =
		org.legalHoldUntil && org.legalHoldUntil > now ? org.legalHoldUntil : now;
	if (legalHoldUntil <= floor) {
		throw new HTTPException(400, {
			message: "The new date must be later than the current hold and today",
		});
	}
	const max = new Date(now);
	max.setUTCFullYear(max.getUTCFullYear() + LEGAL_HOLD_MAX_YEARS);
	if (legalHoldUntil > max) {
		throw new HTTPException(400, {
			message: `A legal hold can be set at most ${LEGAL_HOLD_MAX_YEARS} years ahead`,
		});
	}

	await logPlatformAuditEvent({
		userId: user.id,
		action: "organization.legal_hold.extend",
		resourceType: "organization",
		resourceId: orgId,
		metadata: {
			actorEmail: user.email,
			organizationId: orgId,
			previousLegalHoldUntil: org.legalHoldUntil?.toISOString() ?? null,
			legalHoldUntil: legalHoldUntil.toISOString(),
			reason,
		},
	});

	// Conditional so a concurrent report or extension is never shortened.
	await db
		.update(tables.organization)
		.set({ legalHoldUntil })
		.where(
			and(
				eq(tables.organization.id, orgId),
				or(
					isNull(tables.organization.legalHoldUntil),
					lt(tables.organization.legalHoldUntil, legalHoldUntil),
				),
			),
		);
	await invalidateOrganizationsCache([orgId]);

	const updated = await db.query.organization.findFirst({
		where: { id: { eq: orgId } },
		columns: { legalHoldUntil: true },
	});
	return c.json({
		legalHoldUntil: (updated?.legalHoldUntil ?? legalHoldUntil).toISOString(),
	});
});
