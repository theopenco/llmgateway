import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getConfig } from "./config-server";

describe("PostHog host configuration", () => {
	beforeEach(() => {
		vi.stubEnv("NODE_ENV", "production");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it.each([undefined, ""])("treats %j as an unset host", (host) => {
		vi.stubEnv("POSTHOG_HOST", host);
		expect(getConfig().posthogHost).toBeUndefined();
	});

	it("preserves a configured HTTPS host", () => {
		const host = "https://us.i.posthog.com";
		vi.stubEnv("POSTHOG_HOST", host);
		expect(getConfig().posthogHost).toBe(host);
	});

	it.each([
		"not-a-url",
		"http://us.i.posthog.com",
		"http://localhost:8080",
		"ftp://example.com",
	])("rejects %s in production", (host) => {
		vi.stubEnv("POSTHOG_HOST", host);
		expect(() => getConfig()).toThrow();
	});

	it.each(["localhost", "127.0.0.1", "[::1]"])(
		"allows HTTP on %s during development",
		(hostname) => {
			const host = `http://${hostname}:8080`;
			vi.stubEnv("NODE_ENV", "development");
			vi.stubEnv("POSTHOG_HOST", host);
			expect(getConfig().posthogHost).toBe(host);
		},
	);

	it("rejects remote HTTP hosts during development", () => {
		vi.stubEnv("NODE_ENV", "development");
		vi.stubEnv("POSTHOG_HOST", "http://example.com");
		expect(() => getConfig()).toThrow("POSTHOG_HOST must use HTTPS");
	});
});

describe("Airside documentation links", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it.each([undefined, ""])(
		"uses public docs in production with DOCS_URL set to %j",
		(url) => {
			vi.stubEnv("NODE_ENV", "production");
			vi.stubEnv("DOCS_URL", url);
			expect(getConfig().docsUrl).toBe("https://docs.llmgateway.io");
		},
	);

	it("keeps the local docs default in development", () => {
		vi.stubEnv("NODE_ENV", "development");
		vi.stubEnv("DOCS_URL", undefined);
		expect(getConfig().docsUrl).toBe("http://localhost:3005");
	});

	it("uses the configured documentation base without a trailing slash", () => {
		vi.stubEnv("DOCS_URL", "https://docs.example.com/help/");
		expect(getConfig().docsUrl).toBe("https://docs.example.com/help");
	});
});
