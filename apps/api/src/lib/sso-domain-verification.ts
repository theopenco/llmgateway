import { randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";

import { normalizeSsoDomains } from "@/lib/sso-domains.js";
import { isAdminAllowlistedEmail } from "@/middleware/admin.js";

import { db } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

// An SSO connection's domains decide whose accounts its IdP may sign in to:
// Better Auth implicitly links a SAML login to an existing user whose email is
// on a verified connection's domain. On the multi-tenant hosted service an org
// admin must therefore prove control of each domain with a DNS TXT record
// before it grants any trust. Self-hosted installs are single-tenant and keep
// trusting their own org admins unless they opt in.
export function isSsoDomainVerificationRequired(): boolean {
	return (
		process.env.HOSTED === "true" ||
		process.env.SSO_REQUIRE_DOMAIN_VERIFICATION === "true"
	);
}

/**
 * Whether an org's SSO connection or SCIM token may verify or sign in to this
 * address. Without DNS proof it may not vouch for an admin-allowlisted one: a
 * verified one grants the admin panel, and an operator confirms those.
 */
export function mayOrganizationVouchFor(email: string): boolean {
	return isSsoDomainVerificationRequired() || !isAdminAllowlistedEmail(email);
}

export const SSO_VERIFICATION_RECORD_PREFIX = "_llmgateway-sso";
const SSO_VERIFICATION_VALUE_PREFIX = "llmgateway-sso-verification=";

export function generateDomainVerificationToken(): string {
	return randomBytes(20).toString("hex");
}

export function verificationRecordName(domain: string): string {
	return `${SSO_VERIFICATION_RECORD_PREFIX}.${domain}`;
}

export function verificationRecordValue(token: string): string {
	return `${SSO_VERIFICATION_VALUE_PREFIX}${token}`;
}

export function splitSsoDomains(list: string | null | undefined): string[] {
	return list ? normalizeSsoDomains(list).domains : [];
}

export interface SsoDomainState {
	/** Active domains (the plugin's `domain` column). */
	domain: string;
	domainVerified: boolean;
	pendingDomains: string | null;
}

/** Domains that still need DNS proof before they grant any trust. */
export function domainsAwaitingVerification(state: SsoDomainState): string[] {
	return state.domainVerified
		? splitSsoDomains(state.pendingDomains)
		: splitSsoDomains(state.domain);
}

/**
 * Where a requested domain list lands. Without required verification every
 * domain is trusted at once. With it, a verified connection keeps serving the
 * domains it already proved while new ones wait in `pendingDomains`, so adding
 * a domain never breaks existing logins; a connection left with no proven
 * domain becomes unverified as a whole.
 */
export function planSsoDomains(params: {
	requested: string[];
	current: SsoDomainState | null;
	required: boolean;
}): SsoDomainState {
	const { requested, current, required } = params;
	if (!required) {
		return {
			domain: requested.join(","),
			domainVerified: true,
			pendingDomains: null,
		};
	}
	if (!current?.domainVerified) {
		return {
			domain: requested.join(","),
			domainVerified: false,
			pendingDomains: null,
		};
	}
	const proven = new Set(splitSsoDomains(current.domain));
	const kept = requested.filter((d) => proven.has(d));
	const added = requested.filter((d) => !proven.has(d));
	if (kept.length === 0) {
		return {
			domain: requested.join(","),
			domainVerified: false,
			pendingDomains: null,
		};
	}
	return {
		domain: kept.join(","),
		domainVerified: true,
		pendingDomains: added.length ? added.join(",") : null,
	};
}

/** The state after every awaiting domain was proven. */
export function completeSsoDomainVerification(
	state: SsoDomainState,
): SsoDomainState {
	const domains = [
		...new Set([
			...splitSsoDomains(state.domain),
			...(state.domainVerified ? splitSsoDomains(state.pendingDomains) : []),
		]),
	];
	return {
		domain: domains.join(","),
		domainVerified: true,
		pendingDomains: null,
	};
}

export interface VerificationRecord {
	domain: string;
	type: "TXT";
	name: string;
	value: string;
}

export function verificationRecordsFor(
	state: SsoDomainState,
	token: string | null,
): VerificationRecord[] {
	if (!token) {
		return [];
	}
	return domainsAwaitingVerification(state).map((domain) => ({
		domain,
		type: "TXT",
		name: verificationRecordName(domain),
		value: verificationRecordValue(token),
	}));
}

/**
 * The verified connection that serves an email domain, matching the plugin's
 * suffix semantics (acme.com also serves eu.acme.com). An exact match wins,
 * then the most specific domain, then the oldest connection.
 */
export async function findVerifiedSsoProviderIdForDomain(
	emailDomain: string,
): Promise<string | null> {
	const domain = emailDomain.trim().toLowerCase();
	if (!domain) {
		return null;
	}
	const providers = await db.query.ssoProvider.findMany({
		where: {
			domainVerified: { eq: true },
			organizationId: { isNotNull: true },
		},
		columns: { providerId: true, domain: true, createdAt: true },
		orderBy: { createdAt: "asc" },
	});
	let best: { providerId: string; length: number } | null = null;
	for (const provider of providers) {
		for (const candidate of splitSsoDomains(provider.domain)) {
			if (domain !== candidate && !domain.endsWith(`.${candidate}`)) {
				continue;
			}
			if (!best || candidate.length > best.length) {
				best = { providerId: provider.providerId, length: candidate.length };
			}
		}
	}
	return best?.providerId ?? null;
}

export type TxtResolver = (name: string) => Promise<string[][]>;

const defaultResolveTxt: TxtResolver = async (name) => {
	const resolver = new Resolver({ timeout: 5000, tries: 2 });
	return await resolver.resolveTxt(name);
};

/** Whether the domain publishes the connection's verification TXT record. */
export async function hasVerificationRecord(
	domain: string,
	token: string,
	resolveTxt: TxtResolver = defaultResolveTxt,
): Promise<boolean> {
	let records: string[][];
	try {
		records = await resolveTxt(verificationRecordName(domain));
	} catch (error) {
		logger.info("SSO domain verification TXT lookup failed", {
			domain,
			code: (error as { code?: string } | null)?.code,
		});
		return false;
	}
	const expected = verificationRecordValue(token);
	return records.some((chunks) => chunks.join("").trim() === expected);
}
