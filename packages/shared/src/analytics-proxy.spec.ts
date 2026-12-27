import { expect, it } from "vitest";

import { analyticsProxyHeaders } from "./analytics-proxy.js";

it("drops the page address and cookies, and keeps the rest", () => {
	const headers = analyticsProxyHeaders(
		new Headers({
			referer: "https://app.example/a?x=MARKER",
			cookie: "x=MARKER",
			"content-type": "text/plain",
			"x-forwarded-for": "192.0.2.1",
		}),
	);
	expect(Object.fromEntries(headers)).toEqual({
		"content-type": "text/plain",
		"x-forwarded-for": "192.0.2.1",
	});
});
