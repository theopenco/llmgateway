import { beforeEach, describe, expect, it, vi } from "vitest";

import { CodedHTTPException } from "@/lib/error-response.js";

import { PROJECT_USAGE_LIMIT_ERROR_CODE } from "@llmgateway/shared/batch";

import { responses } from "./responses.js";

const mocks = vi.hoisted(() => ({
	appRequest: vi.fn(),
	assertProjectWithinBudget: vi.fn(),
	findOrganizationById: vi.fn(),
	storeResponse: vi.fn(),
}));

vi.mock("@/app.js", () => ({
	app: { request: mocks.appRequest },
}));

vi.mock("@/lib/api-key-usage-limits.js", () => ({
	assertApiKeyWithinUsageLimits: vi.fn(),
	assertMemberProjectAccess: vi.fn(),
	assertMemberWithinBudget: vi.fn(),
	assertProjectWithinBudget: mocks.assertProjectWithinBudget,
}));

vi.mock("@/lib/cached-queries.js", () => ({
	findApiKeyByToken: vi.fn().mockResolvedValue({
		id: "key_test",
		projectId: "project_test",
		createdBy: "user_test",
		status: "active",
	}),
	findProjectById: vi.fn().mockResolvedValue({
		id: "project_test",
		organizationId: "org_test",
	}),
	findOrganizationById: mocks.findOrganizationById,
}));

vi.mock("@/lib/organization-access.js", () => ({
	getOrganizationBlockReason: vi.fn().mockReturnValue(null),
}));

vi.mock("@/lib/responses-context.js", () => ({
	deleteResponsesContext: vi.fn(),
	setResponsesContext: vi.fn(),
}));

vi.mock("./tools/response-state.js", () => ({
	getStoredResponse: vi.fn(),
	resolveItemReferences: vi.fn(async (items) => items),
	storeResponse: mocks.storeResponse,
}));

