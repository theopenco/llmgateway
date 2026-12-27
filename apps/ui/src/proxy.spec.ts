import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, test, vi } from "vitest";

import { config, proxy } from "./proxy";

afterEach(() => vi.unstubAllEnvs());

describe("MCP gateway configuration", () => {
	test.each([undefined, ""])(
		"rejects missing production gateway configuration: %s",
		(gatewayUrl) => {
			vi.stubEnv("NODE_ENV", "production");
			vi.stubEnv("GATEWAY_URL", gatewayUrl);
			expect(() => proxy(new NextRequest("https://app.example/mcp"))).toThrow(
				"GATEWAY_URL is required for MCP forwarding in production",
			);
		},
	);

	test("uses the configured production gateway", () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("GATEWAY_URL", "https://gateway.example");
		const response = proxy(new NextRequest("https://app.example/mcp"));
		expect(response.headers.get("x-middleware-rewrite")).toBe(
			"https://gateway.example/mcp",
		);
	});

	test.each(["development", "test"])(
		"defaults to localhost in %s",
		(environment) => {
			vi.stubEnv("NODE_ENV", environment);
			vi.stubEnv("GATEWAY_URL", undefined);
			const response = proxy(new NextRequest("http://localhost:3002/mcp"));
			expect(response.headers.get("x-middleware-rewrite")).toBe(
				"http://localhost:4001/mcp",
			);
		},
	);

	test("keeps browser navigation independent of MCP forwarding", () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("GATEWAY_URL", undefined);
		const response = proxy(
			new NextRequest("https://app.example/mcp", {
				headers: { Accept: "text/html" },
			}),
		);
		expect(response.headers.get("x-middleware-rewrite")).toBeNull();
		expect(response.headers.get("x-middleware-next")).toBe("1");
	});
});

describe("markdown content negotiation", () => {
	test.each([
		"text/markdown",
		"TEXT/MARKDOWN",
		"Text/Markdown;q=1,text/html;q=0.5",
	])("redirects a markdown preference: %s", (accept) => {
		const response = proxy(
			new NextRequest("https://app.example/", { headers: { accept } }),
		);
		expect(response.status).toBe(307);
		expect(response.headers.get("location")).toBe("https://app.example/md");
	});
});

describe("MCP link previews", () => {
	test.each(["Twitterbot/1.0", "Slackbot-LinkExpanding 1.0", "Discordbot/2.0"])(
		"serves the page to %s for a wildcard request",
		(agent) => {
			const res = proxy(
				new NextRequest("https://app.example/mcp", {
					headers: { accept: "*/*", "user-agent": agent },
				}),
			);
			expect(res.headers.get("x-middleware-next")).toBe("1");
		},
	);
	test.each([
		["POST", "*/*"],
		["GET", "text/event-stream"],
	])("keeps %s %s on the protocol endpoint", (method, accept) => {
		vi.stubEnv("GATEWAY_URL", "https://gateway.example");
		const res = proxy(
			new NextRequest("https://app.example/mcp", {
				method,
				headers: { accept, "user-agent": "Discordbot/2.0" },
			}),
		);
		expect(res.headers.get("x-middleware-rewrite")).toBe(
			"https://gateway.example/mcp",
		);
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
