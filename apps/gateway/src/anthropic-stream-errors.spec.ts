import { describe, expect, test, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";

// Anthropic answers a streaming request that fails validation with a plain
// HTTP 4xx before any stream starts. /v1/messages must do the same when the
// provider rejects the request, instead of an HTTP 200 stream whose only event
// is an `error`.
describe("/v1/messages streaming upstream errors", () => {
	const harness = createGatewayApiTestHarness();

	async function seedAnthropicKey() {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"sk-test-key",
				"provider-key-id",
				"org-id",
			),
			provider: "anthropic",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	}

	function mockAnthropicUpstream(respond: () => Response) {
		const originalFetch = globalThis.fetch;
		return vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (input, init) => {
				const url =
					typeof input === "string"
						? input
						: input instanceof URL
							? input.toString()
							: input.url;
				if (url.includes(`${harness.mockServerUrl}/v1/messages`)) {
					return respond();
				}
				return await originalFetch(input as RequestInfo | URL, init);
			});
	}

	function postMessages(path: string, body: Record<string, unknown>) {
		return app.request(path, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: "anthropic/claude-opus-4-8",
				max_tokens: 64,
				messages: [{ role: "user", content: "Hello" }],
				...body,
			}),
		});
	}

	test.each([
		{ status: 400, type: "invalid_request_error" },
		{ status: 413, type: "request_too_large" },
	])(
		"returns an upstream $status as HTTP $status before the stream",
		async ({ status, type }) => {
			await seedAnthropicKey();
			const spy = mockAnthropicUpstream(() =>
				Response.json(
					{
						type: "error",
						error: {
							type,
							message: "upstream rejected the request",
							details: { error_code: "example_code" },
						},
					},
					{ status },
				),
			);
			try {
				const res = await postMessages("/v1/messages", { stream: true });
				expect(res.status).toBe(status);
				expect(res.headers.get("content-type")).toContain("application/json");
				expect(await res.json()).toEqual({
					type: "error",
					error: {
						type,
						message: "upstream rejected the request",
						details: { error_code: "example_code" },
					},
				});
			} finally {
				spy.mockRestore();
			}
		},
	);

	test("an error event that opens the upstream stream keeps its status and details", async () => {
		await seedAnthropicKey();
		const spy = mockAnthropicUpstream(
			() =>
				new Response(
					`event: error\ndata: ${JSON.stringify({
						type: "error",
						error: {
							type: "invalid_request_error",
							message: "rejected in stream",
							details: { error_code: "example_code" },
						},
					})}\n\n`,
					{ status: 200, headers: { "Content-Type": "text/event-stream" } },
				),
		);
		try {
			const res = await postMessages("/v1/messages", { stream: true });
			expect(res.status).toBe(400);
			const json = await res.json();
			expect(json.type).toBe("error");
			expect(json.error.type).toBe("invalid_request_error");
			expect(json.error.details).toEqual({ error_code: "example_code" });
		} finally {
			spy.mockRestore();
		}
	});

	test("a gateway 4xx on a streaming request is a plain HTTP error", async () => {
		const res = await app.request("/v1/messages", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer not-a-real-token",
			},
			body: JSON.stringify({
				model: "anthropic/claude-opus-4-8",
				max_tokens: 64,
				stream: true,
				messages: [{ role: "user", content: "Hello" }],
			}),
		});
		expect(res.status).toBe(401);
		const json = await res.json();
		expect(json.type).toBe("error");
		expect(json.error.type).toBe("authentication_error");
	});

	test("an upstream 5xx still arrives as a streamed error event", async () => {
		await seedAnthropicKey();
		const spy = mockAnthropicUpstream(() =>
			Response.json(
				{
					type: "error",
					error: { type: "api_error", message: "internal failure" },
				},
				{ status: 500 },
			),
		);
		try {
			const res = await postMessages("/v1/messages", { stream: true });
			expect(res.status).toBe(200);
			const text = await res.text();
			expect(text).toContain("event: error");
			expect(text).toContain("event: message_stop");
			expect(text).not.toContain("llmgateway_http_status");
		} finally {
			spy.mockRestore();
		}
	});

	test("/v1/chat/completions streams keep the upstream 4xx as an error event", async () => {
		await seedAnthropicKey();
		const spy = mockAnthropicUpstream(() =>
			Response.json(
				{
					type: "error",
					error: {
						type: "invalid_request_error",
						message: "upstream rejected the request",
					},
				},
				{ status: 400 },
			),
		);
		try {
			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
					"x-no-fallback": "true",
				},
				body: JSON.stringify({
					model: "anthropic/claude-opus-4-8",
					max_tokens: 64,
					stream: true,
					messages: [{ role: "user", content: "Hello" }],
				}),
			});
			expect(res.status).toBe(200);
			const text = await res.text();
			expect(text).toContain("event: error");
			expect(text).toContain("upstream rejected the request");
			// The internal status marker only travels on the /v1/messages hop.
			expect(text).not.toContain("llmgateway_http_status");
		} finally {
			spy.mockRestore();
		}
	});
});
