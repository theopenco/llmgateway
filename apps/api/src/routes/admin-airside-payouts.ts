import { OpenAPIHono } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	airsideBillingDetailsSchema,
	decryptAccountNumber,
	serializeBillingDetails,
} from "@/lib/airside-billing-details.js";
import {
	carrierNames,
	payoutStatementSchema,
	serializePayoutStatement,
} from "@/lib/airside-payouts.js";
import { adminMiddleware } from "@/middleware/admin.js";
import { createRoute } from "@/utils/create-route.js";

import { logPlatformAuditEvent } from "@llmgateway/audit";
import {
	and,
	db,
	desc,
	eq,
	inArray,
	isPayoutClaimLiveDuring,
	sql,
	sumAirsideCarrierTraffic,
	tables,
	type SQL,
} from "@llmgateway/db";
import {
	AIRSIDE_PAYOUT_SETTLE_MS,
	AIRSIDE_PAYOUT_STATUSES,
	AIRSIDE_STATEMENT_BILLING_MODES,
	type AirsidePayoutStatus,
} from "@llmgateway/shared/airside-billing";
import { AIRSIDE_ACCOUNT_NUMBER_KINDS } from "@llmgateway/shared/airside-billing-details";

import type { ServerTypes } from "@/vars.js";

const SETTLE_HOURS = AIRSIDE_PAYOUT_SETTLE_MS / (60 * 60 * 1000);

/**
 * Monthly statements of postpaid and payout Airside carriers. The worker opens and
 * refreshes drafts; admins adjust and approve them, wire the payout outside
 * the platform, and mark it paid here for tracking.
 */
export const adminAirsidePayouts = new OpenAPIHono<ServerTypes>();

adminAirsidePayouts.use("/*", adminMiddleware);

const statement = tables.airsidePayoutStatement;

const adminPayoutStatementSchema = payoutStatementSchema.extend({
	company: z.object({ id: z.string(), name: z.string() }),
	approvedByEmail: z.string().nullable(),
	paidByEmail: z.string().nullable(),
});

const statementResponse = {
	200: {
		content: {
			"application/json": {
				schema: z.object({ statement: adminPayoutStatementSchema }),
			},
		},
		description: "The updated statement.",
	},
};

type StatementRow = typeof statement.$inferSelect;

async function serializeAdminStatements(rows: StatementRow[]) {
	const companyIds = [...new Set(rows.map((row) => row.providerCompanyId))];
	const userIds = [
		...new Set(
			rows
				.flatMap((row) => [row.approvedBy, row.paidBy])
				.filter((id): id is string => !!id),
		),
	];
	const [names, companies, users] = await Promise.all([
		carrierNames(rows),
		companyIds.length
			? db
					.select({
						id: tables.providerCompany.id,
						name: tables.providerCompany.name,
					})
					.from(tables.providerCompany)
					.where(inArray(tables.providerCompany.id, companyIds))
			: [],
		userIds.length
			? db
					.select({ id: tables.user.id, email: tables.user.email })
					.from(tables.user)
					.where(inArray(tables.user.id, userIds))
			: [],
	]);
	const companyNames = new Map(companies.map((row) => [row.id, row.name]));
	const emails = new Map(users.map((row) => [row.id, row.email]));
	return rows.map((row) => ({
		...serializePayoutStatement(row, names),
		company: {
			id: row.providerCompanyId,
			name: companyNames.get(row.providerCompanyId) ?? row.providerCompanyId,
		},
		approvedByEmail: row.approvedBy
			? (emails.get(row.approvedBy) ?? null)
			: null,
		paidByEmail: row.paidBy ? (emails.get(row.paidBy) ?? null) : null,
	}));
}

/**
 * Applies `changes` only while the statement is in `from`, so two admins
 * acting at once cannot both transition it.
 */
