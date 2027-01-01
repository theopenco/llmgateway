import { HTTPException } from "hono/http-exception";
import { getPublicSuffix } from "tldts";

import { confirmAddress } from "@/auth/confirm-address.js";
import { mayOrganizationVouchFor } from "@/lib/sso-domain-verification.js";

import {
	and,
	db,
	eq,
	isNotNull,
	isNull,
	ne,
	notExists,
	or,
	tables,
} from "@llmgateway/db";

// An SSO connection's `domain` column holds one or more email domains as a
// comma-separated list. Every consumer (the SSO plugin's sign-in resolution and
// SAML-callback trust check, plus our own SSO-only enforcement) splits on

/** Whether the domain is itself a public suffix (co.uk, github.io, a bare TLD). */
export function isPublicSuffix(domain: string): boolean {
	return getPublicSuffix(domain, { allowPrivateDomains: true }) === domain;
}

/**
 * Whether the email's domain is covered by a comma-separated SSO domain list,
 * using the same suffix semantics as Better Auth's `domainMatches`: an exact
 * match, or the email domain is a subdomain of a listed domain.
 */
export function isEmailOnSsoDomains(
	email: string,
	domainList: string,
): boolean {
	const at = email.lastIndexOf("@");
	if (at < 0) {
		return false;
	}
	return isDomainOnSsoDomains(email.slice(at + 1), domainList);
}

/** Whether a domain equals or is a subdomain of a comma-separated list entry. */
export function isDomainOnSsoDomains(
	domain: string,
	domainList: string,
): boolean {
	const target = domain.trim().toLowerCase();
	if (!target) {
		return false;
	}
	return domainList
		.split(",")
		.map((entry) => entry.trim().toLowerCase())
		.filter(Boolean)
		.some((entry) => target === entry || target.endsWith(`.${entry}`));
}

/**
 * Whether an SSO connection may vouch for an IdP-asserted email. An org runs
 * its own IdP, which can assert any address; only addresses on the connection's
 * DNS-verified domains are the org's to vouch for. Anything else must not be
 * treated as verified or used to accept invites addressed to that email.
 */
export function isSsoAssertedEmailTrusted(
	provider: { domain: string; domainVerified: boolean } | null | undefined,
	email: string | null | undefined,
): boolean {
	return (
		!!provider &&
		!!email &&
		provider.domainVerified &&
		isEmailOnSsoDomains(email, provider.domain)
	);
}

/**
 * Whether the email is on one of the org's verified SSO connection domains. A
 * SCIM token belongs to the org's IdP, which can assert any address; only
 * on-domain addresses are the org's to vouch for. The Google auto-join domain
 * doesn't count: it has no ownership proof of its own and is only safe because
 * Google verifies the mailbox at sign-in.
 */
export async function isEmailOnOrganizationDomains(
	email: string,
	organizationId: string,
): Promise<boolean> {
	const providers = await db.query.ssoProvider.findMany({
		where: {
			organizationId: { eq: organizationId },
			domainVerified: { eq: true },
		},
		columns: { domain: true },
	});
	return providers.some((p) => isEmailOnSsoDomains(email, p.domain));
}

// Better Auth's SSO plugin matches a connection's domains by suffix, so a claim
// on acme.com also captures users at eu.acme.com and vice versa.
/**
 * Marks members of the organization verified once their email domain is on a
 * verified SSO connection, when they have no login method of their own yet.
 * SCIM can provision users before the connection exists (or is verified);
 * they are created unverified, and Better Auth refuses to implicitly link a
 * first SAML login to an unverified local user, so they could never sign in.
 * Users with an existing account row (password, social, passkey, SSO) are
 * left alone: verifying someone else's pre-registered account would let the
 * IdP link into an account a third party may control. Passkeys, device codes
 * and sessions a member has nevertheless are removed.
 */
