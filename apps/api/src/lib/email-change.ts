import { createHash, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { hashPassword, verifyPassword } from "better-auth/crypto";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { apiAuth, isSSOEnforcedForEmail, redisClient } from "@/auth/config.js";
import {
	removeDeviceCodes,
	removeEarlierSignIns,
} from "@/auth/confirm-address.js";
import { getSignInProtection } from "@/auth/sign-in-protection-settings.js";
import {
	getReservedSignupDomains,
	isReservedDomain,
} from "@/auth/signup-domain-guard.js";
import { flagUserIfAbusiveIp } from "@/lib/account-risk.js";
import { recordEmailChange } from "@/lib/member-removals.js";
import {
	getRecentSignInProvider,
	PROVIDER_SIGN_IN_PROOF_MINUTES,
} from "@/lib/recent-provider-sign-in.js";
import { moveResendContact } from "@/lib/resend-contacts.js";
import { getBlockedSignupEmailDomains } from "@/utils/email-domain-blocking.js";
import { validateEmail } from "@/utils/email-validation.js";
import {
	isReservedEmailAddress,
	sendTransactionalEmail,
} from "@/utils/email.js";

import { and, db, eq, gt, like, ne, sql, tables } from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";
import { getClientIpFromHeaders } from "@llmgateway/shared/client-ip";

const EMAIL_CHANGE_TTL_MS = 60 * 60 * 1000;

const REMOVAL_NOTICE =
	" Passkeys and other linked logins of the account are removed.";

const pendingEmailSchema = z.object({
	userId: z.string(),
	email: z.string(),
	newEmail: z.string().email(),
	credentialProof: z.string().regex(/^[a-f0-9]{32}:[a-f0-9]{128}$/),
	/** The provider that proved the request of an account without a password. */
	login: z.string().optional(),
});

function hashIdentifier(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

export function getEmailChangeRateLimitKeys(userId: string, email: string) {
	return [
		`email-change:rate:user:${userId}`,
		`email-change:rate:recipient:${hashIdentifier(email.trim().toLowerCase())}`,
	];
}

export function getEmailChangeConfirmationRateLimitKey(headers: Headers) {
	return `email-change:confirm:ip:${hashIdentifier(getClientIpFromHeaders(headers) ?? "unknown")}`;
}

export async function checkEmailChangeConfirmationRateLimit(headers: Headers) {
	if (
		(await redisClient.eval(
			RESERVE_EMAIL_CHANGE,
			1,
			getEmailChangeConfirmationRateLimitKey(headers),
			60,
			60,
		)) !== 1
	) {
		throw new HTTPException(429, {
			message: "Too many confirmation attempts. Try again in a minute.",
		});
	}
}

export function getEmailChangeProofRateLimitKeys(
	userId: string,
	headers: Headers,
) {
	const ip = getClientIpFromHeaders(headers);
	return [
		`email-change:proof:user:${userId}`,
		...(ip ? [`email-change:proof:ip:${hashIdentifier(ip)}`] : []),
	];
}

const RESERVE_EMAIL_CHANGE = `
for _, key in ipairs(KEYS) do
	if tonumber(redis.call('get', key) or '0') >= tonumber(ARGV[1]) then return 0 end
end
for _, key in ipairs(KEYS) do
	if redis.call('incr', key) == 1 then
		redis.call('expire', key, ARGV[2])
	end
end
return 1
`;

/**
 * What a pending change is bound to: the linked sign-in accounts and the
 * password hash, if any. Whatever changes it (a new password, a linked or
 * removed provider) voids the change.
 */
function signInMethodsProof(
	accounts: Pick<
		typeof tables.account.$inferSelect,
		"id" | "providerId" | "password"
	>[],
): string {
	const passwordHash = accounts.find(
		({ providerId }) => providerId === "credential",
	)?.password;
	const ids = accounts.map(({ id }) => id).sort();
	return JSON.stringify([passwordHash ?? null, ...ids]);
}

async function assertNoEnforcedSSO(
	email: string,
	database?: Parameters<typeof isSSOEnforcedForEmail>[1],
): Promise<void> {
	if (await isSSOEnforcedForEmail(email, database)) {
		throw new HTTPException(400, {
			message:
				"The organization behind this email domain requires signing in with SSO.",
		});
	}
}

async function getRefusedDomains(): Promise<{
	blocked: string[];
	reserved: string[];
}> {
	const [blocked, { reservedDomains }] = await Promise.all([
		getBlockedSignupEmailDomains(),
		getSignInProtection(),
	]);
	return { blocked, reserved: getReservedSignupDomains(reservedDomains) };
}

/** The checks email sign-up applies to an address, so a change is no way around them. */
async function assertEmailMaySignUp(
	email: string,
	refused: Awaited<ReturnType<typeof getRefusedDomains>>,
	database?: Parameters<typeof assertNoEnforcedSSO>[1],
): Promise<void> {
	if (process.env.HOSTED === "true") {
		const { valid, message } = validateEmail(email, refused.blocked);
		if (!valid) {
			throw new HTTPException(400, { message });
		}
	}
	await assertNoEnforcedSSO(email, database);
	// Sign-up lets invited and staff addresses at these domains through. Here
	// every one is refused: telling them apart would show who they are.
	if (isReservedDomain(email, refused.reserved)) {
		throw new HTTPException(400, {
			message: "This email domain is not available for email changes.",
		});
	}
}

function pendingChangeId(userId: string): string {
	return `email-change:${userId}`;
}

/**
 * Sends a confirmation link to the new address; nothing about the account
 * changes until it is opened. Proof is the current password or, for an
 * unverified account that has none, a sign-in with its provider in the last
 * minutes. A taken address gets the same answer and a mail, so the form does not
 * tell who has an account.
 */
export async function requestEmailChange(
	user: typeof tables.user.$inferSelect,
	newEmail: string,
	currentPassword: string | undefined,
	headers: Headers,
	sessionId: string | undefined,
): Promise<void> {
	const accounts = await db.query.account.findMany({
		where: { userId: { eq: user.id } },
		columns: { id: true, providerId: true, password: true },
	});
	const passwordHash = accounts.find(
		({ providerId }) => providerId === "credential",
	)?.password;
	if (passwordHash && !currentPassword) {
		throw new HTTPException(400, {
			message: "Your current password is required to change your email address",
		});
	}
	const proofKeys = getEmailChangeProofRateLimitKeys(user.id, headers);
	if (
		(await redisClient.eval(
			RESERVE_EMAIL_CHANGE,
			proofKeys.length,
			...proofKeys,
			10,
			60 * 60,
		)) !== 1
	) {
		throw new HTTPException(429, {
			message: passwordHash
				? "Too many password attempts. Try again in an hour."
				: "Too many attempts. Try again in an hour.",
		});
	}
	let login: string | undefined;
	if (passwordHash) {
		const { password } = await apiAuth.$context;
		if (
			!(await password.verify({
				hash: passwordHash,
				password: currentPassword ?? "",
			}))
		) {
			throw new HTTPException(401, {
				message: "Current password is incorrect",
			});
		}
	} else {
		login =
			(!user.emailVerified &&
				sessionId &&
				(await getRecentSignInProvider(redisClient, sessionId))) ||
			undefined;
		if (!login) {
			throw new HTTPException(403, {
				message: `To change your email address, sign out, sign in again with Google or GitHub, and make the change within ${PROVIDER_SIGN_IN_PROOF_MINUTES} minutes.`,
			});
		}
	}
	await assertEmailMaySignUp(newEmail, await getRefusedDomains());

	if (process.env.NODE_ENV === "production" && !process.env.RESEND_API_KEY) {
		throw new HTTPException(503, {
			message:
				"Email changes require email delivery. Contact your administrator to configure it.",
		});
	}

	// Production never mails these, so the change could not be confirmed.
	if (
		process.env.NODE_ENV === "production" &&
		isReservedEmailAddress(newEmail)
	) {
		throw new HTTPException(400, {
			message:
				"This email address cannot receive mail. Use a different address.",
		});
	}

	const reserved = await redisClient.eval(
		RESERVE_EMAIL_CHANGE,
		2,
		...getEmailChangeRateLimitKeys(user.id, newEmail),
		3,
		60 * 60,
	);
	if (reserved !== 1) {
		throw new HTTPException(429, {
			message: "Too many email change requests. Try again in an hour.",
		});
	}

	const token = randomBytes(32).toString("hex");
	const identifier = `email-change:${hashIdentifier(token)}`;
	const credentialProof = await hashPassword(signInMethodsProof(accounts));
	const [taken] = await db
		.select({ id: tables.user.id })
		.from(tables.user)
		.where(
			and(
				sql`lower(${tables.user.email}) = ${newEmail}`,
				ne(tables.user.id, user.id),
			),
		)
		.limit(1);
	if (taken) {
		// A new request replaces the pending one here too: a link that still works
		// would tell that the address is taken.
		await db
			.delete(tables.verification)
			.where(eq(tables.verification.id, pendingChangeId(user.id)));
	} else {
		const pending = {
			identifier,
			value: JSON.stringify({
				userId: user.id,
				email: user.email,
				newEmail,
				credentialProof,
				login,
			}),
			expiresAt: new Date(Date.now() + EMAIL_CHANGE_TTL_MS),
		};
		await db
			.insert(tables.verification)
			.values({ id: pendingChangeId(user.id), ...pending })
			.onConflictDoUpdate({ target: tables.verification.id, set: pending });
	}

	const url = new URL(
		"/confirm-email-change",
		process.env.UI_URL ?? "http://localhost:3002",
	);
	// A fragment keeps the confirmation secret out of HTTP URLs and access logs.
	url.hash = token;
	try {
		await sendTransactionalEmail({
			to: user.email,
			subject: "Email change requested for your LLM Gateway account",
			text: "A change to your account email was requested. Your current address remains active until the new address is confirmed. If this wasn't you, reset your password to cancel the request and contact support.",
			// A mistyped address may refuse mail, which must not stop its correction.
			strict: user.emailVerified,
			logSafe: true,
		});
		const sent = await sendTransactionalEmail({
			to: newEmail,
			...(taken
				? {
						subject: "Your LLM Gateway email address",
						text: "Someone asked to use this email address for another LLM Gateway account. It already belongs to an account, so nothing was changed. If this was you, sign in with this address, or use a different one for the other account. If it wasn't you, ignore this email.",
					}
				: {
						subject: "Confirm your new LLM Gateway email",
						text: `Confirm this email address for your LLM Gateway account:\n\n${url.toString()}\n\nThis link expires in one hour. After confirmation, sign in again${passwordHash ? " with your new address" : " the way you did before"}.${user.emailVerified ? "" : REMOVAL_NOTICE} If you didn't request this, ignore this email.`,
					}),
			strict: true,
			logSafe: true,
		});
		// Other environments only log mail and always report it as not sent.
		if (!sent && process.env.NODE_ENV === "production") {
			throw new Error("Mail to the new address was skipped");
		}
		const previewDirectory = process.env.EMAIL_CHANGE_PREVIEW_DIR;
		if (process.env.NODE_ENV === "development" && previewDirectory && !taken) {
			await mkdir(previewDirectory, { recursive: true, mode: 0o700 });
			await writeFile(
				join(previewDirectory, `${hashIdentifier(token)}.txt`),
				`${url.toString()}\n`,
				{ mode: 0o600, flag: "wx" },
			);
		}
	} catch (error) {
		await db
			.delete(tables.verification)
			.where(eq(tables.verification.identifier, identifier));
		logger.error("Failed to send an email change message", toError(error));
		throw new HTTPException(503, {
			message:
				"We could not send the email. Please try again in a few minutes.",
		});
	}
}

export async function confirmEmailChange(
	token: string,
	headers: Headers,
): Promise<void> {
	// Read first: inside the transaction it would take a second connection.
	const refused = await getRefusedDomains();
	const updated = await db
		.transaction(async (tx) => {
			const [pending] = await tx
				.delete(tables.verification)
				.where(
					and(
						eq(
							tables.verification.identifier,
							`email-change:${hashIdentifier(token)}`,
						),
						gt(tables.verification.expiresAt, new Date()),
					),
				)
				.returning();
			if (!pending) {
				throw new HTTPException(400, {
					message: "This email change link is invalid or expired",
				});
			}
			let change: z.infer<typeof pendingEmailSchema>;
			try {
				change = pendingEmailSchema.parse(JSON.parse(pending.value));
			} catch {
				throw new HTTPException(400, {
					message: "This email change link is no longer valid",
				});
			}
			const [user] = await tx
				.select()
				.from(tables.user)
				.where(eq(tables.user.id, change.userId))
				.for("update");
			const accounts = await tx
				.select()
				.from(tables.account)
				.where(eq(tables.account.userId, change.userId))
				.for("update");
			const hasPassword = accounts.some(({ password }) => password);
			if (
				!user ||
				user.email !== change.email ||
				// Its old address must not become free for another sign-up.
				user.status === "deactivated" ||
				// A first confirmation leaves only the login that asked for it.
				(!hasPassword && (user.emailVerified || !change.login)) ||
				!(await verifyPassword({
					hash: change.credentialProof,
					password: signInMethodsProof(accounts),
				}))
			) {
				throw new HTTPException(400, {
					message: "This email change link is no longer valid",
				});
			}
			// The rules may have changed since the request; enforced SSO would even
			// end the way back in.
			await assertEmailMaySignUp(change.newEmail, refused, tx);
			const [existing] = await tx
				.select({ id: tables.user.id })
				.from(tables.user)
				.where(
					and(
						sql`lower(${tables.user.email}) = ${change.newEmail}`,
						ne(tables.user.id, change.userId),
					),
				)
				.limit(1);
			if (existing) {
				throw new HTTPException(400, {
					message: "That email address is already in use",
				});
			}
			if (!user.emailVerified) {
				await removeEarlierSignIns(
					tx,
					user.id,
					change.login ? { providerId: change.login } : undefined,
				);
			}
			await tx
				.update(tables.user)
				.set({
					email: change.newEmail,
					emailVerified: true,
					// It was asked for with the old address only.
					newsletterRequestedFor: null,
				})
				.where(eq(tables.user.id, change.userId));
			await recordEmailChange(tx, user, change.newEmail);
			await tx
				.delete(tables.session)
				.where(eq(tables.session.userId, change.userId));
			await removeDeviceCodes(tx, change.userId);
			await tx
				.delete(tables.verification)
				.where(
					and(
						eq(tables.verification.value, change.userId),
						like(tables.verification.identifier, "reset-password:%"),
					),
				);
			return { user, newEmail: change.newEmail };
		})
		.catch((error: unknown) => {
			for (let cause = error; cause instanceof Error; cause = cause.cause) {
				if (
					"code" in cause &&
					cause.code === "23505" &&
					"constraint" in cause &&
					cause.constraint === "user_email_unique"
				) {
					throw new HTTPException(400, {
						message: "That email address is already in use",
					});
				}
			}
			throw error;
		});
	if (process.env.HOSTED === "true") {
		await flagUserIfAbusiveIp({
			userId: updated.user.id,
			source: "email_verification",
			headers,
		});
		await moveResendContact(updated.user, updated.newEmail, {
			name: updated.user.name,
			attributes: {
				onboarding_completed: updated.user.onboardingCompleted,
			},
		});
	}
}
