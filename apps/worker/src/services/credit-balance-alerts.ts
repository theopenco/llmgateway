import { createHash, randomUUID } from "node:crypto";

import { Decimal } from "decimal.js";

import { posthog } from "@/posthog.js";

import {
	and,
	db,
	eq,
	inArray,
	isNull,
	lt,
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

const alertTable = tables.creditBalanceAlert;

/** How long a worker may hold a send before another one takes it over. */
const CLAIM_LEASE = sql`interval '10 minutes'`;

interface ThresholdRow {
	id: string;
	threshold: string;
	firedAt: Date | null;
	epoch: number;
}

/** Thresholds that are armed and above the balance. */
export function dueThresholds<T extends ThresholdRow>(
	rows: T[],
	balance: string,
): T[] {
	const current = new Decimal(balance);
	return rows.filter(
		(row) => row.firedAt === null && current.lessThan(row.threshold),
	);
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
 * Sends the alert for every due threshold (one email per recipient, naming
 * the lowest) and marks them fired only after a send succeeded. Whatever
 * fails (a read, the provider, the process) leaves them due, so the next
 * debit's check sends it. A lease on the rows keeps two workers from sending
 * the same alert; a re-arm during the send (`epoch` moved) keeps it armed.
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
): Promise<void> {
	const due = dueThresholds(rows, org.credits);
	if (due.length === 0) {
		return;
	}

	const [recipients, invoiced] = await Promise.all([
		resolveCreditAlertRecipients(org.id, org.creditAlertRecipients),
		paysOutsideStripe(org),
	]);
	const sendable: string[] = [];
	for (const to of recipients) {
		if (await canSendFollowUp(to, "credit_alerts")) {
			sendable.push(to);
		}
	}
	const currentBalance = new Decimal(org.credits).toFixed(2);
	if (sendable.length === 0) {
		logger.info("Credit threshold alert not sent: no eligible recipient", {
			organizationId: org.id,
		});
		return;
	}
	if (process.env.EMAIL_FOLLOW_UPS !== "true") {
		logger.info("Credit threshold alert (dry run)", {
			kind: "credit_threshold_alert",
			organizationId: org.id,
			to: sendable,
			threshold: Decimal.min(...due.map((row) => row.threshold)).toFixed(2),
			currentBalance,
		});
		return;
	}

	const claimToken = randomUUID();
	const claimed = await db
		.update(alertTable)
		.set({
			claimedAt: sql`now()`,
			claimToken,
			pendingBalance: sql`coalesce(${alertTable.pendingBalance}, ${org.credits})`,
		})
		.where(
			and(
				// Only the epoch this check read, so a stale check cannot attach its
				// balance to a crossing that re-armed after it read.
				or(
					...due.map((row) =>
						and(eq(alertTable.id, row.id), eq(alertTable.epoch, row.epoch)),
					),
				),
				isNull(alertTable.firedAt),
				or(
					isNull(alertTable.claimedAt),
					lt(alertTable.claimedAt, sql`now() - ${CLAIM_LEASE}`),
				),
			),
		)
		.returning({
			id: alertTable.id,
			threshold: alertTable.threshold,
			epoch: alertTable.epoch,
			pendingBalance: alertTable.pendingBalance,
		});
	if (claimed.length === 0) {
		return;
	}

	const lowest = claimed.reduce((a, b) =>
		new Decimal(b.threshold).lessThan(a.threshold) ? b : a,
	);
	const threshold = new Decimal(lowest.threshold).toFixed(2);
	const alertBalance = new Decimal(
		lowest.pendingBalance ?? org.credits,
	).toFixed(2);
	// Name and payment route can change between attempts; a changed payload
	// needs a new key, since the provider rejects a reused key with a new body.
	const payloadTag = createHash("sha256")
		.update(`${org.name}\0${invoiced}`)
		.digest("hex")
		.slice(0, 12);
	let sent = 0;
	try {
		for (const to of sendable) {
			try {
				await sendCreditThresholdEmail({
					to,
					organizationId: org.id,
					organizationName: org.name,
					threshold,
					currentBalance: alertBalance,
					invoiced,
					// Hashed recipient keeps the key within the provider's 256 chars.
					idempotencyKey: `credit-threshold:${lowest.id}:${lowest.epoch}:${payloadTag}:${createHash("sha256").update(to).digest("hex").slice(0, 24)}`,
				});
				sent++;
				posthog.capture({
					distinctId: "organization",
					event: "credit_threshold_alert_sent",
					groups: { organization: org.id },
					properties: { threshold: Number(threshold), organization: org.id },
				});
			} catch (error) {
				logger.error(
					`Error sending credit threshold alert for org ${org.id}`,
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		}
	} finally {
		// One statement for every claimed row, so a failure leaves them all
		// claimed together; a row re-armed meanwhile (epoch moved) stays armed.
		const claimedEpoch = sql`case ${sql.join(
			claimed.map(
				(row) =>
					sql`when ${alertTable.id} = ${row.id} then ${row.epoch}::integer`,
			),
			sql` `,
		)} end`;
		await db
			.update(alertTable)
			.set(
				sent > 0
					? {
							claimedAt: null,
							claimToken: null,
							firedAt: sql`case when ${alertTable.epoch} = ${claimedEpoch} then now() else null end`,
							pendingBalance: null,
							lastAlertedAt: sql`now()`,
							lastAlertedBalance: alertBalance,
						}
					: { claimedAt: null, claimToken: null },
			)
			// A successor that took over an expired lease owns the row now.
			.where(
				and(
					inArray(
						alertTable.id,
						claimed.map((row) => row.id),
					),
					eq(alertTable.claimToken, claimToken),
				),
			);
	}
}