async function transition(
	id: string,
	from: AirsidePayoutStatus,
	changes: Partial<typeof statement.$inferInsert>,
	conflictMessage: string,
	guard?: SQL,
) {
	const [row] = await db
		.update(statement)
		.set(changes)
		.where(and(eq(statement.id, id), eq(statement.status, from), guard))
		.returning();
	if (!row) {
		const exists = await db.query.airsidePayoutStatement.findFirst({
			where: { id: { eq: id } },
			columns: { id: true },
		});
		if (!exists) {
			throw new HTTPException(404, { message: "Statement not found" });
		}
		throw new HTTPException(409, { message: conflictMessage });
	}
	const [serialized] = await serializeAdminStatements([row]);
	return serialized;
}

const listBillingDetails = createRoute({
	method: "get",
	path: "/airside/billing-details",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						billingDetails: z.array(
							airsideBillingDetailsSchema.extend({
								company: z.object({ id: z.string(), name: z.string() }),
								// Null when that account was deleted.
								updatedByEmail: z.string().nullable(),
							}),
						),
					}),
				},
			},
			description:
				"Billing details of every company that submitted them, account numbers reduced to their last 4 characters.",
		},
	},
});

adminAirsidePayouts.openapi(listBillingDetails, async (c) => {
	const details = tables.providerCompanyBillingDetails;
	const rows = await db
		.select({
			details,
			companyName: tables.providerCompany.name,
			updatedByEmail: tables.user.email,
		})
		.from(details)
		.innerJoin(
			tables.providerCompany,
			eq(tables.providerCompany.id, details.providerCompanyId),
		)
		.leftJoin(tables.user, eq(tables.user.id, details.updatedBy));
	c.header("Cache-Control", "private, no-store");
	return c.json({
		billingDetails: rows.map((row) => ({
			...serializeBillingDetails(row.details),
			company: { id: row.details.providerCompanyId, name: row.companyName },
			updatedByEmail: row.updatedByEmail,
		})),
	});
});

// A POST, so the read-only viewer and support roles are refused.
const revealBillingAccountNumber = createRoute({
	method: "post",
	path: "/airside/billing-details/{companyId}/reveal",
	request: {
		params: z.object({ companyId: z.string() }),
		body: {
			content: {
				"application/json": {
					// The `updatedAt` of the details on screen, so the number never
					// shows next to another version's bank.
					schema: z.object({ updatedAt: z.string() }),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						accountNumber: z.string(),
						accountNumberKind: z.enum(AIRSIDE_ACCOUNT_NUMBER_KINDS),
					}),
				},
			},
			description:
				"The company's full account number or IBAN. Every call is recorded in the platform audit log.",
		},
	},
});

adminAirsidePayouts.openapi(revealBillingAccountNumber, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { companyId } = c.req.valid("param");
	const row = await db.query.providerCompanyBillingDetails.findFirst({
		where: { providerCompanyId: { eq: companyId } },
	});
	if (!row) {
		throw new HTTPException(404, { message: "Billing details not submitted" });
	}
	if (row.updatedAt.toISOString() !== c.req.valid("json").updatedAt) {
		throw new HTTPException(409, {
			message:
				"The carrier changed its billing details since you loaded them. Check the current ones, then reveal again.",
		});
	}
	await logPlatformAuditEvent({
		userId: user.id,
		action: "airside_billing_details.reveal",
		resourceType: "provider_company_billing_details",
		resourceId: row.id,
		metadata: { actorEmail: user.email, providerCompanyId: companyId },
	});
	c.header("Cache-Control", "private, no-store");
	return c.json({
		accountNumber: decryptAccountNumber(row),
		accountNumberKind: row.accountNumberKind,
	});
});

const listPayouts = createRoute({
	method: "get",
	path: "/airside/payouts",
	request: {
		query: z.object({ status: z.enum(AIRSIDE_PAYOUT_STATUSES).optional() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						statements: z.array(adminPayoutStatementSchema),
						// Postpaid and payout carriers, for the backfill picker.
						carriers: z.array(
							z.object({
								providerId: z.string(),
								name: z.string(),
								liveSince: z.string(),
								// Earliest month a backfill accepts; null for an active
								// postpaid carrier, whose usage can predate its claim.
								backfillFrom: z.string().nullable(),
							}),
						),
					}),
				},
			},
			description: "Payout statements, newest period first.",
		},
	},
});

