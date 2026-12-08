import { describe, expect, test } from "vitest";

import { getSafeAuthRedirect } from "./auth-redirect.js";

describe("getSafeAuthRedirect", () => {
	test.each([
		undefined,
		null,
		"",
		"dashboard",
		"https://outside.example.com",
		"//outside.example.com",
		"\\outside.example.com",
		"/\\outside.example.com",
		"/\t/outside.example.com",
		"/\n/outside.example.com",
		"/.//outside.example.com",
		"/..//outside.example.com",
		"/%2e//outside.example.com",
		"/a/..//outside.example.com",
	])("falls back for an off-origin or malformed target: %j", (target) => {
		expect(getSafeAuthRedirect(target, "/home")).toBe("/home");
	});

	test.each([
		"/",
		"/dashboard?tab=keys#new",
		"/share/abc?fork=1",
		"/dashboard?next=a\\b",
	])("keeps a same-origin path: %s", (target) => {
		expect(getSafeAuthRedirect(target, "/home")).toBe(target);
	});
});
