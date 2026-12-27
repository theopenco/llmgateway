import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { describe, expect, test } from "vitest";

import { ACTIVE_ORG_COOKIE, CHAT_CONTEXT_COOKIE } from "@/lib/constants";

import { config, proxy } from "./proxy";

function request(path: string, cookies: Record<string, string> = {}) {
	return new NextRequest(`https://lounge.example${path}`, {
		headers: {
			cookie: Object.entries(cookies)
				.map(([name, value]) => `${name}=${value}`)
				.join("; "),
		},
	});
}

describe("remembered organization", () => {
	test("returns a page opened without orgId to the last organization", () => {
		const response = proxy(
			request("/image?model=a", { [ACTIVE_ORG_COOKIE]: "org123" }),
		);
		expect(response.status).toBe(307);
		expect(response.headers.get("location")).toBe(
			"https://lounge.example/image?model=a&orgId=org123",
		);
	});

	test("keeps an explicit orgId", () => {
		const response = proxy(
			request("/image?orgId=other", { [ACTIVE_ORG_COOKIE]: "org123" }),
		);
		expect(response.headers.get("location")).toBeNull();
	});

	test("respects an explicit Chat plan choice", () => {
		const response = proxy(
			request("/", {
				[ACTIVE_ORG_COOKIE]: "org123",
				[CHAT_CONTEXT_COOKIE]: "1",
			}),
		);
		expect(response.headers.get("location")).toBeNull();
	});

	test.each<Record<string, string>>([
		{},
		{ [ACTIVE_ORG_COOKIE]: "org%3Bevil" },
	])("does nothing without a usable organization: %o", (cookies) => {
		expect(proxy(request("/", cookies)).headers.get("location")).toBeNull();
	});
});

test("forwards analytics without the page address and cookies", () => {
	const response = proxy(
		new NextRequest("https://app.example/ingest/e/", {
			headers: {
				referer: "https://app.example/a?x=MARKER",
				cookie: "x=MARKER",
				"content-type": "text/plain",
			},
		}),
	);
	expect(response.headers.get("x-middleware-next")).toBe("1");
	expect(response.headers.get("x-middleware-override-headers")).toBe(
		"content-type",
	);
});

test.each(["/ingest/e/", "/ingest/static/array.js", "/ingest/flags/"])(
	"runs for %s",
	(path) => {
		expect(
			unstable_doesMiddlewareMatch({ config, nextConfig: {}, url: path }),
		).toBe(true);
	},
);
