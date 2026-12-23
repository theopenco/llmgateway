import { createHash } from "node:crypto";

import { interruptibleSleep, isStopRequested } from "@/shutdown.js";

import {
	and,
	isEmailSuppressed,
	db,
	eq,
	followUpEmail,
	inArray,
	organization,
	project,
	projectHourlyStats,
	resolveVerifiedOrgRecipient,
	sql,
	transaction,
	userOrganization,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	fromEmail,
	getResendClient,
	replyToEmail,
} from "@llmgateway/shared/email";
import {
	buildUnsubscribeHeaders,
	renderFooterText,
	signUnsubscribeToken,
} from "@llmgateway/shared/email-unsubscribe";

import type { EmailCategory } from "@llmgateway/shared/email-unsubscribe";

type FollowUpEmailType = "no_purchase" | "low_usage" | "no_repurchase";

/**
 * Which optional category each nudge belongs to. `no_repurchase` is a credit
 * balance reminder rather than a promotion, so it rides with the low-balance
 * alerts and is toggled separately from product tips.
 */
const FOLLOW_UP_CATEGORIES: Record<FollowUpEmailType, EmailCategory> = {
	no_purchase: "marketing",
	low_usage: "marketing",
	no_repurchase: "credit_alerts",
};

const FOLLOW_UP_MAX_AGE_DAYS = Number(
	process.env.FOLLOW_UP_MAX_AGE_DAYS ?? "30",
);
const HIGH_SPEND_THRESHOLD = 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const maxAgeMs = FOLLOW_UP_MAX_AGE_DAYS * MS_PER_DAY;

/**
 * Evaluated per run, not at module load: the worker is long-lived, so a cutoff
 * captured once would freeze the eligibility window for the process's lifetime.
 */
function getMaxAgeAgo(): Date {
	return new Date(Date.now() - maxAgeMs);
}

// ─── Email Sending ──────────────────────────────────────────────────────────

/**
 * Appends the unsubscribe footer and the RFC 8058 headers. Shared with the
 * dry-run log so what we review locally is what would actually go out.
 */
function composeFollowUpBody(
	to: string,
	text: string,
	category: EmailCategory,
): { text: string; headers: Record<string, string> } {
	const token = signUnsubscribeToken({ email: to, category });
	return {
		text: `${text}${renderFooterText(category, token)}`,
		headers: buildUnsubscribeHeaders(token),
	};
}

async function sendFollowUpEmail(opts: {
	to: string;
	subject: string;
	text: string;
	category: EmailCategory;
	idempotencyKey?: string;
}): Promise<void> {
	const client = getResendClient();
	// Throw so callers release their claim or skip their dedup record instead
	// of treating an unsent email as sent.
	if (!client) {
		throw new Error(
			`RESEND_API_KEY is not configured; email with subject "${opts.subject}" was not sent`,
		);
	}

	const { data, error } = await client.emails.send(
		{
			from: fromEmail,
			to: [opts.to],
			replyTo: replyToEmail,
			subject: opts.subject,
			...composeFollowUpBody(opts.to, opts.text, opts.category),
		},
		opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : undefined,
	);

	if (error) {
		throw new Error(`Resend API error: ${error.message}`);
	}

	logger.info("Follow-up email sent successfully", {
		to: opts.to,
		subject: opts.subject,
		messageId: data?.id,
	});
}

// ─── Email Content ───────────────────────────────────────────────────────────

