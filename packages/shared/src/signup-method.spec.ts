import { describe, expect, it } from "vitest";

import {
	carrySignupMethod,
	parseSignupMethod,
	withSignupMethod,
} from "./signup-method.js";

describe("withSignupMethod", () => {
	it("keeps the target's query and hash", () => {
		expect(withSignupMethod("/dashboard", "github")).toBe(
			"/dashboard?signup_method=github",
		);
		expect(
			withSignupMethod("/connect/device?user_code=ABCDEFGH#top", "google"),
		).toBe("/connect/device?user_code=ABCDEFGH&signup_method=google#top");
	});

	it("does not duplicate an existing marker", () => {
		expect(withSignupMethod("/?signup_method=github", "google")).toBe(
			"/?signup_method=google",
		);
	});
});

describe("carrySignupMethod", () => {
	it("marks the target as reached through a redirect", () => {
		expect(carrySignupMethod("/onboarding?redirect=%2Fa", "google")).toBe(
			"/onboarding?redirect=%2Fa&signup_method=google&signup_carried=1",
		);
	});

	it.each([undefined, null, "", "email", "https://evil.example", ["github"]])(
		"leaves the path alone for %j",
		(method) => {
			expect(carrySignupMethod("/dashboard", method)).toBe("/dashboard");
			expect(parseSignupMethod(method)).toBeNull();
		},
	);
});
