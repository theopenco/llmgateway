import { afterEach, describe, expect, it, vi } from "vitest";

import {
	completeSsoDomainVerification,
	domainsAwaitingVerification,
	hasVerificationRecord,
	isSsoDomainVerificationRequired,
	planSsoDomains,
	verificationRecordsFor,
} from "./sso-domain-verification.js";

describe("isSsoDomainVerificationRequired", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("is required on the hosted service", () => {
		vi.stubEnv("HOSTED", "true");
		expect(isSsoDomainVerificationRequired()).toBe(true);
	});

	it("is optional for self-hosted installs unless opted in", () => {
		vi.stubEnv("HOSTED", "false");
		vi.stubEnv("SSO_REQUIRE_DOMAIN_VERIFICATION", "");
		expect(isSsoDomainVerificationRequired()).toBe(false);
		vi.stubEnv("SSO_REQUIRE_DOMAIN_VERIFICATION", "true");
		expect(isSsoDomainVerificationRequired()).toBe(true);
	});
});

describe("planSsoDomains", () => {
	it("trusts every domain when verification is not required", () => {
		expect(
			planSsoDomains({
				requested: ["acme.com", "acme.io"],
				current: null,
				required: false,
			}),
		).toEqual({
			domain: "acme.com,acme.io",
			domainVerified: true,
			pendingDomains: null,
		});
	});

	it("leaves a new connection unverified when verification is required", () => {
		expect(
			planSsoDomains({
				requested: ["acme.com"],
				current: null,
				required: true,
			}),
		).toEqual({
			domain: "acme.com",
			domainVerified: false,
			pendingDomains: null,
		});
	});

	it("keeps proven domains active and parks new ones as pending", () => {
		expect(
			planSsoDomains({
				requested: ["acme.com", "victim.com"],
				current: {
					domain: "acme.com",
					domainVerified: true,
					pendingDomains: null,
				},
				required: true,
			}),
		).toEqual({
			domain: "acme.com",
			domainVerified: true,
			pendingDomains: "victim.com",
		});
	});

	it("drops removed domains without losing verification", () => {
		expect(
			planSsoDomains({
				requested: ["acme.com"],
				current: {
					domain: "acme.com,acme.io",
					domainVerified: true,
					pendingDomains: "new.com",
				},
				required: true,
			}),
		).toEqual({
			domain: "acme.com",
			domainVerified: true,
			pendingDomains: null,
		});
	});

	it("unverifies a connection whose proven domains were all replaced", () => {
		expect(
			planSsoDomains({
				requested: ["victim.com"],
				current: {
					domain: "acme.com",
					domainVerified: true,
					pendingDomains: null,
				},
				required: true,
			}),
		).toEqual({
			domain: "victim.com",
			domainVerified: false,
			pendingDomains: null,
		});
	});

	it("keeps an unverified connection unverified on edit", () => {
		expect(
			planSsoDomains({
				requested: ["acme.com", "acme.io"],
				current: {
					domain: "acme.com",
					domainVerified: false,
					pendingDomains: null,
				},
				required: true,
			}),
		).toEqual({
			domain: "acme.com,acme.io",
			domainVerified: false,
			pendingDomains: null,
		});
	});
});

describe("verification state", () => {
	it("awaits every domain of an unverified connection", () => {
		expect(
			domainsAwaitingVerification({
				domain: "acme.com,acme.io",
				domainVerified: false,
				pendingDomains: null,
			}),
		).toEqual(["acme.com", "acme.io"]);
	});

	it("awaits only pending domains of a verified connection", () => {
		expect(
			domainsAwaitingVerification({
				domain: "acme.com",
				domainVerified: true,
				pendingDomains: "acme.io",
			}),
		).toEqual(["acme.io"]);
	});

	it("merges pending domains on completion", () => {
		expect(
			completeSsoDomainVerification({
				domain: "acme.com",
				domainVerified: true,
				pendingDomains: "acme.io",
			}),
		).toEqual({
			domain: "acme.com,acme.io",
			domainVerified: true,
			pendingDomains: null,
		});
	});

	it("lists a TXT record per awaiting domain", () => {
		expect(
			verificationRecordsFor(
				{ domain: "acme.com", domainVerified: true, pendingDomains: "acme.io" },
				"tok",
			),
		).toEqual([
			{
				domain: "acme.io",
				type: "TXT",
				name: "_llmgateway-sso.acme.io",
				value: "llmgateway-sso-verification=tok",
			},
		]);
		expect(
			verificationRecordsFor(
				{ domain: "acme.com", domainVerified: true, pendingDomains: null },
				"tok",
			),
		).toEqual([]);
	});
});

describe("hasVerificationRecord", () => {
	it("matches the record, including split TXT chunks", async () => {
		const resolveTxt = vi.fn(async () => [
			["unrelated"],
			["llmgateway-sso-", "verification=tok"],
		]);
		await expect(
			hasVerificationRecord("acme.com", "tok", resolveTxt),
		).resolves.toBe(true);
		expect(resolveTxt).toHaveBeenCalledWith("_llmgateway-sso.acme.com");
	});

	it("rejects a different token", async () => {
		const resolveTxt = async () => [["llmgateway-sso-verification=other"]];
		await expect(
			hasVerificationRecord("acme.com", "tok", resolveTxt),
		).resolves.toBe(false);
	});

	it("treats lookup failures as unverified", async () => {
		const resolveTxt = async () => {
			throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
		};
		await expect(
			hasVerificationRecord("acme.com", "tok", resolveTxt),
		).resolves.toBe(false);
	});
});
