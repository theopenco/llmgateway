import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
	ENTERPRISE_FEATURES,
	ENTERPRISE_LICENSE_AUDIENCE,
	ENTERPRISE_LICENSE_ED25519_ONLY_RETIRES_AT,
	ENTERPRISE_LICENSE_HYBRID_ALGORITHM,
	ENTERPRISE_LICENSE_GRACE_MS,
	ENTERPRISE_LICENSE_ISSUER,
	evaluateEnterpriseLicense,
	getOrganizationEnterpriseFeaturesForLicense,
	hasOrganizationEnterpriseFeature,
	LEGACY_ENTERPRISE_FEATURES,
	hasOrganizationEnterpriseAccessForLicense,
	hasWhiteLabelAccessForLicense,
	verifyEnterpriseLicense,
} from "./enterprise-license.js";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const publicKeys = {
	test: publicKey.export({ format: "pem", type: "spki" }).toString(),
};

const postQuantum = generateKeyPairSync("ml-dsa-65");
const otherClassical = generateKeyPairSync("ed25519");
const otherPostQuantum = generateKeyPairSync("ml-dsa-65");
const hybridPublicKeys = {
	...publicKeys,
	hybrid: {
		ed25519: publicKeys.test,
		mlDsa65: postQuantum.publicKey
			.export({ format: "pem", type: "spki" })
			.toString(),
	},
};

interface TokenOptions {
	alg?: string;
	kid?: string;
	signers?: KeyObject[];
}

function createToken(
	overrides: Record<string, unknown> = {},
	{ alg = "EdDSA", kid = "test", signers = [privateKey] }: TokenOptions = {},
): string {
	const now = Math.floor(new Date("2026-01-01T00:00:00.000Z").getTime() / 1000);
	const header = Buffer.from(JSON.stringify({ alg, typ: "JWT", kid })).toString(
		"base64url",
	);
	const payload = Buffer.from(
		JSON.stringify({
			iss: ENTERPRISE_LICENSE_ISSUER,
			aud: ENTERPRISE_LICENSE_AUDIENCE,
			ver: 1,
			kind: "enterprise",
			jti: "license-id",
			sub: "customer-id",
			organizationId: "organization-id",
			iat: now,
			exp: now + 60,
			entitlements: ["enterprise"],
			maxSeats: 25,
			...overrides,
		}),
	).toString("base64url");
	const input = `${header}.${payload}`;
	const signature = Buffer.concat(
		signers.map((signer) => sign(null, Buffer.from(input), signer)),
	);
	return `${input}.${signature.toString("base64url")}`;
}

function createHybridToken(
	options: TokenOptions = {},
	overrides: Record<string, unknown> = {},
): string {
	return createToken(overrides, {
		alg: ENTERPRISE_LICENSE_HYBRID_ALGORITHM,
		kid: "hybrid",
		signers: [privateKey, postQuantum.privateKey],
		...options,
	});
}

