import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	corsMiddleware,
	isAllowedOrigin,
	parseAllowedOrigins,
	requestedMetadataHeaders,
} from "./cors.js";

describe("parseAllowedOrigins", () => {
	it("returns an empty list when unset or blank", () => {
		expect(parseAllowedOrigins(undefined)).toEqual([]);
		expect(parseAllowedOrigins("")).toEqual([]);
		expect(parseAllowedOrigins(" , ")).toEqual([]);
	});

	it("splits and trims a comma-separated list", () => {
		expect(
			parseAllowedOrigins("https://a.example.com, https://b.example.com"),
		).toEqual(["https://a.example.com", "https://b.example.com"]);
	});
});

describe("isAllowedOrigin", () => {
	it("matches exact origins only", () => {
		const allowed = ["https://www.typingmind.com"];
		expect(isAllowedOrigin(allowed, "https://www.typingmind.com")).toBe(true);
		expect(isAllowedOrigin(allowed, "http://www.typingmind.com")).toBe(false);
		expect(isAllowedOrigin(allowed, "https://typingmind.com")).toBe(false);
		expect(isAllowedOrigin(allowed, "https://www.typingmind.com:8080")).toBe(
			false,
		);
	});

	it("matches subdomains for wildcard patterns", () => {
		const allowed = ["https://*.typingmind.com"];
		expect(isAllowedOrigin(allowed, "https://www.typingmind.com")).toBe(true);
		expect(isAllowedOrigin(allowed, "https://cloud.typingmind.com")).toBe(true);
		expect(isAllowedOrigin(allowed, "https://a.b.typingmind.com")).toBe(true);
	});

	it("does not let a wildcard pattern match lookalike domains", () => {
		const allowed = ["https://*.typingmind.com"];
		expect(isAllowedOrigin(allowed, "https://typingmind.com")).toBe(false);
		expect(isAllowedOrigin(allowed, "https://eviltypingmind.com")).toBe(false);
		expect(isAllowedOrigin(allowed, "https://.typingmind.com")).toBe(false);
		expect(isAllowedOrigin(allowed, "http://www.typingmind.com")).toBe(false);
		expect(isAllowedOrigin(allowed, "https://www.typingmind.com.evil.io")).toBe(
			false,
		);
	});

	it("rejects everything when the allowlist is empty", () => {
		expect(isAllowedOrigin([], "https://www.typingmind.com")).toBe(false);
	});
});

