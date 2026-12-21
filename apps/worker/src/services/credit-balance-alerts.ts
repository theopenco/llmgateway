import { Decimal } from "decimal.js";

import { posthog } from "@/posthog.js";

import {
	and,
	db,
	inArray,
	isNull,
	ne,
	or,
	resolveCreditAlertRecipients,
	sql,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import {
	canSendFollowUp,
	sendCreditThresholdEmail,
} from "./follow-up-emails.js";

/** One regular-credit debit, from the row the debit left. */
export interface CreditDebit {
	before: string;
	after: string;
}

interface ThresholdRow {
	id: string;
	threshold: string;
}

/**
 * Thresholds the debit took the balance across: at or above before it, below
 * after it. A threshold crossed once fires again only after the balance has
 * gone back up to it, whatever added the credits.
 */
export function crossedThresholds<T extends ThresholdRow>(
	rows: T[],
	debit: Pick<CreditDebit, "before" | "after">,
): T[] {
	const before = new Decimal(debit.before);
	const after = new Decimal(debit.after);
	return rows.filter((row) => {
		const t = new Decimal(row.threshold);
		return before.greaterThanOrEqualTo(t) && after.lessThan(t);
	});
}

/**
 * True when the organization tops up outside Stripe: an enterprise plan, or
 * manual credits (wire, crypto, …) as its latest top-up. Its alerts point to
 * the account contact instead of card payment and auto top-up.
 */
export async function paysOutsideStripe(org: {
	id: string;
	plan: string;
}): Promise<boolean> {
	if (org.plan === "enterprise") {
		return true;
	}
	const latest = await db.query.transaction.findFirst({
		columns: { type: true },
		where: {
			organizationId: { eq: org.id },
			status: { eq: "completed" },
			type: { in: ["credit_topup", "credit_manual_payment"] },
		},
		orderBy: { createdAt: "desc" },
	});
	return latest?.type === "credit_manual_payment";
}

/**
 * Sends one email per recipient for the lowest threshold the debit crossed.
 * The crossed rows are claimed first, conditional on not having fired for
 * this debit: between two credit increases every debit leaves a lower
 * balance, so the balance it left identifies it and no debit alerts twice.
 */
export async function processCreditThresholdAlerts(
	org: {
		id: string;
		name: string;
		plan: string;
		credits: string;
		creditAlertRecipients: string[] | null;
	},
	rows: ThresholdRow[],
	debit: CreditDebit,
): Promise<void> {
	const crossed = crossedThresholds(rows, debit);
	if (crossed.length === 0) {
		return;
	}

	const alertTable = tables.creditBalanceAlert;
	const claimed = await db
		.update(alertTable)
		.set({ lastAlertedAt: sql`now()`, lastAlertedBalance: debit.after })
		.where(
			and(
				inArray(
					alertTable.id,
					crossed.map((row) => row.id),
				),
				or(
					isNull(alertTable.lastAlertedBalance),
					ne(alertTable.lastAlertedBalance, debit.after),
				),
			),
		)
		.returning({ threshold: alertTable.threshold });
	if (claimed.length === 0) {
		return;
	}

	const threshold = Decimal.min(...claimed.map((row) => row.threshold));
	const currentBalance = new Decimal(org.credits);
	const [recipients, invoiced] = await Promise.all([
		resolveCreditAlertRecipients(org.id, org.creditAlertRecipients),
		paysOutsideStripe(org),
	]);

	for (const to of recipients) {
		try {
			if (!(await canSendFollowUp(to, "credit_alerts"))) {
				logger.info(
					"Credit threshold alert skipped: recipient opted out or ineligible",
					{
						organizationId: org.id,
					},
				);
				continue;
			}
			if (process.env.EMAIL_FOLLOW_UPS !== "true") {
				logger.info("Credit threshold alert (dry run)", {
					kind: "credit_threshold_alert",
					organizationId: org.id,
					to,
					threshold: threshold.toFixed(2),
					currentBalance: currentBalance.toFixed(2),
				});
				continue;
			}
			await sendCreditThresholdEmail({
				to,
				organizationId: org.id,
				organizationName: org.name,
				threshold: threshold.toFixed(2),
				currentBalance: currentBalance.toFixed(2),
				invoiced,
				idempotencyKey: `credit-threshold:${org.id}:${threshold.toFixed(2)}:${debit.after}:${to}`,
			});
			posthog.capture({
				distinctId: "organization",
				event: "credit_threshold_alert_sent",
				groups: { organization: org.id },
				properties: {
					threshold: threshold.toNumber(),
					organization: org.id,
				},
			});
		} catch (error) {
			logger.error(
				`Error sending credit threshold alert for org ${org.id}`,
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}
}
