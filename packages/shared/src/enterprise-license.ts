import { createPublicKey, verify } from "node:crypto";

import { getOrganizationEnvVariant } from "@llmgateway/models";

import {
	ENTERPRISE_FEATURES,
	LEGACY_ENTERPRISE_FEATURES,
	normalizeEnterpriseFeatures,
	type EnterpriseFeature,
} from "./enterprise-features.js";

export {
	ENTERPRISE_FEATURES,
	ENTERPRISE_FEATURE_DETAILS,
	isEnterpriseFeature,
	LEGACY_ENTERPRISE_FEATURES,
	normalizeEnterpriseFeatures,
	type EnterpriseFeature,
} from "./enterprise-features.js";

export const ENTERPRISE_LICENSE_ISSUER = "https://llmgateway.io";
export const ENTERPRISE_LICENSE_AUDIENCE = "llmgateway-enterprise";
export const ENTERPRISE_LICENSE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export const ENTERPRISE_LICENSE_HYBRID_ALGORITHM = "EdDSA+ML-DSA-65";
export const ENTERPRISE_LICENSE_DEFAULT_KEY_ID = "2026-12-02";

const ED25519_SIGNATURE_BYTES = 64;
const ML_DSA_65_SIGNATURE_BYTES = 3309;

/**
 * A key with `mlDsa65` only verifies hybrid licences, whose signature is an
 * Ed25519 signature followed by an ML-DSA-65 signature over the same input.
 * Both must verify, so a forgery needs to break both algorithms.
 */
export interface EnterpriseLicensePublicKey {
	ed25519: string;
	mlDsa65?: string;
	/** ISO timestamp from which the key verifies nothing. */
	retiresAt?: string;
}

export type EnterpriseLicensePublicKeys = Readonly<
	Record<string, string | EnterpriseLicensePublicKey>
>;