/** Statement-mode claims of `providerId` (all when omitted), active first. */
async function payoutClaims(providerId?: string) {
	const claims = await db.query.providerClaim.findMany({
		where: {
			billingMode: { in: [...AIRSIDE_STATEMENT_BILLING_MODES] },
			status: { in: ["active", "revoked"] },
			...(providerId ? { providerId: { eq: providerId } } : {}),
		},
		columns: {
			providerId: true,
			providerCompanyId: true,
			status: true,
			createdAt: true,
			reviewedAt: true,
			revokedAt: true,
			billingMode: true,
		},
	});
	return claims.sort(
		(a, b) => Number(b.status === "active") - Number(a.status === "active"),
	);
}

adminAirsidePayouts.openapi(listPayouts, async (c) => {
	const { status } = c.req.valid("query");
	const [rows, claims] = await Promise.all([
		db
			.select()
			.from(statement)
			.where(status ? eq(statement.status, status) : undefined)
			.orderBy(desc(statement.periodStart), statement.providerId),
		payoutClaims(),
	]);
	const names = await carrierNames(claims);
	const carriers = new Map<
		string,
		{
			name: string;
			liveSince: string;
			backfillFrom: string | null;
		}
	>();
	for (const claim of claims) {
		if (!carriers.has(claim.providerId)) {
			// Revocation overwrites reviewedAt, so revoked claims use createdAt.
			const liveSince = (
				claim.status === "active"
					? (claim.reviewedAt ?? claim.createdAt)
					: claim.createdAt
			).toISOString();
			carriers.set(claim.providerId, {
				name: names.get(claim.providerId) ?? claim.providerId,
				liveSince,
				backfillFrom:
					claim.status === "active" && claim.billingMode === "postpaid"
						? null
						: liveSince,
			});
		}
	}
	return c.json({
		statements: await serializeAdminStatements(rows),
		carriers: [...carriers]
			.map(([providerId, carrier]) => ({ providerId, ...carrier }))
			.sort((a, b) => a.name.localeCompare(b.name)),
	});
});

const backfillPayout = createRoute({
	method: "post",
	path: "/airside/payouts/backfill",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						providerId: z.string().min(1),
						// UTC calendar month, e.g. "2026-09".
						month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM"),
					}),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({ statement: adminPayoutStatementSchema }),
				},
			},
			description: "The opened draft statement, computed from the rollups.",
		},
	},
});

// Opens a draft for a past month the worker never covered (it only opens the
// previous month). The worker then refreshes it like any other draft.
adminAirsidePayouts.openapi(backfillPayout, async (c) => {
	const { providerId, month } = c.req.valid("json");
	const [year, monthIndex] = month.split("-").map(Number);
	const periodStart = new Date(Date.UTC(year, monthIndex - 1, 1));
	const periodEnd = new Date(Date.UTC(year, monthIndex, 1));
	if (periodEnd > new Date()) {
		throw new HTTPException(400, {
			message: "Only a month that has already ended can be backfilled.",
		});
	}
	const claims = await payoutClaims(providerId);
	// A postpaid carrier bills usage on our own account with it, which can
	// predate its claim, so its active claim covers earlier months too.
	const claim =
		claims.find((candidate) =>
			isPayoutClaimLiveDuring(candidate, periodStart, periodEnd),
		) ??
		(claims[0]?.status === "active" && claims[0].billingMode === "postpaid"
			? claims[0]
			: undefined);
	if (!claim) {
		throw new HTTPException(400, {
			message: `${providerId} had no live postpaid or payout claim in ${month}.`,
		});
	}
	const totals = await sumAirsideCarrierTraffic(
		providerId,
		periodStart,
		periodEnd,
		// The carrier's current mode (active claim first), as the worker's
		// hourly refresh uses.
		claims[0].billingMode,
	);
	const [row] = await db
		.insert(statement)
		.values({
			providerCompanyId: claim.providerCompanyId,
			providerId,
			periodStart,
			periodEnd,
			...totals,
			computedAt: new Date(),
		})
		.onConflictDoNothing()
		.returning();
	if (!row) {
		throw new HTTPException(409, {
			message: `A ${month} statement for ${providerId} already exists.`,
		});
	}
	const [serialized] = await serializeAdminStatements([row]);
	return c.json({ statement: serialized }, 201);
});

