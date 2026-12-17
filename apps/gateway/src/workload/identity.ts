import { createLocalJWKSet, errors, jwtVerify } from "jose";
import { z } from "zod";

const identifier = z.string().min(1).max(128);
const publicKey = z.object({
	kid: identifier,
	kty: z.literal("RSA"),
	alg: z.literal("RS256").optional(),
	use: z.literal("sig").optional(),
	key_ops: z.tuple([z.literal("verify")]).optional(),
	n: z.base64url().min(342).max(1366),
	e: z.base64url().min(1).max(12),
	d: z.never().optional(),
});
const bindingSchema = z.strictObject({
	id: identifier,
	projectId: identifier,
	apiKeyId: identifier,
	issuer: z
		.url({ protocol: /^https$/ })
		.max(1024)
		.refine((value) => {
			const url = URL.parse(value);
			if (!url) {
				return false;
			}
			return !url.username && !url.password && !url.search && !url.hash;
		}),
	subject: z.string().min(1).max(1024),
	audience: z.string().min(1).max(512),
	jwks: z.strictObject({ keys: z.array(publicKey).min(1).max(16) }),
});
const bindingsSchema = z.array(bindingSchema).min(1).max(64);
export type WorkloadBinding = z.infer<typeof bindingSchema>;

export function findBinding(id: string): WorkloadBinding | undefined {
	const config = process.env.GATEWAY_WORKLOAD_OIDC_BINDINGS;
	if (!config || Buffer.byteLength(config, "utf8") > 128 * 1024) {
		return undefined;
	}
	let raw: unknown;
	try {
		raw = JSON.parse(config);
	} catch {
		return undefined;
	}
	const result = bindingsSchema.safeParse(raw);
	if (!result.success) {
		return undefined;
	}
	const ids = new Set<string>();
	const identities = new Set<string>();
	for (const binding of result.data) {
		const identity = JSON.stringify([
			binding.issuer,
			binding.subject,
			binding.audience,
		]);
		if (ids.has(binding.id) || identities.has(identity)) {
			return undefined;
		}
		ids.add(binding.id);
		identities.add(identity);
	}
	return result.data.find((binding) => binding.id === id);
}

export async function verifyAssertion(
	binding: WorkloadBinding,
	jwt: string,
): Promise<number | undefined> {
	try {
		const { payload, protectedHeader } = await jwtVerify(
			jwt,
			createLocalJWKSet(binding.jwks),
			{
				algorithms: ["RS256"],
				issuer: binding.issuer,
				subject: binding.subject,
				audience: binding.audience,
				requiredClaims: ["exp", "iat"],
				maxTokenAge: 3600,
			},
		);
		// jose's audience check allows a match among multiple audiences.
		const { exp, iat, aud } = payload;
		if (
			typeof protectedHeader.kid !== "string" ||
			!protectedHeader.kid ||
			protectedHeader.jku !== undefined ||
			protectedHeader.jwk !== undefined ||
			protectedHeader.x5u !== undefined ||
			protectedHeader.x5c !== undefined ||
			(Array.isArray(aud) && aud.length !== 1) ||
			exp === undefined ||
			!Number.isSafeInteger(exp) ||
			iat === undefined ||
			!Number.isSafeInteger(iat) ||
			exp - iat > 3600
		) {
			return undefined;
		}
		return exp;
	} catch (error) {
		if (
			error instanceof errors.JOSEError ||
			error instanceof TypeError ||
			error instanceof DOMException
		) {
			return undefined;
		}
		throw error;
	}
}