const ED25519_PUBLIC_KEY_2026_08_01 = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAmutDOhT8U2WTFy5LvagoXXw26rQUcUWmKQmnu607I8g=
-----END PUBLIC KEY-----`;

/**
 * Ed25519-only licences are forgeable by a quantum computer, so their key ID
 * stops verifying on this date. They must be reissued under a hybrid key ID
 * before it.
 */
export const ENTERPRISE_LICENSE_ED25519_ONLY_RETIRES_AT =
	"2028-01-01T00:00:00.000Z";

const ENTERPRISE_LICENSE_PUBLIC_KEYS: EnterpriseLicensePublicKeys = {
	"2026-08-01": {
		ed25519: ED25519_PUBLIC_KEY_2026_08_01,
		retiresAt: ENTERPRISE_LICENSE_ED25519_ONLY_RETIRES_AT,
	},
	[ENTERPRISE_LICENSE_DEFAULT_KEY_ID]: {
		ed25519: ED25519_PUBLIC_KEY_2026_08_01,
		mlDsa65: `-----BEGIN PUBLIC KEY-----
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
di8rF9Tn
-----END PUBLIC KEY-----`,
	},
};

export type EnterpriseLicenseState =
	| "missing"
	| "invalid"
	| "not_yet_valid"
	| "active"
	| "grace"
	| "expired"
	| "development";

export type EnterpriseLicenseKind = "enterprise" | "white_label";

export interface EnterpriseLicenseClaims {
	iss: typeof ENTERPRISE_LICENSE_ISSUER;
	aud: typeof ENTERPRISE_LICENSE_AUDIENCE;
	ver: 1;
	kind: EnterpriseLicenseKind;
	jti: string;
	sub: string;
	organizationId?: string;
	iat: number;
	nbf?: number;
	exp: number;
	entitlements: string[];
	maxSeats: number;
}

export interface EnterpriseLicenseStatus {
	status: EnterpriseLicenseState;
	enterpriseEnabled: boolean;
	expiresAt: string | null;
	graceEndsAt: string | null;
	maxSeats: number | null;
	kind: EnterpriseLicenseKind | null;
	organizationId: string | null;
	licenseId: string | null;
	keyId: string | null;
	// Enterprise features the licence grants; empty when it grants nothing.
	features: EnterpriseFeature[];
}

interface VerifiedEnterpriseLicense {
	claims: EnterpriseLicenseClaims;
	keyId: string;
}

function invalidStatus(
	status: EnterpriseLicenseState,
): EnterpriseLicenseStatus {
	return {
		status,
		enterpriseEnabled: status === "development",
		expiresAt: null,
		graceEndsAt: null,
		maxSeats: null,
		kind: status === "development" ? "white_label" : null,
		organizationId: null,
		licenseId: null,
		keyId: null,
		features: status === "development" ? [...ENTERPRISE_FEATURES] : [],
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeJson(value: string): unknown {
	return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
}

function isValidClaims(value: unknown): value is EnterpriseLicenseClaims {
	if (!isRecord(value)) {
		return false;
	}
	const validScope =
		(value.kind === "enterprise" &&
			typeof value.organizationId === "string" &&
			value.organizationId.length > 0) ||
		(value.kind === "white_label" && value.organizationId === undefined);
	const validEntitlements =
		Array.isArray(value.entitlements) &&
		value.entitlements.every((item) => typeof item === "string") &&
		value.entitlements.includes("enterprise") &&
		(value.kind !== "white_label" ||
			value.entitlements.includes("white_label"));

	return (
		value.iss === ENTERPRISE_LICENSE_ISSUER &&
		value.aud === ENTERPRISE_LICENSE_AUDIENCE &&
		value.ver === 1 &&
		validScope &&
		typeof value.jti === "string" &&
		value.jti.length > 0 &&
		typeof value.sub === "string" &&
		value.sub.length > 0 &&
		Number.isInteger(value.iat) &&
		(value.nbf === undefined || Number.isInteger(value.nbf)) &&
		Number.isInteger(value.exp) &&
		(value.iat as number) <= (value.exp as number) &&
		(value.nbf === undefined ||
			(value.nbf as number) <= (value.exp as number)) &&
		validEntitlements &&
		Number.isInteger(value.maxSeats) &&
		(value.maxSeats as number) > 0
	);
}

/**
 * Feature keys in a licence's `entitlements`. Licences issued before feature
 * keys existed carry none and keep the features that existed then.
 */
export function getLicenseEnterpriseFeatures(
	entitlements: readonly string[],
): EnterpriseFeature[] {
	const features = normalizeEnterpriseFeatures(entitlements);
	return features.length > 0 ? features : [...LEGACY_ENTERPRISE_FEATURES];
}

export function verifyEnterpriseLicense(
	token: string,
	publicKeys: EnterpriseLicensePublicKeys = ENTERPRISE_LICENSE_PUBLIC_KEYS,
	now: Date = new Date(),
): VerifiedEnterpriseLicense | null {
	try {
		const parts = token.split(".");
		if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
			return null;
		}

		const [encodedHeader, encodedPayload, encodedSignature] = parts;
		const header = decodeJson(encodedHeader);
		const claims = decodeJson(encodedPayload);
		if (
			!isRecord(header) ||
			header.typ !== "JWT" ||
			typeof header.kid !== "string" ||
			!Object.hasOwn(publicKeys, header.kid) ||
			!isValidClaims(claims)
		) {
			return null;
		}

		const configured = publicKeys[header.kid];
		const publicKey =
			typeof configured === "string" ? { ed25519: configured } : configured;
		if (
			publicKey.retiresAt !== undefined &&
			!(now.getTime() < new Date(publicKey.retiresAt).getTime())
		) {
			return null;
		}
		const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`);
		const signature = Buffer.from(encodedSignature, "base64url");

		// The algorithm is fixed by the key, never chosen by the token, so a
		// hybrid key cannot be downgraded to its Ed25519 half.
		if (publicKey.mlDsa65 === undefined) {
			const verified =
				header.alg === "EdDSA" &&
				verify(
					null,
					signingInput,
					createPublicKey(publicKey.ed25519),
					signature,
				);
			return verified ? { claims, keyId: header.kid } : null;
		}

		if (
			header.alg !== ENTERPRISE_LICENSE_HYBRID_ALGORITHM ||
			signature.length !== ED25519_SIGNATURE_BYTES + ML_DSA_65_SIGNATURE_BYTES
		) {
			return null;
		}
		const postQuantumKey = createPublicKey(publicKey.mlDsa65);
		if (postQuantumKey.asymmetricKeyType !== "ml-dsa-65") {
			return null;
		}
		const classicalVerified = verify(
			null,
			signingInput,
			createPublicKey(publicKey.ed25519),
			signature.subarray(0, ED25519_SIGNATURE_BYTES),
		);
		const postQuantumVerified = verify(
			null,
			signingInput,
			postQuantumKey,
			signature.subarray(ED25519_SIGNATURE_BYTES),
		);
		return classicalVerified && postQuantumVerified
			? { claims, keyId: header.kid }
			: null;
	} catch {
		return null;
	}
}

export function evaluateEnterpriseLicense(
	token: string | undefined,
	now: Date = new Date(),
	publicKeys: EnterpriseLicensePublicKeys = ENTERPRISE_LICENSE_PUBLIC_KEYS,
): EnterpriseLicenseStatus {
	if (!token) {
		return invalidStatus("missing");
	}

	const verified = verifyEnterpriseLicense(token, publicKeys, now);
	if (!verified) {
		return invalidStatus("invalid");
	}

	const nowSeconds = Math.floor(now.getTime() / 1000);
	const { claims, keyId } = verified;
	const expiresAt = new Date(claims.exp * 1000);
	const graceEndsAt = new Date(
		expiresAt.getTime() + ENTERPRISE_LICENSE_GRACE_MS,
	);
	let status: EnterpriseLicenseState;
	if (claims.nbf !== undefined && nowSeconds < claims.nbf) {
		status = "not_yet_valid";
	} else if (nowSeconds < claims.exp) {
		status = "active";
	} else if (now.getTime() < graceEndsAt.getTime()) {
		status = "grace";
	} else {
		status = "expired";
	}

	return {
		status,
		enterpriseEnabled: status === "active" || status === "grace",
		expiresAt: expiresAt.toISOString(),
		graceEndsAt: graceEndsAt.toISOString(),
		maxSeats: claims.maxSeats,
		kind: claims.kind,
		organizationId: claims.organizationId ?? null,
		licenseId: claims.jti,
		keyId,
		features:
			status === "active" || status === "grace"
				? getLicenseEnterpriseFeatures(claims.entitlements)
				: [],
	};
}

