import { HTTPException } from "hono/http-exception";
import { describe, expect, test } from "vitest";

import {
	assertApiKeyExpiryChangeAllowed,
	assertApiKeyReactivationAllowed,
	isApiKeyLifetimeCompliant,
	latestAllowedApiKeyExpiry,
	resolveNewApiKeyExpiry,
} from "./api-key-lifetime.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const now = new Date("2026-06-01T00:00:00Z");
const inDays = (days: number) => {
	const offsetMs = days * DAY_MS;
	return new Date(now.getTime() + offsetMs);
};
const policy = { maxApiKeyLifetimeDays: 30 };
const noPolicy = { maxApiKeyLifetimeDays: null };

function expect400(fn: () => unknown) {
	try {
		fn();
	} catch (error) {
		expect(error).toBeInstanceOf(HTTPException);
		expect((error as HTTPException).status).toBe(400);
		return (error as HTTPException).message;
	}
	throw new Error("expected a 400");
}

describe("api key lifetime", () => {
	test("latest allowed expiry is null without a policy", () => {
		expect(latestAllowedApiKeyExpiry(noPolicy, now)).toBeNull();
		expect(latestAllowedApiKeyExpiry(null, now)).toBeNull();
		expect(latestAllowedApiKeyExpiry(policy, now)).toEqual(inDays(30));
	});

	test("new keys default to the maximum and cannot exceed it", () => {
		expect(resolveNewApiKeyExpiry(policy, null, now)).toEqual(inDays(30));
		expect(resolveNewApiKeyExpiry(policy, undefined, now)).toEqual(inDays(30));
		expect(resolveNewApiKeyExpiry(policy, inDays(10), now)).toEqual(inDays(10));
		expect(resolveNewApiKeyExpiry(policy, inDays(30), now)).toEqual(inDays(30));
		expect(
			expect400(() => resolveNewApiKeyExpiry(policy, inDays(31), now)),
		).toContain("within 30 days");
	});

	test("new keys without a policy keep the requested expiry", () => {
		expect(resolveNewApiKeyExpiry(noPolicy, null, now)).toBeNull();
		expect(resolveNewApiKeyExpiry(noPolicy, inDays(400), now)).toEqual(
			inDays(400),
		);
		expect(
			expect400(() => resolveNewApiKeyExpiry(noPolicy, inDays(-1), now)),
		).toBe("Expiration date must be in the future.");
	});

	test("expiry changes cannot remove or extend past the maximum", () => {
		expect(() =>
			assertApiKeyExpiryChangeAllowed(policy, inDays(5), now),
		).not.toThrow();
		expect400(() => assertApiKeyExpiryChangeAllowed(policy, null, now));
		expect400(() => assertApiKeyExpiryChangeAllowed(policy, inDays(31), now));
		expect(() =>
			assertApiKeyExpiryChangeAllowed(noPolicy, null, now),
		).not.toThrow();
	});

	test("reactivation requires a future, compliant expiry", () => {
		expect(
			expect400(() =>
				assertApiKeyReactivationAllowed(noPolicy, inDays(-1), now),
			),
		).toContain("TTL has already passed");
		expect(() =>
			assertApiKeyReactivationAllowed(noPolicy, null, now),
		).not.toThrow();
		expect(
			expect400(() => assertApiKeyReactivationAllowed(policy, null, now)),
		).toContain("to reactivate this API key");
		expect400(() => assertApiKeyReactivationAllowed(policy, inDays(60), now));
		expect(() =>
			assertApiKeyReactivationAllowed(policy, inDays(29), now),
		).not.toThrow();
	});

	test("compliance flags keys that expire later than allowed or never", () => {
		const regular = "regular" as const;
		expect(
			isApiKeyLifetimeCompliant(
				policy,
				{ expiresAt: null, kind: regular },
				now,
			),
		).toBe(false);
		expect(
			isApiKeyLifetimeCompliant(
				policy,
				{ expiresAt: inDays(31), kind: regular },
				now,
			),
		).toBe(false);
		expect(
			isApiKeyLifetimeCompliant(
				policy,
				{ expiresAt: inDays(30), kind: regular },
				now,
			),
		).toBe(true);
		expect(
			isApiKeyLifetimeCompliant(
				policy,
				{ expiresAt: null, kind: "playground" },
				now,
			),
		).toBe(true);
		expect(
			isApiKeyLifetimeCompliant(
				noPolicy,
				{ expiresAt: null, kind: regular },
				now,
			),
		).toBe(true);
	});
});