describe("enterprise license", () => {
	it("verifies a valid signed license", () => {
		expect(
			verifyEnterpriseLicense(createToken(), publicKeys)?.claims.maxSeats,
		).toBe(25);
	});

	it.each([
		["unknown issuer", { iss: "https://example.com" }],
		["unknown audience", { aud: "other" }],
		["unknown version", { ver: 2 }],
		["unknown license kind", { kind: "other" }],
		["missing organization scope", { organizationId: undefined }],
		["missing entitlement", { entitlements: [] }],
		["invalid seat cap", { maxSeats: 0 }],
	])("rejects %s", (_name, overrides) => {
		expect(
			verifyEnterpriseLicense(createToken(overrides), publicKeys),
		).toBeNull();
	});

	it("accepts an unbound white-label license", () => {
		const token = createToken({
			kind: "white_label",
			organizationId: undefined,
			entitlements: ["enterprise", "white_label"],
		});
		expect(verifyEnterpriseLicense(token, publicKeys)?.claims.kind).toBe(
			"white_label",
		);
	});

	it("scopes standard licenses to one organization", () => {
		const now = new Date("2026-01-01T00:00:30.000Z");
		const standard = evaluateEnterpriseLicense(createToken(), now, publicKeys);
		const whiteLabel = evaluateEnterpriseLicense(
			createToken({
				kind: "white_label",
				organizationId: undefined,
				entitlements: ["enterprise", "white_label"],
			}),
			now,
			publicKeys,
		);

		expect(
			hasOrganizationEnterpriseAccessForLicense(
				standard,
				"organization-id",
				"enterprise",
			),
		).toBe(true);
		expect(
			hasOrganizationEnterpriseAccessForLicense(
				standard,
				"another-organization",
				"enterprise",
			),
		).toBe(false);
		expect(
			hasOrganizationEnterpriseAccessForLicense(
				whiteLabel,
				"another-organization",
				"enterprise",
			),
		).toBe(true);
		expect(hasWhiteLabelAccessForLicense(standard)).toBe(false);
		expect(hasWhiteLabelAccessForLicense(whiteLabel)).toBe(true);
	});

	it("rejects unknown keys and modified signatures", () => {
		const token = createToken();
		const signatureStart = token.lastIndexOf(".") + 1;
		const modifiedSignature = `${token.slice(0, signatureStart)}${
			token[signatureStart] === "A" ? "B" : "A"
		}${token.slice(signatureStart + 1)}`;
		expect(verifyEnterpriseLicense(token, {})).toBeNull();
		expect(verifyEnterpriseLicense(modifiedSignature, publicKeys)).toBeNull();
	});

	it("evaluates not-before, active, grace, and expired boundaries", () => {
		const exp = Math.floor(
			new Date("2026-01-02T00:00:00.000Z").getTime() / 1000,
		);
		const expMs = exp * 1000;
		const token = createToken({ nbf: exp - 60, exp });
		expect(
			evaluateEnterpriseLicense(token, new Date((exp - 61) * 1000), publicKeys)
				.status,
		).toBe("not_yet_valid");
		expect(
			evaluateEnterpriseLicense(token, new Date((exp - 1) * 1000), publicKeys)
				.status,
		).toBe("active");
		expect(
			evaluateEnterpriseLicense(token, new Date(expMs), publicKeys).status,
		).toBe("grace");
		expect(
			evaluateEnterpriseLicense(
				token,
				new Date(expMs + (ENTERPRISE_LICENSE_GRACE_MS - 1)),
				publicKeys,
			).status,
		).toBe("grace");
		expect(
			evaluateEnterpriseLicense(
				token,
				new Date(expMs + ENTERPRISE_LICENSE_GRACE_MS),
				publicKeys,
			).status,
		).toBe("expired");
	});

	it("distinguishes missing and malformed licenses", () => {
		expect(evaluateEnterpriseLicense(undefined).status).toBe("missing");
		expect(evaluateEnterpriseLicense("secret-license-value").status).toBe(
			"invalid",
		);
	});
});

