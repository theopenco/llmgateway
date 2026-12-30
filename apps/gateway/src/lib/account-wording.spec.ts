import { describe, expect, it } from "vitest";

import { namesAccount } from "./account-wording.js";

describe("namesAccount", () => {
	it.each([
		["a key", "Unknown field 'billing'", { billing: 1 }, false],
		["a nested value", "Bad 'api_key'", { a: [{ b: "api_key" }] }, false],
		["part of a longer text", "projects/a/b", { url: "/projects/a/c" }, false],
		["a longer name", "projects/a-b", { url: "/projects/a/c" }, true],
		["the start of a name", "projects/a", { url: "/projects/a-b" }, true],
		["another spelling", "Billing is off", { billing: 1 }, true],
		["one of two", "'billing' of projects/x", { billing: 1 }, true],
		["nothing sent", "Unknown field 'billing'", undefined, true],
		["no wording", "Unknown field 'x'", { billing: 1 }, false],
		[
			"a longer number",
			"project 123456",
			{ text: "project 1234567 and project 123456" },
			false,
		],
		[
			"the start of a number",
			"project 123456",
			{ text: "project 1234567" },
			true,
		],
	])("compares every match with the request: %s", (_, text, request, names) => {
		expect(namesAccount(text, request)).toBe(names);
	});

	it("reads the request only for a text with a match", () => {
		const request = {
			get messages(): unknown {
				throw new Error("read");
			},
		};

		expect(namesAccount("Input is too long", request)).toBe(false);
		expect(() => namesAccount("Bad 'billing'", request)).toThrow("read");
	});

	it("stops at a long list of matches", () => {
		const names = Array.from({ length: 21 }, (_, i) => `projects/n${i}`);

		expect(namesAccount(names.slice(1).join(" "), { names })).toBe(false);
		expect(namesAccount(names.join(" "), { names })).toBe(true);
	});

	it("reads a deeply nested request", () => {
		let request: unknown = "billing";
		for (let depth = 0; depth < 50_000; depth++) {
			request = [request];
		}

		expect(namesAccount("Bad 'billing'", request)).toBe(false);
	});
});
