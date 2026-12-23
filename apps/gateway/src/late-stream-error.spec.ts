import { createServer } from "node:http";

import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { getTrackedKeyMetrics, resetKeyHealth } from "./lib/api-key-health.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { overrideProviderPriorities } from "./test-utils/routing-priority.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

import type { Server, ServerResponse } from "node:http";

const rateLimit = {
	code: "rate_limit_exceeded",
	message: "Your requests have exceeded token rate limit.",
};

function lifecycle(type: string, instructions: string, extra = {}) {
	return {
		type,
		response: { id: "resp_1", object: "response", instructions, ...extra },
	};
}

const reasoningItem = {
	type: "response.output_item.added",
	output_index: 0,
	item: { type: "reasoning", id: "rs_1", summary: [] },
};

const partialText = { type: "response.output_text.delta", delta: "partial" };

const answer = [
	lifecycle("response.created", "short"),
	reasoningItem,
	{ type: "response.output_text.delta", delta: "recovered" },
	lifecycle("response.completed", "short", {
		status: "completed",
		usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 },
	}),
];

const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;

const wait = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

function failedAfter(instructions: string, ...between: unknown[]) {
	return [
		lifecycle("response.created", instructions),
		lifecycle("response.in_progress", instructions),
		...between,
		lifecycle("response.failed", instructions, { error: rateLimit }),
	];
}

type Reply = (res: ServerResponse) => void | Promise<void>;

function send(events: unknown[]): Reply {
	return (res) => {
		for (const event of events) {
			res.write(frame(event));
		}
		res.end();
	};
}

