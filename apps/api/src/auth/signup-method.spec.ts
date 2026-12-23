import { describe, expect, it } from "vitest";

import { resolveSignupApp, resolveSignupMethod } from "./signup-method.js";

describe("resolveSignupMethod", () => {
	it("names the email form", () => {
		expect(resolveSignupMethod("/sign-up/email")).toBe("email");
	});

	it("names the OAuth provider from its callback", () => {
		expect(resolveSignupMethod("/callback/google")).toBe("google");
		expect(resolveSignupMethod("/callback/GitHub")).toBe("github");
		expect(resolveSignupMethod("/oauth2/callback/custom-idp")).toBe(
			"custom-idp",
		);
	});

	it("fills in the route pattern Better Auth passes", () => {
		expect(resolveSignupMethod("/callback/:id", { id: "google" })).toBe(
			"google",
		);
		expect(
			resolveSignupMethod("/oauth2/callback/:providerId", {
				providerId: "custom-idp",
			}),
		).toBe("custom-idp");
		expect(
			resolveSignupMethod("/sso/callback/:providerId", {
				providerId: "github",
			}),
		).toBe("sso");
		expect(resolveSignupMethod("/callback/:id")).toBe("other");
	});

	it("separates enterprise SSO and SCIM provisioning from self-serve", () => {
		expect(resolveSignupMethod("/sso/saml2/callback/acme")).toBe("sso");
		expect(resolveSignupMethod("/scim/v2/Users")).toBe("scim");
	});

	it("never guesses a provider for other routes", () => {
		expect(resolveSignupMethod("/passkey/verify-registration")).toBe("other");
		expect(resolveSignupMethod(undefined)).toBe("unknown");
	});
});

describe("resolveSignupApp", () => {
	const apps = {
		gateway: "https://gateway.test",
		devpass: "https://devpass.gateway.test",
		lounge: "https://lounge.gateway.test",
		airside: "https://airside.gateway.test",
	};

	it("prefers the OAuth return URL over the provider's referer", () => {
		expect(
			resolveSignupApp(
				["https://lounge.gateway.test/?q=hi", null, "https://github.com/"],
				apps,
			),
		).toBe("lounge");
	});

	it("falls through sources that name no app", () => {
		expect(
			resolveSignupApp(
				["/dashboard", "null", "https://devpass.gateway.test/signup"],
				apps,
			),
		).toBe("devpass");
	});

	it("matches the origin, not a prefix", () => {
		expect(resolveSignupApp(["https://gateway.test.evil.example/"], apps)).toBe(
			"unknown",
		);
		expect(resolveSignupApp([undefined, null], apps)).toBe("unknown");
	});
});
