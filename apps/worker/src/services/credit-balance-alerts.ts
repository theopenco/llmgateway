import { createHash, randomUUID } from "node:crypto";

import { Decimal } from "decimal.js";

import { posthog } from "@/posthog.js";
import { interruptibleSleep } from "@/shutdown.js";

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

/** Tries per recipient within one check, and the pause between them. */
const SEND_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1000;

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
	const keyFor = (to: string) =>
		// Hashed recipient keeps the key within the provider's 256 chars.
		`credit-threshold:${lowest.id}:${lowest.epoch}:${payloadTag}:${createHash("sha256").update(to).digest("hex").slice(0, 24)}`;
	let sent = 0;
	let pending = sendable;
	try {
		// Failed recipients are retried in this check, paced like other
		// follow-up emails; it runs after the debit committed, off billing.
		for (
			let attempt = 1;
			attempt <= SEND_ATTEMPTS && pending.length > 0;
			attempt++
		) {
			if (attempt > 1) {
				await interruptibleSleep(RETRY_DELAY_MS);
			}
			const failed: string[] = [];
			for (const to of pending) {
				try {
					await sendCreditThresholdEmail({
						to,
						organizationId: org.id,
						organizationName: org.name,
						threshold,
						currentBalance: alertBalance,
						invoiced,
						idempotencyKey: keyFor(to),
					});
					sent++;
					posthog.capture({
						distinctId: "organization",
						event: "credit_threshold_alert_sent",
						groups: { organization: org.id },
						properties: { threshold: Number(threshold), organization: org.id },
					});
				} catch (error) {
					failed.push(to);
					logger.warn("Credit threshold alert send failed", {
						organizationId: org.id,
						attempt,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			pending = failed;
		}
		if (pending.length > 0) {
			logger.error(
				sent > 0
					? "Credit threshold alert not delivered to some recipients; not retried"
					: "Credit threshold alert failed for every recipient; stays due",
				{
					organizationId: org.id,
					undelivered: pending.length,
					recipients: sendable.length,
					attempts: SEND_ATTEMPTS,
				},
			);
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
