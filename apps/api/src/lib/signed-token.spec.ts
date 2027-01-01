import { createHmac } from "node:crypto";

import { describe, expect, test } from "vitest";

import { getApiKeyHashSecret } from "@llmgateway/shared/api-key-hash";

import { signLinkToken, verifyLinkToken } from "./signed-token.js";

describe("link tokens", () => {
	test("round trip their data until they expire", () => {
		const token = signLinkToken(
			"newsletter-confirm",
			{ e: "user@example.com" },
			Date.now() + 60_000,
		);
		expect(verifyLinkToken("newsletter-confirm", token)).toEqual({
			e: "user@example.com",
		});
		expect(verifyLinkToken("enterprise-contact-confirm", token)).toBeNull();
	});

	test("reject a token MACed with the keyring secret itself", () => {
		const payload = Buffer.from(
			JSON.stringify({ e: "user@example.com", x: Date.now() + 60_000 }),
		).toString("base64url");
		for (const input of [payload, `newsletter-confirm:${payload}`]) {
			const signature = createHmac("sha256", getApiKeyHashSecret())
				.update(input)
				.digest("base64url");
			for (const version of ["v1", "v2"]) {
				expect(
					verifyLinkToken(
						"newsletter-confirm",
						`${version}.${payload}.${signature}`,
					),
				).toBeNull();
			}
		}
	});
});
