import { createHmac, timingSafeEqual } from "node:crypto";

import { Resend } from "resend";

import { isReservedEmailAddress } from "@/utils/email.js";

import { logger } from "@llmgateway/logger";
import { fromEmail as transactionalFrom } from "@llmgateway/shared/email";
import {
	buildUnsubscribeHeaders,
	buildUnsubscribeUrl,
	POSTAL_ADDRESS,
	signUnsubscribeToken,
} from "@llmgateway/shared/email-unsubscribe";

/**
 * Outreach replies to a cold email unsubscribe the recipient from the
 * "marketing" category: the same suppression list our product emails honour,
 * so an existing user who opted out of marketing is never cold-emailed either.
 */
export const OUTREACH_EMAIL_CATEGORY = "marketing" as const;

// Low on purpose: a new outreach domain builds its reputation over weeks.
const DEFAULT_DAILY_LIMIT = 20;
const SEND_TIMEOUT_MS = 15_000;
const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

export interface GrowthMailConfig {
	// "live" sends through Resend; "dry_run" records the send without mailing.
	mode: "live" | "dry_run";
	from: string | null;
	replyTo: string | null;
	dailyLimit: number;
	// Set when live sending is configured wrongly; sends are refused.
	problem: string | null;
}

export function bareAddress(address: string): string {
	return (/<([^>]+)>/.exec(address)?.[1] ?? address).trim();
}

/** The address in GROWTH_FROM_EMAIL, without its display name. */
export function growthFromAddress(): string | null {
	return bareAddress(process.env.GROWTH_FROM_EMAIL ?? "") || null;
}

function domainOf(address: string): string | null {
	const match = bareAddress(address);
	const at = match.lastIndexOf("@");
	return at === -1
		? null
		: match
				.slice(at + 1)
				.trim()
				.toLowerCase() || null;
}

export function growthMailConfig(): GrowthMailConfig {
	const apiKey = process.env.GROWTH_RESEND_API_KEY;
	const from = process.env.GROWTH_FROM_EMAIL?.trim() || null;
	const replyTo = process.env.GROWTH_REPLY_TO?.trim() || null;
	const limit = Number(process.env.GROWTH_DAILY_SEND_LIMIT);
	const dailyLimit =
		Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_DAILY_LIMIT;
	if (!apiKey) {
		return { mode: "dry_run", from, replyTo, dailyLimit, problem: null };
	}
	let problem: string | null = null;
	const fromDomain = from ? domainOf(from) : null;
	if (!from || !fromDomain) {
		problem = "Set GROWTH_FROM_EMAIL to a sender on your outreach domain.";
	} else if (fromDomain === domainOf(transactionalFrom)) {
		// Cold email complaints would hurt delivery of password resets and
		// receipts, so outreach must use its own sending domain.
		problem = `GROWTH_FROM_EMAIL must not use ${fromDomain}, the domain that sends account email. Use a separate outreach domain.`;
	}
	return { mode: "live", from, replyTo, dailyLimit, problem };
}

/** Plain-text footer every outreach email carries: opt-out and postal address. */
export function outreachFooter(unsubscribeUrl: string): string {
	return `\n\n--\nNot the right person or not interested? Reply and I will not follow up, or unsubscribe here: ${unsubscribeUrl}\nLLM Gateway, ${POSTAL_ADDRESS}`;
}

/**
 * The opt-out every outreach email carries, whichever route sends it: a
 * footer with the unsubscribe link and postal address, and the matching
 * List-Unsubscribe headers. Unsubscribing fills the marketing suppression
 * list that every outreach route checks.
 */
export function outreachOptOut(to: string): {
	footer: string;
	headers: Record<string, string>;
} {
	const token = signUnsubscribeToken({
		email: to,
		category: OUTREACH_EMAIL_CATEGORY,
	});
	return {
		footer: outreachFooter(buildUnsubscribeUrl(token)),
		headers: buildUnsubscribeHeaders(token),
	};
}

export interface OutreachSend {
	to: string;
	subject: string;
	text: string;
	replyTo: string;
	prospectId: string;
	// Same key for the same prospect step, so a double click mails once.
	idempotencyKey: string;
}

