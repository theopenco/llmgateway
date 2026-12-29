import { trace, SpanKind } from "@opentelemetry/api";
import { Hono } from "hono";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

import { logger } from "@llmgateway/logger";

import { isCredentialUrl } from "./bot-urls.js";
import { createHonoRequestLogger } from "./logger.js";
import { createTracingMiddleware } from "./middleware.js";
import { createRequestLifecycleMiddleware } from "./request-lifecycle.js";

// Mock the logger
vi.mock("@llmgateway/logger", () => ({
	logger: {
		error: vi.fn(),
		info: vi.fn(),
	},
}));

describe("bot delivery telemetry", () => {
	it.each([
		["https://hooks.slack.com/commands/T1/fixture", true],
		["https://hooks.slack.com/services/T1/fixture", true],
		[
			"https://discord.com/api/v10/webhooks/123/fixture/messages/@original",
			true,
		],
		["https://discord.com/api/v10/webhooks/123/fixture", true],
		["https://files.slack.com/upload/v1/fixture", true],
		["https://example.com/v1/videos/logs/1/content?token=fixture", true],
		["https://example.com/v1/video-assets/jobs/1/content?token=fixture", true],
		["https://example.com/v1/videos/1", false],
		["https://example.com/v1/videos/1/content", false],
		["https://example.com/v1/files/1/content?token=fixture", false],
		["https://slack.com/api/files.completeUploadExternal", false],
		["https://discord.com/api/v10/oauth2/token", false],
		["https://example.com/api/v10/webhooks/123/fixture", false],
	] as const)("classifies %s", (target, sensitive) => {
		const { origin, pathname, search } = new URL(target);
		expect(isCredentialUrl({ origin, path: pathname + search })).toBe(
			sensitive,
		);
	});
});

describe("TracingMiddleware with Force Trace Header", () => {
	let app: Hono;
	let mockTracer: any;
	let mockSpan: any;

	beforeEach(() => {
		// Create mock span
		mockSpan = {
			spanContext: vi.fn().mockReturnValue({
				traceId: "test-trace-id",
				spanId: "1234567890abcdef", // Valid hex span ID
				traceFlags: 1,
			}),
			setAttributes: vi.fn(),
			setStatus: vi.fn(),
			recordException: vi.fn(),
			end: vi.fn(),
		};

		// Create mock tracer
		mockTracer = {
			startActiveSpan: vi
				.fn()
				.mockImplementation((name, options, parentContext, fn) => {
					return fn(mockSpan);
				}),
		};

		// Mock trace.getTracer
		vi.spyOn(trace, "getTracer").mockReturnValue(mockTracer);

		// Set up Hono app with tracing middleware
		app = new Hono();
		app.use("*", createTracingMiddleware({ serviceName: "test-service" }));
		app.get("/test", (c) => c.json({ message: "success" }));
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	it.each([
		"/bots/callback/slack",
		"/bots/callback/discord",
		"/bots/callback/slack/",
		"/bots/callback/unknown",
		"/v1/videos/logs/1/content",
		"/v1/video-assets/jobs/1/content",
	])("keeps %s query parameters out of telemetry", async (path) => {
		mockTracer.startSpan = vi.fn(() => mockSpan);
		app.use(path, createRequestLifecycleMiddleware({ serviceName: "test" }));
		app.use(path, createHonoRequestLogger({ service: "test" }));
		app.get(path, (c) => c.text(c.req.query("code") ?? ""));
		const response = await app.request(
			path + "?code=fixture-code&state=fixture-state",
		);
		expect(await response.text()).toBe("fixture-code");
		expect(
			mockTracer.startActiveSpan.mock.calls[0][1].attributes["http.url"],
		).toBe("http://localhost" + path);
		expect(
			mockTracer.startSpan.mock.calls[0][1].attributes["lifecycle.url"],
		).toBe("http://localhost" + path);
		const logs = JSON.stringify(vi.mocked(logger.info).mock.calls);
		expect(logs).toContain(path);
		expect(logs).not.toContain("fixture-");
	});

	it("should capture x-force-trace header in span attributes when present with 'true'", async () => {
		const response = await app.request("/test", {
			method: "GET",
			headers: {
				"x-force-trace": "true",
			},
		});

		expect(response.status).toBe(200);

		// Verify that startActiveSpan was called with the correct attributes
		expect(mockTracer.startActiveSpan).toHaveBeenCalledWith(
			"GET /test",
			{
				kind: SpanKind.SERVER,
				attributes: expect.objectContaining({
					"http.header.x-force-trace": "true",
					"http.method": "GET",
					"http.route": "/test",
				}),
			},
			expect.anything(),
			expect.any(Function),
		);
	});

	it("should capture x-force-trace header in span attributes when present with '1'", async () => {
		const response = await app.request("/test", {
			method: "GET",
			headers: {
				"x-force-trace": "1",
			},
		});

		expect(response.status).toBe(200);

		// Verify that startActiveSpan was called with the correct attributes
		expect(mockTracer.startActiveSpan).toHaveBeenCalledWith(
			"GET /test",
			{
				kind: SpanKind.SERVER,
				attributes: expect.objectContaining({
					"http.header.x-force-trace": "1",
					"http.method": "GET",
					"http.route": "/test",
				}),
			},
			expect.anything(),
			expect.any(Function),
		);
	});

	it("should not include x-force-trace header when not present", async () => {
		const response = await app.request("/test", {
			method: "GET",
		});

		expect(response.status).toBe(200);

		// Verify that startActiveSpan was called without the force-trace header
		expect(mockTracer.startActiveSpan).toHaveBeenCalledWith(
			"GET /test",
			{
				kind: SpanKind.SERVER,
				attributes: expect.not.objectContaining({
					"http.header.x-force-trace": expect.anything(),
				}),
			},
			expect.anything(),
			expect.any(Function),
		);
	});

	it("should include x-force-trace header in attributes even with invalid value", async () => {
		const response = await app.request("/test", {
			method: "GET",
			headers: {
				"x-force-trace": "false",
			},
		});

		expect(response.status).toBe(200);

		// Verify that startActiveSpan was called with the force-trace header (even if invalid)
		expect(mockTracer.startActiveSpan).toHaveBeenCalledWith(
			"GET /test",
			{
				kind: SpanKind.SERVER,
				attributes: expect.objectContaining({
					"http.header.x-force-trace": "false",
					"http.method": "GET",
					"http.route": "/test",
				}),
			},
			expect.anything(),
			expect.any(Function),
		);
	});

	it("should add trace context to response headers", async () => {
		const response = await app.request("/test", {
			method: "GET",
			headers: {
				"x-force-trace": "true",
			},
		});

		expect(response.status).toBe(200);
		expect(response.headers.get("x-trace-id")).toBe("test-trace-id");
		expect(response.headers.get("x-cloud-trace-context")).toBe(
			"test-trace-id/1311768467294899695;o=1", // BigInt conversion of 1234567890abcdef
		);
	});
});
