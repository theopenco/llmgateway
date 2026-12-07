import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { findApiKeyByToken, findProjectById } from "@/lib/cached-queries.js";
import { recordHopLog, trackHopLogWrite } from "@/lib/hop-log.js";
import { waitForPendingWork } from "@/lib/pending-work.js";
import { requestLogContext } from "@/lib/request-log-context.js";
import { getResponsesContext } from "@/lib/responses-context.js";
import { MemoryResponsesStorage } from "@/test-utils/memory-responses-storage.js";

import {
	abortBackgroundRuns,
	backgroundRunCount,
	waitForBackgroundRuns,
} from "./background.js";
import { responses } from "./responses.js";
import {
	claimBackgroundOutcome,
	storeResponse,
} from "./tools/response-state.js";
import { setResponsesStorageForTesting } from "./tools/response-storage.js";

import type { LogInsertData } from "@llmgateway/db";

const state = vi.hoisted(() => ({
	forward: vi.fn(),
	readAccess: vi.fn(),
	zdr: false,
	logRows: [] as unknown[],
	logQueries: 0,
	// When set, a log-table query waits for it before returning its rows.
	logGate: null as Promise<void> | null,
}));

vi.mock("@/lib/gateway-read-access.js", () => ({
	getAuthenticatedReadAccess: state.readAccess,
}));
vi.mock("@/lib/compliance.js", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	isZeroDataRetentionEnabled: () => state.zdr,
}));
vi.mock("@/app.js", () => ({ app: { request: state.forward } }));
vi.mock("@/lib/cached-queries.js", () => ({
	findApiKeyByToken: vi.fn(() => ({
		id: "key",
		projectId: "project",
		keyType: "user",
		status: "active",
		expiresAt: null,
	})),
	findProjectById: vi.fn(() => ({
		id: "project",
		organizationId: "org",
		status: "active",
	})),
	findOrganizationById: vi.fn(() => ({ id: "org", status: "active" })),
	findWalletById: vi.fn(),
}));
vi.mock("@/lib/api-key-usage-limits.js", () => ({
	assertMemberProjectAccess: vi.fn(),
	assertMemberWithinBudget: vi.fn(),
	assertApiKeyWithinUsageLimits: vi.fn(),
	assertProjectWithinBudget: vi.fn(),
}));
vi.mock("@/lib/client-error-log.js", () => ({
	logGatewayClientError: vi.fn(),
}));
vi.mock("@/lib/prompt-template.js", () => ({
	PROMPT_RESPONSE_HEADERS: [],
	resolvePromptModel: vi.fn(),
}));
vi.mock("@llmgateway/db", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	const rows = { $withCache: vi.fn().mockResolvedValue([]) };
	return {
		...actual,
		// The log table, read for a run that stopped without recording usage.
		db: {
			select: () => ({
				from: () => ({
					where: () => ({
						limit: async () => {
							state.logQueries++;
							await state.logGate;
							return state.logRows;
						},
					}),
				}),
			}),
		},
		cdb: {
			select: () => ({
				from: () => ({
					where: () => ({
						limit: () => rows,
						orderBy: () => ({ limit: () => rows }),
					}),
				}),
			}),
		},
	};
});
vi.mock("@llmgateway/cache", () => ({
	setSwrSchemaVersion: vi.fn(),
	redisClient: {},
	storageRedisClient: {},
	swrWrap: async <T>(
		_key: string,
		_tables: string[],
		fetcher: () => Promise<T>,
	) => await fetcher(),
}));
vi.mock("@llmgateway/logger", () => ({
	logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

interface ResponseBody {
	id: string;
	status: string;
	background: boolean;
	output: { content?: { text: string }[] }[];
	usage: {
		input_tokens: number;
		output_tokens: number;
		total_tokens: number;
		cost?: number;
		cost_details?: Record<string, unknown>;
	} | null;
	error: { code: string; message: string } | null;
}

/** The cost breakdown a chat completion reports, as the chat handler bills it. */
const COMPLETION_COST_DETAILS = {
	upstream_inference_cost: 0.000015,
	upstream_inference_prompt_cost: 0.00001,
	upstream_inference_completions_cost: 0.000005,
	total_cost: 0.000015,
	input_cost: 0.00001,
	output_cost: 0.000005,
	cached_input_cost: 0,
	request_cost: 0,
	web_search_cost: 0,
	image_input_cost: null,
	image_output_cost: null,
	data_storage_cost: 0.0000005,
};

function chatCompletion() {
	return Response.json({
		id: "chat",
		model: "gpt-4o",
		choices: [
			{
				message: { role: "assistant", content: "Hello" },
				finish_reason: "stop",
			},
		],
		usage: {
			prompt_tokens: 4,
			completion_tokens: 1,
			total_tokens: 5,
			cost: 0.000015,
			cost_details: COMPLETION_COST_DETAILS,
		},
	});
}

/** The response id the chat handler logs an inner call under. */
function hopLogId(init: { headers: Record<string, string> }): string {
	return getResponsesContext(init.headers["x-responses-context-key"]!)!.logId;
}

/**
 * The row the chat handler publishes for a call cancelled mid-run: estimated
 * prompt tokens, billed at the input rate (see chat.ts respondCanceled).
 */
function cancelledLogRow(id: string): LogInsertData {
	return {
		id,
		promptTokens: "12",
		completionTokens: "0",
		totalTokens: "12",
		reasoningTokens: null,
		cachedTokens: null,
		inputCost: 0.000024,
		outputCost: 0,
		cachedInputCost: 0,
		requestCost: 0,
		webSearchCost: 0,
		imageInputCost: null,
		imageOutputCost: null,
		cost: 0.000024,
		dataStorageCost: "0.0000012",
		canceled: true,
		cached: false,
	} as LogInsertData;
}

/** The usage a response reports for cancelledLogRow. */
const CANCELLED_USAGE = {
	input_tokens: 12,
	output_tokens: 0,
	total_tokens: 12,
	input_tokens_details: { cached_tokens: 0 },
	output_tokens_details: { reasoning_tokens: 0 },
	cost: 0.000024,
	cost_details: {
		upstream_inference_cost: 0.000024,
		upstream_inference_prompt_cost: 0.000024,
		upstream_inference_completions_cost: 0,
		total_cost: 0.000024,
		input_cost: 0.000024,
		output_cost: 0,
		cached_input_cost: 0,
		cache_write_input_cost: null,
		request_cost: 0,
		web_search_cost: 0,
		image_input_cost: null,
		image_output_cost: null,
		audio_input_cost: null,
		data_storage_cost: 0.0000012,
	},
};

/** Usage of a run that never sent anything. */
const ZERO_USAGE = {
	input_tokens: 0,
	output_tokens: 0,
	total_tokens: 0,
	cost: 0,
	cost_details: expect.objectContaining({ total_cost: 0 }),
};

/** An inner chat call that finishes when the test releases it. */
function heldChatCompletion() {
	let release: (response: Response) => void = () => {};
	let signal: AbortSignal | undefined;
	state.forward.mockImplementation(
		(_path: string, init: { signal?: AbortSignal }) => {
			signal = init.signal;
			return new Promise<Response>((resolve) => {
				release = resolve;
			});
		},
	);
	return {
		release: (response: Response) => release(response),
		signal: () => signal,
	};
}

/**
 * An inner chat call that runs until it is aborted, then answers the way the
 * chat handler answers a cancelled request, which it logs and bills first.
 */
function chatCompletionUntilAborted() {
	state.forward.mockImplementation(
		(
			_path: string,
			init: { signal?: AbortSignal; headers: Record<string, string> },
		) => {
			const logId = hopLogId(init);
			return new Promise<Response>((resolve) => {
				init.signal?.addEventListener("abort", () => {
					recordHopLog(cancelledLogRow(logId));
					resolve(
						Response.json(
							{
								error: {
									message: "Request canceled by client",
									type: "canceled",
									code: "request_canceled",
								},
							},
							{ status: 400 },
						),
					);
				});
			});
		},
	);
}

async function call(path: string, method = "GET", body?: unknown) {
	const response = await responses.request(path, {
		method,
		headers: {
			Authorization: "Bearer test-token",
			"Content-Type": "application/json",
		},
		...(body !== undefined && { body: JSON.stringify(body) }),
	});
	return {
		status: response.status,
		body: (await response.json()) as ResponseBody,
	};
}

async function createBackground() {
	const created = await call("/", "POST", {
		model: "gpt-4o",
		input: "hi",
		background: true,
	});
	expect(created.status).toBe(200);
	return created.body;
}

/** A write of a response record (not one of its items) with status completed. */
function isCompletedRecord(key: string, value: string): boolean {
	return key.includes(":resp:") && value.includes('"status":"completed"');
}

async function waitForRunStart() {
	await vi.waitFor(() => expect(state.forward).toHaveBeenCalledOnce());
}

beforeEach(() => {
	setResponsesStorageForTesting(new MemoryResponsesStorage());
	state.forward.mockReset();
	state.forward.mockImplementation(() => chatCompletion());
	state.readAccess.mockReset();
	state.zdr = false;
	state.logRows = [];
	state.logQueries = 0;
	state.logGate = null;
});

afterEach(async () => {
	expect(await waitForPendingWork(5_000)).toBe(0);
	expect(backgroundRunCount()).toBe(0);
	setResponsesStorageForTesting(undefined);
	delete process.env.GATEWAY_TIMEOUT_MS;
});

describe("POST /v1/responses with background", () => {
	it("answers with a queued response and stores it", async () => {
		const run = heldChatCompletion();
		const queued = await createBackground();
		expect(queued).toMatchObject({
			object: "response",
			status: "queued",
			background: true,
			store: true,
			output: [],
			usage: null,
			error: null,
		});
		expect(queued.id).toMatch(/^resp_/);

		await waitForRunStart();
		const running = await call(`/${queued.id}`);
		expect(running.body).toMatchObject({
			id: queued.id,
			status: "in_progress",
			usage: null,
		});
		const items = await call(`/${queued.id}/input_items`);
		expect(items.status).toBe(200);

		run.release(chatCompletion());
	});

	it.each([
		["store is false", { store: false }],
		["streaming", { stream: true }],
	])("rejects background with %s", async (_name, fields) => {
		const response = await call("/", "POST", {
			model: "gpt-4o",
			input: "hi",
			background: true,
			...fields,
		});
		expect(response.status).toBe(400);
		expect(response.body.error).toMatchObject({ code: "invalid_request" });
		expect(state.forward).not.toHaveBeenCalled();
	});

	it("rejects a caller without read access before queueing", async () => {
		state.readAccess.mockRejectedValueOnce(
			new HTTPException(403, { message: "Access denied by an IP restriction" }),
		);
		const response = await responses.request("/", {
			method: "POST",
			headers: {
				Authorization: "Bearer test-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ model: "gpt-4o", input: "hi", background: true }),
		});
		expect(response.status).toBe(403);
		expect(state.forward).not.toHaveBeenCalled();
	});

	it.each([
		["the default store", {}, "zdr_storage_conflict"],
		["store false", { store: false }, "invalid_request"],
	])(
		"rejects background under zero data retention with %s",
		async (_name, fields, code) => {
			state.zdr = true;
			const response = await call("/", "POST", {
				model: "gpt-4o",
				input: "hi",
				background: true,
				...fields,
			});
			expect(response.status).toBe(400);
			expect(response.body.error).toMatchObject({ code });
			expect(state.forward).not.toHaveBeenCalled();
		},
	);

	it("runs outside the queueing request's log context", async () => {
		let hopContext: unknown = "not called";
		state.forward.mockImplementation(() => {
			hopContext = requestLogContext.getStore();
			return chatCompletion();
		});
		// A rejection of the run's chat call must get its own log row, which the
		// rejection log skips for a hop inside its caller's context.
		await requestLogContext.run({ logged: false }, async () => {
			await createBackground();
		});
		expect(await waitForPendingWork(5_000)).toBe(0);
		expect(hopContext).toBeUndefined();
	});

	it("fails the response at once when its run cannot start", async () => {
		const storage = new MemoryResponsesStorage();
		const set = storage.set.bind(storage);
		vi.spyOn(storage, "set").mockImplementation(async (key, value) => {
			if (key.includes(":bg:started:")) {
				throw new Error("Redis unavailable");
			}
			await set(key, value);
		});
		setResponsesStorageForTesting(storage);

		const queued = await createBackground();
		expect(await waitForPendingWork(5_000)).toBe(0);

		// Nothing was sent, so the response reports that nothing was billed.
		expect(state.forward).not.toHaveBeenCalled();
		expect((await call(`/${queued.id}`)).body).toMatchObject({
			status: "failed",
			usage: ZERO_USAGE,
			error: { code: "server_error" },
		});
	});

	it("stores the completed response under the same id", async () => {
		let loggedAs: string | undefined;
		state.forward.mockImplementation(
			(_path: string, init: { headers: Record<string, string> }) => {
				loggedAs = getResponsesContext(
					init.headers["x-responses-context-key"]!,
				)?.logId;
				return chatCompletion();
			},
		);
		const queued = await createBackground();
		expect(await waitForPendingWork(5_000)).toBe(0);

		const [path, init] = state.forward.mock.calls[0] as [
			string,
			{ headers: Record<string, string>; signal?: AbortSignal },
		];
		expect(path).toBe("/v1/chat/completions");
		expect(init.signal).toBeInstanceOf(AbortSignal);
		// The chat handler logs (and bills) the run once, under the response id,
		// via a context key that is not the public id.
		expect(state.forward).toHaveBeenCalledOnce();
		expect(loggedAs).toBe(queued.id);
		expect(init.headers["x-responses-context-key"]).not.toBe(queued.id);
		// The run takes its own concurrency slot.
		expect(init.headers["x-internal-detached"]).toBe("true");

		const completed = await call(`/${queued.id}`);
		expect(completed.body).toMatchObject({
			id: queued.id,
			status: "completed",
			background: true,
			// What the chat handler billed, cost breakdown included.
			usage: {
				input_tokens: 4,
				output_tokens: 1,
				total_tokens: 5,
				cost: 0.000015,
				cost_details: COMPLETION_COST_DETAILS,
			},
			error: null,
		});
		expect(completed.body.output[0]?.content?.[0]?.text).toBe("Hello");
	});

	it("stores a failed response with the error", async () => {
		state.forward.mockImplementation(() =>
			Response.json(
				{
					error: {
						message: "Rate limit reached",
						type: "rate_limit_error",
						code: "rate_limit_exceeded",
					},
				},
				{ status: 429 },
			),
		);
		const queued = await createBackground();
		expect(await waitForPendingWork(5_000)).toBe(0);

		// Rejected before the chat handler logged it under the response id: the
		// rejection is logged at no cost, so nothing was billed.
		const failed = await call(`/${queued.id}`);
		expect(failed.body).toMatchObject({
			status: "failed",
			background: true,
			output: [],
			usage: ZERO_USAGE,
			error: { code: "rate_limit_exceeded", message: "Rate limit reached" },
		});
	});

	it("reports the billed usage of a run that failed after it started", async () => {
		state.forward.mockImplementation(
			(_path: string, init: { headers: Record<string, string> }) => {
				// The chat handler logs and bills the failed call, then answers.
				recordHopLog({
					...cancelledLogRow(hopLogId(init)),
					canceled: false,
					hasError: true,
				});
				return Response.json(
					{ error: { message: "Upstream failed", code: "upstream_error" } },
					{ status: 502 },
				);
			},
		);
		const queued = await createBackground();
		expect(await waitForPendingWork(5_000)).toBe(0);

		expect((await call(`/${queued.id}`)).body).toMatchObject({
			status: "failed",
			usage: CANCELLED_USAGE,
			error: { code: "upstream_error" },
		});
	});

	it("waits for a log row the chat handler publishes after answering", async () => {
		state.forward.mockImplementation(
			(_path: string, init: { headers: Record<string, string> }) => {
				const logId = hopLogId(init);
				// A background content filter holds the row past the reply.
				trackHopLogWrite(
					logId,
					new Promise<void>((resolve) =>
						setTimeout(() => {
							recordHopLog(cancelledLogRow(logId));
							resolve();
						}, 50),
					),
				);
				return Response.json(
					{ error: { message: "Upstream failed", code: "upstream_error" } },
					{ status: 502 },
				);
			},
		);
		const queued = await createBackground();
		expect(await waitForPendingWork(5_000)).toBe(0);

		expect((await call(`/${queued.id}`)).body).toMatchObject({
			status: "failed",
			usage: CANCELLED_USAGE,
		});
	});

	it("answers 400 for previous_response_id on an unfinished response", async () => {
		const run = heldChatCompletion();
		const queued = await createBackground();
		await waitForRunStart();

		const chained = await call("/", "POST", {
			model: "gpt-4o",
			input: "and then?",
			previous_response_id: queued.id,
		});
		expect(chained.status).toBe(400);
		expect(chained.body.error).toMatchObject({ code: "invalid_request" });
		expect(state.forward).toHaveBeenCalledOnce();

		run.release(chatCompletion());
	});
});

describe("POST /v1/responses/:id/cancel", () => {
	it("cancels a running response with the usage its call was billed", async () => {
		chatCompletionUntilAborted();
		const queued = await createBackground();
		await waitForRunStart();

		// The aborted call is logged and billed by the chat handler; the cancel
		// reply and every later read carry that usage and cost.
		const cancelled = await call(`/${queued.id}/cancel`, "POST");
		expect(cancelled.status).toBe(200);
		expect(cancelled.body).toMatchObject({
			id: queued.id,
			status: "cancelled",
			background: true,
			output: [],
			usage: CANCELLED_USAGE,
		});
		expect(await waitForPendingWork(5_000)).toBe(0);
		expect((await call(`/${queued.id}`)).body).toMatchObject({
			status: "cancelled",
			usage: CANCELLED_USAGE,
		});
	});

	it("keeps a cancel when the aborted run still finishes", async () => {
		const run = heldChatCompletion();
		const queued = await createBackground();
		await waitForRunStart();

		const cancelling = call(`/${queued.id}/cancel`, "POST");
		await vi.waitFor(() => expect(run.signal()?.aborted).toBe(true));
		// A run that finishes after the cancel does not overwrite it, and the
		// call it completed (and was billed for) is the usage it reports.
		run.release(chatCompletion());
		const cancelled = await cancelling;
		expect(cancelled.status).toBe(200);
		expect(cancelled.body).toMatchObject({
			status: "cancelled",
			usage: { total_tokens: 5, cost: 0.000015 },
		});
		expect(await waitForPendingWork(5_000)).toBe(0);
		expect((await call(`/${queued.id}`)).body).toMatchObject({
			status: "cancelled",
			usage: { total_tokens: 5, cost: 0.000015 },
		});
	});

	it("reports zero usage for a response cancelled while queued", async () => {
		await storeResponse(
			"resp_queued",
			{
				id: "resp_queued",
				input: [],
				output: [],
				model: "gpt-4o",
				status: "queued",
				created_at: Math.floor(Date.now() / 1000),
				response: { id: "resp_queued", status: "queued", background: true },
			},
			"project",
		);
		// Cancelled before its run started (on another instance): nothing ran.
		expect(
			await claimBackgroundOutcome("resp_queued", "project", "cancelled"),
		).toBe(true);
		expect((await call("/resp_queued")).body).toMatchObject({
			status: "cancelled",
			usage: ZERO_USAGE,
		});
	});

	it("returns a finished response unchanged", async () => {
		const queued = await createBackground();
		expect(await waitForPendingWork(5_000)).toBe(0);

		const response = await call(`/${queued.id}/cancel`, "POST");
		expect(response.status).toBe(200);
		expect(response.body).toMatchObject({
			status: "completed",
			usage: { total_tokens: 5 },
		});
		expect(state.forward).toHaveBeenCalledOnce();
	});

	it("runs the chat call once when the cancel races the finished upstream", async () => {
		const run = heldChatCompletion();
		const queued = await createBackground();
		await waitForRunStart();

		// The upstream answers, and the cancel arrives while the run is storing.
		run.release(chatCompletion());
		const cancelled = await call(`/${queued.id}/cancel`, "POST");
		expect(cancelled.status).toBe(200);
		expect(await waitForPendingWork(5_000)).toBe(0);

		// Whichever claimed the outcome, the request ran (and was billed) once.
		expect(state.forward).toHaveBeenCalledOnce();
		const final = (await call(`/${queued.id}`)).body.status;
		expect(["completed", "cancelled"]).toContain(final);
		if (cancelled.body.status !== "in_progress") {
			expect(final).toBe(cancelled.body.status);
		}
	});

	it("answers 404 to another project's key and leaves the run alone", async () => {
		const run = heldChatCompletion();
		const queued = await createBackground();
		await waitForRunStart();

		vi.mocked(findApiKeyByToken).mockReturnValueOnce({
			id: "other-key",
			projectId: "other-project",
			keyType: "user",
			status: "active",
			expiresAt: null,
		} as never);
		vi.mocked(findProjectById).mockReturnValueOnce({
			id: "other-project",
			organizationId: "org",
			status: "active",
		} as never);
		expect((await call(`/${queued.id}/cancel`, "POST")).status).toBe(404);
		expect(run.signal()?.aborted).toBe(false);

		run.release(chatCompletion());
		expect(await waitForPendingWork(5_000)).toBe(0);
		expect((await call(`/${queued.id}`)).body.status).toBe("completed");
	});

	it("answers 404 for an unknown response", async () => {
		expect((await call("/resp_missing/cancel", "POST")).status).toBe(404);
	});

	it("rejects a response that was not created in the background", async () => {
		await storeResponse(
			"resp_sync",
			{
				id: "resp_sync",
				input: [],
				output: [],
				model: "gpt-4o",
				status: "completed",
				response: { id: "resp_sync", background: false },
			},
			"project",
		);
		expect((await call("/resp_sync/cancel", "POST")).status).toBe(400);
	});
});

const DAY_SECONDS = 24 * 60 * 60;

describe("stale background responses", () => {
	it("reads a response pending past the run timeout as failed", async () => {
		await storeResponse(
			"resp_stale",
			{
				id: "resp_stale",
				input: [],
				output: [],
				model: "gpt-4o",
				status: "queued",
				created_at: Math.floor(Date.now() / 1000) - DAY_SECONDS,
				response: { id: "resp_stale", status: "queued", background: true },
			},
			"project",
		);

		// It never started, so nothing was billed.
		const read = await call("/resp_stale");
		expect(read.body).toMatchObject({
			status: "failed",
			error: { code: "server_error" },
			usage: ZERO_USAGE,
		});
		// Failed is terminal, so a cancel returns it unchanged.
		expect((await call("/resp_stale/cancel", "POST")).body.status).toBe(
			"failed",
		);
	});

	it("keeps a stale response pending while its failure cannot be claimed", async () => {
		const storage = new MemoryResponsesStorage();
		vi.spyOn(storage, "setIfAbsent").mockRejectedValue(
			new Error("Redis unavailable"),
		);
		setResponsesStorageForTesting(storage);
		await storeResponse(
			"resp_stale",
			{
				id: "resp_stale",
				input: [],
				output: [],
				model: "gpt-4o",
				status: "queued",
				created_at: Math.floor(Date.now() / 1000) - DAY_SECONDS,
				response: { id: "resp_stale", status: "queued", background: true },
			},
			"project",
		);

		const read = await call("/resp_stale");
		expect(read.status).toBe(200);
		expect(read.body).toMatchObject({ status: "queued", error: null });
	});

	it("reads a running response whose heartbeat stopped as failed", async () => {
		const run = heldChatCompletion();
		const queued = await createBackground();
		await waitForRunStart();

		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			// Within the heartbeat bound, the response is still running...
			vi.setSystemTime(Date.now() + 90_000);
			expect((await call(`/${queued.id}`)).body.status).toBe("in_progress");
			// ...past it, with no beat written, its pod is taken to be gone.
			vi.setSystemTime(Date.now() + 60_000);
			expect((await call(`/${queued.id}`)).body).toMatchObject({
				status: "failed",
				error: {
					code: "server_error",
					message: expect.stringContaining("interrupted"),
				},
				// Its call has no log row yet, so what it billed is unknown.
				usage: null,
			});
		} finally {
			vi.useRealTimers();
		}

		// Failed is final: a run that was alive after all is stopped and stores
		// nothing, so a client that retries does not get two results. The call
		// it finished was billed, and that is the usage the response reports.
		await vi.waitFor(() => expect(run.signal()?.aborted).toBe(true), {
			timeout: 5_000,
		});
		run.release(chatCompletion());
		expect(await waitForPendingWork(5_000)).toBe(0);
		expect((await call(`/${queued.id}`)).body).toMatchObject({
			status: "failed",
			usage: { total_tokens: 5, cost: 0.000015 },
		});
	});

	it("reads a dead run's billed usage from its log row", async () => {
		const storage = new MemoryResponsesStorage();
		setResponsesStorageForTesting(storage);
		await storeResponse(
			"resp_dead",
			{
				id: "resp_dead",
				input: [],
				output: [],
				model: "gpt-4o",
				status: "queued",
				created_at: Math.floor(Date.now() / 1000) - 300,
				response: { id: "resp_dead", status: "queued", background: true },
			},
			"project",
		);
		// Its pod died after the chat handler logged the call, before the run
		// recorded the usage.
		await storage.set(
			"responses:bg:started:project:resp_dead",
			String(Date.now() - 200_000),
		);
		state.logRows = [cancelledLogRow("resp_dead")];
		// Hold the log query open, so a read that waited on it would hang.
		let releaseLog!: () => void;
		state.logGate = new Promise((resolve) => {
			releaseLog = resolve;
		});

		// A read never waits on the log table: it reports the usage as unknown
		// and recovers it in the background.
		expect((await call("/resp_dead")).body).toMatchObject({
			status: "failed",
			usage: null,
		});
		await vi.waitFor(() => expect(state.logQueries).toBe(1));
		releaseLog();
		expect(await waitForPendingWork(5_000)).toBe(0);
		expect((await call("/resp_dead")).body).toMatchObject({
			status: "failed",
			usage: CANCELLED_USAGE,
		});
		// Kept, so later reads skip the log table.
		state.logRows = [];
		expect((await call("/resp_dead")).body.usage).toMatchObject(
			CANCELLED_USAGE,
		);
	});

	it("recovers a dead run's usage at most once a minute", async () => {
		const storage = new MemoryResponsesStorage();
		setResponsesStorageForTesting(storage);
		await storeResponse(
			"resp_dead",
			{
				id: "resp_dead",
				input: [],
				output: [],
				model: "gpt-4o",
				status: "queued",
				created_at: Math.floor(Date.now() / 1000) - 300,
				response: { id: "resp_dead", status: "queued", background: true },
			},
			"project",
		);
		await storage.set(
			"responses:bg:started:project:resp_dead",
			String(Date.now() - 200_000),
		);
		// No row yet (still queued for the worker): unknown, and repeated reads
		// within the window do not query the log table again.
		for (let read = 0; read < 3; read++) {
			expect((await call("/resp_dead")).body.usage).toBeNull();
			expect(await waitForPendingWork(5_000)).toBe(0);
		}
		expect(state.logQueries).toBe(1);
	});
});

describe("background run deadline", () => {
	it("fails a run its deadline aborted", async () => {
		process.env.GATEWAY_TIMEOUT_MS = "50";
		chatCompletionUntilAborted();
		const queued = await createBackground();
		expect(await waitForPendingWork(5_000)).toBe(0);

		expect(state.forward).toHaveBeenCalledOnce();
		expect((await call(`/${queued.id}`)).body).toMatchObject({
			status: "failed",
			error: {
				code: "server_error",
				message: "The background response did not finish in time.",
			},
			usage: CANCELLED_USAGE,
		});
	});

	it("keeps a result that arrived after the deadline", async () => {
		process.env.GATEWAY_TIMEOUT_MS = "20";
		// The call finishes (and is billed) even though the deadline passed.
		state.forward.mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 80));
			return chatCompletion();
		});
		const queued = await createBackground();
		expect(await waitForPendingWork(5_000)).toBe(0);

		expect((await call(`/${queued.id}`)).body).toMatchObject({
			status: "completed",
			usage: { total_tokens: 5 },
			error: null,
		});
	});
});