const updatePayout = createRoute({
	method: "patch",
	path: "/airside/payouts/{id}",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						// Signed USD, e.g. "-12.50"; added to gross minus fee.
						adjustmentAmount: z
							.string()
							.regex(/^-?\d{1,9}(\.\d{1,2})?$/, "Use a USD amount like -12.50"),
						adjustmentNote: z.string().trim().max(1000).nullable(),
						// The adjustment the admin started from; a concurrent edit
						// since then makes this a 409 instead of a silent overwrite.
						previousAdjustmentAmount: z
							.string()
							.regex(/^-?\d{1,9}(\.\d{1,2})?$/),
						previousAdjustmentNote: z.string().nullable(),
					}),
				},
			},
		},
	},
	responses: statementResponse,
});

adminAirsidePayouts.openapi(updatePayout, async (c) => {
	const { id } = c.req.valid("param");
	const body = c.req.valid("json");
	const amount = new Decimal(body.adjustmentAmount);
	const note = body.adjustmentNote || null;
	if (!amount.isZero() && !note) {
		throw new HTTPException(400, {
			message: "Explain the adjustment: the carrier sees the note.",
		});
	}
	const previous = new Decimal(body.previousAdjustmentAmount).toFixed(2);
	return c.json({
		statement: await transition(
			id,
			"draft",
			{ adjustmentAmount: amount.toFixed(2), adjustmentNote: note },
			"Only a draft statement can be adjusted, and only from its current adjustment. Reload and try again.",
			sql`${statement.adjustmentAmount} = ${previous}::numeric and ${statement.adjustmentNote} is not distinct from ${body.previousAdjustmentNote}`,
		),
	});
});

const approvePayout = createRoute({
	method: "post",
	path: "/airside/payouts/{id}/approve",
	request: { params: z.object({ id: z.string() }) },
	responses: statementResponse,
});

adminAirsidePayouts.openapi(approvePayout, async (c) => {
	const { id } = c.req.valid("param");
	const user = c.get("user");
	return c.json({
		statement: await transition(
			id,
			"draft",
			{ status: "approved", approvedAt: new Date(), approvedBy: user?.id },
			`Only a draft statement can be approved, once it was recomputed ${SETTLE_HOURS} hours after its period closed.`,
			sql`${statement.computedAt} >= ${statement.periodEnd} + make_interval(hours => ${SETTLE_HOURS}::int)`,
		),
	});
});

const reopenPayout = createRoute({
	method: "post",
	path: "/airside/payouts/{id}/reopen",
	request: { params: z.object({ id: z.string() }) },
	responses: statementResponse,
});

// Back to draft: the worker recomputes it and adjustments are editable again.
adminAirsidePayouts.openapi(reopenPayout, async (c) => {
	const { id } = c.req.valid("param");
	return c.json({
		statement: await transition(
			id,
			"approved",
			{ status: "draft", approvedAt: null, approvedBy: null },
			"Only an approved, unpaid statement can be reopened.",
		),
	});
});

const markPayoutPaid = createRoute({
	method: "post",
	path: "/airside/payouts/{id}/mark-paid",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						// The payout the admin wired; a statement reopened and
						// re-approved since then no longer matches.
						payoutAmount: z.string().regex(/^-?\d{1,9}(\.\d{1,2})?$/),
						paymentReference: z.string().trim().max(200).nullable(),
					}),
				},
			},
		},
	},
	responses: statementResponse,
});

adminAirsidePayouts.openapi(markPayoutPaid, async (c) => {
	const { id } = c.req.valid("param");
	const { payoutAmount, paymentReference } = c.req.valid("json");
	const user = c.get("user");
	return c.json({
		statement: await transition(
			id,
			"approved",
			{
				status: "paid",
				paidAt: new Date(),
				paidBy: user?.id,
				paymentReference: paymentReference || null,
			},
			"Only an approved statement can be marked paid, for the amount it shows. Reload and check the amount.",
			sql`${statement.grossAmount} - ${statement.gatewayFeeAmount} + ${statement.adjustmentAmount} = ${new Decimal(payoutAmount).toFixed(2)}::numeric`,
		),
	});
});
