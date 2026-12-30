import { runInBackground } from "@/lib/background-tasks.js";
import { sendNewsletterConfirmation } from "@/lib/newsletter-confirmation.js";
import { EmailRejectedError } from "@/utils/email.js";
import { errorForLog } from "@/utils/error-for-log.js";

import { and, db, eq, isNull, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

/** Whether an email sign-up came with the newsletter box ticked. */
export function asksForNewsletter(
	path: string | undefined,
	body: unknown,
): boolean {
	return (
		path === "/sign-up/email" &&
		(body as { newsletter?: unknown } | undefined)?.newsletter === true
	);
}

/**
 * Takes the wish off the account, so of any number of calls one gets it, and
 * returns the address to mail: the one the wish was given for, if it still is
 * the account's and is confirmed. Self-hosted installs have no confirmation.
 */
async function takeRequest(userId: string): Promise<string | undefined> {
	const [taken] = await db
		.update(tables.user)
		.set({ newsletterRequestedFor: null })
		.where(
			and(
				eq(tables.user.id, userId),
				eq(tables.user.newsletterRequestedFor, tables.user.email),
				process.env.HOSTED === "true"
					? eq(tables.user.emailVerified, true)
					: undefined,
			),
		)
		.returning({ email: tables.user.email });
	return taken?.email;
}

/** Puts back a wish whose email never left, for the next sign-in. */
async function returnRequest(userId: string, email: string): Promise<void> {
	await db
		.update(tables.user)
		.set({ newsletterRequestedFor: email })
		.where(
			and(
				eq(tables.user.id, userId),
				eq(tables.user.email, email),
				isNull(tables.user.newsletterRequestedFor),
			),
		);
}

/**
 * Whether the mail provider refused the email. After a timeout, a dropped
 * connection (no status) or a server error it may still arrive.
 */
function neverLeft(error: unknown): boolean {
	return (
		error instanceof EmailRejectedError &&
		error.status !== null &&
		error.status < 500
	);
}

async function sendRequested(userId: string): Promise<void> {
	const email = await takeRequest(userId);
	if (!email) {
		return;
	}
	if (!process.env.RESEND_API_KEY || !process.env.RESEND_NEWSLETTER_TOPIC_ID) {
		logger.error("Newsletter is not configured", { flow: "sign-up" });
		await returnRequest(userId, email);
		return;
	}
	try {
		const result = await sendNewsletterConfirmation(email, {
			logAs: { kind: "newsletter-confirmation" },
		});
		// A mailbox over its caps already has this email.
		if (result === "unavailable") {
			await returnRequest(userId, email);
		}
	} catch (error) {
		// A second one must not follow an email that may still arrive.
		if (neverLeft(error)) {
			await returnRequest(userId, email);
		}
		throw error;
	}
}

/**
 * Sends the newsletter's confirmation email to an account that asked for it at
 * sign-up, once its address is confirmed. Runs in the background and never
 * fails, so it cannot hold up the confirmation of the account.
 */
export function sendRequestedNewsletter(userId: string): void {
	runInBackground("sign-up newsletter confirmation", async () => {
		try {
			await sendRequested(userId);
		} catch (error) {
			// A database or mail error can quote the address.
			logger.error(
				"Newsletter confirmation after sign-up failed",
				errorForLog(error),
			);
		}
	});
}