describe("graceful shutdown", () => {
	it("interrupts running responses and stores them as failed", async () => {
		chatCompletionUntilAborted();
		const queued = await createBackground();
		await waitForRunStart();

		expect(backgroundRunCount()).toBe(1);
		expect(await waitForBackgroundRuns(20)).toBe(1);
		expect(abortBackgroundRuns()).toBe(1);
		expect(await waitForPendingWork(5_000)).toBe(0);
		expect(await waitForBackgroundRuns(0)).toBe(0);

		// The chat call ran once and answered as cancelled, which the chat
		// handler logs and bills; the response says it was interrupted and
		// reports what was billed.
		expect(state.forward).toHaveBeenCalledOnce();
		expect((await call(`/${queued.id}`)).body).toMatchObject({
			status: "failed",
			usage: CANCELLED_USAGE,
			error: {
				code: "server_error",
				message: expect.stringContaining("interrupted"),
			},
		});
	});
});

describe("DELETE /v1/responses/:id on a background response", () => {
	it("stays deleted when the run finishes afterwards", async () => {
		const run = heldChatCompletion();
		const queued = await createBackground();
		await waitForRunStart();

		expect((await call(`/${queued.id}`, "DELETE")).status).toBe(200);
		// Like a cancel, the delete stops the run on this instance at once.
		expect(run.signal()?.aborted).toBe(true);
		run.release(chatCompletion());
		expect(await waitForPendingWork(5_000)).toBe(0);
		expect((await call(`/${queued.id}`)).status).toBe(404);
	});

	it("stays deleted while a run that already finished stores its outcome", async () => {
		const storage = new MemoryResponsesStorage();
		const set = storage.set.bind(storage);
		let deleteStatus: number | undefined;
		let readDuringStore: number | undefined;
		let responseId = "";
		vi.spyOn(storage, "set").mockImplementation(async (key, value) => {
			const completing =
				deleteStatus === undefined && isCompletedRecord(key, value);
			if (completing) {
				// The DELETE lands after the run claimed its outcome, before it
				// writes the record over the tombstone.
				deleteStatus = (await call(`/${responseId}`, "DELETE")).status;
			}
			await set(key, value);
			if (completing) {
				readDuringStore = (await call(`/${responseId}`)).status;
			}
		});
		setResponsesStorageForTesting(storage);

		responseId = (await createBackground()).id;
		expect(await waitForPendingWork(5_000)).toBe(0);

		expect(deleteStatus).toBe(200);
		expect(readDuringStore).toBe(404);
		expect((await call(`/${responseId}`)).status).toBe(404);
	});

	it("keeps a stale response deleted when its run stores late", async () => {
		const stale = {
			id: "resp_stale",
			input: [],
			output: [],
			model: "gpt-4o",
			created_at: Math.floor(Date.now() / 1000) - DAY_SECONDS,
		};
		await storeResponse(
			"resp_stale",
			{
				...stale,
				status: "queued",
				response: { id: "resp_stale", status: "queued", background: true },
			},
			"project",
		);
		expect((await call("/resp_stale")).body.status).toBe("failed");
		expect((await call("/resp_stale", "DELETE")).status).toBe(200);

		// A run still storing past the stale bound writes over the tombstone.
		await storeResponse(
			"resp_stale",
			{
				...stale,
				status: "completed",
				response: { id: "resp_stale", status: "completed", background: true },
			},
			"project",
		);
		expect((await call("/resp_stale")).status).toBe(404);
	});

	it("retries a failed write of the outcome", async () => {
		const storage = new MemoryResponsesStorage();
		const set = storage.set.bind(storage);
		let failures = 2;
		vi.spyOn(storage, "set").mockImplementation(async (key, value) => {
			if (failures > 0 && isCompletedRecord(key, value)) {
				failures--;
				throw new Error("Redis unavailable");
			}
			await set(key, value);
		});
		setResponsesStorageForTesting(storage);

		const queued = await createBackground();
		expect(await waitForPendingWork(5_000)).toBe(0);

		expect(failures).toBe(0);
		expect((await call(`/${queued.id}`)).body.status).toBe("completed");
	});

	it("retries a DELETE that failed before hiding the response", async () => {
		const storage = new MemoryResponsesStorage();
		const setIfAbsent = storage.setIfAbsent.bind(storage);
		let failures = 1;
		vi.spyOn(storage, "setIfAbsent").mockImplementation(async (key, value) => {
			if (failures > 0 && value === "cancelled") {
				failures--;
				throw new Error("Redis unavailable");
			}
			return await setIfAbsent(key, value);
		});
		setResponsesStorageForTesting(storage);
		const run = heldChatCompletion();
		const queued = await createBackground();
		await waitForRunStart();

		const failed = await responses.request(`/${queued.id}`, {
			method: "DELETE",
			headers: { Authorization: "Bearer test-token" },
		});
		expect(failed.status).toBe(500);
		// Still visible, so the retry finds it and finishes the job.
		expect((await call(`/${queued.id}`)).body.status).toBe("in_progress");
		expect((await call(`/${queued.id}`, "DELETE")).status).toBe(200);
		expect(run.signal()?.aborted).toBe(true);

		run.release(chatCompletion());
		expect(await waitForPendingWork(5_000)).toBe(0);
		expect((await call(`/${queued.id}`)).status).toBe(404);
	});
});

