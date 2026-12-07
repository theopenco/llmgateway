import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { waitForPendingWork } from "@/lib/pending-work.js";
import { getResponsesContext } from "@/lib/responses-context.js";
import { MemoryResponsesStorage } from "@/test-utils/memory-responses-storage.js";

import { responses } from "./responses.js";
import { storeResponse } from "./tools/response-state.js";
import { setResponsesStorageForTesting } from "./tools/response-storage.js";

const state = vi.hoisted(() => ({ forward: vi.fn(), readAccess: vi.fn() }));

vi.mock("@/lib/gateway-read-access.js", () => ({
	getAuthenticatedReadAccess: state.readAccess,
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
	usage: { total_tokens: number } | null;
	error: { code: string; message: string } | null;
}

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
		usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
	});
}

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

async function waitForRunStart() {
	await vi.waitFor(() => expect(state.forward).toHaveBeenCalledOnce());
}

beforeEach(() => {
	setResponsesStorageForTesting(new MemoryResponsesStorage());
	state.forward.mockReset();
	state.forward.mockImplementation(() => chatCompletion());
	state.readAccess.mockReset();
});

afterEach(async () => {
	expect(await waitForPendingWork(5_000)).toBe(0);
	setResponsesStorageForTesting(undefined);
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
			usage: { total_tokens: 5 },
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

		const failed = await call(`/${queued.id}`);
		expect(failed.body).toMatchObject({
			status: "failed",
			background: true,
			output: [],
			usage: null,
			error: { code: "rate_limit_exceeded", message: "Rate limit reached" },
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
	it("cancels a running response and aborts its run", async () => {
		const run = heldChatCompletion();
		const queued = await createBackground();
		await waitForRunStart();

		const cancelled = await call(`/${queued.id}/cancel`, "POST");
		expect(cancelled.status).toBe(200);
		expect(cancelled.body).toMatchObject({
			id: queued.id,
			status: "cancelled",
			background: true,
			output: [],
		});
		expect(run.signal()?.aborted).toBe(true);

		// A run that finishes after the cancel does not overwrite it.
		run.release(chatCompletion());
		expect(await waitForPendingWork(5_000)).toBe(0);
		expect((await call(`/${queued.id}`)).body.status).toBe("cancelled");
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

		const read = await call("/resp_stale");
		expect(read.body).toMatchObject({
			status: "failed",
			error: { code: "server_error" },
			usage: null,
		});
		// Failed is terminal, so a cancel returns it unchanged.
		expect((await call("/resp_stale/cancel", "POST")).body.status).toBe(
			"failed",
		);
	});
});

describe("DELETE /v1/responses/:id on a background response", () => {
	it("stays deleted when the run finishes afterwards", async () => {
		const run = heldChatCompletion();
		const queued = await createBackground();
		await waitForRunStart();

		expect((await call(`/${queued.id}`, "DELETE")).status).toBe(200);
		run.release(chatCompletion());
		expect(await waitForPendingWork(5_000)).toBe(0);
		expect((await call(`/${queued.id}`)).status).toBe(404);
	});
});