describe("responses streaming lifecycle", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.findOrganizationById.mockResolvedValue({
			id: "org_test",
			plan: "enterprise",
			status: "active",
		});
	});

	it.each([
		{ path: "/", noFallback: "true" },
		{ path: "/", noFallback: "false" },
		{ path: "/", noFallback: undefined },
		{ path: "/compact", noFallback: "true" },
		{ path: "/compact", noFallback: "false" },
		{ path: "/compact", noFallback: undefined },
	])(
		"preserves x-no-fallback=$noFallback on $path",
		async ({ path, noFallback }) => {
			mocks.appRequest.mockResolvedValue(
				Response.json(
					{ error: { message: "Upstream unavailable" } },
					{ status: 503 },
				),
			);
			const headers = new Headers({
				authorization: "Bearer test-token",
				"content-type": "application/json",
			});
			if (noFallback !== undefined) {
				headers.set("X-No-Fallback", noFallback);
			}

			const response = await responses.request(path, {
				method: "POST",
				headers,
				body: JSON.stringify({
					model: "aws-mantle/gpt-6-astra:us-west-2",
					input: "hello",
					store: false,
				}),
			});

			expect(response.status).toBe(503);
			expect(mocks.appRequest).toHaveBeenCalledOnce();
			const forwardedHeaders = new Headers(
				mocks.appRequest.mock.calls[0]![1].headers,
			);
			expect(forwardedHeaders.get("x-no-fallback")).toBe(noFallback ?? null);
		},
	);

	it.each(["/", "/compact"])(
		"returns the project budget code on %s",
		async (path) => {
			mocks.assertProjectWithinBudget.mockRejectedValueOnce(
				new CodedHTTPException(401, {
					message: "Unauthorized: LLMGateway project reached its usage limit.",
					code: PROJECT_USAGE_LIMIT_ERROR_CODE,
				}),
			);

			const response = await responses.request(path, {
				method: "POST",
				headers: {
					authorization: "Bearer test-token",
					"content-type": "application/json",
				},
				body: JSON.stringify({ model: "gpt-4o-mini", input: "hello" }),
			});

			expect(response.status).toBe(401);
			expect((await response.json()).error.code).toBe(
				PROJECT_USAGE_LIMIT_ERROR_CODE,
			);
			expect(mocks.appRequest).not.toHaveBeenCalled();
		},
	);

	it("emits response.created before an early response.failed", async () => {
		mocks.appRequest.mockResolvedValue(
			new Response(
				new ReadableStream({
					pull() {
						throw new Error("stream failed before first chunk");
					},
				}),
				{ status: 200 },
			),
		);

		const response = await responses.request("/", {
			method: "POST",
			headers: {
				authorization: "Bearer test-token",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				model: "gpt-4o-mini",
				input: "hello",
				stream: true,
				store: false,
			}),
		});

		expect(response.status).toBe(200);
		const eventTypes = (await response.text())
			.split("\n")
			.filter((line) => line.startsWith("event: "))
			.map((line) => line.slice(7));
		expect(eventTypes).toEqual(["response.created", "response.failed"]);
	});

	describe("upstream errors in the chat stream", () => {
		const sseResponse = (body: string) =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode(body));
						controller.close();
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		const chunk = (delta: Record<string, unknown>, finishReason?: string) =>
			`data: ${JSON.stringify({
				id: "chatcmpl_test",
				object: "chat.completion.chunk",
				created: 1,
				model: "deepseek/deepseek-v4.1-flash",
				choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
			})}\n\n`;
		const errorEvent = (error: Record<string, unknown>) =>
			`event: error\ndata: ${JSON.stringify({ error })}\nid: 1\n\n`;
		const done = "event: done\ndata: [DONE]\nid: 2\n\n";
		const streamEvents = async (body: string) => {
			mocks.appRequest.mockResolvedValue(sseResponse(body));
			const response = await responses.request("/", {
				method: "POST",
				headers: {
					authorization: "Bearer test-token",
					"content-type": "application/json",
					"x-no-fallback": "true",
				},
				body: JSON.stringify({
					model: "deepseek/deepseek-v4.1-flash",
					input: "hello",
					stream: true,
				}),
			});
			expect(response.status).toBe(200);
			return (await response.text())
				.split("\n")
				.filter((line) => line.startsWith("data: "))
				.map((line) => JSON.parse(line.slice(6)));
		};

		it("ends with response.failed when the upstream rejects the request", async () => {
			const events = await streamEvents(
				errorEvent({
					message:
						"The `content[].thinking` in the thinking mode must be passed back to the API.",
					type: "client_error",
					param: null,
					code: "client_error",
				}) + done,
			);

			expect(events.map((event) => event.type)).toEqual([
				"response.created",
				"response.failed",
			]);
			expect(events[1].response).toMatchObject({
				status: "failed",
				output: [],
				error: {
					code: "invalid_prompt",
					message: expect.stringContaining("thinking mode"),
				},
			});
			expect(mocks.storeResponse).not.toHaveBeenCalled();
		});

		it("ends with response.failed when the upstream fails mid-stream", async () => {
			const events = await streamEvents(
				chunk({ role: "assistant", content: "Hel" }) +
					errorEvent({
						message: "Upstream provider timeout",
						type: "upstream_timeout",
						param: null,
						code: "timeout",
					}) +
					done,
			);

			const types = events.map((event) => event.type);
			expect(types).toContain("response.output_text.delta");
			expect(types).not.toContain("response.completed");
			expect(types.at(-1)).toBe("response.failed");
			expect(events.at(-1).response.error).toEqual({
				code: "server_error",
				message: "Upstream provider timeout",
			});
			expect(mocks.storeResponse).not.toHaveBeenCalled();
		});

		it("passes through rate limit codes", async () => {
			const events = await streamEvents(
				errorEvent({
					message: "Rate limit exceeded",
					type: "upstream_error",
					code: "rate_limit_exceeded",
				}) + done,
			);

			expect(events.at(-1).response.error.code).toBe("rate_limit_exceeded");
		});

		it("ends with response.failed when the stream ends without [DONE]", async () => {
			const events = await streamEvents(
				chunk({ role: "assistant", content: "Hel" }),
			);

			expect(events.at(-1)).toMatchObject({
				type: "response.failed",
				response: { status: "failed", error: { code: "server_error" } },
			});
		});

		it("still completes a successful stream", async () => {
			const events = await streamEvents(
				chunk({ role: "assistant", content: "Hello" }) +
					chunk({}, "stop") +
					done,
			);

			expect(events.at(-1)).toMatchObject({
				type: "response.completed",
				response: { status: "completed", error: null },
			});
			expect(mocks.storeResponse).toHaveBeenCalledOnce();
		});
	});

	it("rejects Responses API storage while ZDR is active", async () => {
		mocks.findOrganizationById.mockResolvedValue({
			id: "org_test",
			plan: "enterprise",
			status: "active",
			providerCompliancePolicy: {
				enabled: true,
				zeroDataRetention: true,
			},
		});
		const response = await responses.request("/", {
			method: "POST",
			headers: {
				authorization: "Bearer test-token",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				model: "gpt-4o-mini",
				input: "hello",
				store: true,
			}),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: {
				code: "zdr_storage_conflict",
				message: expect.stringContaining("Set store to false"),
			},
		});
		expect(mocks.appRequest).not.toHaveBeenCalled();
		expect(mocks.storeResponse).not.toHaveBeenCalled();
	});

	it("forwards parallel_tool_calls and tool strict to the chat request", async () => {
		mocks.appRequest.mockResolvedValue(
			Response.json({
				id: "chatcmpl_test",
				object: "chat.completion",
				created: 1,
				model: "openai/gpt-4o-mini",
				choices: [
					{
						index: 0,
						message: { role: "assistant", content: "ok" },
						finish_reason: "stop",
					},
				],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			}),
		);

		const response = await responses.request("/", {
			method: "POST",
			headers: {
				authorization: "Bearer test-token",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				model: "gpt-4o-mini",
				input: "Weather in Paris and Rome?",
				store: false,
				parallel_tool_calls: false,
				tools: [
					{
						type: "function",
						name: "get_weather",
						parameters: { type: "object", properties: {} },
						strict: true,
					},
				],
			}),
		});

		expect(response.status).toBe(200);
		const chatBody = JSON.parse(mocks.appRequest.mock.calls[0]![1].body);
		expect(chatBody.parallel_tool_calls).toBe(false);
		expect(chatBody.tools[0].function.strict).toBe(true);
	});

	it("does not store compacted Responses state while ZDR is active", async () => {
		mocks.findOrganizationById.mockResolvedValue({
			id: "org_test",
			plan: "enterprise",
			status: "active",
			providerCompliancePolicy: {
				enabled: true,
				zeroDataRetention: true,
			},
		});
		mocks.appRequest.mockResolvedValue(
			Response.json({
				id: "chatcmpl_test",
				object: "chat.completion",
				created: 1,
				model: "openai/gpt-4o-mini",
				choices: [
					{
						index: 0,
						message: { role: "assistant", content: "Summary" },
						finish_reason: "stop",
					},
				],
				usage: {
					prompt_tokens: 1,
					completion_tokens: 1,
					total_tokens: 2,
				},
			}),
		);

		const response = await responses.request("/compact", {
			method: "POST",
			headers: {
				authorization: "Bearer test-token",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				model: "gpt-4o-mini",
				input: "Compact this conversation",
			}),
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			object: "response.compaction",
		});
		expect(mocks.storeResponse).not.toHaveBeenCalled();
	});
});

