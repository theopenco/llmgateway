import { domainToASCII } from "node:url";

import { z } from "zod";

import { isEmailSuppressed, isOrgOwnerEmailVerified } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	fromEmail,
	getResendClient,
	replyToEmail,
} from "@llmgateway/shared/email";
import {
	buildUnsubscribeHeaders,
	escapeHtml,
	renderFooterHtml,
	signUnsubscribeToken,
} from "@llmgateway/shared/email-unsubscribe";

import {
	getBillingPageUrl,
	type BillingOrganizationKind,
} from "./billing-url.js";
import { errorForLog } from "./error-for-log.js";

import type { EmailCategory } from "@llmgateway/shared/email-unsubscribe";

/** Email headers cannot contain line breaks; user-supplied names may. */
function sanitizeEmailSubject(subject: string): string {
	return subject.replace(/\s+/g, " ").trim();
}

export interface TransactionalEmailOptions {
	to: string;
	subject: string;
	html?: string;
	text?: string;
	attachments?: Array<{
		filename: string;
		content: Buffer;
		contentType?: string;
	}>;
	/**
	 * When true, the function rejects on unexpected misconfiguration and
	 * delivery failures instead of silently logging. Intentional policy skips
	 * still resolve. Use for flows where the caller must know whether the email
	 * was actually queued (e.g. password reset).
	 */
	strict?: boolean;
	/**
	 * When true, the email body (html/text) is omitted from the
	 * non-production debug log. The caller is expected to log any
	 * sensitive fields (tokens, signed URLs) separately under explicit
	 * keys so they can be filtered or audited.
	 */
	logSafe?: boolean;
	/**
	 * For mail to people without an account: every log line carries these fields
	 * and an error's class, code and status, never the recipient, the subject,
	 * the body or an error's message.
	 */
	logAs?: { kind: string } & Record<string, string>;
	/**
	 * When set, the email is only sent if the organization's owner has a
	 * verified account email. If the owner is unverified the send is skipped
	 * and logged (policy: never send transactional emails to unverified
	 * accounts). Omit only for emails that must reach unverified addresses,
	 * such as the email-verification and password-reset emails.
	 */
	organizationId?: string;
	/**
	 * Upper bound for the Resend request. When exceeded the send rejects, so a
	 * caller holding a transaction open is not pinned by a slow provider.
	 */
	timeoutMs?: number;
	/**
	 * Email category. Defaults to "transactional": mandatory account mail that
	 * carries no unsubscribe link. Any other value marks the send as optional,
	 * which checks the recipient's suppression state first and attaches RFC
	 * 8058 one-click unsubscribe headers.
	 */
	category?: "transactional" | EmailCategory;
}

/** The provider did not answer in time; the email may still go out. */
export class EmailTimeoutError extends Error {}

export function withTimeout<T>(
	promise: Promise<T>,
	ms: number,
	message: string,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new EmailTimeoutError(message)), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** The provider refused the email. Leaves out its text, which can quote it. */
export class EmailRejectedError extends Error {
	public readonly code: string;
	public readonly status: number | null;

	public constructor(error: { name: string; statusCode: number | null }) {
		super("The mail service refused the email");
		this.code = error.name;
		this.status = error.statusCode;
	}
}

const reservedDomains = [
	"example",
	"invalid",
	"localhost",
	"test",
	"example.com",
	"example.net",
	"example.org",
];

