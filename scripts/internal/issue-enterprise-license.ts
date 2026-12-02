import { createPrivateKey, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";

import {
	ENTERPRISE_FEATURES,
	isEnterpriseFeature,
	type EnterpriseFeature,
} from "../../packages/shared/src/enterprise-features.js";
import {
	ENTERPRISE_LICENSE_AUDIENCE,
	ENTERPRISE_LICENSE_DEFAULT_KEY_ID,
	ENTERPRISE_LICENSE_HYBRID_ALGORITHM,
	ENTERPRISE_LICENSE_ISSUER,
	verifyEnterpriseLicense,
} from "../../packages/shared/src/enterprise-license.js";

interface Arguments {
	customerId: string;
	kind: "enterprise" | "white_label";
	organizationId?: string;
	maxSeats: number;
	expiresAt: Date;
	notBefore?: Date;
	keyId: string;
	privateKeyFile: string;
	postQuantumPrivateKeyFile?: string;
	features: EnterpriseFeature[];
}

function requiredValue(args: string[], flag: string): string {
	const index = args.indexOf(flag);
	const value = index >= 0 ? args[index + 1] : undefined;
	if (!value || value.startsWith("--")) {
		throw new Error(`${flag} is required`);
	}
	return value;
}

function optionalValue(args: string[], flag: string): string | undefined {
	const index = args.indexOf(flag);
	if (index < 0) {
		return undefined;
	}
	const value = args[index + 1];
	if (!value || value.startsWith("--")) {
		throw new Error(`${flag} requires a value`);
	}
	return value;
}

function parseDate(value: string, flag: string): Date {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) {
		throw new Error(`${flag} must be a valid ISO-8601 timestamp`);
	}
	return date;
}

// Comma-separated feature keys; every current key when omitted.
function parseFeatures(value: string | undefined): EnterpriseFeature[] {
	if (value === undefined) {
		return [...ENTERPRISE_FEATURES];
	}
	const keys = value
		.split(",")
		.map((key) => key.trim())
		.filter(Boolean);
	const unknown = keys.filter((key) => !isEnterpriseFeature(key));
	if (keys.length === 0 || unknown.length > 0) {
		throw new Error(
			`--features must list keys from: ${ENTERPRISE_FEATURES.join(", ")}`,
		);
	}
	return ENTERPRISE_FEATURES.filter((feature) => keys.includes(feature));
}

function parseArguments(args: string[]): Arguments {
	const maxSeats = Number(requiredValue(args, "--max-seats"));
	if (!Number.isInteger(maxSeats) || maxSeats <= 0) {
		throw new Error("--max-seats must be a positive integer");
	}

	const notBefore = optionalValue(args, "--not-before");
	const rawKind = requiredValue(args, "--kind");
	if (rawKind !== "enterprise" && rawKind !== "white-label") {
		throw new Error("--kind must be enterprise or white-label");
	}
	const organizationId = optionalValue(args, "--organization-id");
	const postQuantumPrivateKeyFile = optionalValue(
		args,
		"--pq-private-key-file",
	);
	if (rawKind === "enterprise" && !organizationId) {
		throw new Error("--organization-id is required for enterprise licenses");
	}
	if (rawKind === "white-label" && organizationId) {
		throw new Error("--organization-id is not valid for white-label licenses");
	}
	return {
		customerId: requiredValue(args, "--customer-id"),
		kind: rawKind === "white-label" ? "white_label" : "enterprise",
		...(organizationId ? { organizationId } : {}),
		maxSeats,
		expiresAt: parseDate(requiredValue(args, "--expires-at"), "--expires-at"),
		...(notBefore
			? { notBefore: parseDate(notBefore, "--not-before") }
			: {}),
		keyId: optionalValue(args, "--key-id") ?? ENTERPRISE_LICENSE_DEFAULT_KEY_ID,
		privateKeyFile: requiredValue(args, "--private-key-file"),
		...(postQuantumPrivateKeyFile ? { postQuantumPrivateKeyFile } : {}),
		features: parseFeatures(optionalValue(args, "--features")),
	};
}

function encodeJson(value: unknown): string {
	return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function main(): void {
	const args = parseArguments(process.argv.slice(2));
	const issuedAt = Math.floor(Date.now() / 1000);
	const expiresAt = Math.floor(args.expiresAt.getTime() / 1000);
	const notBefore = args.notBefore
		? Math.floor(args.notBefore.getTime() / 1000)
		: undefined;
	if (expiresAt <= issuedAt || (notBefore !== undefined && notBefore > expiresAt)) {
		throw new Error("The license validity window is invalid");
	}

	const encodedHeader = encodeJson({
		alg: args.postQuantumPrivateKeyFile
			? ENTERPRISE_LICENSE_HYBRID_ALGORITHM
			: "EdDSA",
		typ: "JWT",
		kid: args.keyId,
	});
	const encodedPayload = encodeJson({
		iss: ENTERPRISE_LICENSE_ISSUER,
		aud: ENTERPRISE_LICENSE_AUDIENCE,
		ver: 1,
		kind: args.kind,
		jti: randomUUID(),
		sub: args.customerId,
		...(args.organizationId ? { organizationId: args.organizationId } : {}),
		iat: issuedAt,
		...(notBefore === undefined ? {} : { nbf: notBefore }),
		exp: expiresAt,
		entitlements: [
			"enterprise",
			...(args.kind === "white_label" ? ["white_label"] : []),
			...args.features,
		],
		maxSeats: args.maxSeats,
	});
	const signingInput = `${encodedHeader}.${encodedPayload}`;
	const privateKey = createPrivateKey(readFileSync(args.privateKeyFile));
	if (privateKey.asymmetricKeyType !== "ed25519") {
		throw new Error("--private-key-file must hold an Ed25519 private key");
	}
	const signatures = [sign(null, Buffer.from(signingInput), privateKey)];
	if (args.postQuantumPrivateKeyFile) {
		const postQuantumKey = createPrivateKey(
			readFileSync(args.postQuantumPrivateKeyFile),
		);
		if (postQuantumKey.asymmetricKeyType !== "ml-dsa-65") {
			throw new Error(
				"--pq-private-key-file must hold an ML-DSA-65 private key",
			);
		}
		signatures.push(sign(null, Buffer.from(signingInput), postQuantumKey));
	}
	const token = `${signingInput}.${Buffer.concat(signatures).toString("base64url")}`;
	if (!verifyEnterpriseLicense(token)) {
		throw new Error(
			`The license does not verify against key ID ${args.keyId}: check the key files, and pass --pq-private-key-file for a hybrid key ID`,
		);
	}
	process.stdout.write(`${token}\n`);
}

try {
	main();
} catch (error) {
	process.stderr.write(
		`${error instanceof Error ? error.message : String(error)}\n`,
	);
	process.exitCode = 1;
}