describe("corsMiddleware", () => {
	const app = new Hono();
	app.use("*", corsMiddleware);
	app.get("/v1/models", (c) => c.json({ ok: true }));

	const originalOrigins = process.env.GATEWAY_CORS_ORIGINS;

	beforeEach(() => {
		delete process.env.GATEWAY_CORS_ORIGINS;
	});

	afterEach(() => {
		if (originalOrigins === undefined) {
			delete process.env.GATEWAY_CORS_ORIGINS;
		} else {
			process.env.GATEWAY_CORS_ORIGINS = originalOrigins;
		}
	});

	it("sends no CORS headers when unconfigured", async () => {
		const res = await app.request("/v1/models", {
			headers: { Origin: "https://www.typingmind.com" },
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
	});

	it("does not answer preflights when unconfigured", async () => {
		const res = await app.request("/v1/models", {
			method: "OPTIONS",
			headers: { Origin: "https://www.typingmind.com" },
		});

		expect(res.status).toBe(404);
	});

	it("reflects an allowed origin", async () => {
		process.env.GATEWAY_CORS_ORIGINS =
			"https://www.typingmind.com,https://*.typingmind.com";

		const res = await app.request("/v1/models", {
			headers: { Origin: "https://cloud.typingmind.com" },
		});

		expect(res.headers.get("Access-Control-Allow-Origin")).toBe(
			"https://cloud.typingmind.com",
		);
		expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
		for (const header of [
			"RateLimit",
			"RateLimit-Policy",
			"RateLimit-Reset",
			"Retry-After",
			"WWW-Authenticate",
		]) {
			expect(res.headers.get("Access-Control-Expose-Headers")).toContain(
				header,
			);
		}
	});

	it("omits the header for an origin outside the allowlist", async () => {
		process.env.GATEWAY_CORS_ORIGINS = "https://www.typingmind.com";

		const res = await app.request("/v1/models", {
			headers: { Origin: "https://evil.example.com" },
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
	});

	it("answers preflights for an allowed origin", async () => {
		process.env.GATEWAY_CORS_ORIGINS = "https://www.typingmind.com";

		const res = await app.request("/v1/chat/completions", {
			method: "OPTIONS",
			headers: {
				Origin: "https://www.typingmind.com",
				"Access-Control-Request-Method": "POST",
				"Access-Control-Request-Headers": "authorization,content-type",
			},
		});

		expect(res.status).toBe(204);
		expect(res.headers.get("Access-Control-Allow-Origin")).toBe(
			"https://www.typingmind.com",
		);
		expect(res.headers.get("Access-Control-Allow-Headers")).toContain(
			"Authorization",
		);
		expect(res.headers.get("Access-Control-Allow-Methods")).toContain("POST");
		expect(res.headers.get("Access-Control-Allow-Headers")).toContain(
			"MCP-Protocol-Version",
		);
	});

	it("allows gateway control headers and exposes the cache marker", async () => {
		process.env.GATEWAY_CORS_ORIGINS = "https://www.typingmind.com";

		const preflight = await app.request("/v1/chat/completions", {
			method: "OPTIONS",
			headers: {
				Origin: "https://www.typingmind.com",
				"Access-Control-Request-Method": "POST",
				"Access-Control-Request-Headers":
					"x-no-cache,x-session-id,x-payment-mode,payment-signature",
			},
		});

		const allowHeaders = (
			preflight.headers.get("Access-Control-Allow-Headers") ?? ""
		)
			.split(",")
			.map((header) => header.trim().toLowerCase());
		for (const header of [
			"x-no-cache",
			"x-payment-mode",
			"payment-signature",
			"x-no-fallback",
			"x-session-id",
			"x-session-affinity",
			"session_id",
			"session-id",
		]) {
			expect(allowHeaders).toContain(header);
		}

		const res = await app.request("/v1/models", {
			headers: { Origin: "https://www.typingmind.com" },
		});

		const exposeHeaders = (
			res.headers.get("Access-Control-Expose-Headers") ?? ""
		)
			.split(",")
			.map((header) => header.trim().toLowerCase());
		expect(exposeHeaders).toContain("x-llmgateway-cache");
		expect(exposeHeaders).toContain("payment-required");
		expect(exposeHeaders).toContain("payment-response");
	});

	it("allows documented request headers and X-LLMGateway-* metadata", async () => {
		process.env.GATEWAY_CORS_ORIGINS = "https://www.typingmind.com";

		const res = await app.request("/v1/chat/completions", {
			method: "OPTIONS",
			headers: {
				Origin: "https://www.typingmind.com",
				"Access-Control-Request-Method": "POST",
				"Access-Control-Request-Headers":
					"authorization, X-LLMGateway-User-ID, x-llmgateway-tenant-id, x-request-id, x-source",
			},
		});

		expect(res.status).toBe(204);
		const allowHeaders = (res.headers.get("Access-Control-Allow-Headers") ?? "")
			.split(",")
			.map((header) => header.trim().toLowerCase());
		for (const header of [
			"authorization",
			"x-llmgateway-user-id",
			"x-llmgateway-tenant-id",
			"x-request-id",
			"x-source",
			"http-referer",
			"x-title",
			"content-encoding",
		]) {
			expect(allowHeaders).toContain(header);
		}
		expect(res.headers.get("Vary")).toContain("Access-Control-Request-Headers");
	});

	it("does not reflect arbitrary requested headers", async () => {
		process.env.GATEWAY_CORS_ORIGINS = "https://www.typingmind.com";

		const res = await app.request("/v1/chat/completions", {
			method: "OPTIONS",
			headers: {
				Origin: "https://www.typingmind.com",
				"Access-Control-Request-Method": "POST",
				"Access-Control-Request-Headers":
					"x-evil, x-llmgateway-, x-llmgateway-a b, cookie, x-llmgatewayfoo",
			},
		});

		const allowHeaders = (res.headers.get("Access-Control-Allow-Headers") ?? "")
			.split(",")
			.map((header) => header.trim().toLowerCase());
		for (const header of [
			"x-evil",
			"x-llmgateway-",
			"x-llmgateway-a b",
			"cookie",
			"x-llmgatewayfoo",
		]) {
			expect(allowHeaders).not.toContain(header);
		}
	});

	it("exposes the request id and documented response headers", async () => {
		process.env.GATEWAY_CORS_ORIGINS = "https://www.typingmind.com";

		const res = await app.request("/v1/models", {
			headers: { Origin: "https://www.typingmind.com" },
		});

		expect(res.status).toBe(200);
		const exposeHeaders = (
			res.headers.get("Access-Control-Expose-Headers") ?? ""
		)
			.split(",")
			.map((header) => header.trim().toLowerCase());
		for (const header of [
			"x-request-id",
			"x-llmgateway-prompt-id",
			"x-llmgateway-prompt-version",
			"x-llmgateway-prompt-label",
			"x-llmgateway-smart-model",
			"x-llmgateway-smart-effort",
			"x-llmgateway-smart-change",
			"ratelimit-remaining",
			"retry-after",
		]) {
			expect(exposeHeaders).toContain(header);
		}
	});
});

describe("requestedMetadataHeaders", () => {
	it("keeps only well-formed X-LLMGateway-* names, lowercased and deduped", () => {
		expect(
			requestedMetadataHeaders(
				"X-LLMGateway-User-ID, x-llmgateway-user-id, x-other, x-llmgateway-",
			),
		).toEqual(["x-llmgateway-user-id"]);
		expect(requestedMetadataHeaders(undefined)).toEqual([]);
	});

	it("caps how many names it reflects", () => {
		const names = Array.from(
			{ length: 100 },
			(_, index) => `x-llmgateway-h${index}`,
		).join(",");
		expect(requestedMetadataHeaders(names)).toHaveLength(32);
	});
});