export async function verifyProvisionedMembersOnDomains(
	organizationId: string,
	domainList: string,
): Promise<number> {
	const candidates = await db
		.select({ id: tables.user.id, email: tables.user.email })
		.from(tables.userOrganization)
		.innerJoin(tables.user, eq(tables.user.id, tables.userOrganization.userId))
		.where(
			and(
				eq(tables.userOrganization.organizationId, organizationId),
				eq(tables.user.emailVerified, false),
				notExists(
					db
						.select({ id: tables.account.id })
						.from(tables.account)
						.where(eq(tables.account.userId, tables.user.id)),
				),
			),
		);
	let verified = 0;
	for (const { id, email } of candidates) {
		if (
			isEmailOnSsoDomains(email, domainList) &&
			mayOrganizationVouchFor(email) &&
			(await db.transaction(async (tx) => await confirmAddress(tx, id, email)))
		) {
			verified++;
		}
	}
	return verified;
}

export function ssoDomainsOverlap(a: string, b: string): boolean {
	return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

/**
 * Rejects with 409 when any domain equals, contains or is contained in a domain
 * held by another non-deleted organization's verified SSO connection or its
 * auto-join setting. A domain may belong to only one organization. Unverified
 * claims (and domains pending DNS proof) don't count, so nobody can squat a
 * domain they can't prove and lock its real owner out of SSO.
 */
export async function assertSsoDomainsUnclaimed(
	domains: string[],
	organizationId: string,
): Promise<void> {
	const liveOrganization = or(
		isNull(tables.organization.status),
		ne(tables.organization.status, "deleted"),
	);
	const providers = await db
		.select({ domain: tables.ssoProvider.domain })
		.from(tables.ssoProvider)
		.leftJoin(
			tables.organization,
			eq(tables.organization.id, tables.ssoProvider.organizationId),
		)
		.where(
			and(
				or(
					isNull(tables.ssoProvider.organizationId),
					ne(tables.ssoProvider.organizationId, organizationId),
				),
				eq(tables.ssoProvider.domainVerified, true),
				liveOrganization,
			),
		);
	const autoJoinOrgs = await db
		.select({ ssoAutoJoinDomain: tables.organization.ssoAutoJoinDomain })
		.from(tables.organization)
		.where(
			and(
				ne(tables.organization.id, organizationId),
				isNotNull(tables.organization.ssoAutoJoinDomain),
				liveOrganization,
			),
		);
	const claimed = [
		...providers.flatMap((row) => normalizeSsoDomains(row.domain).domains),
		...autoJoinOrgs.flatMap((row) =>
			row.ssoAutoJoinDomain ? [row.ssoAutoJoinDomain.toLowerCase()] : [],
		),
	];
	const taken = domains.filter((domain) =>
		claimed.some((other) => ssoDomainsOverlap(domain, other)),
	);
	if (taken.length > 0) {
		throw new HTTPException(409, {
			message: `Email domain(s) overlap a domain configured by another organization: ${taken.join(", ")}`,
		});
	}
}

// commas, so multi-domain connections work end-to-end — e.g. an org whose
// userPrincipalName domain differs from its mail domain needs both listed.
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export interface NormalizedSsoDomains {
	/** Lowercased, trimmed, deduped domains in input order. */
	domains: string[];
	/** Entries that are not valid DNS domains (as typed, trimmed). */
	invalid: string[];
}

export function normalizeSsoDomains(input: string): NormalizedSsoDomains {
	const domains: string[] = [];
	const invalid: string[] = [];
	const seen = new Set<string>();

	for (const entry of input.split(",")) {
		const domain = entry.trim().toLowerCase();
		if (!domain) {
			continue;
		}
		if (!DOMAIN_RE.test(domain)) {
			invalid.push(entry.trim());
			continue;
		}
		if (!seen.has(domain)) {
			seen.add(domain);
			domains.push(domain);
		}
	}

	return { domains, invalid };
}
