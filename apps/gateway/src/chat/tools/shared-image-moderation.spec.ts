import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { redisClient } from "@llmgateway/cache";
import { logger } from "@llmgateway/logger";

import { resetContentFilterCredentialCooldowns } from "./content-filter-credential.js";
import {
	checkOpenAIContentFilter,
	createOpenAIImageModeration,
	type OpenAIImageModeration,
} from "./openai-content-filter.js";

import type { BaseMessage } from "@llmgateway/models";

// Without this, a managed key left in the database by another file decides.
vi.mock("@/lib/cached-queries.js", async (importOriginal) => ({
	...(await importOriginal<object>()),
	hasManagedProviderCredential: vi.fn(async () => false),
	findManagedProviderKey: vi.fn(async () => undefined),
}));

const CONTEXT = {
	requestId: "request-id",
	organizationId: "org-id",
	projectId: "project-id",
	apiKeyId: "api-key-id",
};
const BUDGET_MS = 60_000;

const messages = (...urls: string[]): BaseMessage[] => [
	{
		role: "user",
		content: urls.map((url) => ({ type: "image_url", image_url: { url } })),
	},
];

const verdict = () =>
	Response.json({
		model: "omni-moderation-latest",
		results: [{ flagged: false, category_scores: { violence: 0.9 } }],
	});

