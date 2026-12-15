import { createHmac } from "node:crypto";

import { HTTPException } from "hono/http-exception";

import {
	hasVerificationRecord,
	isSsoDomainVerificationRequired,
	splitSsoDomains,
	verificationRecordName,
	verificationRecordValue,
} from "@/lib/sso-domain-verification.js";
import { isDomainOnSsoDomains } from "@/lib/sso-domains.js";

import { db } from "@llmgateway/db";
import { getApiKeyHashSecret } from "@llmgateway/shared/api-key-hash";

import type { VerificationRecord } from "@/lib/sso-domain-verification.js";

// Google auto-join adds anyone signing in with Google at the domain to the org,
// so on the hosted service the org must prove it controls the domain: either
// the same `_llmgateway-sso.<domain>` TXT record SSO connections use, carrying
// this org's token, or the domain is already verified on one of its own SSO
// connections. Self-hosted installs keep trusting their admins unless opted in
// (isSsoDomainVerificationRequired).

/** Stable per-organization token, so the record can be shown before saving. */
export function autoJoinVerificationToken(organizationId: string): string {
	return createHmac("sha256", getApiKeyHashSecret())
		.update(`sso-auto-join-domain:${organizationId}`)
		.digest("hex")
		.slice(0, 40);
}

export function autoJoinVerificationRecord(
	organizationId: string,
	domain: string,
): VerificationRecord {
	return {
		domain,
		type: "TXT",
		name: verificationRecordName(domain),
		value: verificationRecordValue(autoJoinVerificationToken(organizationId)),
	};
}

/** Proven domains of the organization's verified SSO connections. */
export async function verifiedConnectionDomains(
	organizationId: string,
): Promise<string[]> {
	const providers = await db.query.ssoProvider.findMany({
		where: {
			organizationId: { eq: organizationId },
			domainVerified: { eq: true },
		},
		columns: { domain: true },
	});
	return [...new Set(providers.flatMap((p) => splitSsoDomains(p.domain)))];
}

export interface AutoJoinDomainState {
	id: string;
	ssoAutoJoinDomain: string | null;
	ssoAutoJoinVerifiedDomain: string | null;
}

/**
 * Whether sign-ins may auto-join the organization by its auto-join domain.
 * Stored proof counts only for the exact domain it was made for, and
 * connection-based proof is evaluated live, so unverifying or removing the
 * connection stops auto-join.
 */
export async function isAutoJoinDomainTrusted(
	organization: AutoJoinDomainState,
): Promise<boolean> {
	const domain = organization.ssoAutoJoinDomain;
	if (!domain) {
		return false;
	}
	if (
		!isSsoDomainVerificationRequired() ||
		organization.ssoAutoJoinVerifiedDomain === domain
	) {
		return true;
	}
	return isDomainOnSsoDomains(
		domain,
		(await verifiedConnectionDomains(organization.id)).join(","),
	);
}

/**
 * The `ssoAutoJoinVerifiedDomain` value to store when the organization sets
 * `domain` as its auto-join domain. Throws 400 when the domain is unproven.
 * Returns null for a domain proven by a verified SSO connection: that proof
 * stays live (isAutoJoinDomainTrusted) instead of being stored.
 */
export async function proveAutoJoinDomain(
	organization: AutoJoinDomainState,
	domain: string,
): Promise<string | null> {
	if (
		!isSsoDomainVerificationRequired() ||
		organization.ssoAutoJoinVerifiedDomain === domain
	) {
		return domain;
	}
	if (
		isDomainOnSsoDomains(
			domain,
			(await verifiedConnectionDomains(organization.id)).join(","),
		)
	) {
		return null;
	}
	if (
		await hasVerificationRecord(
			domain,
			autoJoinVerificationToken(organization.id),
		)
	) {
		return domain;
	}
	const record = autoJoinVerificationRecord(organization.id, domain);
	throw new HTTPException(400, {
		message: `Prove you own ${domain} first: publish a DNS TXT record named ${record.name} with the value ${record.value}, or verify ${domain} on one of this organization's SSO connections. DNS changes can take a few minutes to propagate; try again shortly.`,
	});
}
