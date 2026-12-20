import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { resetKeyHealth } from "@/lib/api-key-health.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { clearCache, waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

// Pins routing for requests that use no opt-in routing field. The snapshot was
// recorded on main before ordered model fallback and routing targets landed;
// any change to it is a change to existing routing.

type Reply = (call: UpstreamCall) => Response | Promise<Response>;

interface UpstreamCall {
	key: string;
	path: string;
	model: unknown;
	stream: unknown;
	fields: string[];
}

const VOLATILE_HEADER =
	/^(date|x-request-id|x-llmgateway-request-id|server-timing|traceparent|x-trace-id|x-log-id|x-ratelimit-reset)$/i;

function success(call: UpstreamCall) {
	if (call.path.endsWith("/messages")) {
		return anthropicSuccess(call);
	}
	if (call.stream) {
		const chunk = (delta: object, finish: string | null) => ({
			id: "chatcmpl-baseline",
			object: "chat.completion.chunk",
			created: 1,
			model: call.model,
			choices: [{ index: 0, delta, finish_reason: finish }],
		});
		const events = [
			chunk({ role: "assistant", content: "hello" }, null),
			{
				...chunk({}, "stop"),
				usage: { prompt_tokens: 13, completion_tokens: 7, total_tokens: 20 },
			},
		];
		return new Response(
			events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
				"data: [DONE]\n\n",
			{ headers: { "Content-Type": "text/event-stream" } },
		);
	}
	return Response.json({
		id: "chatcmpl-baseline",
		object: "chat.completion",
		created: 1,
		model: call.model,
		choices: [
			{
				index: 0,
				message: { role: "assistant", content: "hello" },
				finish_reason: "stop",
			},
		],
		usage: { prompt_tokens: 13, completion_tokens: 7, total_tokens: 20 },
	});
}

function anthropicSuccess(call: UpstreamCall) {
	const message = {
		id: "msg_baseline",
		type: "message",
		role: "assistant",
		model: call.model,
		content: [{ type: "text", text: "hello" }],
		stop_reason: "end_turn",
		stop_sequence: null,
		usage: { input_tokens: 13, output_tokens: 7 },
	};
	if (!call.stream) {
		return Response.json(message);
	}
	const events: [string, object][] = [
		[
			"message_start",
			{
				type: "message_start",
				message: { ...message, content: [], stop_reason: null },
			},
		],
		[
			"content_block_start",
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "text", text: "" },
			},
		],
		[
			"content_block_delta",
			{
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "hello" },
			},
		],
		["content_block_stop", { type: "content_block_stop", index: 0 }],
		[
			"message_delta",
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 7 },
			},
		],
		["message_stop", { type: "message_stop" }],
	];
	return new Response(
		events
			.map(
				([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
			)
			.join(""),
		{ headers: { "Content-Type": "text/event-stream" } },
	);
}

function failure(status: number, message = "Service unavailable") {
	return () => Response.json({ error: { message } }, { status });
}

function resetError(): never {
	throw Object.assign(new TypeError("fetch failed"), {
		cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
	});
}

function failFirst(fail: Reply): Reply {
	let failed = false;
	return (call) => {
		if (!failed) {
			failed = true;
			return fail(call);
		}
		return success(call);
	};
}

function stripIds(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(stripIds);
	}
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value)
				.filter(
					([key]) =>
						!/^(id|created|request_id|requestId|log_id|logId|trace_id|duration|latency|time_to_first_token|timeToFirstToken)$/i.test(
							key,
						),
				)
				.map(([key, inner]) => [key, stripIds(inner)]),
		);
	}
	return value;
}

async function readResponse(res: Response) {
	const headers = Object.fromEntries(
		[...res.headers.entries()]
			.filter(([name]) => !VOLATILE_HEADER.test(name))
			.sort(([a], [b]) => a.localeCompare(b)),
	);
	const text = await res.text();
	let body: unknown;
	if (res.headers.get("content-type")?.includes("text/event-stream")) {
		body = text
			.split("\n\n")
			.filter((frame) => frame.trim() && !frame.startsWith(":"))
			.map((frame) => {
				const event = /^event: (.*)$/m.exec(frame)?.[1] ?? "message";
				const data = /^data: (.*)$/m.exec(frame)?.[1] ?? "";
				try {
					return { event, data: stripIds(JSON.parse(data)) };
				} catch {
					return { event, data };
				}
			});
	} else {
		try {
			body = stripIds(JSON.parse(text));
		} catch {
			body = text;
		}
	}
	return { status: res.status, headers, body };
}

