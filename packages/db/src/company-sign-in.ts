import { and, eq, exists, isNull, ne, notExists, or } from "drizzle-orm";

import { db } from "./db.js";
import {
	account,
	organization,
	passkey,
	ssoProvider,
	user,
	userOrganization,
} from "./schema.js";

import type { SQL } from "drizzle-orm";

/**
 * Condition on `user`: its only sign-in method is the SSO of an organization it
 * belongs to, which vouches for it even when the email address was never
 * confirmed. As in `hasUnconfirmedSignIn` of the SCIM routes, any other login or
 * a passkey rules it out. Sessions do not: replacing the connection deletes the
 * login but leaves them, so they may be older than the login that follows.
 */
export function onlySignsInThroughOwnCompany(): SQL | undefined {
	const ownConnection = db
		.select({ id: ssoProvider.id })
		.from(ssoProvider)
		.innerJoin(
			userOrganization,
			eq(userOrganization.organizationId, ssoProvider.organizationId),
		)
		.innerJoin(organization, eq(organization.id, ssoProvider.organizationId))
		.where(
			and(
				eq(ssoProvider.providerId, account.providerId),
				eq(userOrganization.userId, user.id),
				or(isNull(organization.status), ne(organization.status, "deleted")),
			),
		);
	const login = db
		.select({ id: account.id })
		.from(account)
		.where(eq(account.userId, user.id));
	return and(
		exists(login),
		notExists(
			db
				.select({ id: account.id })
				.from(account)
				.where(and(eq(account.userId, user.id), notExists(ownConnection))),
		),
		notExists(
			db
				.select({ id: passkey.id })
				.from(passkey)
				.where(eq(passkey.userId, user.id)),
		),
	);
}

export async function isCompanyAccount(userId: string): Promise<boolean> {
	const [row] = await db
		.select({ id: user.id })
		.from(user)
		.where(and(eq(user.id, userId), onlySignsInThroughOwnCompany()))
		.limit(1);
	return row !== undefined;
}
