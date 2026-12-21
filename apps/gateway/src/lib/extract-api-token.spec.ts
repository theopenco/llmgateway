import { describe, expect, test } from "vitest";

import {
	parseApiTokenFromHeaders,
	parseBearerToken,
} from "@/lib/extract-api-token.js";

describe("parseBearerToken", () => {
	test.each([
		["Bearer key-a", "key-a"],
		["bearer key-a", "key-a"],
		["BEARER key-a", "key-a"],
		["  Bearer key-a  ", "key-a"],
	])("reads %j", (header, token) => {
		expect(parseBearerToken(header)).toBe(token);
	});

	test.each([
		"Bearer key-aBearer key-b",
		"Bearer key-a extra",
		"Bearer ",
		"Basic key-a",
		"key-a",
		"",
		null,
		undefined,
	])("rejects %j", (header) => {
		expect(parseBearerToken(header)).toBeNull();
	});
});

describe("parseApiTokenFromHeaders", () => {
	const headers =
		(values: Record<string, string>) =>
		(name: string): string | undefined =>
			values[name.toLowerCase()];

	test("a lowercase scheme picks the bearer key over x-api-key, as everywhere", () => {
		expect(
			parseApiTokenFromHeaders(
				headers({ authorization: "bearer key-a", "x-api-key": "key-b" }),
			),
		).toBe("key-a");
	});

	test("a malformed Authorization header falls back to x-api-key", () => {
		expect(
			parseApiTokenFromHeaders(
				headers({
					authorization: "Bearer key-aBearer x",
					"x-api-key": "key-b",
				}),
			),
		).toBe("key-b");
	});
});