describe("provider errors late in the stream but before any output", () => {
	const harness = createGatewayApiTestHarness();
	let upstream: Server;
	let upstreamUrl = "";
	// One reply per upstream call, in order; the last one repeats.
	let replies: Reply[] = [];
	let usedKeys: string[] = [];

	beforeAll(async () => {
		upstream = createServer((req, res) => {
			req.resume();
			usedKeys.push(
				String(
					req.headers["api-key"] ??
						req.headers["x-api-key"] ??
						req.headers.authorization,
				).replace("Bearer ", ""),
			);
			res.writeHead(200, { "content-type": "text/event-stream" });
			const reply = replies.length > 1 ? replies.shift() : replies[0];
			void reply?.(res);
		});
		await new Promise<void>((resolve) => {
			upstream.listen(0, "127.0.0.1", resolve);
		});
		const address = upstream.address();
		if (!address || typeof address === "string") {
			throw new Error("expected a TCP address");
		}
		upstreamUrl = `http://127.0.0.1:${address.port}`;
	});

	afterAll(() => {
		upstream.closeAllConnections();
		upstream.close();
	});

	async function addKey(provider: string, name: string, baseUrl: string) {
		const id = `late-${name}`;
		await db.insert(tables.providerKey).values({
			id,
			...encryptProviderKeyForStorage(`test-${name}`, id, "org-id"),
			provider,
			organizationId: "org-id",
			baseUrl,
			options:
				provider === "azure"
					? { azure_deployment_type: "ai-foundry" as const }
					: null,
		});
	}

	beforeEach(async () => {
		resetKeyHealth();
		overrideProviderPriorities({ azure: 2 });
		replies = [];
		usedKeys = [];
		await db.insert(tables.apiKey).values({
			id: "token-id-late",
			...hashApiKeyForStorage("real-token-late"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await addKey("azure", "azure", upstreamUrl);
		await addKey("openai", "openai", harness.mockServerUrl);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		resetKeyHealth();
	});

	function request(
		body: Record<string, unknown> = {},
		{
			path = "/v1/chat/completions",
			headers = {},
			signal,
		}: {
			path?: string;
			headers?: Record<string, string>;
			signal?: AbortSignal;
		} = {},
	) {
		return app.request(path, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-late",
				...headers,
			},
			body: JSON.stringify({
				model: "gpt-5.5",
				stream: true,
				...(path === "/v1/responses"
					? { input: "hello" }
					: { messages: [{ role: "user", content: "hello" }] }),
				...(path === "/v1/messages" && { max_tokens: 1024 }),
				...body,
			}),
			signal,
		});
	}

	test.each<[string, unknown[], boolean]>([
		["small lifecycle events (control)", failedAfter("short"), false],
		["130 KB of echoed instructions", failedAfter("x".repeat(130_000)), false],
		["100 KB of echoed instructions", failedAfter("x".repeat(100_000)), false],
		[
			"a queued response",
			[lifecycle("response.queued", "short"), ...failedAfter("short")],
			false,
		],
		["a reasoning item", failedAfter("short", reasoningItem), false],
		[
			"a reasoning item, then an error event",
			[
				lifecycle("response.created", "short"),
				reasoningItem,
				{
					type: "error",
					error: { type: "server_error", code: "server_error", message: "x" },
				},
			],
			false,
		],
		[
			"a reasoning item, then a dropped connection",
			[lifecycle("response.created", "short"), reasoningItem],
			true,
		],
		[
			"an empty reasoning summary part",
			failedAfter("short", reasoningItem, {
				type: "response.reasoning_summary_part.added",
				part: { type: "summary_text", text: "" },
			}),
			false,
		],
		[
			"an empty reasoning summary that closes",
			failedAfter(
				"short",
				reasoningItem,
				{ type: "response.reasoning_summary_text.done", text: "" },
				{
					type: "response.reasoning_summary_part.done",
					part: { type: "summary_text", text: "" },
				},
			),
			false,
		],
		[
			"empty raw reasoning that closes",
			failedAfter("short", reasoningItem, {
				type: "response.reasoning_text.done",
				text: "",
			}),
			false,
		],
		[
			"a finished reasoning item without encrypted content",
			failedAfter("short", reasoningItem, {
				type: "response.output_item.done",
				item: { type: "reasoning", id: "rs_1", summary: [] },
			}),
			false,
		],
	])("falls back after %s", async (_name, events, cut) => {
		replies = [
			cut
				? async (res) => {
						events.forEach((event) => res.write(frame(event)));
						await wait(100);
						res.destroy();
					}
				: send(events),
		];
		const body = await (await request()).text();
		expect(body).toContain("Hello! I received your message");
		expect(body).not.toContain("event: error");

		const logs = await waitForLogs(2);
		expect(logs).toHaveLength(2);
		const failed = logs.find((log) => log.hasError);
		const served = logs.find((log) => !log.hasError);
		expect(failed).toMatchObject({
			usedProvider: "azure",
			retried: true,
			retriedByLogId: served?.id,
			promptTokens: null,
			completionTokens: null,
		});
		expect(Number(failed?.cost)).toBe(0);
		expect(served).toMatchObject({ usedProvider: "openai", retried: false });
		expect(Number(served?.cost)).toBeGreaterThan(0);
		expect(getTrackedKeyMetrics("late-azure", "gpt-5.5").totalRequests).toBe(1);
	});

	test("falls back on an error event split across chunks after a large echo", async () => {
		replies = [
			async (res) => {
				const text = failedAfter("x".repeat(100_000), reasoningItem)
					.map(frame)
					.join("");
				for (let i = 0; i < text.length; i += 30_000) {
					res.write(text.slice(i, i + 30_000));
					await wait(5);
				}
				res.end();
			},
		];
		const body = await (await request()).text();
		expect(body).toContain("Hello! I received your message");
		expect(body).not.toContain("event: error");
		await waitForLogs(2);
	});

	test.each(["/v1/chat/completions", "/v1/responses", "/v1/messages"])(
		"%s answers from the next provider",
		async (path) => {
			replies = [send(failedAfter("x".repeat(130_000), reasoningItem))];
			const res = await request({}, { path });
			expect(res.status).toBe(200);
			const body = await res.text();
			expect(body).toContain("Hello! I received your message");
			expect(body).not.toContain("rate_limit_exceeded");
			expect(usedKeys).toEqual(["test-azure"]);
			const logs = await waitForLogs(2);
			expect(logs.map((log) => log.retried).sort()).toEqual([false, true]);
		},
	);

	test("tries another key of the provider before another provider", async () => {
		await addKey("azure", "azure-2", upstreamUrl);
		replies = [
			send(
				failedAfter("short", reasoningItem).map((event) =>
					"response" in (event as object) &&
					(event as { type: string }).type === "response.failed"
						? lifecycle("response.failed", "short", {
								error: rateLimit,
								usage: {
									input_tokens: 9999,
									output_tokens: 9999,
									total_tokens: 19998,
								},
							})
						: event,
				),
			),
			send(answer),
		];
		const body = await (await request()).text();
		expect(body).toContain("recovered");
		expect(body).not.toContain("event: error");
		expect([...usedKeys].sort()).toEqual(["test-azure", "test-azure-2"]);

		const logs = await waitForLogs(2);
		expect(logs.map((log) => log.usedProvider)).toEqual(["azure", "azure"]);
		const failed = logs.find((log) => log.hasError);
		const served = logs.find((log) => !log.hasError);
		expect(Number(failed?.cost)).toBe(0);
		expect(failed?.retriedByLogId).toBe(served?.id);
		// Usage of the failed attempt does not reach the one that answered.
		expect(Number(served?.promptTokens)).toBe(11);
		expect(Number(served?.completionTokens)).toBe(7);
		expect(Number(served?.cost)).toBeGreaterThan(0);
		for (const key of usedKeys) {
			expect(
				getTrackedKeyMetrics(key.replace("test-", "late-"), "gpt-5.5")
					.totalRequests,
			).toBe(1);
		}
	});

	test.each<[string, unknown, string]>([
		["text", partialText, "partial"],
		[
			"visible reasoning text",
			{ type: "response.reasoning_summary_text.delta", delta: "thinking" },
			"thinking",
		],
		[
			"a refusal",
			{ type: "response.refusal.delta", delta: "cannot help" },
			"cannot help",
		],
		[
			"a tool call",
			{
				type: "response.output_item.added",
				output_index: 1,
				item: { type: "function_call", call_id: "call_1", name: "lookup" },
			},
			"lookup",
		],
		[
			"encrypted reasoning",
			{
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "reasoning",
					id: "rs_1",
					summary: [],
					encrypted_content: "opaque",
				},
			},
			"opaque",
		],
	])(
		"does not retry once %s reached the client",
		async (_name, event, seen) => {
			replies = [send(failedAfter("short", reasoningItem, event))];
			const body = await (await request()).text();
			expect(body).toContain(seen);
			expect(body).toContain("event: error");
			expect(body).not.toContain("Hello!");
			expect(usedKeys).toHaveLength(1);
			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0]).toMatchObject({ usedProvider: "azure", retried: false });
		},
	);

	test.each<[string, Record<string, unknown>, Record<string, string>]>([
		["a pinned provider", { model: "azure/gpt-5.5" }, {}],
		["X-No-Fallback", {}, { "x-no-fallback": "true" }],
	])("%s keeps the error on that provider", async (_name, body, headers) => {
		replies = [send(failedAfter("short", reasoningItem))];
		const text = await (await request(body, { headers })).text();
		expect(text).toContain("rate_limit_exceeded");
		expect(text.match(/event: error/g)).toHaveLength(1);
		expect(text.match(/\[DONE\]/g)).toHaveLength(1);
		expect(usedKeys).toEqual(["test-azure"]);
		const logs = await waitForLogs(1);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({ usedProvider: "azure", retried: false });
	});

	test("a timeout while reasoning is hidden stays a timeout for the client", async () => {
		vi.stubEnv("AI_STREAMING_TIMEOUT_MS", "500");
		replies = [
			(res) => {
				res.write(frame(lifecycle("response.created", "short")));
				res.write(frame(reasoningItem));
			},
		];
		const body = await (await request({ model: "azure/gpt-5.5" })).text();
		expect(body).toContain('"type":"upstream_timeout"');
		expect(body).toContain('"code":"timeout"');
		const logs = await waitForLogs(1);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({
			hasError: true,
			finishReason: "upstream_error",
			unifiedFinishReason: "upstream_error",
			retried: false,
		});
		expect(getTrackedKeyMetrics("late-azure", "gpt-5.5").totalRequests).toBe(1);
	});

	test("a timeout on the retry before any reasoning is still a timeout", async () => {
		vi.stubEnv("AI_STREAMING_TIMEOUT_MS", "500");
		await addKey("azure", "azure-2", upstreamUrl);
		replies = [
			(res) => {
				res.write(frame(lifecycle("response.created", "short")));
				res.write(frame(reasoningItem));
			},
			(res) => {
				res.write(frame(lifecycle("response.created", "short")));
			},
		];
		const body = await (await request({ model: "azure/gpt-5.5" })).text();
		expect(usedKeys).toHaveLength(2);
		expect(body).toContain('"type":"upstream_timeout"');
		expect(body).toContain('"code":"timeout"');
		expect(await waitForLogs(2)).toHaveLength(2);
	});

	test("a timeout reads as timeout_error on /v1/messages", async () => {
		vi.stubEnv("AI_STREAMING_TIMEOUT_MS", "500");
		replies = [
			(res) => {
				res.write(frame(lifecycle("response.created", "short")));
			},
		];
		const body = await (
			await request({ model: "azure/gpt-5.5" }, { path: "/v1/messages" })
		).text();
		expect(body).toContain('"type":"timeout_error"');
		expect(await waitForLogs(1)).toHaveLength(1);
	});

	test("a model chain still changes models on a timeout before any reasoning", async () => {
		vi.stubEnv("AI_STREAMING_TIMEOUT_MS", "500");
		replies = [
			(res) => {
				res.write(frame(lifecycle("response.created", "short")));
			},
		];
		const body = await (
			await request({ model: "azure/gpt-5.5", models: ["openai/gpt-4o-mini"] })
		).text();
		expect(body).toContain("Hello! I received your message");
		expect(usedKeys).toEqual(["test-azure"]);
		expect(await waitForLogs(2)).toHaveLength(2);
	});

	test("own keys only never fall back to a platform credential", async () => {
		await db
			.delete(tables.providerKey)
			.where(eq(tables.providerKey.id, "late-openai"));
		vi.stubEnv("LLM_OPENAI_API_KEY", "test-platform");
		vi.stubEnv("LLM_OPENAI_BASE_URL", upstreamUrl);
		replies = [send(failedAfter("short", reasoningItem))];
		const body = await (await request()).text();
		expect(body).toContain("rate_limit_exceeded");
		expect(usedKeys).toEqual(["test-azure"]);
		expect(await waitForLogs(1)).toHaveLength(1);
	});

	test.each([
		[
			"a content filter error",
			{
				code: "cyber_policy",
				message: "This content was flagged for possible cybersecurity risk.",
			},
			'"finish_reason":"content_filter"',
		],
		[
			"a blocked safety identifier",
			{ code: "identifier_blocked", message: "Identifier blocked" },
			"safety_identifier_blocked",
		],
	])(
		"%s after a reasoning item is not retried",
		async (_name, error, expected) => {
			replies = [
				send([
					lifecycle("response.created", "short"),
					reasoningItem,
					lifecycle("response.failed", "short", { error }),
				]),
			];
			const body = await (await request()).text();
			expect(body).toContain(expected);
			expect(body).not.toContain("Hello!");
			// A filter result ends as a normal finish, not as an error event.
			expect(body.includes("event: error")).toBe(
				!expected.includes("finish_reason"),
			);
			expect(usedKeys).toHaveLength(1);
			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0].retried).toBe(false);
		},
	);

	test("releases a held stream at the first text and times it from arrival", async () => {
		let finish = () => {};
		const read = new Promise<void>((resolve) => {
			finish = resolve;
		});
		replies = [
			async (res) => {
				res.write(frame(lifecycle("response.created", "short")));
				res.write(frame(reasoningItem));
				await wait(400);
				res.write(frame(partialText));
				// The rest waits until the client has the text.
				await read;
				res.end(frame(answer[answer.length - 1]));
			},
		];
		const res = await request();
		const reader = res.body!.getReader();
		const decoder = new TextDecoder();
		let body = "";
		while (!body.includes("partial")) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			body += decoder.decode(value, { stream: true });
		}
		expect(body).toContain("partial");
		finish();
		while (!(await reader.read()).done) {
			// drain
		}
		const [log] = await waitForLogs(1);
		expect(log.timeToFirstToken).toBeGreaterThanOrEqual(390);
		expect(log.timeToFirstToken).toBeLessThan(log.duration + 1);
	});

	// Leaves after the last reply's events, while its stream is still open, and
	// returns the logs. A number in the events is a pause in ms.
	async function cancelHeld(
		events: unknown[],
		{
			body = {},
			failFirst,
			readLate = false,
		}: {
			body?: Record<string, unknown>;
			failFirst?: unknown[];
			readLate?: boolean;
		} = {},
	) {
		let held = () => {};
		const holding = new Promise<void>((resolve) => {
			held = resolve;
		});
		let closed = () => {};
		const upstreamClosed = new Promise<void>((resolve) => {
			closed = resolve;
		});
		replies = [
			...(failFirst ? [send(failFirst)] : []),
			async (res) => {
				res.on("close", closed);
				for (const event of events) {
					if (typeof event === "number") {
						await wait(event);
					} else {
						res.write(typeof event === "string" ? event : frame(event));
					}
				}
				await wait(150);
				held();
			},
		];
		const abort = new AbortController();
		const res = await request(body, { signal: abort.signal });
		const read = () => res.text().catch(() => "");
		const text = readLate ? null : read();
		await holding;
		abort.abort();
		await upstreamClosed;
		await (text ?? read());
		const count = failFirst ? 2 : 1;
		expect(usedKeys).toHaveLength(count);
		const logs = await waitForLogs(count);
		expect(logs).toHaveLength(count);
		const canceled = logs.find((log) => log.canceled);
		if (!canceled) {
			throw new Error("expected a canceled log");
		}
		expect(canceled).toMatchObject({
			finishReason: "canceled",
			hasError: false,
			retried: false,
		});
		return { canceled, failed: logs.find((log) => !log.canceled) };
	}

	const estimatedBill = {
		cachedTokens: null,
		cacheWriteTokens: null,
		cacheWrite5mTokens: null,
		cacheWrite1hTokens: null,
	};

	test("a client disconnect while the stream is held cancels the upstream call", async () => {
		const { canceled } = await cancelHeld([
			lifecycle("response.created", "short"),
			reasoningItem,
		]);
		// No usage was reported, so the bill is the estimated prompt.
		expect(canceled).toMatchObject({
			...estimatedBill,
			completionTokens: null,
			totalTokens: canceled.promptTokens,
		});
		expect(Number(canceled.promptTokens)).toBeGreaterThan(0);
		expect(Number(canceled.promptTokens)).toBeLessThan(50);
		expect(canceled.cost).toBeCloseTo(Number(canceled.promptTokens) * 5e-6, 10);
	});

	test.each<[string, unknown[]]>([
		["a reasoning item", [reasoningItem]],
		["a queued response", [lifecycle("response.queued", "short")]],
		[
			"300 KB of echoed instructions",
			[lifecycle("response.in_progress", "x".repeat(300_000))],
		],
		// One event still arriving, such as a large inline image.
		["300 KB of an unfinished event", [`data: {"x":"${"x".repeat(300_000)}`]],
	])("a disconnect after %s does not bill a search", async (_name, events) => {
		await db
			.update(tables.providerKey)
			.set({ baseUrl: upstreamUrl })
			.where(eq(tables.providerKey.id, "late-openai"));
		const { canceled } = await cancelHeld(
			[lifecycle("response.created", "short"), ...events],
			{
				body: { model: "openai/gpt-5.5", tools: [{ type: "web_search" }] },
			},
		);
		expect(canceled.webSearchCost ?? 0).toBe(0);
		expect(canceled.cost).toBeCloseTo(Number(canceled.promptTokens) * 5e-6, 10);
	});

	describe("Anthropic disconnects", () => {
		const claude = { body: { model: "anthropic/claude-opus-4-8" } };
		const messageStart = (usage: Record<string, unknown>) => ({
			type: "message_start",
			message: { id: "msg_1", usage },
		});
		const cachedStart = messageStart({
			input_tokens: 5,
			cache_read_input_tokens: 100_000,
			cache_creation_input_tokens: 2000,
			cache_creation: {
				ephemeral_5m_input_tokens: 500,
				ephemeral_1h_input_tokens: 1500,
			},
			output_tokens: 1,
		});
		const block = (type: string) => ({
			type: "content_block_start",
			index: 0,
			content_block: { type, [type]: "" },
		});
		const reportedBill = {
			promptTokens: "102005",
			completionTokens: "1",
			totalTokens: "102006",
			cachedTokens: "100000",
			cacheWriteTokens: "2000",
			cacheWrite5mTokens: "500",
			cacheWrite1hTokens: "1500",
			estimatedCost: false,
		};
		// Per token: input 5e-6, cache read 5e-7, 5m write 6.25e-6, 1h write
		// 1e-5, output 2.5e-5.
		const expectReportedCost = (
			log: Awaited<ReturnType<typeof waitForLogs>>[0],
		) => {
			expect(log).toMatchObject(reportedBill);
			expect(log.cachedInputCost).toBeCloseTo(0.05, 10);
			expect(log.cacheWriteInputCost).toBeCloseTo(0.018125, 10);
			expect(log.cost).toBeCloseTo(0.068175, 10);
			expect(Number(log.dataStorageCost)).toBeGreaterThan(0);
		};
		const failedFirst = [
			messageStart({
				input_tokens: 900_000,
				cache_read_input_tokens: 900_000,
				output_tokens: 1,
			}),
			block("thinking"),
			{
				type: "error",
				error: { type: "overloaded_error", message: "Overloaded" },
			},
		];

		beforeEach(async () => {
			await addKey("anthropic", "anthropic", upstreamUrl);
			await addKey("anthropic", "anthropic-2", upstreamUrl);
		});

		test.each([
			["thinking", false],
			["text", false],
			["thinking", true],
			["text", true],
		])(
			"bills the reported usage after a %s block opens (closed: %s)",
			async (type, closed) => {
				const { canceled } = await cancelHeld(
					[
						cachedStart,
						block(type),
						...(closed ? [{ type: "content_block_stop", index: 0 }] : []),
					],
					claude,
				);
				expectReportedCost(canceled);
			},
		);

		test.each([
			["azure-anthropic", "claude-opus-4-8"],
			["aws-bedrock", "claude-opus-5"],
		])("bills the usage %s reports", async (provider, model) => {
			await addKey(provider, provider, upstreamUrl);
			const { canceled } = await cancelHeld([cachedStart, block("thinking")], {
				body: { model: `${provider}/${model}` },
			});
			expect(canceled.usedProvider).toBe(provider);
			expectReportedCost(canceled);
		});

		test("does not bill a search the provider never reported", async () => {
			const { canceled } = await cancelHeld([cachedStart, block("thinking")], {
				body: { ...claude.body, tools: [{ type: "web_search" }] },
			});
			expect(canceled.webSearchCost ?? 0).toBe(0);
			expectReportedCost(canceled);
		});

		test("bills the reported usage in a model chain", async () => {
			const { canceled } = await cancelHeld([cachedStart, block("thinking")], {
				body: { ...claude.body, models: ["gpt-4o-mini"] },
			});
			expectReportedCost(canceled);
		});

		test("bills the reported usage before a block opens", async () => {
			const { canceled } = await cancelHeld([cachedStart], claude);
			expectReportedCost(canceled);
		});

		test("bills the estimate while nothing was reported", async () => {
			const { canceled } = await cancelHeld([{ type: "ping" }], claude);
			expect(canceled).toMatchObject({
				...estimatedBill,
				completionTokens: "0",
			});
			expect(canceled.cost).toBeCloseTo(
				Number(canceled.promptTokens) * 5e-6,
				10,
			);
		});

		const delta = (value: Record<string, unknown>) => ({
			type: "content_block_delta",
			index: 0,
			delta: value,
		});
		const longText = "word".repeat(1000);
		const text = delta({ type: "text_delta", text: longText });
		const finalUsage = {
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { output_tokens: 40 },
		};
		const outputPrice = 2.5e-5;
		// Prompt of cachedStart at its cache prices, plus the output.
		const expectBill = (
			log: Awaited<ReturnType<typeof waitForLogs>>[0],
			output: number,
		) => {
			expect(log).toMatchObject({
				...reportedBill,
				completionTokens: String(output),
				totalTokens: String(102_005 + output),
			});
			expect(log.cachedInputCost).toBeCloseTo(0.05, 10);
			const outputCost = output * outputPrice;
			expect(log.outputCost).toBeCloseTo(outputCost, 10);
			expect(log.cost).toBeCloseTo(0.06815 + outputCost, 10);
		};

		test("bills the final usage once the provider reported it", async () => {
			const { canceled } = await cancelHeld(
				[cachedStart, block("text"), text, finalUsage],
				claude,
			);
			expectBill(canceled, 40);
		});

		test("bills received final usage while the client reads slowly", async () => {
			const { canceled } = await cancelHeld(
				[cachedStart, block("text"), text, 100, text, 100, finalUsage],
				{ ...claude, readLate: true },
			);
			expectBill(canceled, 40);
		});

		test.each<[string, unknown[], number]>([
			["text", [block("text"), text], 1000],
			[
				"thinking",
				[
					block("thinking"),
					delta({ type: "thinking_delta", thinking: longText }),
				],
				1000,
			],
			[
				"a tool call",
				[
					{
						type: "content_block_start",
						index: 0,
						content_block: {
							type: "tool_use",
							id: "toolu_1",
							name: "save",
							input: {},
						},
					},
					delta({ type: "input_json_delta", partial_json: longText }),
				],
				1001,
			],
		])(
			"bills delivered %s above the opening output count",
			async (_name, events, output) => {
				const { canceled } = await cancelHeld([cachedStart, ...events], claude);
				expectBill(canceled, output);
			},
		);

		test("bills a running count plus later text of the second attempt only", async () => {
			const { canceled, failed } = await cancelHeld(
				[
					cachedStart,
					block("text"),
					text,
					{ type: "message_delta", delta: {}, usage: { output_tokens: 700 } },
					text,
				],
				{ ...claude, failFirst: failedFirst },
			);
			expectBill(canceled, 1700);
			expect(Number(failed?.cost)).toBe(0);
		});

		test("bills only the second attempt's usage after a failed first", async () => {
			const { canceled, failed } = await cancelHeld(
				[cachedStart, block("thinking")],
				{ ...claude, failFirst: failedFirst },
			);
			expectReportedCost(canceled);
			expect(failed).toMatchObject({
				retried: true,
				retriedByLogId: canceled.id,
				promptTokens: null,
				cachedTokens: null,
			});
			expect(Number(failed?.cost)).toBe(0);
		});

		test.each<[string, unknown[]]>([
			["no event", []],
			["a block without usage", [block("thinking")]],
		])(
			"never bills a failed attempt's usage: second attempt with %s",
			async (_name, events) => {
				const { canceled } = await cancelHeld(events, {
					...claude,
					failFirst: failedFirst,
				});
				expect(canceled).toMatchObject(estimatedBill);
				expect(Number(canceled.promptTokens)).toBeLessThan(50);
				expect(canceled.cost).toBeCloseTo(
					Number(canceled.promptTokens) * 5e-6,
					10,
				);
			},
		);
	});

	test("Gemini: a disconnect after the first event bills the reported usage", async () => {
		await addKey("google-ai-studio", "google", upstreamUrl);
		const { canceled } = await cancelHeld(
			[
				{
					candidates: [
						{
							content: { role: "model", parts: [{ text: "", thought: true }] },
						},
					],
					usageMetadata: {
						promptTokenCount: 5000,
						cachedContentTokenCount: 4000,
						thoughtsTokenCount: 10,
						totalTokenCount: 5010,
					},
				},
			],
			{ body: { model: "google-ai-studio/gemini-3.6-flash" } },
		);
		expect(canceled).toMatchObject({
			promptTokens: "5000",
			completionTokens: "10",
			cachedTokens: "4000",
		});
		expect(canceled.cost).toBeCloseTo(0.002175, 10);
	});

	const longText = "word".repeat(1000);

	// Usage of 5000 prompt tokens, 4000 of them cached and 100 tool-use tokens
	// outside both counts: 0.0021 for the prompt.
	const geminiChunk = (text: string, candidatesTokenCount?: number) => ({
		candidates: [{ content: { role: "model", parts: [{ text }] } }],
		...(candidatesTokenCount !== undefined && {
			usageMetadata: {
				promptTokenCount: 5000,
				cachedContentTokenCount: 4000,
				toolUsePromptTokenCount: 100,
				candidatesTokenCount,
				totalTokenCount: 5100 + candidatesTokenCount,
			},
		}),
	});

	test.each<[string, unknown[], number]>([
		["its own event", [geminiChunk(longText, 10)], 10],
		[
			"the output before it, plus an estimate of the text after it",
			[geminiChunk(longText, 700), geminiChunk(longText)],
			1700,
		],
	])(
		"Gemini: a mid-stream output count covers %s",
		async (_name, events, output) => {
			await addKey("google-ai-studio", "google", upstreamUrl);
			const { canceled } = await cancelHeld(events, {
				body: { model: "google-ai-studio/gemini-3.6-flash" },
			});
			expect(canceled).toMatchObject({
				promptTokens: "5000",
				completionTokens: String(output),
				totalTokens: String(5100 + output),
				cachedTokens: "4000",
			});
			const outputCost = output * 7.5e-6;
			expect(canceled.outputCost).toBeCloseTo(outputCost, 10);
			expect(canceled.cost).toBeCloseTo(0.0021 + outputCost, 10);
		},
	);

	describe("a provider with a running output count", () => {
		const chunk = (
			delta: Record<string, unknown>,
			completion?: number,
			reasoning = 0,
		) => ({
			id: "chatcmpl-1",
			object: "chat.completion.chunk",
			created: 1,
			model: "grok-4.6",
			choices: [{ index: 0, delta, finish_reason: null }],
			...(completion !== undefined && {
				usage: {
					prompt_tokens: 1000,
					completion_tokens: completion,
					total_tokens: 1000 + completion + reasoning,
					completion_tokens_details: { reasoning_tokens: reasoning },
				},
			}),
		});
		const text = { content: longText };

		test.each<[string, unknown[], Record<string, unknown>, number]>([
			["the count alone", [chunk(text, 700)], {}, 700],
			[
				"the count plus the text after it",
				[chunk(text, 700), chunk(text)],
				{},
				1700,
			],
			[
				"the latest count plus the text after it",
				[chunk(text, 700), chunk(text, 1400), chunk(text)],
				{},
				2400,
			],
			[
				"the count plus reasoning and a tool call after it",
				[
					chunk(text, 700),
					chunk({ reasoning_content: longText }),
					chunk({
						tool_calls: [
							{
								index: 0,
								id: "call_1",
								type: "function",
								function: { name: "save", arguments: longText },
							},
						],
					}),
				],
				{},
				2701,
			],
			[
				"counted reasoning plus the text after it",
				[chunk({ reasoning_content: longText }, 0, 600), chunk(text)],
				{},
				1600,
			],
			["delivered text next to a count of 0", [chunk(text, 0)], {}, 1000],
			[
				"the count plus text up to the sent max_tokens",
				[chunk(text, 700), chunk(text)],
				{ max_tokens: 900 },
				900,
			],
			[
				"the count above the sent max_tokens",
				[chunk(text, 700), chunk(text)],
				{ max_tokens: 500 },
				700,
			],
		])("bills %s", async (_name, events, body, output) => {
			await addKey("xai", "xai", upstreamUrl);
			const { canceled } = await cancelHeld(events, {
				body: { model: "xai/grok-4-6", ...body },
			});
			expect(canceled).toMatchObject({
				promptTokens: "1000",
				completionTokens: String(output),
				totalTokens: String(1000 + output),
			});
			const outputCost = output * 6e-6;
			expect(canceled.outputCost).toBeCloseTo(outputCost, 10);
			expect(canceled.cost).toBeCloseTo(0.002 + outputCost, 10);
		});
	});

	test("bills delivered reasoning and text when no usage was reported", async () => {
		const { canceled } = await cancelHeld([
			lifecycle("response.created", "short"),
			reasoningItem,
			{
				type: "response.reasoning_summary_text.delta",
				delta: "word".repeat(1000),
			},
			{ type: "response.output_text.delta", delta: "word".repeat(500) },
		]);
		expect(canceled).toMatchObject({ completionTokens: "1500" });
		const promptCost = Number(canceled.promptTokens) * 5e-6;
		expect(canceled.cost).toBeCloseTo(promptCost + 0.045, 10);
	});

	test("applies the model's output limit to each choice", async () => {
		await db
			.update(tables.providerKey)
			.set({ baseUrl: upstreamUrl })
			.where(eq(tables.providerKey.provider, "openai"));
		const choice = (index: number) => ({
			id: "chatcmpl-1",
			object: "chat.completion.chunk",
			created: 1,
			model: "gpt-4o",
			choices: [
				{ index, delta: { content: "x".repeat(60_000) }, finish_reason: null },
			],
		});
		const { canceled } = await cancelHeld([choice(0), choice(1)], {
			body: { model: "openai/gpt-4o", n: 2 },
		});
		expect(canceled.completionTokens).toBe("30000");
	});

	test("a model chain answers while reasoning and still tries the next provider", async () => {
		let fail = () => {};
		const answered = new Promise<void>((resolve) => {
			fail = resolve;
		});
		replies = [
			async (res) => {
				res.write(frame(lifecycle("response.created", "short")));
				res.write(frame(reasoningItem));
				// Fails only once the client has its headers, so keepalives can flow.
				await answered;
				res.end(
					frame(lifecycle("response.failed", "short", { error: rateLimit })),
				);
			},
		];
		const res = await request({ models: ["gpt-4o-mini"] });
		fail();
		const body = await res.text();
		expect(body).toContain("Hello! I received your message");
		expect(body).toContain('"used_model":"gpt-5.5"');
		await waitForLogs(2);
	});

	test("a model chain does not change models after a reasoning item", async () => {
		replies = [send(failedAfter("short", reasoningItem))];
		const body = await (
			await request({ model: "azure/gpt-5.5", models: ["openai/gpt-4o-mini"] })
		).text();
		expect(body).toContain("rate_limit_exceeded");
		expect(body).not.toContain("Hello!");
		expect(await waitForLogs(1)).toHaveLength(1);
	});

	test.each([
		["thinking", false],
		["text", false],
		["thinking", true],
		["text", true],
	])(
		"Anthropic: tries another key when the stream fails after an empty %s block (closed: %s)",
		async (type, closed) => {
			await addKey("anthropic", "anthropic", upstreamUrl);
			await addKey("anthropic", "anthropic-2", upstreamUrl);
			const start = {
				type: "message_start",
				message: { id: "msg_1", usage: { input_tokens: 5, output_tokens: 1 } },
			};
			replies = [
				send([
					start,
					{
						type: "content_block_start",
						index: 0,
						content_block: { type, [type]: "" },
					},
					...(closed ? [{ type: "content_block_stop", index: 0 }] : []),
					{
						type: "error",
						error: { type: "overloaded_error", message: "Overloaded" },
					},
				]),
				send([
					start,
					{
						type: "content_block_start",
						index: 0,
						content_block: { type: "text", text: "" },
					},
					{
						type: "content_block_delta",
						index: 0,
						delta: { type: "text_delta", text: "recovered" },
					},
					{ type: "content_block_stop", index: 0 },
					{
						type: "message_delta",
						delta: { stop_reason: "end_turn" },
						usage: { output_tokens: 3 },
					},
					{ type: "message_stop" },
				]),
			];
			const body = await (
				await request({ model: "anthropic/claude-opus-4-8" })
			).text();
			expect(body).toContain("recovered");
			expect(body).not.toContain("event: error");
			expect(usedKeys).toHaveLength(2);
			await waitForLogs(2);
		},
	);
});
