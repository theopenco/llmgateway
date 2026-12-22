import { HTTPException } from "hono/http-exception";

import { getSignInProtection } from "@/auth/sign-in-protection-settings.js";

import { db } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	coversUnverifiedAccount,
	EMAIL_NOT_VERIFIED_CODE,
	EMAIL_NOT_VERIFIED_MESSAGE,
	KEY_EMAIL_NOT_VERIFIED_MESSAGE,
} from "@llmgateway/shared/unverified-accounts";

import type { Context, Next } from "hono";

interface AccountVerification {
	emailVerified: boolean;
	createdAt: Date | string;
}

/** 403 rendered with the stable `code` clients act on (see `app.onError`). */
export class EmailNotVerifiedError extends HTTPException {
	public readonly code = EMAIL_NOT_VERIFIED_CODE;

	public constructor(message = EMAIL_NOT_VERIFIED_MESSAGE) {
		super(403, { message });
	}
}

/**
 * Whether this deployment can verify an email at all. Without it the gate is
 * inert: nobody could get past it.
 */
export function canVerifyEmails(): boolean {
	return (
		process.env.HOSTED === "true" &&
		(process.env.NODE_ENV !== "production" ||
			Boolean(process.env.RESEND_API_KEY))
	);
}

/** Whether the admin setting keeps this account from acting right now. */
export async function mustVerifyEmailToAct(
	user: AccountVerification,
): Promise<boolean> {
	if (user.emailVerified || !canVerifyEmails()) {
		return false;
	}
	const { unverifiedActions, unverifiedActionsSince } =
		await getSignInProtection();
	return coversUnverifiedAccount(
		unverifiedActions,
		unverifiedActionsSince,
		user,
	);
}

export async function assertMayAct(user: AccountVerification): Promise<void> {
	if (await mustVerifyEmailToAct(user)) {
		throw new EmailNotVerifiedError();
	}
}

/**
 * Session routes an unverified account keeps. Everything else that is not a
 * read is refused, so a new route is gated unless it is added here.
 */
export const UNVERIFIED_EXEMPT_ROUTES: {
	method: string;
	path: string;
	reason: string;
}[] = [
	{
		method: "PATCH",
		path: "/user/me",
		reason: "Changes the email address; the handler refuses other fields.",
	},
	{
		method: "PUT",
		path: "/user/password",
		reason: "Secures the account.",
	},
	{
		method: "DELETE",
		path: "/user/me",
		reason: "Deletes the caller's own account.",
	},
	{
		method: "DELETE",
		path: "/user/me/passkeys/:id",
		reason: "Removes a sign-in method.",
	},
	{
		method: "POST",
		path: "/user/me/complete-onboarding",
		reason: "Leaves the welcome screen for the dashboard's verify prompt.",
	},
	{
		method: "POST",
		path: "/notifications/read",
		reason: "Marks the caller's own notifications as read.",
	},
	{
		method: "POST",
		path: "/payments/calculate-fees",
		reason: "Reads only: quotes fees.",
	},
	{
		method: "DELETE",
		path: "/payments/payment-methods/:id",
		reason: "Stops charges, automatic top-ups included.",
	},
	...["/keys/api/:id", "/keys/platform/:id", "/keys/provider/:id"].map(
		(path) => ({
			method: "DELETE",
			path,
			reason: "Revokes a key, which may have leaked.",
		}),
	),
	{
		method: "DELETE",
		path: "/master-keys/:id",
		reason: "Revokes a key, which may have leaked.",
	},
	{
		method: "POST",
		path: "/subscriptions/cancel-pro-subscription",
		reason: "Stops a charge.",
	},
	{
		method: "POST",
		path: "/dev-plans/cancel",
		reason: "Stops a charge.",
	},
	{
		method: "POST",
		path: "/chat-plans/cancel",
		reason: "Stops a charge.",
	},
];

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const exemptPatterns = UNVERIFIED_EXEMPT_ROUTES.map(({ method, path }) => ({
	method,
	pattern: new RegExp(`^${path.replace(/:[^/]+/g, "[^/]+")}$`),
}));

export function isExemptForUnverified(method: string, path: string): boolean {
	return (
		READ_METHODS.has(method) ||
		exemptPatterns.some(
			(route) => route.method === method && route.pattern.test(path),
		)
	);
}

async function findCreator(userId: string) {
	return await db.query.user.findFirst({
		where: { id: { eq: userId } },
		columns: { emailVerified: true, createdAt: true },
	});
}

/** A write through a master or platform key acts for the account that created the key. */
export async function assertKeyCreatorMayAct(
	c: Context,
	createdBy: string,
): Promise<void> {
	if (READ_METHODS.has(c.req.method)) {
		return;
	}
	const creator = await findCreator(createdBy);
	if (creator && (await mustVerifyEmailToAct(creator))) {
		throw new EmailNotVerifiedError(KEY_EMAIL_NOT_VERIFIED_MESSAGE);
	}
}

/**
 * Minting end-user sessions and crediting wallets is live traffic of an app
 * built on the platform, so it follows `unverifiedKeys` like the model requests
 * those sessions make.
 */
export async function platformKeyServingGate(
	c: Context,
	next: Next,
): Promise<void> {
	const key = READ_METHODS.has(c.req.method) ? undefined : c.get("platformKey");
	const { unverifiedKeys } =
		key && canVerifyEmails()
			? await getSignInProtection()
			: { unverifiedKeys: "off" };
	if (key && unverifiedKeys !== "off") {
		const creator = await findCreator(key.createdBy);
		if (creator && !creator.emailVerified) {
			logger.warn("API key of an unverified account used", {
				apiKeyId: key.apiKeyId,
				mode: unverifiedKeys,
				path: c.req.path,
			});
			if (unverifiedKeys === "enforce") {
				throw new EmailNotVerifiedError(KEY_EMAIL_NOT_VERIFIED_MESSAGE);
			}
		}
	}
	await next();
}