function getEmailContent(type: FollowUpEmailType): {
	subject: string;
	text: string;
} {
	switch (type) {
		case "no_purchase":
			return {
				subject:
					"Get started with LLM Gateway - Add credits to unlock all models",
				text: `Hi there,

Thanks for signing up for LLM Gateway! We noticed you haven't added any credits yet.

With credits you can access 300+ AI models from OpenAI, Anthropic, Google, and more through a single API. Here's how to get started:

1. Log in at https://llmgateway.io/dashboard
2. Add credits under Settings > Billing
3. Create an API key
4. Start making requests using the OpenAI-compatible API

Read our quickstart here: https://docs.llmgateway.io/quick-start

If you have any questions, just reply to this email and we'll be happy to help.

Best,
The LLM Gateway Team`,
			};

		case "low_usage":
			return {
				subject:
					"Your LLM Gateway credits are waiting - Need help getting started?",
				text: `Hi there,

We noticed you added credits to your LLM Gateway account a few days ago but haven't used much yet.

If you're having trouble getting started, here are some resources:

- Getting started in 5 minutes: https://llmgateway.io/blog/getting-started-in-5-minutes
- Documentation: https://docs.llmgateway.io
- Lounge: https://lounge.llmgateway.io (test models without writing code)

If something isn't working as expected or you need help with your setup, reply to this email and we'll get you sorted out.

Best,
The LLM Gateway Team`,
			};

		case "no_repurchase":
			return {
				subject: "Your LLM Gateway credits are running low",
				text: `Hi there,

You've been making great use of LLM Gateway! We noticed your credits are getting low and you haven't topped up in a while.

To keep your API access running smoothly, you can:

1. Top up credits: https://llmgateway.io/dashboard
2. Enable auto top-up under Settings > Billing so you never run out

If there's anything we can improve, we'd love to hear your feedback. Just reply to this email.

Best,
The LLM Gateway Team`,
			};
	}
}

// ─── Send & Record ───────────────────────────────────────────────────────────

/** Recipient-suppression gate for an optional nudge. */
export async function canSendFollowUp(
	recipientEmail: string,
	category: EmailCategory,
): Promise<boolean> {
	const domain = recipientEmail.trim().toLowerCase().split("@").at(-1) ?? "";
	if (
		/(^|\.)(example\.(com|net|org)|example|invalid|test|localhost)\.?$/.test(
			domain,
		)
	) {
		return false;
	}
	return !(await isEmailSuppressed(recipientEmail, category));
}

/**
 * A retry after an ambiguous failure (Resend accepted, then timed out) must not
 * deliver the once-ever nudge twice. The key covers the recipient, so a changed
 * recipient sends a fresh request instead of conflicting with the old payload.
 * no_purchase is deduplicated per recipient, so its retry may come from
 * another org sharing that address and omits the org.
 */
function followUpIdempotencyKey(
	emailType: FollowUpEmailType,
	organizationId: string,
	recipientEmail: string,
): string {
	const recipient = createHash("sha256").update(recipientEmail).digest("hex");
	return emailType === "no_purchase"
		? `follow-up/${emailType}/${recipient}`
		: `follow-up/${emailType}/${organizationId}/${recipient}`;
}

async function sendAndRecord(
	organizationId: string,
	emailType: FollowUpEmailType,
	recipientEmail: string,
): Promise<void> {
	const { subject, text } = getEmailContent(emailType);
	const category = FOLLOW_UP_CATEGORIES[emailType];

	// Checked before the ledger insert: recording a send we then suppress would
	// burn the org's once-ever slot for this type, so a later resubscribe could
	// never be honoured.
	if (!(await canSendFollowUp(recipientEmail, category))) {
		logger.info("Follow-up email skipped for ineligible recipient", {
			emailType,
			organizationId,
		});
		return;
	}

	// The unique (org, type) insert is the claim that keeps replicas from
	// double-sending; it is released below if the send fails so the next run
	// retries.
	const result = await db
		.insert(followUpEmail)
		.values({
			organizationId,
			emailType,
			sentTo: recipientEmail,
		})
		.onConflictDoNothing();

	if (result.rowCount === 0) {
		logger.info("Follow-up email already sent, skipping", {
			emailType,
			organizationId,
		});
		return;
	}

	if (process.env.EMAIL_FOLLOW_UPS === "true") {
		try {
			await sendFollowUpEmail({
				to: recipientEmail,
				subject,
				text,
				category,
				idempotencyKey: followUpIdempotencyKey(
					emailType,
					organizationId,
					recipientEmail,
				),
			});
		} catch (error) {
			await db
				.delete(followUpEmail)
				.where(
					and(
						eq(followUpEmail.organizationId, organizationId),
						eq(followUpEmail.emailType, emailType),
					),
				);
			throw error;
		}
		await interruptibleSleep(1000);
	} else {
		logger.info("Follow-up email (dry run)", {
			kind: "email_follow_up",
			emailType,
			organizationId,
			to: recipientEmail,
			subject,
			...composeFollowUpBody(recipientEmail, text, category),
		});
	}
}

