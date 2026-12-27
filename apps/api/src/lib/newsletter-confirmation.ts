import {
	NEWSLETTER_CONFIRM_SUBJECT,
	buildNewsletterConfirmUrl,
	generateNewsletterConfirmEmailHtml,
	signNewsletterToken,
} from "@/lib/newsletter.js";
import {
	EmailTimeoutError,
	sendTransactionalEmail,
	type TransactionalEmailOptions,
} from "@/utils/email.js";
import {
	releaseRateLimit,
	tryConsumeRateLimit,
	type RateLimitState,
} from "@/utils/public-rate-limit.js";

import { normalizeEmailForComparison } from "@llmgateway/shared/email-comparison";

const HOUR_SECONDS = 60 * 60;
const SEND_TIMEOUT_MS = 10_000;
// How many confirmation emails one mailbox can be sent.
const CONFIRMATION_CAPS = [
	{ window: "hour", max: 2, seconds: HOUR_SECONDS },
	{ window: "day", max: 3, seconds: 24 * HOUR_SECONDS },
] as const;

/**
 * Spellings that reach one mailbox share its caps: plus-addresses anywhere,
 * and on Gmail the dots and the googlemail.com domain.
 */
function confirmationCapKey(window: string, email: string): string {
	return `newsletter_confirmation:${window}:${normalizeEmailForComparison(email)}`;
}

async function releaseAll(keys: string[]): Promise<void> {
	for (const key of keys) {
		await releaseRateLimit(key);
	}
}

async function reserveConfirmation(email: string): Promise<RateLimitState> {
	const reserved: string[] = [];
	for (const cap of CONFIRMATION_CAPS) {
		const key = confirmationCapKey(cap.window, email);
		const state = await tryConsumeRateLimit(key, cap.max, cap.seconds);
		if (state !== "allowed") {
			// Nothing is mailed, so the caps before this one get their slot back.
			await releaseAll(reserved);
			return state;
		}
		reserved.push(key);
	}
	return "allowed";
}

async function releaseConfirmation(email: string): Promise<void> {
	await releaseAll(
		CONFIRMATION_CAPS.map(({ window }) => confirmationCapKey(window, email)),
	);
}

/**
 * Mails a confirmation link within the caps of the mailbox. Rejects when the
 * email did not go out. "limited" and "unavailable" sent nothing: the mailbox
 * is over its caps, or they cannot be checked.
 */
export async function sendNewsletterConfirmation(
	email: string,
	options: Pick<TransactionalEmailOptions, "logAs"> = {},
): Promise<RateLimitState> {
	// The form must not become a way to fill someone's inbox, so nothing is
	// mailed when the caps cannot be checked either.
	const reservation = await reserveConfirmation(email);
	if (reservation !== "allowed") {
		return reservation;
	}
	try {
		await sendTransactionalEmail({
			to: email,
			subject: NEWSLETTER_CONFIRM_SUBJECT,
			html: generateNewsletterConfirmEmailHtml(
				buildNewsletterConfirmUrl(signNewsletterToken(email)),
			),
			strict: true,
			timeoutMs: SEND_TIMEOUT_MS,
			...options,
		});
	} catch (error) {
		// An email that never left must not count against the mailbox. After
		// a timeout it may still arrive, so that one keeps its slot.
		if (!(error instanceof EmailTimeoutError)) {
			await releaseConfirmation(email);
		}
		throw error;
	}
	return reservation;
}
