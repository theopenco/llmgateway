import {
	and,
	childSafetyCaseAlertedBefore,
	childSafetyCaseAlertGeneration,
	childSafetyCaseNewConfirmedImages,
	childSafetyReviewCase,
	db,
	eq,
	inArray,
	isNotNull,
	isNull,
	organization,
	user,
	userOrganization,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { CHILD_SAFETY_REVIEW_BLOCK_REASON } from "@llmgateway/shared/child-safety-review";
import {
	fromEmail,
	getResendClient,
	replyToEmail,
} from "@llmgateway/shared/email";

export interface ChildSafetyEmail {
	to: string[];
	subject: string;
	text: string;
}

export type SendChildSafetyEmail = (email: ChildSafetyEmail) => Promise<void>;

const BATCH_SIZE = 50;

async function sendWithResend(email: ChildSafetyEmail): Promise<void> {
	const client = getResendClient();
	if (!client) {
		throw new Error("RESEND_API_KEY is not configured");
	}
	const { error } = await client.emails.send({
		from: fromEmail,
		replyTo: replyToEmail,
		...email,
	});
	if (error) {
		throw new Error(`Resend API error: ${error.message}`);
	}
}

/** Reviewer addresses; falls back to the full-access admins. */
export function getChildSafetyReviewerEmails(): string[] {
	const raw =
		process.env.CHILD_SAFETY_REVIEW_ALERT_EMAILS ??
		process.env.ADMIN_FULL_ACCESS_EMAILS ??
		"";
	return [
		...new Set(
			raw
				.split(",")
				.map((entry) => entry.trim())
				.filter(Boolean),
		),
	];
}

function adminCaseUrl(caseId: string): string {
	const base = (process.env.ADMIN_URL ?? "https://admin.llmgateway.io").replace(
		/\/+$/,
		"",
	);
	return `${base}/content-filter/child-safety-review/${encodeURIComponent(caseId)}`;
}

async function alertReviewers(
	send: SendChildSafetyEmail,
	now: Date,
): Promise<void> {
	const cases = await db
		.select({
			id: childSafetyReviewCase.id,
			organizationId: childSafetyReviewCase.organizationId,
			hitCount: childSafetyReviewCase.hitCount,
			autoSuspended: childSafetyReviewCase.autoSuspended,
			alertGeneration: childSafetyCaseAlertGeneration,
			alertedBefore: childSafetyCaseAlertedBefore,
			newConfirmedImages: childSafetyCaseNewConfirmedImages,
		})
		.from(childSafetyReviewCase)
		.where(isNull(childSafetyReviewCase.reviewersAlertedAt))
		.limit(BATCH_SIZE);
	if (cases.length === 0) {
		return;
	}
	const reviewers = getChildSafetyReviewerEmails();
	if (reviewers.length === 0) {
		logger.error(
			"Child-safety review cases await an alert but no reviewer address is configured",
			new Error("CHILD_SAFETY_REVIEW_ALERT_EMAILS is empty"),
			{ caseIds: cases.map((item) => item.id) },
		);
		return;
	}
	for (const item of cases) {
		try {
			// Ids and counts only: the content stays in the admin dashboard.
			await send({
				to: reviewers,
				subject: `[Priority] Child-safety review case ${item.id}`,
				text: [
					"A high-confidence child-safety hit opened or joined a review case.",
					"",
					`Case: ${item.id}`,
					`Organization: ${item.organizationId}`,
					`Hits so far: ${item.hitCount}`,
					item.alertedBefore
						? `New confirmed images since the last alert: ${item.newConfirmedImages}`
						: `Confirmed images: ${item.newConfirmedImages}`,
					`Suspended pending review: ${item.autoSuspended ? "yes" : "no"}`,
					"",
					`Review: ${adminCaseUrl(item.id)}`,
				].join("\n"),
			});
			// A hit that asked for a new alert meanwhile is alerted on the next
			// pass; any other hit is covered by this email. The row lock comes
			// first, so the generation check sees a hit that held it.
			await db.transaction(async (tx) => {
				await tx
					.select({ id: childSafetyReviewCase.id })
					.from(childSafetyReviewCase)
					.where(eq(childSafetyReviewCase.id, item.id))
					.for("update");
				await tx
					.update(childSafetyReviewCase)
					.set({ reviewersAlertedAt: now })
					.where(
						and(
							eq(childSafetyReviewCase.id, item.id),
							eq(childSafetyCaseAlertGeneration, item.alertGeneration),
						),
					);
			});
		} catch (error) {
			logger.error(
				"Failed to alert child-safety reviewers",
				error instanceof Error ? error : new Error(String(error)),
				{ caseId: item.id },
			);
		}
	}
}

async function notifyOwners(
	send: SendChildSafetyEmail,
	now: Date,
): Promise<void> {
	// Only organizations still suspended for review: a case dismissed before
	// the worker ran needs no notice.
	const cases = await db
		.select({
			id: childSafetyReviewCase.id,
			organizationId: childSafetyReviewCase.organizationId,
			organizationName: organization.name,
		})
		.from(childSafetyReviewCase)
		.innerJoin(
			organization,
			eq(organization.id, childSafetyReviewCase.organizationId),
		)
		.where(
			and(
				isNotNull(childSafetyReviewCase.suspendedAt),
				isNull(childSafetyReviewCase.ownersNotifiedAt),
				inArray(childSafetyReviewCase.status, ["open", "suspended"]),
				eq(organization.status, "inactive"),
				eq(organization.blockReason, CHILD_SAFETY_REVIEW_BLOCK_REASON),
			),
		)
		.limit(BATCH_SIZE);
	for (const item of cases) {
		try {
			const owners = await db
				.select({ email: user.email })
				.from(userOrganization)
				.innerJoin(user, eq(user.id, userOrganization.userId))
				.where(
					and(
						eq(userOrganization.organizationId, item.organizationId),
						eq(userOrganization.role, "owner"),
						eq(user.emailVerified, true),
					),
				);
			const to = [...new Set(owners.map((owner) => owner.email))];
			if (to.length > 0) {
				await send({
					to,
					subject: "Your LLM Gateway organization is suspended pending review",
					text: [
						"Hello,",
						"",
						`API access for your organization "${item.organizationName}" is suspended while our team reviews recent activity under our Terms of Use. API requests are rejected until the review is complete.`,
						"",
						"If you believe this is a mistake, reply to this email.",
						"",
						"LLM Gateway",
					].join("\n"),
				});
			}
			await db
				.update(childSafetyReviewCase)
				.set({ ownersNotifiedAt: now })
				.where(eq(childSafetyReviewCase.id, item.id));
		} catch (error) {
			logger.error(
				"Failed to notify owners of a child-safety suspension",
				error instanceof Error ? error : new Error(String(error)),
				{ caseId: item.id },
			);
		}
	}
}

/**
 * Alert reviewers of new child-safety review cases and notify the owners of
 * organizations suspended pending review. Each case is emailed once; a failed
 * send is retried on the next pass.
 */
export async function processChildSafetyReviewEmails(
	send: SendChildSafetyEmail = sendWithResend,
	now: Date = new Date(),
): Promise<void> {
	await alertReviewers(send, now);
	await notifyOwners(send, now);
}