describe("responses header passthrough", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.findOrganizationById.mockResolvedValue({
			id: "org_test",
			plan: "enterprise",
			status: "active",
		});
	});

	it("forwards cache/session headers and copies x-llmgateway-cache back", async () => {
		mocks.appRequest.mockResolvedValue(
			new Response(
				JSON.stringify({
					id: "chatcmpl_test",
					object: "chat.completion",
					created: 1,
					model: "gpt-4o-mini",
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: "hi" },
							finish_reason: "stop",
						},
					],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				}),
				{
					status: 200,
					headers: {
						"content-type": "application/json",
						"x-llmgateway-cache": "HIT",
					},
				},
			),
		);

		const response = await responses.request("/", {
			method: "POST",
			headers: {
				authorization: "Bearer test-token",
				"content-type": "application/json",
				"x-no-cache": "true",
				"x-no-fallback": "true",
				"x-session-id": "session-abc",
				"x-session-affinity": "session-abc",
				session_id: "session-abc",
			},
			body: JSON.stringify({
				model: "gpt-4o-mini",
				input: "hello",
				store: false,
			}),
		});

		expect(response.status).toBe(200);
		expect(response.headers.get("x-llmgateway-cache")).toBe("HIT");

		const [, init] = mocks.appRequest.mock.calls.at(-1) as [
			string,
			{ headers: Record<string, string> },
		];
		expect(init.headers["x-no-cache"]).toBe("true");
		expect(init.headers["x-no-fallback"]).toBe("true");
		expect(init.headers["x-session-id"]).toBe("session-abc");
		expect(init.headers["x-session-affinity"]).toBe("session-abc");
		expect(init.headers["session_id"]).toBe("session-abc");
	});

	it("copies x-llmgateway-cache back on the streaming lane", async () => {
		mocks.appRequest.mockResolvedValue(
			new Response(
				new ReadableStream({
					start(controller) {
						controller.close();
					},
				}),
				{
					status: 200,
					headers: {
						"content-type": "text/event-stream",
						"x-llmgateway-cache": "HIT",
					},
				},
			),
		);

		const response = await responses.request("/", {
			method: "POST",
			headers: {
				authorization: "Bearer test-token",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				model: "gpt-4o-mini",
				input: "hello",
				stream: true,
				store: false,
			}),
		});

		expect(response.status).toBe(200);
		expect(response.headers.get("x-llmgateway-cache")).toBe("HIT");
		await response.text();
	});

	it("omits opt-out headers the caller did not send", async () => {
		mocks.appRequest.mockResolvedValue(
			new Response(
				JSON.stringify({
					id: "chatcmpl_test",
					object: "chat.completion",
					created: 1,
					model: "gpt-4o-mini",
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: "hi" },
							finish_reason: "stop",
						},
					],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);

		const response = await responses.request("/", {
			method: "POST",
			headers: {
				authorization: "Bearer test-token",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				model: "gpt-4o-mini",
				input: "hello",
				store: false,
			}),
		});

		expect(response.status).toBe(200);
		expect(response.headers.get("x-llmgateway-cache")).toBeNull();

		const [, init] = mocks.appRequest.mock.calls.at(-1) as [
			string,
			{ headers: Record<string, string> },
		];
		for (const header of [
			"x-no-cache",
			"x-no-fallback",
			"x-session-id",
			"x-session-affinity",
			"session_id",
			"session-id",
		]) {
			expect(header in init.headers).toBe(false);
		}
	});

	it("forwards cache/session headers and copies x-llmgateway-cache back on /compact", async () => {
		mocks.appRequest.mockResolvedValue(
			Response.json(
				{
					id: "chatcmpl_test",
					object: "chat.completion",
					created: 1,
					model: "gpt-4o-mini",
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: "Summary" },
							finish_reason: "stop",
						},
					],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				},
				{ headers: { "x-llmgateway-cache": "HIT" } },
			),
		);

		const response = await responses.request("/compact", {
			method: "POST",
			headers: {
				authorization: "Bearer test-token",
				"content-type": "application/json",
				"x-no-cache": "true",
				"session-id": "session-abc",
			},
			body: JSON.stringify({
				model: "gpt-4o-mini",
				input: "Compact this conversation",
			}),
		});

		expect(response.status).toBe(200);
		expect(response.headers.get("x-llmgateway-cache")).toBe("HIT");

		const [, init] = mocks.appRequest.mock.calls.at(-1) as [
			string,
			{ headers: Record<string, string> },
		];
		expect(init.headers["x-no-cache"]).toBe("true");
		expect(init.headers["session-id"]).toBe("session-abc");
	});
});

it.each(["/", "/compact"])(
	"preserves client safety metadata through %s",
	async (path) => {
		vi.clearAllMocks();
		mocks.findOrganizationById.mockResolvedValue({
			id: "org_test",
			plan: "enterprise",
			status: "active",
		});
		mocks.appRequest.mockResolvedValue(
			Response.json(
				{ error: { message: "Upstream unavailable" } },
				{ status: 503 },
			),
		);
		const response = await responses.request(path, {
			method: "POST",
			headers: {
				authorization: "Bearer test-token",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				model: "gpt-4o-mini",
				input: "hello",
				store: false,
				safety_identifier: "end-user",
			}),
		});
		expect(response.status).toBe(503);
		expect(
			JSON.parse(mocks.appRequest.mock.calls[0]![1].body).safety_identifier,
		).toBe("end-user");
	},
);
