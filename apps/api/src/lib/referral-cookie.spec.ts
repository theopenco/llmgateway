import { describe, expect, test } from "vitest";

import { parseReferralCookie } from "./referral-cookie.js";

describe("parseReferralCookie", () => {
	test("returns the decoded referral ID", () => {
		expect(parseReferralCookie("a=1; llmgateway_referral=org%2D123; b=2")).toBe(
			"org-123",
		);
	});

	test("returns null without a referral cookie", () => {
		expect(parseReferralCookie("")).toBeNull();
		expect(parseReferralCookie("other=1")).toBeNull();
		expect(parseReferralCookie("x_llmgateway_referral=org-123")).toBeNull();
	});

	test("ignores malformed percent-encoding instead of throwing", () => {
		expect(parseReferralCookie("llmgateway_referral=%E0%A4%A")).toBeNull();
		expect(parseReferralCookie("llmgateway_referral=100%")).toBeNull();
	});

	test("ignores a value that decodes to a NUL byte", () => {
		expect(parseReferralCookie("llmgateway_referral=org%00123")).toBeNull();
	});
});