export class OutreachSendError extends Error {
	public constructor(
		message: string,
		public readonly status: 400 | 502 | 503,
		// "unknown" when Resend may have accepted the email anyway: a timeout,
		// a network failure or a server error.
		public readonly delivered: "no" | "unknown" = "no",
	) {
		super(message);
	}
}

// Resend answered and refused (validation, quota): nothing was sent. Server
// and network errors, and idempotency conflicts, leave it unknown.
export function isDefiniteRejection(
	error: { name?: string; statusCode?: number | null } | null,
): boolean {
	if (!error) {
		return false;
	}
	// A conflict on the idempotency key means another attempt with the same
	// key exists or is in flight; it may have been delivered.
	if (
		error.statusCode === 409 ||
		error.name === "concurrent_idempotent_requests" ||
		error.name === "invalid_idempotent_request"
	) {
		return false;
	}
	if (typeof error.statusCode === "number") {
		return error.statusCode < 500;
	}
	return (
		!!error.name &&
		error.name !== "application_error" &&
		error.name !== "internal_server_error"
	);
}

export function reservedAddressMessage(address: string): string {
	return `${address} is a reserved test address and cannot receive email.`;
}

export async function sendOutreachEmail(
	send: OutreachSend,
): Promise<{ mode: GrowthMailConfig["mode"]; messageId: string | null }> {
	const config = growthMailConfig();
	if (config.problem) {
		throw new OutreachSendError(config.problem, 503);
	}
	if (isReservedEmailAddress(send.to)) {
		throw new OutreachSendError(reservedAddressMessage(send.to), 400);
	}
	const optOut = outreachOptOut(send.to);
	const text = `${send.text.trimEnd()}${optOut.footer}`;
	if (config.mode === "dry_run") {
		logger.info("Outreach email recorded without sending (dry run)", {
			prospectId: send.prospectId,
		});
		return { mode: "dry_run", messageId: null };
	}
	const resend = new Resend(process.env.GROWTH_RESEND_API_KEY);
	const { data, error } = await Promise.race([
		resend.emails.send(
			{
				from: config.from!,
				to: [send.to],
				replyTo: config.replyTo ?? send.replyTo,
				subject: send.subject,
				text,
				headers: optOut.headers,
				tags: [
					{ name: "source", value: "growth" },
					{ name: "prospect", value: send.prospectId },
				],
			},
			{ idempotencyKey: send.idempotencyKey },
		),
		new Promise<never>((_, reject) =>
			setTimeout(
				() =>
					reject(
						new OutreachSendError(
							"Resend did not respond in time.",
							502,
							"unknown",
						),
					),
				SEND_TIMEOUT_MS,
			).unref(),
		),
	]);
	if (error || !data) {
		const rejected = isDefiniteRejection(error);
		throw new OutreachSendError(
			`${rejected ? "Resend rejected the email" : "Resend did not confirm the email, so it may have gone out"}: ${error?.message ?? "no message id returned"}`,
			502,
			rejected ? "no" : "unknown",
		);
	}
	return { mode: "live", messageId: data.id };
}

/**
 * Verifies a Resend (Svix) webhook: HMAC-SHA256 over "id.timestamp.body" with
 * the base64 secret after the "whsec_" prefix, within five minutes.
 */
export function verifyResendWebhook(input: {
	secret: string;
	id: string | undefined;
	timestamp: string | undefined;
	signature: string | undefined;
	body: string;
	now?: Date;
}): boolean {
	const { id, timestamp, signature } = input;
	if (!id || !timestamp || !signature) {
		return false;
	}
	const seconds = Number(timestamp);
	const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1000);
	if (
		!Number.isFinite(seconds) ||
		Math.abs(nowSeconds - seconds) > WEBHOOK_TOLERANCE_SECONDS
	) {
		return false;
	}
	const key = Buffer.from(input.secret.replace(/^whsec_/, ""), "base64");
	const expected = Buffer.from(
		createHmac("sha256", key)
			.update(`${id}.${timestamp}.${input.body}`)
			.digest("base64"),
	);
	return signature.split(" ").some((entry) => {
		const [version, value] = entry.split(",");
		if (version !== "v1" || !value) {
			return false;
		}
		const provided = Buffer.from(value);
		return (
			provided.length === expected.length && timingSafeEqual(provided, expected)
		);
	});
}
