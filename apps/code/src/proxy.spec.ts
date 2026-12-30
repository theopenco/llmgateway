import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { expect, test } from "vitest";

import { config, proxy } from "./proxy";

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