const configuredLicenseToken = process.env.LLMGATEWAY_ENTERPRISE_LICENSE;

export function getEnterpriseLicenseStatus(
	now: Date = new Date(),
): EnterpriseLicenseStatus {
	if (process.env.NODE_ENV !== "production") {
		return invalidStatus("development");
	}
	return evaluateEnterpriseLicense(configuredLicenseToken, now);
}

export function hasDeploymentEnterpriseAccess(now: Date = new Date()): boolean {
	return getEnterpriseLicenseStatus(now).enterpriseEnabled;
}

export function hasWhiteLabelAccessForLicense(
	license: EnterpriseLicenseStatus,
): boolean {
	return (
		license.enterpriseEnabled &&
		(license.status === "development" || license.kind === "white_label")
	);
}

export function hasWhiteLabelAccess(now: Date = new Date()): boolean {
	return hasWhiteLabelAccessForLicense(getEnterpriseLicenseStatus(now));
}

export function hasOrganizationEnterpriseAccessForLicense(
	license: EnterpriseLicenseStatus,
	organizationId: string | null | undefined,
	plan: string | null | undefined,
): boolean {
	return (
		plan === "enterprise" &&
		license.enterpriseEnabled &&
		(license.status === "development" ||
			license.kind === "white_label" ||
			license.organizationId === organizationId)
	);
}

export function hasOrganizationEnterpriseAccess(
	organizationId: string | null | undefined,
	plan: string | null | undefined,
	now: Date = new Date(),
): boolean {
	return hasOrganizationEnterpriseAccessForLicense(
		getEnterpriseLicenseStatus(now),
		organizationId,
		plan,
	);
}

export interface EnterpriseFeatureOrganization {
	id: string | null | undefined;
	plan: string | null | undefined;
	// Required so a partial column select cannot silently drop it.
	enterpriseFeatures: readonly string[] | null;
}

/**
 * Enterprise features an organization may use: the licence's features
 * intersected with `organization.enterpriseFeatures`. Requires enterprise
 * access (plan + licence). On the hosted service (`HOSTED=true`) the org list
 * always applies and NULL or empty grants none. Self-hosted deployments apply
 * the org list only when it is set, so NULL means every licensed feature.
 */
export function getOrganizationEnterpriseFeaturesForLicense(
	license: EnterpriseLicenseStatus,
	organization: EnterpriseFeatureOrganization | null | undefined,
	hosted: boolean,
): EnterpriseFeature[] {
	if (
		!organization ||
		!hasOrganizationEnterpriseAccessForLicense(
			license,
			organization.id,
			organization.plan,
		)
	) {
		return [];
	}
	if (!hosted && organization.enterpriseFeatures === null) {
		return [...license.features];
	}
	const granted = normalizeEnterpriseFeatures(organization.enterpriseFeatures);
	return license.features.filter((feature) => granted.includes(feature));
}

export function getOrganizationEnterpriseFeatures(
	organization: EnterpriseFeatureOrganization | null | undefined,
	now: Date = new Date(),
): EnterpriseFeature[] {
	return getOrganizationEnterpriseFeaturesForLicense(
		getEnterpriseLicenseStatus(now),
		organization,
		process.env.HOSTED === "true",
	);
}

/**
 * Per-feature gate. Plan-level limits (rate limits, seats, projects, keys)
 * stay on `hasOrganizationEnterpriseAccess`.
 */
export function hasOrganizationEnterpriseFeature(
	organization: EnterpriseFeatureOrganization | null | undefined,
	feature: EnterpriseFeature,
	now: Date = new Date(),
): boolean {
	return getOrganizationEnterpriseFeatures(organization, now).includes(feature);
}

export function effectivePlanWithoutEnterpriseAccess(
	organizationId: string | null | undefined,
	plan: "free" | "pro" | "enterprise" | null | undefined,
	now: Date = new Date(),
): "free" | "pro" | "enterprise" {
	if (
		plan === "enterprise" &&
		!hasOrganizationEnterpriseAccess(organizationId, plan, now)
	) {
		return "free";
	}
	return plan ?? "free";
}

type OrganizationForVariant =
	| (Exclude<Parameters<typeof getOrganizationEnvVariant>[0], undefined> & {
			id: string;
	  })
	| undefined;

export function getLicensedOrganizationEnvVariant(
	organization: OrganizationForVariant,
): ReturnType<typeof getOrganizationEnvVariant> {
	if (!organization) {
		return undefined;
	}

	return getOrganizationEnvVariant({
		...organization,
		plan: effectivePlanWithoutEnterpriseAccess(
			organization.id,
			organization.plan as "free" | "pro" | "enterprise",
		),
	});
}
