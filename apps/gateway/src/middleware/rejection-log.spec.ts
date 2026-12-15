import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { internalApiOriginHeaders } from "@/lib/api-origin.js";
import { requestLogContext } from "@/lib/request-log-context.js";

import { rejectionLogMiddleware } from "./rejection-log.js";

import type { ServerTypes } from "@/vars.js";

const logGatewayClientError = vi.hoisted(() => vi.fn());

vi.mock("@/lib/client-error-log.js", () => ({ logGatewayClientError }));

/** A chat completions route rejected before the chat handler logs it. */
function rejectingApp() {
	const app = new Hono<ServerTypes>();
	app.use("*", rejectionLogMiddleware);
	app.post("/v1/chat/completions", (c) =>
		c.json(
			{
				error: {
					message: "Too many concurrent requests for this organization",
					type: "rate_limit_error",
					code: "rate_limit_exceeded",
				},
			},
			429,
		),
	);
	return app;
}

async function rejectHop(headers: Record<string, string>) {
	// The hop runs inside its caller's log context, as an internal request does.
	await requestLogContext.run({ logged: false }, async () => {
		const response = await rejectingApp().request("/v1/chat/completions", {
			method: "POST",
			headers: { ...headers, "Content-Type": "application/json" },
			body: JSON.stringify({ model: "gpt-4o", messages: [] }),
		});
		expect(response.status).toBe(429);
	});
}

describe("rejectionLogMiddleware", () => {
	beforeEach(() => {
		logGatewayClientError.mockReset();
	});

	it("logs a rejected detached hop as a request of its own", async () => {
		await rejectHop(internalApiOriginHeaders("responses", { detached: true }));

		expect(logGatewayClientError).toHaveBeenCalledOnce();
		expect(logGatewayClientError.mock.calls[0]?.[1]).toMatchObject({
			apiOrigin: "chat-completions",
			statusCode: 429,
			cause: "rate_limit_exceeded",
		});
	});

	it("leaves a rejected attached hop to its caller's log", async () => {
		await rejectHop(internalApiOriginHeaders("responses"));

		expect(logGatewayClientError).not.toHaveBeenCalled();
	});

	it("logs a rejected client request", async () => {
		const response = await rejectingApp().request("/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "gpt-4o", messages: [] }),
		});
		expect(response.status).toBe(429);
		expect(logGatewayClientError).toHaveBeenCalledOnce();
	});
});
