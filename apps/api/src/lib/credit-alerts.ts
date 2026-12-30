import { z } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";

import {
	and,
	CREDIT_ALERT_LIMITS,
	db,
	eq,
	getCreditAlertEligibleRecipients,
	inArray,
	resolveVerifiedOrgRecipient,
	sql,
	tables,
} from "@llmgateway/db";
import { normalizeEmail } from "@llmgateway/shared/email-unsubscribe";

export const creditAlertSettingsInputSchema = z.object({
	thresholds: z
		.array(
			z
				.number()
				.min(CREDIT_ALERT_LIMITS.minThreshold)
				.max(CREDIT_ALERT_LIMITS.maxThreshold),
		)
		.max(CREDIT_ALERT_LIMITS.maxThresholds),
	// Empty = the default org recipient.
	recipients: z
		.array(z.string().trim().email())
		.max(CREDIT_ALERT_LIMITS.maxRecipients),
});

export const creditAlertSettingsSchema = z.object({
	thresholds: z.array(
		z.object({
			threshold: z.string(),
			lastAlertedAt: z.string().nullable(),
			lastAlertedBalance: z.string().nullable(),
			// False while fired: waits for the balance to go back above it.
			armed: z.boolean(),
		}),
	),
	recipients: z.array(z.string()),
	defaultRecipient: z.string().nullable(),
	eligibleRecipients: z.array(z.string()),
	limits: z.object({
		maxThresholds: z.number(),
		maxRecipients: z.number(),
		minThreshold: z.number(),
		maxThreshold: z.number(),
	}),
});

export type CreditAlertSettings = z.infer<typeof creditAlertSettingsSchema>;
type CreditAlertSettingsInput = z.infer<typeof creditAlertSettingsInputSchema>;

interface CreditAlertSnapshot {
	thresholds: string[];
	recipients: string[];
}

export async function loadCreditAlertSettings(
	organizationId: string,
): Promise<CreditAlertSettings> {
	const [org, rows, eligibleRecipients, defaultRecipient] = await Promise.all([
		db.query.organization.findFirst({
			columns: { creditAlertRecipients: true },
			where: { id: { eq: organizationId } },
		}),
		db.query.creditBalanceAlert.findMany({
			where: { organizationId: { eq: organizationId } },
		}),
		getCreditAlertEligibleRecipients(organizationId),
		resolveVerifiedOrgRecipient(organizationId),
	]);
	return {
		thresholds: rows
			.map((row) => ({
				threshold: new Decimal(row.threshold).toFixed(2),
				lastAlertedAt: row.lastAlertedAt?.toISOString() ?? null,
				lastAlertedBalance:
					row.lastAlertedBalance === null
						? null
						: new Decimal(row.lastAlertedBalance).toFixed(2),
				armed: row.firedAt === null,
			}))
			.sort((a, b) => new Decimal(b.threshold).comparedTo(a.threshold)),
		recipients: org?.creditAlertRecipients ?? [],
		defaultRecipient: defaultRecipient
			? normalizeEmail(defaultRecipient)
			: null,
		eligibleRecipients,
		limits: { ...CREDIT_ALERT_LIMITS },
	};
}

/**
 * Replaces an organization's thresholds and recipients. Thresholds kept from
 * the previous settings keep their alert history. Recipients must be eligible
 * (see `getCreditAlertEligibleRecipients`).
 */
/**
 * Replaces an organization's thresholds and recipients, serialized per
 * organization. Thresholds kept from the previous settings keep their alert
 * history. Recipients must be eligible (see `getCreditAlertEligibleRecipients`).
 * Returns what the save replaced and wrote, for the audit log.
 */
export async function saveCreditAlertSettings(
	organizationId: string,
	input: CreditAlertSettingsInput,
): Promise<{
	old: CreditAlertSnapshot;
	new: CreditAlertSnapshot;
	settings: CreditAlertSettings;
}> {
	const thresholds = [
		...new Set(input.thresholds.map((t) => new Decimal(t).toFixed(2))),
	].sort((a, b) => new Decimal(b).comparedTo(a));
	const recipients = [...new Set(input.recipients.map(normalizeEmail))];
	const eligible = new Set(
		await getCreditAlertEligibleRecipients(organizationId),
	);
	const ineligible = recipients.filter((r) => !eligible.has(r));
	if (ineligible.length > 0) {
		throw new HTTPException(400, {
			message: `Alert recipients must be the billing email or a verified member of the organization: ${ineligible.join(", ")}`,
		});
	}

	const keep = new Set(thresholds);
	const old = await db.transaction(async (tx) => {
		await tx.execute(
			sql`SELECT pg_advisory_xact_lock(hashtext(${`credit-alerts:${organizationId}`}))`,
		);
		// Locked before the alert rows, in the same order as a usage debit, so
		// the balance read waits for an in-flight debit and cannot deadlock it.
		const [org] = await tx
			.select({
				credits: tables.organization.credits,
				creditAlertRecipients: tables.organization.creditAlertRecipients,
			})
			.from(tables.organization)
			.where(eq(tables.organization.id, organizationId))
			.for("update");
		const rows = await tx.query.creditBalanceAlert.findMany({
			columns: { id: true, threshold: true },
			where: { organizationId: { eq: organizationId } },
		});
		const balance = new Decimal(org?.credits ?? 0);
		const existing = rows.map((row) => new Decimal(row.threshold).toFixed(2));
		const removedIds = rows
			.filter((_, i) => !keep.has(existing[i]))
			.map((row) => row.id);
		const added = thresholds.filter((t) => !existing.includes(t));
		if (removedIds.length > 0) {
			await tx
				.delete(tables.creditBalanceAlert)
				.where(inArray(tables.creditBalanceAlert.id, removedIds));
		}
		if (added.length > 0) {
			await tx.insert(tables.creditBalanceAlert).values(
				added.map((threshold) => ({
					organizationId,
					threshold,
					// Already below: counts as fired until the balance is back above.
					firedAt: balance.lessThan(threshold) ? new Date() : null,
				})),
			);
		}
		await tx
			.update(tables.organization)
			.set({ creditAlertRecipients: recipients.length > 0 ? recipients : null })
			.where(eq(tables.organization.id, organizationId));
		return {
			thresholds: existing.sort((a, b) => new Decimal(b).comparedTo(a)),
			recipients: org?.creditAlertRecipients ?? [],
		};
	});

	return {
		old,
		new: { thresholds, recipients },
		settings: await loadCreditAlertSettings(organizationId),
	};
}

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Makes a top-up the baseline of the percentage low-balance alerts and re-arms
 * them. Run inside the transaction that credits the top-up.
 */
export async function resetLowBalanceBaseline(
	tx: DbTransaction,
	organizationId: string,
	creditAmount: string,
): Promise<void> {
	await tx
		.update(tables.organization)
		.set({ lastTopUpAmount: creditAmount })
		.where(eq(tables.organization.id, organizationId));
	await tx
		.delete(tables.followUpEmail)
		.where(
			and(
				eq(tables.followUpEmail.organizationId, organizationId),
				inArray(tables.followUpEmail.emailType, [
					"low_balance_20",
					"low_balance_5",
				]),
			),
		);
}

export function creditAlertAuditChanges(result: {
	old: CreditAlertSnapshot;
	new: CreditAlertSnapshot;
}) {
	return {
		thresholds: { old: result.old.thresholds, new: result.new.thresholds },
		recipients: { old: result.old.recipients, new: result.new.recipients },
	};
}
