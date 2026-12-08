import { describe, expect, it } from "vitest";

import {
	isEmailOnSsoDomains,
	isPublicSuffix,
	isSsoAssertedEmailTrusted,
	normalizeSsoDomains,
	ssoDomainsOverlap,
} from "./sso-domains.js";

describe("normalizeSsoDomains", () => {
	it("accepts a single domain", () => {
		expect(normalizeSsoDomains("acme.com")).toEqual({
			domains: ["acme.com"],
			invalid: [],
		});
	});

	it("splits, trims and lowercases comma-separated domains", () => {
		expect(normalizeSsoDomains(" Swone.HU , softwareone.com ")).toEqual({
			domains: ["swone.hu", "softwareone.com"],
			invalid: [],
		});
	});

	it("dedupes repeated domains and skips empty entries", () => {
		expect(normalizeSsoDomains("acme.com,,ACME.com, ,eu.acme.com")).toEqual({
			domains: ["acme.com", "eu.acme.com"],
			invalid: [],
		});
	});

	it("accepts subdomains and hyphenated labels", () => {
		expect(normalizeSsoDomains("dept.acme-corp.co.uk")).toEqual({
			domains: ["dept.acme-corp.co.uk"],
			invalid: [],
		});
	});

	it("rejects entries that are not valid domains", () => {
		expect(
			normalizeSsoDomains("acme.com, not a domain, jane@acme.com"),
		).toEqual({
			domains: ["acme.com"],
			invalid: ["not a domain", "jane@acme.com"],
		});
	});

	it("rejects bare TLD-less names, schemes and leading/trailing hyphens", () => {
		expect(normalizeSsoDomains("localhost")).toEqual({
			domains: [],
			invalid: ["localhost"],
		});
		expect(normalizeSsoDomains("https://acme.com")).toEqual({
			domains: [],
			invalid: ["https://acme.com"],
		});
		expect(normalizeSsoDomains("-acme.com,acme-.com")).toEqual({
			domains: [],
			invalid: ["-acme.com", "acme-.com"],
		});
	});

	it("returns nothing for an empty or whitespace-only input", () => {
		expect(normalizeSsoDomains("")).toEqual({ domains: [], invalid: [] });
		expect(normalizeSsoDomains(" , ")).toEqual({ domains: [], invalid: [] });
	});
});

describe("isPublicSuffix", () => {
	it.each(["com", "co.uk", "com.au", "github.io"])("flags %s", (domain) => {
		expect(isPublicSuffix(domain)).toBe(true);
	});

	it.each(["acme.com", "acme.co.uk", "acme.github.io"])(
		"allows registrable domain %s",
		(domain) => {
			expect(isPublicSuffix(domain)).toBe(false);
		},
	);
});

describe("ssoDomainsOverlap", () => {
	it("treats equal, parent and subdomains as overlapping", () => {
		expect(ssoDomainsOverlap("acme.com", "acme.com")).toBe(true);
		expect(ssoDomainsOverlap("acme.com", "eu.acme.com")).toBe(true);
		expect(ssoDomainsOverlap("eu.acme.com", "acme.com")).toBe(true);
	});

	it("keeps siblings and look-alikes apart", () => {
		expect(ssoDomainsOverlap("eu.acme.com", "us.acme.com")).toBe(false);
		expect(ssoDomainsOverlap("notacme.com", "acme.com")).toBe(false);
	});
});

describe("isEmailOnSsoDomains", () => {
	it("matches the exact domain and its subdomains", () => {
		expect(isEmailOnSsoDomains("jane@acme.com", "acme.com")).toBe(true);
		expect(isEmailOnSsoDomains("jane@eu.acme.com", "acme.com")).toBe(true);
	});

	it("matches any entry of a comma-separated list, ignoring case and spaces", () => {
		expect(isEmailOnSsoDomains("Jane@Acme.HU", " other.com , acme.hu ")).toBe(
			true,
		);
	});

	it("rejects other domains, look-alikes and parent domains", () => {
		expect(isEmailOnSsoDomains("ceo@victim.com", "acme.com")).toBe(false);
		expect(isEmailOnSsoDomains("jane@notacme.com", "acme.com")).toBe(false);
		expect(isEmailOnSsoDomains("jane@acme.com.evil.com", "acme.com")).toBe(
			false,
		);
		expect(isEmailOnSsoDomains("jane@acme.com", "eu.acme.com")).toBe(false);
	});

	it("uses the part after the last @", () => {
		expect(isEmailOnSsoDomains("x@acme.com@victim.com", "acme.com")).toBe(
			false,
		);
	});

	it("rejects malformed emails and empty domain lists", () => {
		expect(isEmailOnSsoDomains("acme.com", "acme.com")).toBe(false);
		expect(isEmailOnSsoDomains("jane@", "acme.com")).toBe(false);
		expect(isEmailOnSsoDomains("jane@acme.com", "")).toBe(false);
		expect(isEmailOnSsoDomains("jane@acme.com", " , ")).toBe(false);
	});
});

describe("isSsoAssertedEmailTrusted", () => {
	const provider = { domain: "acme.com,acme.hu", domainVerified: true };

	it("trusts on-domain emails from a verified connection", () => {
		expect(isSsoAssertedEmailTrusted(provider, "jane@acme.hu")).toBe(true);
		expect(isSsoAssertedEmailTrusted(provider, "jane@eu.acme.com")).toBe(true);
	});

	it("does not trust off-domain emails asserted by the IdP", () => {
		expect(isSsoAssertedEmailTrusted(provider, "ceo@victim.com")).toBe(false);
	});

	it("does not trust unverified connections", () => {
		expect(
			isSsoAssertedEmailTrusted(
				{ ...provider, domainVerified: false },
				"jane@acme.com",
			),
		).toBe(false);
	});

	it("does not trust without a provider or email", () => {
		expect(isSsoAssertedEmailTrusted(null, "jane@acme.com")).toBe(false);
		expect(isSsoAssertedEmailTrusted(undefined, "jane@acme.com")).toBe(false);
		expect(isSsoAssertedEmailTrusted(provider, null)).toBe(false);
		expect(isSsoAssertedEmailTrusted(provider, "")).toBe(false);
	});
});