// ─── Email A: Signed up but never bought credits (>24h) ─────────────────────

export async function processNoPurchaseEmails(): Promise<void> {
	const twentyFourHoursAgo = new Date(Date.now() - MS_PER_DAY);

	const eligibleOrgs = await db
		.select({
			organizationId: organization.id,
		})
		.from(organization)
		.where(
			and(
				sql`${organization.createdAt} < ${twentyFourHoursAgo}`,
				sql`${organization.createdAt} > ${getMaxAgeAgo()}`,
				eq(organization.devPlan, "none"),
				eq(organization.status, "active"),
				// Only nudge normal pay-as-you-go team orgs. Personal orgs back the
				// DevPass coding product and chat orgs back Lounge — both
				// have their own billing and are hidden from the dashboard, so they
				// should never receive the "add credits" email.
				eq(organization.kind, "default"),
				sql`${organization.id} NOT IN (
					SELECT ${transaction.organizationId}
					FROM ${transaction}
					WHERE ${transaction.type} = 'credit_topup'
					AND ${transaction.status} = 'completed'
				)`,
				sql`${organization.id} NOT IN (
					SELECT ${followUpEmail.organizationId}
					FROM ${followUpEmail}
					WHERE ${followUpEmail.emailType} = 'no_purchase'
				)`,
				// Skip orgs whose owner already subscribes to a DevPass plan on any
				// of their organizations — they shouldn't be nudged to add credits.
				sql`${organization.id} NOT IN (
					SELECT owner_membership.organization_id
					FROM ${userOrganization} owner_membership
					WHERE owner_membership.role = 'owner'
					AND owner_membership.user_id IN (
						SELECT devpass_membership.user_id
						FROM ${userOrganization} devpass_membership
						JOIN ${organization} devpass_org
							ON devpass_org.id = devpass_membership.organization_id
						WHERE devpass_org.dev_plan != 'none'
					)
				)`,
			),
		);

	// Resolve the recipient for each org up front so we can deduplicate on the
	// actual address the email is delivered to (billingEmail, falling back to the
	// owner). Keying on the recipient — not org ownership — means a shared billing
	// contact is nudged once across all their orgs, while a co-owner with their
	// own address still gets nudged for their own credit-less org.
	const candidates: { organizationId: string; email: string }[] = [];
	for (const { organizationId } of eligibleOrgs) {
		if (isStopRequested()) {
			break;
		}
		const email = await resolveVerifiedOrgRecipient(organizationId);
		if (!email) {
			logger.warn("No email found for org, skipping no_purchase follow-up", {
				organizationId,
			});
			continue;
		}
		candidates.push({ organizationId, email });
	}

	if (candidates.length === 0) {
		return;
	}

	// Recipients already nudged in a previous run, matched on the recorded
	// recipient address (sentTo) rather than current org ownership, which can
	// change after the fact.
	const recipientEmails = [...new Set(candidates.map((c) => c.email))];
	const priorSends = await db
		.select({ sentTo: followUpEmail.sentTo })
		.from(followUpEmail)
		.where(
			and(
				eq(followUpEmail.emailType, "no_purchase"),
				inArray(followUpEmail.sentTo, recipientEmails),
			),
		);
	const handledRecipients = new Set(priorSends.map((r) => r.sentTo));

	for (const { organizationId, email } of candidates) {
		if (isStopRequested()) {
			break;
		}
		// Within-run guard: two orgs sharing a recipient both pass the cross-run
		// check above before either send is recorded.
		if (handledRecipients.has(email)) {
			continue;
		}
		try {
			await sendAndRecord(organizationId, "no_purchase", email);
			handledRecipients.add(email);
		} catch (error) {
			logger.error(
				`Error sending no_purchase follow-up for org ${organizationId}`,
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}
}

// ─── Email B: Bought credits, used <2% after 3 days ─────────────────────────

export async function processLowUsageEmails(): Promise<void> {
	const threeDaysMs = 3 * MS_PER_DAY;
	const threeDaysAgo = new Date(Date.now() - threeDaysMs);

	const rows = await db.execute<{
		organization_id: string;
		total_purchased: string;
		total_spent: string;
	}>(sql`
		SELECT
			t.organization_id,
			t.total_purchased,
			COALESCE(s.total_spent, 0) AS total_spent
		FROM (
			SELECT
				${transaction.organizationId} AS organization_id,
				SUM(CAST(${transaction.creditAmount} AS NUMERIC)) AS total_purchased,
				MIN(${transaction.createdAt}) AS first_topup
			FROM ${transaction}
			WHERE ${transaction.type} = 'credit_topup'
			AND ${transaction.status} = 'completed'
			-- Only orgs with a topup inside the follow-up window can qualify; the
			-- pre-filter keeps the aggregate (and the per-org spend lookup below)
			-- off the full topup history.
			AND ${transaction.organizationId} IN (
				SELECT ${transaction.organizationId}
				FROM ${transaction}
				WHERE ${transaction.type} = 'credit_topup'
				AND ${transaction.status} = 'completed'
				AND ${transaction.createdAt} > ${getMaxAgeAgo()}
			)
			GROUP BY ${transaction.organizationId}
			HAVING MIN(${transaction.createdAt}) < ${threeDaysAgo}
			AND MIN(${transaction.createdAt}) > ${getMaxAgeAgo()}
		) t
		LEFT JOIN LATERAL (
			SELECT SUM(cast(${projectHourlyStats.cost} as double precision)) AS total_spent
			FROM ${project}
			JOIN ${projectHourlyStats} ON ${projectHourlyStats.projectId} = ${project.id}
			WHERE ${project.organizationId} = t.organization_id
		) s ON true
		JOIN ${organization} o ON o.id = t.organization_id
		WHERE o.status = 'active'
		AND COALESCE(s.total_spent, 0) < (t.total_purchased * 0.02)
		AND COALESCE(s.total_spent, 0) < ${HIGH_SPEND_THRESHOLD}
		AND t.organization_id NOT IN (
			SELECT ${followUpEmail.organizationId}
			FROM ${followUpEmail}
			WHERE ${followUpEmail.emailType} = 'low_usage'
		)
	`);

	for (const row of rows.rows) {
		if (isStopRequested()) {
			break;
		}
		const organizationId = row.organization_id;
		try {
			const email = await resolveVerifiedOrgRecipient(organizationId);
			if (!email) {
				logger.warn("No email found for org, skipping low_usage follow-up", {
					organizationId,
				});
				continue;
			}
			await sendAndRecord(organizationId, "low_usage", email);
			logger.info("Processed low_usage follow-up", {
				kind: "email_follow_up",
				emailType: "low_usage",
				organizationId,
				totalPurchased: row.total_purchased,
				totalSpent: row.total_spent,
			});
		} catch (error) {
			logger.error(
				`Error sending low_usage follow-up for org ${organizationId}`,
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}
}

// ─── Email C: Consumed >=50%, last topup >2 weeks ago, no repurchase ─────────

export async function processNoRepurchaseEmails(): Promise<void> {
	const twoWeeksMs = 14 * MS_PER_DAY;
	const twoWeeksAgo = new Date(Date.now() - twoWeeksMs);

	const rows = await db.execute<{
		organization_id: string;
		total_purchased: string;
		total_spent: string;
	}>(sql`
		SELECT
			t.organization_id,
			t.total_purchased,
			COALESCE(s.total_spent, 0) AS total_spent
		FROM (
			SELECT
				${transaction.organizationId} AS organization_id,
				SUM(CAST(${transaction.creditAmount} AS NUMERIC)) AS total_purchased,
				MAX(${transaction.createdAt}) AS last_topup
			FROM ${transaction}
			WHERE ${transaction.type} = 'credit_topup'
			AND ${transaction.status} = 'completed'
			-- Only orgs with a topup inside the follow-up window can qualify; the
			-- pre-filter keeps the aggregate (and the per-org spend lookup below)
			-- off the full topup history.
			AND ${transaction.organizationId} IN (
				SELECT ${transaction.organizationId}
				FROM ${transaction}
				WHERE ${transaction.type} = 'credit_topup'
				AND ${transaction.status} = 'completed'
				AND ${transaction.createdAt} > ${getMaxAgeAgo()}
			)
			GROUP BY ${transaction.organizationId}
			HAVING MAX(${transaction.createdAt}) < ${twoWeeksAgo}
			AND MAX(${transaction.createdAt}) > ${getMaxAgeAgo()}
		) t
		LEFT JOIN LATERAL (
			SELECT SUM(cast(${projectHourlyStats.cost} as double precision)) AS total_spent
			FROM ${project}
			JOIN ${projectHourlyStats} ON ${projectHourlyStats.projectId} = ${project.id}
			WHERE ${project.organizationId} = t.organization_id
		) s ON true
		LEFT JOIN ${organization} o ON o.id = t.organization_id
		WHERE o.status = 'active'
		AND COALESCE(s.total_spent, 0) >= (t.total_purchased * 0.50)
		AND COALESCE(s.total_spent, 0) < ${HIGH_SPEND_THRESHOLD}
		AND (o.auto_top_up_enabled = false OR o.auto_top_up_enabled IS NULL)
		AND t.organization_id NOT IN (
			SELECT ${followUpEmail.organizationId}
			FROM ${followUpEmail}
			WHERE ${followUpEmail.emailType} = 'no_repurchase'
		)
	`);

	for (const row of rows.rows) {
		if (isStopRequested()) {
			break;
		}
		const organizationId = row.organization_id;
		try {
			const email = await resolveVerifiedOrgRecipient(organizationId);
			if (!email) {
				logger.warn(
					"No email found for org, skipping no_repurchase follow-up",
					{ organizationId },
				);
				continue;
			}
			await sendAndRecord(organizationId, "no_repurchase", email);
			logger.info("Processed no_repurchase follow-up", {
				kind: "email_follow_up",
				emailType: "no_repurchase",
				organizationId,
				totalPurchased: row.total_purchased,
				totalSpent: row.total_spent,
			});
		} catch (error) {
			logger.error(
				`Error sending no_repurchase follow-up for org ${organizationId}`,
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}
}

// ─── Low Balance Alert Emails ─────────────────────────────────────────────────

const DASHBOARD_URL = "https://llmgateway.io/dashboard";

function billingUrl(organizationId: string): string {
	return `${DASHBOARD_URL}/${organizationId}/org/billing`;
}

function formatUsd(amount: string): string {
	const value = Number(amount);
	const digits = Math.abs(value).toLocaleString("en-US", {
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	});
	return value < 0 ? `-$${digits}` : `$${digits}`;
}

/** Subject and body of a dollar threshold alert, before the footer. */
export function renderCreditThresholdEmail(opts: {
	organizationId: string;
	organizationName: string;
	threshold: string;
	currentBalance: string;
	invoiced: boolean;
}): { subject: string; text: string } {
	const name = opts.organizationName.replace(/\s+/g, " ").trim();
	const threshold = formatUsd(opts.threshold);
	const billing = billingUrl(opts.organizationId);
	const action = opts.invoiced
		? `To add credits, contact your LLM Gateway account contact or reply to this email. Balance and transactions: ${billing}`
		: `Add credits on the billing page: ${billing}`;
	return {
		subject: `${name}: LLM Gateway credit balance below ${threshold}`,
		text: `Hi there,

The credit balance of your LLM Gateway organization "${name}" has dropped below ${threshold}.

Alert threshold: ${threshold}
Current balance: ${formatUsd(opts.currentBalance)}

${action}

An owner or admin of the organization set up this alert. Change its thresholds and recipients on the billing page.

Best,
The LLM Gateway Team`,
	};
}

export async function sendCreditThresholdEmail(opts: {
	to: string;
	organizationId: string;
	organizationName: string;
	threshold: string;
	currentBalance: string;
	invoiced: boolean;
	idempotencyKey: string;
}): Promise<void> {
	await sendFollowUpEmail({
		to: opts.to,
		...renderCreditThresholdEmail(opts),
		category: "credit_alerts",
		idempotencyKey: opts.idempotencyKey,
	});
}

export async function sendLowBalanceEmail(opts: {
	to: string;
	currentBalance: number;
	threshold: string;
	organizationId: string;
	/** Tops up outside Stripe: no card or auto top-up advice. */
	invoiced?: boolean;
}): Promise<void> {
	const thresholdLabel = opts.threshold === "20" ? "20%" : "5%";
	const subject =
		opts.threshold === "5"
			? "Urgent: Your LLM Gateway credits are almost gone"
			: "Your LLM Gateway credits are running low";

	const text = `Hi there,

Your LLM Gateway credit balance has dropped below ${thresholdLabel} of your last top-up.

Current balance: $${opts.currentBalance.toFixed(2)}

${
	opts.invoiced
		? `To keep your API access uninterrupted, contact your LLM Gateway account contact or reply to this email to add credits. Balance and transactions: ${billingUrl(opts.organizationId)}`
		: `To keep your API access uninterrupted:

1. Top up now: ${DASHBOARD_URL}
2. Enable auto-reload: ${billingUrl(opts.organizationId)} (scroll to Auto Top-Up)

Auto-reload ensures you never run out — your card is charged automatically when credits get low.`
}

Best,
The LLM Gateway Team`;

	await sendFollowUpEmail({
		to: opts.to,
		subject,
		text,
		category: "credit_alerts",
	});
}

// ─── Main orchestrator ───────────────────────────────────────────────────────

async function processFollowUpEmails(): Promise<void> {
	await processNoPurchaseEmails();
	await processLowUsageEmails();
	await processNoRepurchaseEmails();
}

// ─── Worker Loop ─────────────────────────────────────────────────────────────

const FOLLOW_UP_EMAILS_LOCK_KEY = "follow_up_emails";

export async function runFollowUpEmailsLoop(deps: {
	shouldStop: () => boolean;
	acquireLock: (key: string) => Promise<boolean>;
	releaseLock: (key: string) => Promise<void>;
	interruptibleSleep: (ms: number) => Promise<void>;
	registerLoop: () => void;
	unregisterLoop: () => void;
}): Promise<void> {
	deps.registerLoop();

	const interval = (process.env.NODE_ENV === "production" ? 3600 : 60) * 1000;
	logger.info(
		`Starting follow-up emails loop (interval: ${interval / 1000} seconds)...`,
	);

	try {
		while (!deps.shouldStop()) {
			try {
				const lockAcquired = await deps.acquireLock(FOLLOW_UP_EMAILS_LOCK_KEY);
				if (lockAcquired) {
					try {
						await processFollowUpEmails();
					} finally {
						await deps.releaseLock(FOLLOW_UP_EMAILS_LOCK_KEY);
					}
				}

				if (!deps.shouldStop()) {
					await deps.interruptibleSleep(interval);
				}
			} catch (error) {
				logger.error(
					"Error in follow-up emails loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				if (!deps.shouldStop()) {
					await deps.interruptibleSleep(30000);
				}
			}
		}
	} finally {
		deps.unregisterLoop();
		logger.info("Follow-up emails loop stopped");
	}
}
