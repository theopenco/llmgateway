import { and, eq, ne, not, tables } from "@llmgateway/db";

import type { AuthDatabase } from "@/auth/database.js";
import type { User } from "better-auth";

/** What opening a confirmation link does, for the mail that carries it. */
export const CONFIRMATION_NOTICE =
	'Opening the link signs out every other device and removes passkeys and linked logins (Google, GitHub, SSO) added before; if you have no password, set one with "Forgot password".';

/** The sign-in that confirms the address itself; it stays. */
export interface ConfirmingSignIn {
	providerId: string;
	/** The login at that provider; without it, every login there stays. */
	accountId?: string;
	/** The session, if it has started. */
	sessionId?: string;
}

/**
 * Removes the account's device codes. An approved one mints a session, so they
 * go wherever sessions are revoked.
 */
export async function removeDeviceCodes(
	database: AuthDatabase,
	userId: string,
): Promise<void> {
	await database
		.delete(tables.deviceCode)
		.where(eq(tables.deviceCode.userId, userId));
}

/**
 * Removes what was added to an account before its address was first confirmed:
 * passkeys, device codes, linked logins and sessions. The password stays. Call
 * it in the transaction that confirms the address and holds the user's lock.
 */
export async function removeEarlierSignIns(
	database: AuthDatabase,
	userId: string,
	confirming?: ConfirmingSignIn,
): Promise<void> {
	const { account, passkey, session } = tables;
	await database.delete(passkey).where(eq(passkey.userId, userId));
	await removeDeviceCodes(database, userId);
	const confirmingLogin =
		confirming &&
		and(
			eq(account.providerId, confirming.providerId),
			confirming.accountId
				? eq(account.accountId, confirming.accountId)
				: undefined,
		);
	await database
		.delete(account)
		.where(
			and(
				eq(account.userId, userId),
				ne(account.providerId, "credential"),
				confirmingLogin && not(confirmingLogin),
			),
		);
	await database
		.delete(session)
		.where(
			and(
				eq(session.userId, userId),
				confirming?.sessionId
					? ne(session.id, confirming.sessionId)
					: undefined,
			),
		);
}

/**
 * Confirms the address if the account still has it and none was confirmed
 * before, and removes the earlier sign-ins with it. Returns the user only when
 * this call confirmed the address. Needs a transaction: both happen or neither.
 */
export async function confirmAddress(
	database: AuthDatabase,
	userId: string,
	email: string,
	confirming?: ConfirmingSignIn,
): Promise<User | undefined> {
	const [user] = await database
		.select({
			email: tables.user.email,
			emailVerified: tables.user.emailVerified,
		})
		.from(tables.user)
		.where(eq(tables.user.id, userId))
		.for("update");
	if (!user || user.emailVerified || user.email !== email) {
		return undefined;
	}
	await removeEarlierSignIns(database, userId, confirming);
	const [confirmed] = await database
		.update(tables.user)
		.set({ emailVerified: true })
		.where(eq(tables.user.id, userId))
		.returning();
	return confirmed as User;
}