describe("existing routing is unchanged", () => {
	const harness = createGatewayApiTestHarness();
	let calls: UpstreamCall[];
	let reply: Reply;

	async function addProvider(provider: string, id = `baseline-${provider}`) {
		await db.insert(tables.providerKey).values({
			id,
			provider,
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
			...encryptProviderKeyForStorage(`${id}-token`, id, "org-id"),
		});
	}

	beforeEach(async () => {
		resetKeyHealth();
		await db.insert(tables.apiKey).values({
			id: "baseline-key",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			createdBy: "user-id",
			description: "Routing baseline",
		});
		for (const provider of ["openai", "anthropic", "novita", "together-ai"]) {
			await addProvider(provider);
		}
		calls = [];
		reply = success;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(
				typeof input === "string" || input instanceof URL ? input : input.url,
			);
			const headers = new Headers(init?.headers);
			const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			const call = {
				key:
					/baseline-[a-z0-9-]+/.exec(
						headers.get("authorization") ?? headers.get("x-api-key") ?? "",
					)?.[0] ?? "unknown",
				path: url.pathname,
				model: body.model,
				stream: body.stream ?? false,
				fields: Object.keys(body).sort(),
			};
			calls.push(call);
			return await reply(call);
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetKeyHealth();
	});

	async function trace(
		body: Record<string, unknown>,
		headers: Record<string, string> = {},
	) {
		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				Authorization: "Bearer test-token",
				"Content-Type": "application/json",
				...headers,
			},
			body: JSON.stringify({
				messages: [{ role: "user", content: "Hello" }],
				...body,
			}),
		});
		const response = await readResponse(res);
		// Logs written in the same millisecond have no reliable order, so sort
		// them by content; `upstream` keeps the attempt order.
		const entries = (await waitForLogs(1))
			.map((log) => ({
				id: log.id,
				retriedByLogId: log.retriedByLogId,
				entry: {
					requestedModel: log.requestedModel,
					requestedProvider: log.requestedProvider,
					usedModel: log.usedModel,
					usedProvider: log.usedProvider,
					usedModelMapping: log.usedModelMapping,
					retried: log.retried,
					hasError: log.hasError,
					unifiedFinishReason: log.unifiedFinishReason,
					finishReason: log.finishReason,
					cost: log.cost,
					inputCost: log.inputCost,
					outputCost: log.outputCost,
					cached: log.cached,
					streamed: log.streamed,
					routing: log.routingMetadata
						? {
								selectionReason: log.routingMetadata.selectionReason,
								availableProviders: log.routingMetadata.availableProviders,
								selectedProvider: log.routingMetadata.selectedProvider,
								noFallback: log.routingMetadata.noFallback,
								originalProvider: log.routingMetadata.originalProvider,
								scores: log.routingMetadata.providerScores?.map((score) => ({
									providerId: score.providerId,
									region: score.region,
									score: score.score,
									price: score.price,
									priority: score.priority,
									failed: score.failed,
									rate_limited: score.rate_limited,
								})),
								attempts: log.routingMetadata.routing?.map((attempt) => ({
									provider: attempt.provider,
									model: attempt.model,
									status_code: attempt.status_code,
									error_type: attempt.error_type,
									succeeded: attempt.succeeded,
								})),
							}
						: null,
				},
			}))
			.sort((a, b) =>
				JSON.stringify(a.entry).localeCompare(JSON.stringify(b.entry)),
			);
		const ids = new Map(entries.map((log, index) => [log.id, index]));
		return {
			upstream: calls,
			response,
			logs: entries.map(({ retriedByLogId, entry }) => ({
				...entry,
				retriedBy: retriedByLogId === null ? null : ids.get(retriedByLogId),
			})),
		};
	}

	test.each([
		["plain model", { model: "gpt-4o-mini" }],
		["plain model, streaming", { model: "gpt-4o-mini", stream: true }],
		["provider-prefixed model", { model: "openai/gpt-4o-mini" }],
		[
			"provider-prefixed model, streaming",
			{ model: "openai/gpt-4o-mini", stream: true },
		],
		["multi-provider model", { model: "glm-4.7" }],
		["pinned provider", { model: "together-ai/glm-4.7" }],
		["auto", { model: "auto" }],
		["auto, streaming", { model: "auto", stream: true }],
		["anthropic model", { model: "claude-haiku-4-5" }],
	])("success: %s", async (_name, body) => {
		expect(await trace(body)).toMatchSnapshot();
	});

	test.each([false, true])("success: smart (stream: %s)", async (stream) => {
		await db
			.update(tables.project)
			.set({
				smartRoutingConfig: {
					classifier: "none",
					models: ["gpt-4o-mini", "glm-4.7"],
				},
			})
			.where(eq(tables.project.id, "project-id"));
		expect(await trace({ model: "smart", stream })).toMatchSnapshot();
	});

	test.each([
		["503 then provider fallback", failFirst(failure(503)), {}],
		[
			"503 then provider fallback, streaming",
			failFirst(failure(503)),
			{ stream: true },
		],
		["connection reset then provider fallback", failFirst(resetError), {}],
		[
			"connection reset then provider fallback, streaming",
			failFirst(resetError),
			{ stream: true },
		],
		["every provider fails", failure(503), {}],
		["every provider fails, streaming", failure(503), { stream: true }],
		["client error is not retried", failure(400, "Invalid request"), {}],
		["rate limit", failure(429, "Rate limit exceeded"), {}],
	] satisfies [string, Reply, Record<string, unknown>][])(
		"fallback: %s",
		async (_name, fail, extra) => {
			reply = fail;
			expect(await trace({ model: "glm-4.7", ...extra })).toMatchSnapshot();
		},
	);

	test("fallback: x-no-fallback keeps the first provider", async () => {
		reply = failure(503);
		expect(
			await trace({ model: "glm-4.7" }, { "x-no-fallback": "true" }),
		).toMatchSnapshot();
	});

	test("fallback: next provider becomes rate limited during the attempt", async () => {
		reply = async () => {
			if (calls.length === 1) {
				await db.insert(tables.rateLimit).values({
					id: "baseline-limit",
					organizationId: "org-id",
					provider: "novita",
					model: "glm-4.7",
					maxRpm: 0,
					mode: "lax",
				});
				await clearCache();
			}
			return failure(503)();
		};
		expect(await trace({ model: "glm-4.7" })).toMatchSnapshot();
	});

	test("fallback: next provider loses its key during the attempt", async () => {
		reply = async () => {
			if (calls.length === 1) {
				await db
					.update(tables.providerKey)
					.set({ allowedModels: ["other-model"] })
					.where(eq(tables.providerKey.id, "baseline-novita"));
				await clearCache();
			}
			return failure(503)();
		};
		expect(await trace({ model: "glm-4.7" })).toMatchSnapshot();
	});

	test("fallback: second key on the fallback provider", async () => {
		await addProvider("together-ai", "baseline-together-ai-2");
		await addProvider("novita", "baseline-novita-2");
		reply = (call) => (calls.length < 4 ? failure(503)() : success(call));
		expect(await trace({ model: "glm-4.7" })).toMatchSnapshot();
	});

	test.each([
		["503", failure(503)],
		["429", failure(429, "Rate limit exceeded")],
		["connection reset", resetError],
	] satisfies [string, Reply][])(
		"fallback: second key for the same provider after %s",
		async (_name, fail) => {
			await addProvider("together-ai", "baseline-together-ai-2");
			reply = failFirst(fail);
			expect(await trace({ model: "together-ai/glm-4.7" })).toMatchSnapshot();
		},
	);

	test("fallback: pinned provider failure", async () => {
		reply = failFirst(failure(503));
		expect(await trace({ model: "together-ai/glm-4.7" })).toMatchSnapshot();
	});
});