describe("enterprise features", () => {
	const now = new Date("2026-01-01T00:00:30.000Z");
	const license = evaluateEnterpriseLicense(createToken(), now, publicKeys);
	const org = (
		enterpriseFeatures: string[] | null,
		plan = "enterprise",
		id = "organization-id",
	) => ({ id, plan, enterpriseFeatures });

	it("grants only the listed features on the hosted service", () => {
		expect(
			getOrganizationEnterpriseFeaturesForLicense(
				license,
				org(["audit_logs", "sso", "unknown"]),
				true,
			),
		).toEqual(["sso", "audit_logs"]);
	});

	it("grants nothing for a null or empty list on the hosted service", () => {
		expect(
			getOrganizationEnterpriseFeaturesForLicense(license, org(null), true),
		).toEqual([]);
		expect(
			getOrganizationEnterpriseFeaturesForLicense(license, org([]), true),
		).toEqual([]);
	});

	it("grants every licensed feature on a self-hosted deployment", () => {
		expect(
			getOrganizationEnterpriseFeaturesForLicense(license, org(null), false),
		).toEqual([...LEGACY_ENTERPRISE_FEATURES]);
		expect(
			getOrganizationEnterpriseFeaturesForLicense(
				evaluateEnterpriseLicense(
					createToken({
						entitlements: ["enterprise", ...ENTERPRISE_FEATURES],
					}),
					now,
					publicKeys,
				),
				org(null),
				false,
			),
		).toEqual([...ENTERPRISE_FEATURES]);
	});

	it("keeps features added after the legacy freeze off legacy licences", () => {
		expect(LEGACY_ENTERPRISE_FEATURES).not.toContain("shared_sessions");
		expect(
			getOrganizationEnterpriseFeaturesForLicense(
				license,
				org(["shared_sessions", "skills"]),
				false,
			),
		).toEqual(["skills"]);
	});

	it("grants nothing without enterprise plan or license", () => {
		const all = [...ENTERPRISE_FEATURES];
		expect(
			getOrganizationEnterpriseFeaturesForLicense(
				license,
				org(all, "pro"),
				true,
			),
		).toEqual([]);
		expect(
			getOrganizationEnterpriseFeaturesForLicense(
				license,
				org(all, "enterprise", "another-organization"),
				false,
			),
		).toEqual([]);
		expect(
			getOrganizationEnterpriseFeaturesForLicense(
				evaluateEnterpriseLicense(undefined, now, publicKeys),
				org(all),
				false,
			),
		).toEqual([]);
	});

	it("checks a single feature against HOSTED", () => {
		vi.stubEnv("HOSTED", "true");
		try {
			expect(hasOrganizationEnterpriseFeature(org(["sso"]), "sso")).toBe(true);
			expect(hasOrganizationEnterpriseFeature(org(["sso"]), "audit_logs")).toBe(
				false,
			);
			vi.stubEnv("HOSTED", "false");
			expect(hasOrganizationEnterpriseFeature(org(null), "audit_logs")).toBe(
				true,
			);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	describe("licence features", () => {
		const licensed = (entitlements: string[]) =>
			evaluateEnterpriseLicense(createToken({ entitlements }), now, publicKeys);

		it("keeps every legacy feature for a licence without feature keys", () => {
			expect(licensed(["enterprise"]).features).toEqual([
				...LEGACY_ENTERPRISE_FEATURES,
			]);
			expect(
				getOrganizationEnterpriseFeaturesForLicense(
					licensed(["enterprise"]),
					org(null),
					false,
				),
			).toEqual([...LEGACY_ENTERPRISE_FEATURES]);
		});

		it("grants only the licence's features", () => {
			const license = licensed(["enterprise", "audit_logs", "sso", "unknown"]);
			expect(license.features).toEqual(["sso", "audit_logs"]);
			expect(
				getOrganizationEnterpriseFeaturesForLicense(license, org(null), false),
			).toEqual(["sso", "audit_logs"]);
		});

		it("intersects the org list with the licence", () => {
			const license = licensed(["enterprise", "sso", "audit_logs", "skills"]);
			expect(
				getOrganizationEnterpriseFeaturesForLicense(
					license,
					org(["audit_logs", "skills", "guardrails"]),
					false,
				),
			).toEqual(["audit_logs", "skills"]);
			expect(
				getOrganizationEnterpriseFeaturesForLicense(
					license,
					org(["audit_logs", "guardrails"]),
					true,
				),
			).toEqual(["audit_logs"]);
			expect(
				getOrganizationEnterpriseFeaturesForLicense(license, org([]), false),
			).toEqual([]);
		});

		it("grants nothing from an expired licence", () => {
			const expired = evaluateEnterpriseLicense(
				createToken({ entitlements: ["enterprise", "sso"] }),
				new Date("2026-02-01T00:00:00.000Z"),
				publicKeys,
			);
			expect(expired.features).toEqual([]);
		});
	});
});

describe("hybrid post-quantum enterprise license", () => {
	it("verifies a license signed with Ed25519 and ML-DSA-65", () => {
		const verified = verifyEnterpriseLicense(
			createHybridToken(),
			hybridPublicKeys,
		);
		expect(verified?.keyId).toBe("hybrid");
		expect(verified?.claims.maxSeats).toBe(25);
		expect(
			evaluateEnterpriseLicense(
				createHybridToken(),
				new Date("2026-01-01T00:00:30.000Z"),
				hybridPublicKeys,
			).status,
		).toBe("active");
	});

	it.each([
		[
			"an Ed25519-only license under a hybrid key",
			{ alg: "EdDSA", signers: [privateKey] },
		],
		[
			"a hybrid header carrying only the Ed25519 signature",
			{ signers: [privateKey] },
		],
		[
			"a forged ML-DSA-65 half",
			{ signers: [privateKey, otherPostQuantum.privateKey] },
		],
		[
			"a forged Ed25519 half",
			{ signers: [otherClassical.privateKey, postQuantum.privateKey] },
		],
		[
			"swapped signature order",
			{ signers: [postQuantum.privateKey, privateKey] },
		],
		["a hybrid license under an Ed25519-only key", { kid: "test" }],
		[
			"a hybrid license under an Ed25519-only key with one signature",
			{ kid: "test", signers: [privateKey] },
		],
		["an inherited object property as key ID", { kid: "constructor" }],
	])("rejects %s", (_name, options) => {
		expect(
			verifyEnterpriseLicense(createHybridToken(options), hybridPublicKeys),
		).toBeNull();
	});

	it("rejects a modified payload", () => {
		const [header, , signature] = createHybridToken().split(".");
		const [, payload] = createHybridToken({}, { maxSeats: 9999 }).split(".");
		expect(
			verifyEnterpriseLicense(
				`${header}.${payload}.${signature}`,
				hybridPublicKeys,
			),
		).toBeNull();
	});

	it("rejects a hybrid key whose post-quantum half is not ML-DSA-65", () => {
		const keys = {
			hybrid: { ed25519: publicKeys.test, mlDsa65: publicKeys.test },
		};
		expect(
			verifyEnterpriseLicense(
				createHybridToken({ signers: [privateKey, privateKey] }),
				keys,
			),
		).toBeNull();
	});

	it.each([
		["an Ed25519-only key", "test", () => createToken()],
		["a hybrid key", "hybrid", () => createHybridToken()],
	])("stops verifying %s once it retires", (_name, kid, issue) => {
		const retiresAt = "2026-01-01T00:00:40.000Z";
		const configured = hybridPublicKeys[kid as "test" | "hybrid"];
		const keys = {
			[kid]: {
				...(typeof configured === "string"
					? { ed25519: configured }
					: configured),
				retiresAt,
			},
		};
		const token = issue();
		expect(
			verifyEnterpriseLicense(token, keys, new Date("2026-01-01T00:00:39.999Z"))
				?.keyId,
		).toBe(kid);
		expect(
			verifyEnterpriseLicense(token, keys, new Date(retiresAt)),
		).toBeNull();
		expect(
			evaluateEnterpriseLicense(
				token,
				new Date("2026-01-01T00:00:30.000Z"),
				keys,
			).status,
		).toBe("active");
		expect(
			evaluateEnterpriseLicense(token, new Date(retiresAt), keys).status,
		).toBe("invalid");
	});

	it("rejects a key with an unparseable retirement date", () => {
		const keys = { test: { ed25519: publicKeys.test, retiresAt: "soon" } };
		expect(verifyEnterpriseLicense(createToken(), keys)).toBeNull();
	});

	it("retires the built-in Ed25519-only key ID in 2028", () => {
		const token = createToken({}, { kid: "2026-08-01" });
		const before = new Date("2027-12-31T23:59:59.000Z");
		const after = new Date(ENTERPRISE_LICENSE_ED25519_ONLY_RETIRES_AT);
		const keys = {
			"2026-08-01": {
				ed25519: publicKeys.test,
				retiresAt: ENTERPRISE_LICENSE_ED25519_ONLY_RETIRES_AT,
			},
		};
		expect(verifyEnterpriseLicense(token, keys, before)?.keyId).toBe(
			"2026-08-01",
		);
		expect(verifyEnterpriseLicense(token, keys, after)).toBeNull();
		expect(verifyEnterpriseLicense(token, undefined, before)).toBeNull();
	});

	it("still verifies Ed25519 licenses under their original key", () => {
		expect(
			verifyEnterpriseLicense(createToken(), hybridPublicKeys)?.keyId,
		).toBe("test");
	});
});
