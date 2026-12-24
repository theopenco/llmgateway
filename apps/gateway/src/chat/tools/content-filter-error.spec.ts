import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { logger } from "@llmgateway/logger";

import {
	classifyContentFilterError,
	ContentFilterErrorSummary,
	contentFilterErrorLogLevel,
	summarizeUpstreamBody,
} from "./content-filter-error.js";

const CONTEXT = {
	requestId: "request-id",
	organizationId: "org-id",
	projectId: "project-id",
	apiKeyId: "api-key-id",
};

const CLOUDFLARE_504 = `<!DOCTYPE html>
<html class="no-js" lang="en-US">
<head>
<title>api.openai.com | 504: Gateway time-out</title>
<meta charset="UTF-8" />
</head>
<body>${"<div>filler</div>".repeat(200)}</body>
</html>`;

describe("classifyContentFilterError", () => {
	it("classifies an upstream 4xx with its error code and message", () => {
		expect(
			classifyContentFilterError({
				source: "openai",
				inputType: "image",
				status: 400,
				response: {
					error: {
						code: "invalid_image_format",
						message: "Unsupported format: image/avif",
						type: "invalid_request_error",
					},
				},
			}),
		).toEqual({
			source: "openai",
			kind: "upstream_4xx",
			inputType: "image",
			status: 400,
			code: "invalid_image_format",
			message: "Unsupported format: image/avif",
		});
	});

	it("reduces an HTML error page to its title", () => {
		expect(
			classifyContentFilterError({
				source: "openai",
				inputType: "image",
				status: 504,
				response: CLOUDFLARE_504,
			}),
		).toEqual({
			source: "openai",
			kind: "upstream_5xx",
			inputType: "image",
			status: 504,
			message: "api.openai.com | 504: Gateway time-out",
		});
	});

	it("classifies a thrown TypeError as a network failure with its code", () => {
		const error = new TypeError("fetch failed", {
			cause: Object.assign(new Error("read ECONNRESET"), {
				code: "ECONNRESET",
			}),
		});
		expect(classifyContentFilterError({ source: "jev", error })).toEqual({
			source: "jev",
			kind: "network",
			code: "ECONNRESET",
			message: "fetch failed: Error: read ECONNRESET (code: ECONNRESET)",
		});
	});

	it("classifies timeouts before anything else", () => {
		const error = new Error("timed out");
		error.name = "TimeoutError";
		expect(classifyContentFilterError({ source: "internal", error }).kind).toBe(
			"timeout",
		);
		expect(
			classifyContentFilterError({ source: "internal", timeout: true }),
		).toEqual({
			source: "internal",
			kind: "timeout",
			message: "moderation call timed out",
		});
	});

	it("marks a 2xx that is not a moderation response", () => {
		expect(
			classifyContentFilterError({
				source: "openai",
				status: 200,
				response: "ok",
				badResponse: true,
			}),
		).toEqual({
			source: "openai",
			kind: "bad_response",
			status: 200,
			message: "ok",
		});
	});

	it("truncates long messages", () => {
		const result = classifyContentFilterError({
			source: "openai",
			status: 400,
			response: { error: { message: "x".repeat(1000) } },
		});
		expect(result.message).toHaveLength(200);
		expect(result.message.endsWith("…")).toBe(true);
	});

	it("falls back to the status when the body says nothing", () => {
		expect(
			classifyContentFilterError({ source: "openai", status: 503 }).message,
		).toBe("HTTP 503");
	});
});

describe("summarizeUpstreamBody", () => {
	it("keeps structured bodies and shortens strings", () => {
		const body = { error: { code: "x" } };
		expect(summarizeUpstreamBody(body)).toBe(body);
		expect(summarizeUpstreamBody(CLOUDFLARE_504)).toBe(
			"api.openai.com | 504: Gateway time-out",
		);
		expect(summarizeUpstreamBody("a".repeat(500))).toHaveLength(200);
	});
});

describe("contentFilterErrorLogLevel", () => {
	it("warns on 4xx and errors on everything else", () => {
		expect(contentFilterErrorLogLevel({ kind: "upstream_4xx" })).toBe("warn");
		expect(
			contentFilterErrorLogLevel({ kind: "upstream_4xx", status: 400 }),
		).toBe("warn");
		expect(
			contentFilterErrorLogLevel({ kind: "upstream_4xx", status: 429 }),
		).toBe("warn");
		for (const kind of [
			"upstream_5xx",
			"timeout",
			"network",
			"bad_response",
			"unexpected",
		] as const) {
			expect(contentFilterErrorLogLevel({ kind })).toBe("error");
		}
	});

	it("errors on a rejected credential", () => {
		for (const status of [401, 403]) {
			expect(contentFilterErrorLogLevel({ kind: "upstream_4xx", status })).toBe(
				"error",
			);
		}
	});
});

