import { describe, expect, test } from "vitest";

import {
	getPlaygroundKeyForRequest,
	isLoungeId,
	PLAYGROUND_KEY_COOKIE_NAME,
	playgroundKeyCookieName,
} from "@/lib/constants";

function cookieStore(values: Record<string, string>) {
	return {
		get(name: string) {
			const value = values[name];
			return value === undefined ? undefined : { value };
		},
	};
}

describe("getPlaygroundKeyForRequest", () => {
	test("uses the managed cookie", () => {
		expect(
			getPlaygroundKeyForRequest(
				cookieStore({
					[PLAYGROUND_KEY_COOKIE_NAME]: "global-token",
				}),
			),
		).toBe("global-token");
	});

	test("uses the secure managed cookie", () => {
		expect(
			getPlaygroundKeyForRequest(
				cookieStore({
					[`__Host-${PLAYGROUND_KEY_COOKIE_NAME}`]: "secure-token",
				}),
			),
		).toBe("secure-token");
	});

	test("reads only the named project's key", () => {
		const store = cookieStore({
			[PLAYGROUND_KEY_COOKIE_NAME]: "other-project-token",
			[playgroundKeyCookieName("project-a")]: "project-a-token",
		});
		expect(getPlaygroundKeyForRequest(store, "project-a")).toBe(
			"project-a-token",
		);
		expect(getPlaygroundKeyForRequest(store, "project-b")).toBeUndefined();
	});
});

describe("isLoungeId", () => {
	test.each(["Ab3xYz09", "test-project-id", "a_b"])("accepts %s", (id) => {
		expect(isLoungeId(id)).toBe(true);
	});

	test.each(["", "a;b", "a b", "a=b", "x".repeat(65), null])(
		"rejects %s",
		(id) => {
			expect(isLoungeId(id)).toBe(false);
		},
	);
});
