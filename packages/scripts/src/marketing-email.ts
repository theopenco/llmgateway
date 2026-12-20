/* eslint-disable no-console */
import { isEmailSuppressed } from "@llmgateway/db";
import {
	buildUnsubscribeHeaders,
	renderFooterText,
	signUnsubscribeToken,
} from "@llmgateway/shared/email-unsubscribe";

import { loadSalesAudience, salesContactReason } from "./sales-contacts.js";

import type { Resend } from "resend";

const FROM = "Luca from LLMGateway <contact@mail.llmgateway.io>";
const REPLY_TO = "luca.steeb@llmgateway.io";

export interface MarketingEmail {
	to: string;
	subject: string;
	text: string;
}

export interface BatchResult {
	sent: number;
	failed: number;
	skipped: number;
}

/**
 * Sends one email per recipient, skipping addresses that unsubscribed from
 * marketing and addresses sales is talking to (see salesContactReason).
 */
export async function sendMarketingBatch(
	resend: Resend,
	emails: MarketingEmail[],
	delayMs = 600,
): Promise<BatchResult> {
	const result: BatchResult = { sent: 0, failed: 0, skipped: 0 };
	const audience = await loadSalesAudience();
	for (const email of emails) {
		if (await isEmailSuppressed(email.to, "marketing")) {
			result.skipped++;
			console.log(`Skipped ${email.to}: unsubscribed from marketing`);
			continue;
		}
		const reason = salesContactReason(email.to, audience);
		if (reason) {
			result.skipped++;
			console.log(`Skipped ${email.to}: ${reason}`);
			continue;
		}
		const sent = await sendMarketingEmail(resend, email);
		if (sent.success) {
			result.sent++;
			console.log(`Sent to ${email.to}:`, sent.id);
		} else {
			result.failed++;
			console.error(`Failed to send to ${email.to}:`, sent.error);
		}
		await sleep(delayMs);
	}
	return result;
}

export async function sleep(ms: number) {
	return await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function sendMarketingEmail(
	resend: Resend,
	email: MarketingEmail,
	maxRetries = 5,
): Promise<{ success: boolean; id?: string; error?: unknown }> {
	const token = signUnsubscribeToken({
		email: email.to,
		category: "marketing",
	});

	for (let attempt = 0; attempt < maxRetries; attempt++) {
		const { data, error } = await resend.emails.send({
			from: FROM,
			to: email.to,
			subject: email.subject,
			text: `${email.text}${renderFooterText("marketing", token)}`,
			replyTo: REPLY_TO,
			headers: buildUnsubscribeHeaders(token),
		});

		if (!error) {
			return { success: true, id: data?.id };
		}

		if (
			typeof error === "object" &&
			error !== null &&
			"statusCode" in error &&
			error.statusCode === 429
		) {
			const backoffMs = Math.pow(2, attempt) * 1000;
			console.log(
				`Rate limited for ${email.to}, waiting ${backoffMs}ms (attempt ${attempt + 1}/${maxRetries})`,
			);
			await sleep(backoffMs);
			continue;
		}

		return { success: false, error };
	}

	return { success: false, error: "Max retries exceeded" };
}