describe("ContentFilterErrorSummary", () => {
	const warn = vi.spyOn(logger, "warn");
	const error = vi.spyOn(logger, "error");

	beforeEach(() => {
		warn.mockReset().mockImplementation(() => {});
		error.mockReset().mockImplementation(() => {});
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	function rejected(status: number, code: string) {
		return {
			context: CONTEXT,
			error: classifyContentFilterError({
				source: "openai",
				inputType: "image",
				status,
				response: { error: { code, message: `${code} message` } },
			}),
			payload: {
				status,
				upstreamRequestId: `req-${code}`,
				response: CLOUDFLARE_504,
			},
		};
	}

	function thrown(source: "openai" | "internal") {
		const cause = new TypeError("fetch failed", {
			cause: new Error("other side closed"),
		});
		return {
			context: CONTEXT,
			error: classifyContentFilterError({ source, error: cause }),
			payload: { durationMs: 3 },
			thrown: cause,
		};
	}

	it("writes nothing when nothing failed", () => {
		const summary = new ContentFilterErrorSummary();
		summary.keyTried("key-a");
		summary.verdicts("openai", 3);
		summary.flush();
		expect(warn).not.toHaveBeenCalled();
		expect(error).not.toHaveBeenCalled();
	});

	it("warns once on 4xx failures, with a summarized body and the counts", () => {
		vi.useFakeTimers({ now: new Date("2026-01-02T03:04:05Z") });
		const summary = new ContentFilterErrorSummary();
		for (const failure of [
			rejected(429, "rate_limit_exceeded"),
			rejected(400, "image_parse_error"),
		]) {
			summary.keyTried("env:0");
			summary.attemptFailed(failure);
			summary.callFailed(failure);
		}
		summary.verdicts("openai", 1);
		summary.flush();

		expect(error).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith("gateway_content_filter_error", {
			provider: "openai",
			mode: "openai",
			...CONTEXT,
			status: 400,
			upstreamRequestId: "req-image_parse_error",
			response: "api.openai.com | 504: Gateway time-out",
			errorKind: "upstream_4xx",
			errorCode: "image_parse_error",
			error: "image_parse_error message",
			outcome: { openai: "partial" },
			failedCalls: 2,
			failedAttempts: 2,
			errorCounts: { "upstream_4xx:429": 1, "upstream_4xx:400": 1 },
			keysTried: ["env:0"],
			firstErrorAt: "2026-01-02T03:04:05.000Z",
		});
	});

	it("logs the final error, not a later warning, with the error attached", () => {
		const summary = new ContentFilterErrorSummary();
		const failure = thrown("internal");
		summary.attemptFailed(failure);
		summary.callFailed(failure);
		const later = rejected(429, "rate_limit_exceeded");
		summary.attemptFailed(later);
		summary.callFailed(later);
		summary.flush();

		expect(warn).not.toHaveBeenCalled();
		expect(error).toHaveBeenCalledTimes(1);
		expect(error).toHaveBeenCalledWith(
			"gateway_content_filter_error",
			expect.objectContaining({
				provider: "internal",
				errorKind: "network",
				error: "fetch failed",
				errorName: "TypeError",
				errorCause: "Error: other side closed",
				outcome: { internal: "failed", openai: "failed" },
				errorCounts: { network: 1, "upstream_4xx:429": 1 },
				lastUpstreamRequestId: "req-rate_limit_exceeded",
			}),
			failure.thrown,
		);
	});

	it("only warns about an error-level failure that recovered", () => {
		const summary = new ContentFilterErrorSummary();
		summary.attemptFailed(thrown("openai"));
		summary.verdicts("openai", 1);
		summary.flush();

		expect(error).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0]![1]).toMatchObject({
			outcome: { openai: "recovered" },
			failedCalls: 0,
			failedAttempts: 1,
		});
	});

	it("marks a check that was cancelled during its retry", () => {
		const summary = new ContentFilterErrorSummary();
		summary.attemptFailed(thrown("openai"));
		summary.flush();
		expect(warn.mock.calls[0]![1]).toMatchObject({
			outcome: { openai: "canceled" },
		});
	});
});