describe("background run outcome claims", () => {
	it("sends nothing for a cancel accepted while the run marks its start", async () => {
		const storage = new MemoryResponsesStorage();
		const set = storage.set.bind(storage);
		vi.spyOn(storage, "set").mockImplementation(async (key, value) => {
			if (key.includes(":bg:started:")) {
				// Another instance accepts a cancel of the queued response.
				await storage.setIfAbsent(
					key.replace(":bg:started:", ":bg:outcome:"),
					"cancelled",
				);
			}
			await set(key, value);
		});
		setResponsesStorageForTesting(storage);

		const queued = await createBackground();
		expect(await waitForPendingWork(5_000)).toBe(0);

		expect(state.forward).not.toHaveBeenCalled();
		expect((await call(`/${queued.id}`)).body).toMatchObject({
			status: "cancelled",
			usage: ZERO_USAGE,
		});
	});

	it("keeps its outcome claim when the reply to it was lost", async () => {
		const storage = new MemoryResponsesStorage();
		const setIfAbsent = storage.setIfAbsent.bind(storage);
		let lost = 1;
		vi.spyOn(storage, "setIfAbsent").mockImplementation(async (key, value) => {
			const claimed = await setIfAbsent(key, value);
			if (lost > 0 && value.startsWith("finished:")) {
				lost--;
				throw new Error("Connection reset");
			}
			return claimed;
		});
		setResponsesStorageForTesting(storage);

		const queued = await createBackground();
		expect(await waitForPendingWork(5_000)).toBe(0);

		expect(lost).toBe(0);
		expect((await call(`/${queued.id}`)).body.status).toBe("completed");
	});

	it("answers 404 to a cancel when the response is deleted meanwhile", async () => {
		const storage = new MemoryResponsesStorage();
		const setIfAbsent = storage.setIfAbsent.bind(storage);
		vi.spyOn(storage, "setIfAbsent").mockImplementation(async (key, value) => {
			if (value === "cancelled") {
				// A DELETE on another instance lands between the cancel's reads.
				await storage.set(key.replace(":bg:outcome:", ":bg:deleted:"), "1");
			}
			return await setIfAbsent(key, value);
		});
		setResponsesStorageForTesting(storage);
		const run = heldChatCompletion();
		const queued = await createBackground();
		await waitForRunStart();

		expect((await call(`/${queued.id}/cancel`, "POST")).status).toBe(404);

		run.release(chatCompletion());
		expect(await waitForPendingWork(5_000)).toBe(0);
	});
});