describe("shared image moderation", () => {
	interface Call {
		url: string;
		signal: AbortSignal;
		answer: (response: Response) => void;
	}
	let calls: Call[];

	beforeEach(async () => {
		vi.stubEnv("LLM_OPENAI_API_KEY", "sk-openai-test");
		await redisClient.flushdb();
		resetContentFilterCredentialCooldowns();
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.spyOn(logger, "error").mockImplementation(() => {});
		calls = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async (_, init) =>
				await new Promise<Response>((resolve, reject) => {
					const signal = init!.signal!;
					signal.throwIfAborted();
					signal.addEventListener("abort", () =>
						reject(signal.reason as Error),
					);
					const { input } = JSON.parse(String(init!.body)) as {
						input: { image_url: { url: string } }[];
					};
					calls.push({ url: input[0].image_url.url, signal, answer: resolve });
				}),
		);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	const check = async (
		imageModeration: OpenAIImageModeration,
		signal?: AbortSignal,
		request = messages("https://x.test/a.png"),
	) =>
		await checkOpenAIContentFilter(request, CONTEXT, signal, {
			kinds: ["image"],
			imageModeration,
		});

	const waitForCalls = async (count: number) =>
		await vi.waitFor(() => expect(calls).toHaveLength(count), { interval: 5 });

	/** Lets a check that was just started ask for its images. */
	const settle = async () =>
		await new Promise((resolve) => setTimeout(resolve, 20));

	/** Ends the budget of the nth check from here on, counted by its start. */
	function manualBudgets(): (check: number) => void {
		const started: AbortController[] = [];
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation((delay) => {
			if (delay !== BUDGET_MS) {
				return timeout(delay);
			}
			const controller = new AbortController();
			started.push(controller);
			return controller.signal;
		});
		return (index) =>
			started[index].abort(new DOMException("timed out", "TimeoutError"));
	}

	it("gives a check that asks later the result that is already in", async () => {
		const shared = createOpenAIImageModeration();
		const first = check(shared);
		await waitForCalls(1);
		calls[0].answer(verdict());
		const result = await first;

		expect(await check(shared)).toEqual(result);
		expect(result.results).toHaveLength(1);
		expect(calls).toHaveLength(1);
	});

	it("gives a check that asks later the failure, never a second call", async () => {
		const shared = createOpenAIImageModeration();
		const first = check(shared);
		await waitForCalls(1);
		calls[0].answer(
			Response.json({ error: { message: "bad image" } }, { status: 400 }),
		);
		const result = await first;

		expect(result.results).toEqual([]);
		expect(result.errors).toMatchObject([
			{ kind: "upstream_4xx", status: 400, message: "bad image" },
		]);
		expect((await check(shared)).errors).toEqual(result.errors);
		expect(calls).toHaveLength(1);
	});

	it("gives a check that asks after a timeout the same timeout", async () => {
		const expire = manualBudgets();
		const shared = createOpenAIImageModeration();
		const first = check(shared);
		await waitForCalls(1);
		expire(0);
		const result = await first;
		expect(result.errors).toMatchObject([{ kind: "timeout" }]);
		expect(calls[0].signal.aborted).toBe(true);

		expect((await check(shared)).errors).toEqual(result.errors);
		expect(calls).toHaveLength(1);
	});

	it("loses only the image an earlier check ran out of time on", async () => {
		const expire = manualBudgets();
		const shared = createOpenAIImageModeration();
		const first = check(shared);
		await waitForCalls(1);
		expire(0);
		const { errors } = await first;

		const later = check(
			shared,
			undefined,
			messages("https://x.test/a.png", "https://x.test/b.png"),
		);
		await waitForCalls(2);
		expect(calls[1].url).toBe("https://x.test/b.png");
		calls[1].answer(verdict());
		const result = await later;
		expect(result.results).toMatchObject([
			{ category_scores: { violence: 0.9 } },
		]);
		expect(result.flagged).toBe(true);
		expect(result.errors).toEqual(errors);
	});

	it("asks for a credential again when none was found and no call went out", async () => {
		const shared = createOpenAIImageModeration();
		vi.stubEnv("LLM_OPENAI_API_KEY", "");
		const first = await check(shared);
		expect(first.errors).toHaveLength(1);
		expect(calls).toHaveLength(0);

		vi.stubEnv("LLM_OPENAI_API_KEY", "sk-openai-test");
		const later = check(shared);
		await waitForCalls(1);
		calls[0].answer(verdict());
		expect(await later).toMatchObject({ flagged: true, errors: [] });
	});

	it("ends each check on its own budget and keeps the call for the other", async () => {
		const expire = manualBudgets();
		const shared = createOpenAIImageModeration();
		const short = check(shared);
		await waitForCalls(1);
		const long = check(shared);
		await settle();
		expire(0);

		expect((await short).errors).toMatchObject([{ kind: "timeout" }]);
		expect(calls[0].signal.aborted).toBe(false);
		calls[0].answer(verdict());
		expect((await long).results).toHaveLength(1);
		expect(calls).toHaveLength(1);
	});

	it("holds a check that joins a running call to its own budget", async () => {
		const expire = manualBudgets();
		const shared = createOpenAIImageModeration();
		const long = check(shared);
		await waitForCalls(1);
		const joined = check(shared);
		await settle();
		expire(1);
		expect((await joined).errors).toMatchObject([{ kind: "timeout" }]);
		expect(calls[0].signal.aborted).toBe(false);
		calls[0].answer(verdict());
		expect((await long).results).toHaveLength(1);
	});

	it("never retries past the tightest budget still waiting", async () => {
		const shared = createOpenAIImageModeration();
		const now = Date.now();
		const clock = vi.spyOn(Date, "now");
		// Started 59.95 s ago: a 429's backoff of at least 125 ms does not fit.
		clock.mockReturnValue(now - BUDGET_MS + 50);
		const early = check(shared);
		clock.mockReturnValue(now);
		const late = check(shared);
		await waitForCalls(1);
		calls[0].answer(Response.json({}, { status: 429 }));

		expect((await early).errors).toMatchObject([{ status: 429 }]);
		expect((await late).errors).toMatchObject([{ status: 429 }]);
		expect(calls).toHaveLength(1);
	});

	it("retries within the remaining check's budget once the tightest one left", async () => {
		const shared = createOpenAIImageModeration();
		const client = new AbortController();
		const now = Date.now();
		const clock = vi.spyOn(Date, "now");
		clock.mockReturnValue(now - BUDGET_MS + 50);
		const early = check(shared, client.signal);
		clock.mockReturnValue(now);
		const late = check(shared);
		await waitForCalls(1);
		client.abort();
		await expect(early).rejects.toMatchObject({ name: "AbortError" });
		calls[0].answer(Response.json({}, { status: 429 }));

		await waitForCalls(2);
		calls[1].answer(verdict());
		expect((await late).results).toHaveLength(1);
	});

	it("ends only the check that hung up while another one waits", async () => {
		const shared = createOpenAIImageModeration();
		const client = new AbortController();
		const deciding = check(shared, client.signal);
		await waitForCalls(1);
		const shadow = check(shared);
		await settle();
		client.abort();

		await expect(deciding).rejects.toMatchObject({ name: "AbortError" });
		expect(calls[0].signal.aborted).toBe(false);
		calls[0].answer(verdict());
		expect((await shadow).results).toHaveLength(1);
		expect(calls).toHaveLength(1);
	});

	it("moderates again for a check that asks after a hang-up cancelled the call", async () => {
		const shared = createOpenAIImageModeration();
		const client = new AbortController();
		const deciding = check(shared, client.signal);
		await waitForCalls(1);
		client.abort();
		await expect(deciding).rejects.toMatchObject({ name: "AbortError" });
		expect(calls[0].signal.aborted).toBe(true);

		const shadow = check(shared);
		await waitForCalls(2);
		calls[1].answer(verdict());
		const result = await shadow;
		expect(result.errors).toEqual([]);
		expect(result.results).toHaveLength(1);
	});

	it("starts no call for a client that is already gone", async () => {
		const client = new AbortController();
		client.abort();
		await expect(
			check(createOpenAIImageModeration(), client.signal),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(calls).toHaveLength(0);
	});

	it("hands every check its own copy", async () => {
		const shared = createOpenAIImageModeration();
		const pending = [check(shared), check(shared)];
		await waitForCalls(1);
		calls[0].answer(verdict());
		const [first, second] = await Promise.all(pending);
		first.results[0].category_scores!.violence = 0;
		first.responses[0].results!.length = 0;

		expect(second.results[0].category_scores).toEqual({ violence: 0.9 });
		expect(second.responses[0].results).toHaveLength(1);
		const third = await check(shared);
		expect(third).toEqual(second);
	});

	it("gives an image the other check did not have its own call", async () => {
		const shared = createOpenAIImageModeration();
		const first = check(shared);
		const second = check(
			shared,
			undefined,
			messages("https://x.test/a.png", "https://x.test/b.png"),
		);
		await waitForCalls(2);
		expect(calls.map((call) => call.url)).toEqual([
			"https://x.test/a.png",
			"https://x.test/b.png",
		]);
		for (const call of calls) {
			call.answer(verdict());
		}
		expect((await first).results).toHaveLength(1);
		expect((await second).results).toHaveLength(2);
	});

	it("shares nothing between two requests", async () => {
		const pending = [
			check(createOpenAIImageModeration()),
			check(createOpenAIImageModeration()),
		];
		await waitForCalls(2);
		for (const call of calls) {
			call.answer(verdict());
		}
		await Promise.all(pending);
	});
});