export function parseEmailAddress(email: string) {
	const at = email.lastIndexOf("@");
	if (at <= 0 || email.indexOf("@") !== at) {
		return null;
	}
	const raw = email.slice(at + 1).trim();
	// The URL parser otherwise accepts escapes or stops at a URL delimiter.
	if (/[\s%#/?\\]/u.test(raw)) {
		return null;
	}
	const ascii = domainToASCII(raw);
	if (!z.regexes.hostname.test(ascii)) {
		return null;
	}
	const domain = ascii.replace(/\.$/, "");
	return {
		address: email.slice(0, at + 1) + domain,
		reserved: reservedDomains.some(
			(reserved) => domain === reserved || domain.endsWith(`.${reserved}`),
		),
	};
}

export function isReservedEmailAddress(email: string): boolean {
	return parseEmailAddress(email)?.reserved ?? false;
}

/**
 * Resolves true once the provider accepted the email, false when it was not
 * sent: outside production, to a reserved domain, or skipped by policy.
 */
export async function sendTransactionalEmail({
	to,
	subject: rawSubject,
	html,
	text,
	attachments,
	strict = false,
	logSafe = false,
	logAs,
	organizationId,
	timeoutMs,
	category = "transactional",
}: TransactionalEmailOptions): Promise<boolean> {
	const subject = sanitizeEmailSubject(rawSubject);
	if (process.env.NODE_ENV === "production") {
		const recipient = parseEmailAddress(to);
		if (!recipient || recipient.reserved) {
			logger.info(
				recipient
					? "Skipping transactional email to reserved domain"
					: "Skipping transactional email to invalid domain",
				logAs,
			);
			return false;
		}
		to = recipient.address;
	}
	const logFields = logAs ?? { to, subject };

	// Policy gate: never send org-scoped transactional emails to an
	// organization whose owner has not verified their email.
	if (organizationId && !(await isOrgOwnerEmailVerified(organizationId))) {
		logger.warn(
			"Skipping transactional email: organization owner email not verified",
			{ ...logFields, organizationId },
		);
		return false;
	}

	// Optional mail is gated on the recipient's suppression list. Transactional
	// mail bypasses it by design.
	const unsubscribeToken =
		category === "transactional"
			? null
			: signUnsubscribeToken({ email: to, category });

	if (category !== "transactional" && (await isEmailSuppressed(to, category))) {
		logger.info("Skipping email: recipient opted out of category", {
			...(logAs ?? { subject }),
			category,
		});
		return false;
	}

	// In non-production environments, just log the email content
	if (process.env.NODE_ENV !== "production") {
		logger.info("Email content (not sent in non-production)", {
			...logFields,
			...(logSafe || logAs ? {} : { html, text }),
			attachments: attachments?.map((a) => ({
				filename: a.filename,
				size: a.content.length,
			})),
			...(logAs ? {} : { from: fromEmail, replyTo: replyToEmail }),
		});
		return false;
	}

	const client = getResendClient();
	if (!client) {
		const err = new Error(
			logAs
				? "Resend not configured"
				: `Resend not configured for email to ${to} with subject: ${subject}`,
		);
		logger.error(
			"RESEND_API_KEY is not configured. Transactional email will not be sent.",
			err,
		);
		if (strict) {
			throw err;
		}
		return false;
	}

	try {
		const emailPayload = {
			from: fromEmail,
			to: [to],
			replyTo: replyToEmail,
			subject,
			attachments: attachments?.map((att) => ({
				filename: att.filename,
				content: att.content,
				contentType: att.contentType,
			})),
			...(unsubscribeToken
				? { headers: buildUnsubscribeHeaders(unsubscribeToken) }
				: {}),
		};

		const send = client.emails.send(
			text ? { ...emailPayload, text } : { ...emailPayload, html: html ?? "" },
		);
		const { data, error } = await (timeoutMs
			? withTimeout(
					send,
					timeoutMs,
					`Resend did not respond within ${timeoutMs}ms`,
				)
			: send);

		if (error) {
			throw logAs
				? new EmailRejectedError(error)
				: new Error(`Resend API error: ${error.message}`);
		}

		logger.info("Transactional email sent successfully", {
			...logFields,
			hasAttachments: !!attachments?.length,
			messageId: data?.id,
		});
		return true;
	} catch (error) {
		logger.error(
			"Failed to send transactional email",
			logAs
				? { ...logAs, ...errorForLog(error) }
				: error instanceof Error
					? error
					: new Error(String(error)),
		);
		if (strict) {
			throw error instanceof Error ? error : new Error(String(error));
		}
		return false;
	}
}

export interface PaymentFailureDetails {
	errorMessage: string;
	errorCode?: string;
	declineCode?: string;
	amount?: number;
	currency?: string;
	/** Stripe hosted invoice page, set when the bank requires authentication. */
	payInvoiceUrl?: string;
}

export interface EmailOrganization {
	id: string;
	name: string;
	kind: BillingOrganizationKind;
}

export function generatePaymentFailureEmailHtml(
	organization: EmailOrganization,
	details: PaymentFailureDetails,
): string {
	const escapedOrgName = escapeHtml(organization.name);
	const escapedErrorMessage = escapeHtml(details.errorMessage);
	const billingUrl = getBillingPageUrl(organization);
	const requiresAuthentication =
		details.errorCode === "authentication_required" ||
		details.declineCode === "authentication_required";
	// The hosted invoice is the only place a cardholder can answer the bank's
	// authentication request for an off-session renewal.
	const ctaUrl =
		requiresAuthentication && details.payInvoiceUrl
			? details.payInvoiceUrl
			: billingUrl;
	const ctaLabel =
		ctaUrl === billingUrl ? "Update Payment Method" : "Complete Payment";

	// Escape currency and handle zero amount case properly
	const escapedCurrency = details.currency
		? escapeHtml(details.currency)
		: null;
	const formattedAmount =
		details.amount !== undefined && details.amount !== null && escapedCurrency
			? `${escapedCurrency} ${details.amount.toFixed(2)}`
			: null;

	let actionMessage = "Please update your payment method and try again.";
	if (requiresAuthentication) {
		actionMessage =
			"Your bank asked to verify this payment, which can't happen automatically for a renewal. Please confirm the payment with your bank to keep your plan active.";
	} else if (details.declineCode === "insufficient_funds") {
		actionMessage =
			"Please ensure your card has sufficient funds or use a different payment method.";
	} else if (
		details.declineCode === "expired_card" ||
		details.errorCode === "expired_card"
	) {
		actionMessage = "Your card has expired. Please update your payment method.";
	} else if (
		details.declineCode === "lost_card" ||
		details.declineCode === "stolen_card"
	) {
		actionMessage =
			"This card cannot be used. Please add a different payment method.";
	}

	return `
<!DOCTYPE html>
<html lang="en">
	<head>
		<meta charset="UTF-8">
		<meta name="viewport" content="width=device-width, initial-scale=1.0">
		<title>Payment Failed - LLMGateway</title>
	</head>
	<body
		style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; background-color: #ffffff;"
	>
		<table role="presentation" style="width: 100%; border-collapse: collapse;">
			<tr>
				<td align="center" style="padding: 40px 20px;">
					<table role="presentation" style="max-width: 600px; width: 100%; border-collapse: collapse;">
						<!-- Header -->
						<tr>
							<td
								style="background-color: #dc2626; padding: 40px 30px; text-align: center; border-radius: 8px 8px 0 0;"
							>
								<h1 style="margin: 0; color: #ffffff; font-size: 28px; font-weight: 600;">Payment Failed</h1>
							</td>
						</tr>

						<!-- Main Content -->
						<tr>
							<td style="background-color: #f8f9fa; padding: 40px 30px; border-radius: 0 0 8px 8px;">
								<p style="margin: 0 0 20px 0; font-size: 16px; line-height: 1.6; color: #333333;">
									Hi there,
								</p>

								<p style="margin: 0 0 20px 0; font-size: 16px; line-height: 1.6; color: #333333;">
									We were unable to process a payment for <strong>${escapedOrgName}</strong>.
								</p>

								<!-- Error Details Box -->
								<div
									style="background-color: #fef2f2; border: 1px solid #fecaca; border-radius: 6px; padding: 20px; margin-bottom: 20px;"
								>
									<p style="margin: 0 0 10px 0; font-size: 14px; font-weight: 600; color: #991b1b;">
										Error Details:
									</p>
									<p style="margin: 0; font-size: 14px; color: #7f1d1d;">
										${escapedErrorMessage}
									</p>
									${formattedAmount ? `<p style="margin: 10px 0 0 0; font-size: 14px; color: #7f1d1d;">Amount: ${formattedAmount}</p>` : ""}
								</div>

								<p style="margin: 0 0 20px 0; font-size: 16px; line-height: 1.6; color: #333333;">
									${escapeHtml(actionMessage)}
								</p>

								<p style="margin: 0 0 30px 0; font-size: 16px; line-height: 1.6; color: #333333;">
									${
										ctaUrl === billingUrl
											? "To ensure uninterrupted service, please update your payment information as soon as possible."
											: `To ensure uninterrupted service, please complete the payment as soon as possible. You can also <a href="${billingUrl}" style="color: #000000;">update your payment method</a> first.`
									}
								</p>

								<!-- CTA Button -->
								<table role="presentation" style="width: 100%; border-collapse: collapse;">
									<tr>
										<td align="center" style="padding: 10px 0;">
											<a
												href="${ctaUrl}"
												style="display: inline-block; background-color: #000000; color: #ffffff; padding: 14px 40px; text-decoration: none; border-radius: 6px; font-weight: 500; font-size: 16px;"
											>${ctaLabel}</a>
										</td>
									</tr>
								</table>

								<p style="margin: 30px 0 0 0; font-size: 14px; line-height: 1.6; color: #666666;">
									If you believe this is an error or need assistance, please reply to this email and we'll be happy to
									help.
								</p>
							</td>
						</tr>

						${renderFooterHtml("transactional")}
					</table>
				</td>
			</tr>
		</table>
	</body>
</html>
	`.trim();
}

export function generateAutoJoinEmailHtml(
	userName: string,
	organizationName: string,
	organizationId: string,
): string {
	const escapedOrgName = escapeHtml(organizationName);
	const greetingName = userName.trim() ? escapeHtml(userName.trim()) : "there";
	const uiUrl = process.env.UI_URL ?? "https://llmgateway.io";
	const dashboardUrl = `${uiUrl}/dashboard/${encodeURIComponent(organizationId)}`;

	return `
<!DOCTYPE html>
<html lang="en">
	<head>
		<meta charset="UTF-8">
		<meta name="viewport" content="width=device-width, initial-scale=1.0">
		<title>You've been added to ${escapedOrgName} - LLMGateway</title>
	</head>
	<body
		style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; background-color: #ffffff;"
	>
		<table role="presentation" style="width: 100%; border-collapse: collapse;">
			<tr>
				<td align="center" style="padding: 40px 20px;">
					<table role="presentation" style="max-width: 600px; width: 100%; border-collapse: collapse;">
						<!-- Header -->
						<tr>
							<td
								style="background-color: #000000; padding: 40px 30px; text-align: center; border-radius: 8px 8px 0 0;"
							>
								<h1 style="margin: 0; color: #ffffff; font-size: 28px; font-weight: 600;">Welcome to ${escapedOrgName}</h1>
							</td>
						</tr>

						<!-- Main Content -->
						<tr>
							<td style="background-color: #f8f9fa; padding: 40px 30px; border-radius: 0 0 8px 8px;">
								<p style="margin: 0 0 20px 0; font-size: 16px; line-height: 1.6; color: #333333;">
									Hi ${greetingName},
								</p>

								<p style="margin: 0 0 20px 0; font-size: 16px; line-height: 1.6; color: #333333;">
									You've been added to <strong>${escapedOrgName}</strong> on LLM Gateway because your
									email domain matches the organization's single sign-on settings. You now have access
									to its projects and shared resources.
								</p>

								<!-- CTA Button -->
								<table role="presentation" style="width: 100%; border-collapse: collapse;">
									<tr>
										<td align="center" style="padding: 10px 0;">
											<a
												href="${dashboardUrl}"
												style="display: inline-block; background-color: #000000; color: #ffffff; padding: 14px 40px; text-decoration: none; border-radius: 6px; font-weight: 500; font-size: 16px;"
											>Open dashboard</a>
										</td>
									</tr>
								</table>

								<p style="margin: 30px 0 0 0; font-size: 14px; line-height: 1.6; color: #666666;">
									If you don't think you should have access to this organization, please reply to this
									email and we'll help sort it out.
								</p>
							</td>
						</tr>

						${renderFooterHtml("transactional")}
					</table>
				</td>
			</tr>
		</table>
	</body>
</html>
	`.trim();
}

export function generateDevPlanDuplicateCardEmailHtml(
	organizationName: string,
): string {
	const escapedOrgName = escapeHtml(organizationName);
	const codeUrl = process.env.CODE_URL ?? "https://devpass.llmgateway.io";
	const dashboardUrl = `${codeUrl}/dashboard`;

	return `
<!DOCTYPE html>
<html lang="en">
	<head>
		<meta charset="UTF-8">
		<meta name="viewport" content="width=device-width, initial-scale=1.0">
		<title>DevPass activation failed - LLMGateway</title>
	</head>
	<body
		style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; background-color: #ffffff;"
	>
		<table role="presentation" style="width: 100%; border-collapse: collapse;">
			<tr>
				<td align="center" style="padding: 40px 20px;">
					<table role="presentation" style="max-width: 600px; width: 100%; border-collapse: collapse;">
						<tr>
							<td
								style="background-color: #dc2626; padding: 40px 30px; text-align: center; border-radius: 8px 8px 0 0;"
							>
								<h1 style="margin: 0; color: #ffffff; font-size: 28px; font-weight: 600;">Activation Failed</h1>
							</td>
						</tr>

						<tr>
							<td style="background-color: #f8f9fa; padding: 40px 30px; border-radius: 0 0 8px 8px;">
								<p style="margin: 0 0 20px 0; font-size: 16px; line-height: 1.6; color: #333333;">
									Hi there,
								</p>

								<p style="margin: 0 0 20px 0; font-size: 16px; line-height: 1.6; color: #333333;">
									We couldn't activate DevPass for <strong>${escapedOrgName}</strong>. The card you provided is already linked to another DevPass account, so it can't be used a second time. <strong>You were not charged.</strong>
								</p>

								<p style="margin: 0 0 20px 0; font-size: 16px; line-height: 1.6; color: #333333;">
									To activate DevPass on this account, please try again with a different payment method.
								</p>

								<table role="presentation" style="width: 100%; border-collapse: collapse;">
									<tr>
										<td align="center" style="padding: 10px 0;">
											<a
												href="${dashboardUrl}"
												style="display: inline-block; background-color: #000000; color: #ffffff; padding: 14px 40px; text-decoration: none; border-radius: 6px; font-weight: 500; font-size: 16px;"
											>Try again</a>
										</td>
									</tr>
								</table>

								<p style="margin: 30px 0 0 0; font-size: 14px; line-height: 1.6; color: #666666;">
									If you think this is a mistake, just reply to this email and we'll take a look.
								</p>
							</td>
						</tr>

						${renderFooterHtml("transactional")}
					</table>
				</td>
			</tr>
		</table>
	</body>
</html>
	`.trim();
}

export function generateDevPlanCancellationFeedbackEmailHtml(
	recipientEmail: string,
): string {
	const codeUrl = process.env.CODE_URL ?? "https://devpass.llmgateway.io";
	const feedbackUrl = `${codeUrl}/dashboard/feedback/dev-plan-cancellation`;

	return `
<!DOCTYPE html>
<html lang="en">
	<head>
		<meta charset="UTF-8">
		<meta name="viewport" content="width=device-width, initial-scale=1.0">
		<title>We'd love your feedback - LLMGateway Dev Plan</title>
	</head>
	<body
		style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; background-color: #ffffff;"
	>
		<table role="presentation" style="width: 100%; border-collapse: collapse;">
			<tr>
				<td align="center" style="padding: 40px 20px;">
					<table role="presentation" style="max-width: 600px; width: 100%; border-collapse: collapse;">
						<tr>
							<td style="padding: 0;">
								<div style="background-color: #f8f9fa; border-radius: 8px 8px 0 0; padding: 30px;">
									<h1 style="color: #111111; margin-top: 0; font-size: 24px; font-weight: 600;">Sorry to see you go &mdash; can we ask why?</h1>

									<p style="font-size: 16px; margin-bottom: 20px; color: #333; line-height: 1.5;">
										Hi there,
									</p>

									<p style="font-size: 16px; margin-bottom: 20px; color: #333; line-height: 1.5;">
										We noticed you just cancelled the LLMGateway Dev Plan. You'll keep access until the end of your current billing period &mdash; nothing changes today.
									</p>

									<p style="font-size: 16px; margin-bottom: 20px; color: #333; line-height: 1.5;">
										Before you go, we'd really appreciate a few seconds of feedback. It directly shapes what we build next &mdash; and the form takes under a minute.
									</p>

									<div style="text-align: center; margin: 30px 0;">
										<a
											href="${feedbackUrl}"
											style="display: inline-block; background-color: #000000; color: white; padding: 12px 30px; text-decoration: none; border-radius: 6px; font-weight: 500; font-size: 16px;"
										>Share feedback</a>
									</div>

									<p style="font-size: 14px; color: #646464; margin-bottom: 20px; line-height: 1.5;">
										Changed your mind? You can resume the Dev Plan with one click from your dashboard before your access ends.
									</p>

									<p style="font-size: 14px; color: #646464; margin-top: 30px; margin-bottom: 0; line-height: 1.5;">
										Thanks for giving us a try &mdash; whatever you decide.
									</p>
								</div>
							</td>
						</tr>
						${renderFooterHtml(
							"marketing",
							signUnsubscribeToken({
								email: recipientEmail,
								category: "marketing",
							}),
						)}
					</table>
				</td>
			</tr>
		</table>
	</body>
</html>
	`.trim();
}

const cancelledCopy: Record<
	BillingOrganizationKind,
	{ title: string; cancelled: string; next: string; cta: string }
> = {
	default: {
		title: "Your Subscription Has Been Cancelled",
		cancelled:
			"Your Pro subscription for <strong>{org}</strong> has been cancelled and your organization has been downgraded to the free plan.",
		next: "You can continue using LLMGateway with our free plan features, or you can resubscribe to Pro at any time from your dashboard.",
		cta: "Manage Subscription",
	},
	devpass: {
		title: "Your DevPass Has Been Cancelled",
		cancelled:
			"Your DevPass plan for <strong>{org}</strong> has been cancelled.",
		next: "You can subscribe again at any time from your DevPass dashboard.",
		cta: "Manage DevPass",
	},
	chat: {
		title: "Your Lounge Membership Has Been Cancelled",
		cancelled:
			"Your Lounge membership for <strong>{org}</strong> has been cancelled.",
		next: "You can rejoin at any time from the Lounge pricing page.",
		cta: "Manage Membership",
	},
};

export function generateSubscriptionCancelledEmailHtml(
	organization: EmailOrganization,
): string {
	const copy = cancelledCopy[organization.kind];
	const cancelled = copy.cancelled.replace("{org}", () =>
		escapeHtml(organization.name),
	);
	const billingUrl = getBillingPageUrl(organization);
	return `
<!DOCTYPE html>
<html lang="en">
	<head>
		<meta charset="UTF-8">
		<meta name="viewport" content="width=device-width, initial-scale=1.0">
		<title>Subscription Cancelled - LLMGateway</title>
	</head>
	<body
		style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; background-color: #ffffff;"
	>
		<table role="presentation" style="width: 100%; border-collapse: collapse;">
			<tr>
				<td align="center" style="padding: 40px 20px;">
					<table role="presentation" style="max-width: 600px; width: 100%; border-collapse: collapse;">

						<!-- Main Content -->
						<tr>
							<td style="padding: 0;">
								<div style="background-color: #f8f9fa; border-radius: 8px; padding: 30px; margin-bottom: 20px;">
									<h1 style="color: #dc2626; margin-top: 0; font-size: 24px; font-weight: 600;">${copy.title}</h1>

									<p style="font-size: 16px; margin-bottom: 20px; color: #333; line-height: 1.5;">
										Hi there,
									</p>

									<p style="font-size: 16px; margin-bottom: 20px; color: #333; line-height: 1.5;">
										We're sorry to see you go. ${cancelled}
									</p>

									<p style="font-size: 16px; margin-bottom: 20px; color: #333; line-height: 1.5;">
										${copy.next}
									</p>

									<!-- CTA Button -->
									<div style="text-align: center; margin: 30px 0;">
										<a
											href="${billingUrl}"
											style="display: inline-block; background-color: #000000; color: white; padding: 12px 30px; text-decoration: none; border-radius: 6px; font-weight: 500; font-size: 16px;"
										>${copy.cta}</a>
									</div>

									<p style="font-size: 14px; color: #646464; margin-top: 30px; margin-bottom: 0; line-height: 1.5;">
										We'd love to hear your feedback! Reply to this email and let us know why you cancelled or how we can
										improve.
									</p>
								</div>

								${renderFooterHtml("transactional")}
							</td>
						</tr>
					</table>
				</td>
			</tr>
		</table>
	</body>
</html>
	`.trim();
}
