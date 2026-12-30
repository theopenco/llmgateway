import { inspect } from "node:util";

import { APICallError, ToolChoiceViolationError } from "ai";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, sql } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

app.get("/test-errors/content-filter", () => {
	throw new ToolChoiceViolationError({
		toolChoice: { type: "required" },
		finishReason: "content-filter",
		provider: "llmgateway.chat",
		modelId: "openai/gpt-5-mini",
		content: [{ type: "text", text: "Blocked by the content filter." }],
	});
});

app.get("/test-errors/upstream-4xx", () => {
	throw new APICallError({
		message: "Organization org-id has insufficient credits",
		url: "https://api.llmgateway.io/v1/chat/completions",
		requestBodyValues: { messages: [{ role: "user", content: "hi" }] },
		statusCode: 402,
		responseHeaders: {},
		responseBody: "",
		isRetryable: false,
		data: {
			error: {
				code: "billing_error",
				message: "Organization org-id has insufficient credits",
				param: null,
				type: "invalid_request_error",
			},
		},
	});
});

app.get("/test-errors/upstream-5xx", () => {
	throw new APICallError({
		message: "Internal provider failure",
		url: "https://api.llmgateway.io/v1/chat/completions",
		requestBodyValues: {},
		statusCode: 500,
		responseHeaders: {},
		responseBody: "",
		isRetryable: true,
	});
});

app.get("/test-errors/query", async () => {
	await db.execute(sql`select ${"jane@lead.example"}::int`);
});

app.get("/test-errors/timeout/:id", () => {
	const error = new Error("The operation timed out");
	error.name = "TimeoutError";
	throw error;
});

describe("global error handler - what it logs", () => {
	let token: string;

	beforeEach(async () => {
		token = await createTestUser();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await deleteAll();
	});

	test("a failed query is logged without its values", async () => {
		const log = vi.spyOn(logger, "error").mockImplementation(() => undefined);
		const res = await app.request("/test-errors/query", {
			headers: { Cookie: token },
		});
		expect(res.status).toBe(500);
		expect(log).toHaveBeenCalledExactlyOnceWith(
			"Unhandled error",
			expect.objectContaining({
				error: "DrizzleQueryError",
				code: "22P02",
				query: "select $1::int",
			}),
		);
		expect(inspect(log.mock.calls, { depth: null })).not.toContain(
			"jane@lead.example",
		);
	});

	test("an address in the path is not logged", async () => {
		const log = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		const res = await app.request(
			"/test-errors/timeout/lead%3Ajane%40lead.example",
			{ headers: { Cookie: token } },
		);
		expect(res.status).toBe(504);
		expect(log).toHaveBeenCalledExactlyOnceWith(
			"Request timeout",
			expect.objectContaining({ path: "/test-errors/timeout/[address]" }),
		);
	});
});

describe("global error handler - upstream gateway errors", () => {
	let token: string;

	beforeEach(async () => {
		token = await createTestUser();
	});

	afterEach(async () => {
		await deleteAll();
	});

	test("forwards upstream 4xx errors to the client", async () => {
		const res = await app.request("/test-errors/upstream-4xx", {
			headers: { Cookie: token },
		});
		expect(res.status).toBe(402);
		const json = await res.json();
		expect(json).toMatchObject({
			error: true,
			status: 402,
			message: "Organization org-id has insufficient credits",
			details: {
				error: {
					code: "billing_error",
					type: "invalid_request_error",
				},
			},
		});
	});

	test("maps content-filter tool choice violations to a 400", async () => {
		const res = await app.request("/test-errors/content-filter", {
			headers: { Cookie: token },
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({
			error: true,
			status: 400,
			message: "Blocked by the content filter.",
		});
	});

	test("maps upstream 5xx errors to a 502 without leaking details", async () => {
		const res = await app.request("/test-errors/upstream-5xx", {
			headers: { Cookie: token },
		});
		expect(res.status).toBe(502);
		const json = await res.json();
		expect(json).toEqual({
			error: true,
			status: 502,
			message: "Upstream gateway request failed",
		});
	});
});
