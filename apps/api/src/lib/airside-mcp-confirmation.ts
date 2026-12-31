import { createHmac, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import { getApiKeyHashSecret } from "@llmgateway/shared/api-key-hash";

const MAX_CONFIRMATION_AGE_MS = 5 * 60 * 1000;

export const confirmationInput = z
	.string()
	.regex(/^\d{13}\.[a-f0-9]{64}$/)
	.optional()
	.describe(
		"Use the preview's confirmation only after the operator approves this exact action. It expires in five minutes.",
	);

export function confirmationFor(
	bearer: string,
	proposal: unknown,
	supplied: string | undefined,
) {
	const now = Date.now();
	function sign(issuedAt: number) {
		const payload = ["airside-mcp-confirmation-v1", bearer, issuedAt, proposal];
		const signature = createHmac("sha256", getApiKeyHashSecret())
			.update(JSON.stringify(payload))
			.digest("hex");
		return `${issuedAt}.${signature}`;
	}
	if (supplied) {
		const issuedAt = Number(supplied.split(".", 1)[0]);
		const age = now - issuedAt;
		if (
			age >= -5_000 &&
			age < MAX_CONFIRMATION_AGE_MS &&
			timingSafeEqual(Buffer.from(supplied), Buffer.from(sign(issuedAt)))
		) {
			return null;
		}
	}
	return {
		confirmation: sign(now),
		expiresAt: new Date(now + MAX_CONFIRMATION_AGE_MS).toISOString(),
	};
}
