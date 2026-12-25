import { serve, type ServerType } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { batchProcessLogs, processLogQueue } from "worker";

import { app } from "@/app.js";
import {
	estimateMaxRequestCostUsd,
	resetSpendHoldsForTests,
} from "@/lib/spend-reservation.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import {
	sdkToken,
	seedGatewaySdkSession,
} from "@/test-utils/gateway-sdk-session.js";
import { inferencePaths } from "@/test-utils/gateway-security-paths.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { LOG_QUEUE, redisClient } from "@llmgateway/cache";
import { cdb, db, eq, tables } from "@llmgateway/db";
import { gatewaySpendHoldsTotal } from "@llmgateway/instrumentation";
import {
	limitHitsKey,
	spendDailyKey,
	spendHoldKey,
	spendUtcDateKey,
	walletHoldKey,
} from "@llmgateway/shared";

import type { AddressInfo } from "node:net";

/** What an organization pays for its end users, through the full path. */

const realFetch = globalThis.fetch;
const PATH = "/v1/chat/completions";
const MODEL = "claude-sonnet-4-6";
const MAX_TOKENS = 64_000;
const ORG_KEY = spendHoldKey("org-id");
const WALLET_KEY = walletHoldKey("sdk-wallet");
const USAGE = { input_tokens: 5, output_tokens: 10_000 };
/** 5 input tokens at $3 and 10,000 output tokens at $15 per million. */
const COST = 0.150015;

type Upstream = (signal?: AbortSignal | null) => Promise<Response>;

const sse = (type: string, data: object) =>
	new TextEncoder().encode(
		`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
	);

function answer(): Response {
	return Response.json({
		id: "msg_wallet",
		type: "message",
		role: "assistant",
		model: MODEL,
		content: [{ type: "text", text: "Done" }],
		stop_reason: "end_turn",
		usage: USAGE,
	});
}

/** A stream that sends some text and then waits for `end`. */
function stream(
	end: (controller: ReadableStreamDefaultController) => void,
	signal?: AbortSignal | null,
): Response {
	return new Response(
		new ReadableStream({
			async start(controller) {
				signal?.addEventListener("abort", () => {
					controller.error(signal.reason);
				});
				controller.enqueue(
					sse("message_start", {
						message: { id: "msg_wallet", model: MODEL, usage: USAGE },
					}),
				);
				controller.enqueue(
					sse("content_block_delta", {
						index: 0,
						delta: { type: "text_delta", text: "Hello" },
					}),
				);
				await gate;
				end(controller);
			},
		}),
		{ headers: { "Content-Type": "text/event-stream" } },
	);
}

let gate: Promise<void> = Promise.resolve();
let openGate: () => void = () => undefined;

describe("spend of end-user wallets", () => {
	const harness = createGatewayApiTestHarness();
	const previousEnvKey = process.env.LLM_ANTHROPIC_API_KEY;
	let upstream: Upstream = async () => answer();
	let upstreamCalls = 0;

	beforeEach(async () => {
		vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", "enforce");
		vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "true");
		delete process.env.LLM_ANTHROPIC_API_KEY;
		resetSpendHoldsForTests();
		await db
			.update(tables.organization)
			.set({ plan: "free", trustTierOverride: 0 })
			.where(eq(tables.organization.id, "org-id"));
		await seedGatewaySdkSession();
		await cdb.insert(tables.providerKey).values({
			id: "managed-anthropic",
			provider: "anthropic",
			...encryptProviderKeyForStorage("sk-ant", "managed-anthropic", null),
			managed: true,
			organizationId: null,
		});
		gate = new Promise((resolve) => {
			openGate = resolve;
		});
		upstream = async () => answer();
		upstreamCalls = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
			upstreamCalls++;
			return await upstream(init?.signal);
		});
	});

	afterEach(() => {
		openGate();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		resetSpendHoldsForTests();
		if (previousEnvKey !== undefined) {
			process.env.LLM_ANTHROPIC_API_KEY = previousEnvKey;
		}
	});

	async function setWallet(balance: string) {
		await db
			.update(tables.endCustomer)
			.set({ mode: "live" })
			.where(eq(tables.endCustomer.id, "sdk-customer"));
		await db
			.update(tables.wallet)
			.set({ balance, mode: "live" })
			.where(eq(tables.wallet.id, "sdk-wallet"));
	}

	const headers = {
		Authorization: `Bearer ${sdkToken}`,
		Origin: "https://allowed.example",
		"Content-Type": "application/json",
	};

	const request = (body: { stream?: boolean } = {}) => ({
		method: "POST",
		headers,
		body: JSON.stringify({
			model: `anthropic/${MODEL}`,
			max_tokens: MAX_TOKENS,
			messages: [{ role: "user", content: "Hello" }],
			...body,
		}),
	});
	const chat = async (signal?: AbortSignal) =>
		await app.request(PATH, { ...request(), signal });

	/** The running requests' holds; the costs that wait for the worker. */
	async function entries() {
		const fields = await redisClient.hkeys(WALLET_KEY);
		return {
			running: fields.filter((field) => !/^log:|^balance$/.test(field)).length,
			unbilled: fields.filter((field) => field.startsWith("log:")).length,
		};
	}

	/** What the organization covers of them, in USD. */
	async function orgPart() {
		const part = await redisClient.hget(ORG_KEY, WALLET_KEY);
		return Number(part?.split("|")[0] ?? 0) / 1_000_000;
	}

	async function expectNothingHeld() {
		await vi.waitFor(async () => {
			expect(await entries()).toEqual({ running: 0, unbilled: 0 });
			expect(await redisClient.exists(ORG_KEY)).toBe(0);
		});
	}

	async function bill() {
		await vi.waitFor(async () => {
			await processLogQueue();
			expect(await db.query.log.findMany()).toHaveLength(1);
		});
		await batchProcessLogs();
	}

	const recordedSpend = async () =>
		Number(await redisClient.get(spendDailyKey("org-id", Date.now())));

	async function untilHeld() {
		await vi.waitFor(async () => {
			expect(upstreamCalls).toBe(1);
			expect((await entries()).running).toBe(1);
			expect(await orgPart()).toBeGreaterThan(0);
		});
	}

	test("holds the cost of a request until it is billed, then counts the rest once", async () => {
		await setWallet("0.05");
		upstream = async () => {
			await gate;
			return answer();
		};
		const running = chat();
		await untilHeld();
		const estimate = await estimateMaxRequestCostUsd({
			model: MODEL,
			provider: "anthropic",
			region: null,
			organizationId: "org-id",
			promptTokens: 10,
			maxOutputTokens: MAX_TOKENS,
		});
		expect(await orgPart()).toBeCloseTo(estimate! - 0.05, 3);

		openGate();
		expect((await running).status).toBe(200);
		await vi.waitFor(async () => {
			expect(await entries()).toEqual({ running: 0, unbilled: 1 });
		});
		expect(await orgPart()).toBeCloseTo(COST - 0.05, 6);
		const before = await recordedSpend();

		await bill();
		await expectNothingHeld();
		expect((await recordedSpend()) - before).toBeCloseTo(COST - 0.05, 6);
		await batchProcessLogs();
		expect((await recordedSpend()) - before).toBeCloseTo(COST - 0.05, 6);
	});

	test("holds the cost while the row waits for a background check", async () => {
		let settle: () => void = () => undefined;
		const settled = new Promise<void>((resolve) => {
			settle = resolve;
		});
		vi.stubEnv("LLM_OPENAI_API_KEY", "sk-openai");
		await harness.setContentFilterSettings({ providerIds: ["anthropic"] });
		const provider = vi.mocked(globalThis.fetch).getMockImplementation()!;
		let checks = 0;
		vi.mocked(globalThis.fetch).mockImplementation(async (url, init) => {
			if (!String(url).endsWith("/moderations")) {
				return await provider(url, init);
			}
			checks++;
			await settled;
			return Response.json({
				id: "modr",
				model: "omni-moderation-latest",
				results: [{ flagged: false, category_scores: {} }],
			});
		});
		try {
			await setWallet("0.05");
			expect((await chat()).status).toBe(200);
			await vi.waitFor(async () => {
				expect(checks).toBe(1);
				expect(await entries()).toEqual({ running: 0, unbilled: 1 });
			});
			expect(await orgPart()).toBeCloseTo(COST - 0.05, 3);
			expect(await redisClient.llen(LOG_QUEUE)).toBe(0);
		} finally {
			settle();
		}
		const before = await recordedSpend();
		await bill();
		await expectNothingHeld();
		// The storage of the row counts, too.
		expect((await recordedSpend()) - before).toBeCloseTo(COST - 0.05, 3);
	});

	test("answers without the early hold when Redis does not", async () => {
		let settle: () => void = () => undefined;
		const settled = new Promise<void>((resolve) => {
			settle = resolve;
		});
		vi.stubEnv("LLM_OPENAI_API_KEY", "sk-openai");
		await harness.setContentFilterSettings({ providerIds: ["anthropic"] });
		vi.mocked(globalThis.fetch).mockImplementation(async (url) => {
			if (!String(url).endsWith("/moderations")) {
				return answer();
			}
			await settled;
			return Response.json({
				id: "modr",
				model: "omni-moderation-latest",
				results: [{ flagged: false, category_scores: {} }],
			});
		});
		await setWallet("0.05");
		let unanswered = 0;
		const evaluate = redisClient.eval.bind(redisClient);
		const redis = vi.spyOn(redisClient, "eval").mockImplementation((async (
			...args: Parameters<typeof evaluate>
		) => {
			if (args.some((arg) => String(arg).includes('"field":"log:'))) {
				unanswered++;
				return await new Promise(() => undefined);
			}
			return await evaluate(...args);
		}) as typeof redisClient.eval);
		try {
			const res = await Promise.race([
				chat(),
				new Promise<undefined>((resolve) => {
					setTimeout(resolve, 5_000);
				}),
			]);
			expect(res?.status).toBe(200);
			expect(unanswered).toBe(1);
			await vi.waitFor(async () => {
				expect(await entries()).toEqual({ running: 0, unbilled: 0 });
			});
		} finally {
			redis.mockRestore();
			settle();
		}
		// The row tries again, as Redis never confirmed the first write.
		await vi.waitFor(async () => {
			expect(await entries()).toEqual({ running: 0, unbilled: 1 });
		});
		await bill();
		await expectNothingHeld();
	});

	test("returns the hold of a request whose upstream fails", async () => {
		await setWallet("0.05");
		upstream = async () => {
			await gate;
			return Response.json(
				{ type: "error", error: { type: "api_error", message: "Failed" } },
				{ status: 500 },
			);
		};
		const failing = chat();
		await untilHeld();
		openGate();
		expect((await failing).status).toBeGreaterThanOrEqual(500);
		await expectNothingHeld();
	});

	test("returns the hold of a request the client leaves", async () => {
		await setWallet("0.05");
		upstream = async (signal) =>
			await new Promise((_, reject) => {
				signal?.addEventListener("abort", () => reject(signal.reason as Error));
			});
		const client = new AbortController();
		const leaving = chat(client.signal);
		await untilHeld();
		client.abort();
		await leaving;
		await bill();
		await expectNothingHeld();
	});

	test.each([
		["ends", "finish"],
		["breaks", "break"],
		["is left by the client", "leave"],
	] as const)("bills and returns the hold when a stream %s", async (_, how) => {
		await setWallet("0.05");
		upstream = async (signal) =>
			stream((controller) => {
				if (how === "break") {
					controller.error(new Error("terminated"));
					return;
				}
				controller.enqueue(
					sse("message_delta", {
						delta: { stop_reason: "end_turn" },
						usage: USAGE,
					}),
				);
				controller.enqueue(sse("message_stop", {}));
				controller.close();
			}, signal);
		// Holds end with the connection, so this needs a real one.
		const server = await new Promise<ServerType>((resolve) => {
			const started = serve({ fetch: app.fetch, port: 0 }, () =>
				resolve(started),
			);
		});
		const client = new AbortController();
		const { port } = server.address() as AddressInfo;
		const res = await realFetch(`http://localhost:${port}${PATH}`, {
			...request({ stream: true }),
			signal: client.signal,
		});
		const reader = res.body!.getReader();
		await reader.read();
		await untilHeld();
		if (how === "leave") {
			client.abort();
		} else {
			openGate();
			while (!(await reader.read()).done) {
				// Drain.
			}
		}
		await vi.waitFor(async () => {
			expect((await entries()).running).toBe(0);
		});
		await bill();
		await expectNothingHeld();
		server.close();
	});

	test("refuses a shortfall once the organization's cap is reached", async () => {
		await redisClient.set(spendDailyKey("org-id", Date.now()), "25");
		await setWallet("0.05");
		const res = await chat();
		expect(res.status).toBe(429);
		expect(res.headers.get("Retry-After")).toBeTruthy();
		// The request rate stays visible, the $25 cap does not.
		expect(res.headers.get("RateLimit-Limit")).not.toBe("25");
		expect(res.headers.get("X-RateLimit-Limit")).not.toBe("25");
		const body = await res.text();
		expect(body).toContain("Try again later.");
		expect(body).not.toMatch(/org-id|\$|organization/i);
		expect(upstreamCalls).toBe(0);
		await expectNothingHeld();

		// A top-up counts within seconds, though the wallet is cached for longer.
		await setWallet("5");
		await vi.waitFor(
			async () => {
				const funded = await chat();
				expect(funded.status).toBe(200);
				expect(funded.headers.get("Retry-After")).toBeNull();
			},
			{ timeout: 5_000, interval: 500 },
		);
	});

	test.each([
		["shadow", 0, 1],
		["shadow", 3, 1],
		["off", 0, 0],
		["off", 3, 0],
	])(
		"runs a shortfall at a reached cap with holds in mode %s, tier %i",
		async (mode, tier, counted) => {
			vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", mode);
			const hits = limitHitsKey(spendUtcDateKey(Date.now()));
			await redisClient.del(hits);
			await harness.setTrustTierOverride(tier);
			await redisClient.set(spendDailyKey("org-id", Date.now()), "1000000");
			await setWallet("0.05");
			gatewaySpendHoldsTotal.reset();
			const res = await chat();
			expect(res.status).toBe(200);
			expect(res.headers.get("Retry-After")).toBeNull();
			const { values } = await gatewaySpendHoldsTotal.get();
			expect(values).toEqual(
				counted
					? [
							{
								labels: { result: "shadow_cap_reached", reason: "daily" },
								value: counted,
							},
						]
					: [],
			);
			expect(await redisClient.exists(hits)).toBe(0);

			// The organization still pays what the wallet cannot.
			const before = await recordedSpend();
			await bill();
			expect((await recordedSpend()) - before).toBeCloseTo(COST - 0.05, 6);
			await expectNothingHeld();
		},
	);

	// Sessions cannot use realtime; video-credit-gate.spec.ts covers videos.
	const billedPaths = inferencePaths.filter(
		({ path }) => !/realtime|videos/.test(path),
	);
	beforeEach(() => {
		for (const provider of [
			"OPENAI",
			"MISTRAL",
			"DEEPINFRA",
			"PERPLEXITY",
			"GOOGLE_AI_STUDIO",
			"X_AI",
			"TYPESAFE",
		]) {
			vi.stubEnv(`LLM_${provider}_API_KEY`, "sk-managed");
		}
	});
	/** The mock server answers for every provider; it has no OpenAI images. */
	function answerEveryProvider() {
		vi.mocked(globalThis.fetch).mockImplementation(async (url, init) => {
			const { pathname, search } = new URL(String(url));
			const [, images] = /\/images\/(generation|edit)s?$/.exec(pathname) ?? [];
			return images
				? new Response(
						sse(`image_${images}.completed`, {
							b64_json: "aGVsbG8=",
							usage: { input_tokens: 5, output_tokens: 10, total_tokens: 15 },
						}),
						{ headers: { "Content-Type": "text/event-stream" } },
					)
				: await realFetch(`${harness.mockServerUrl}${pathname}${search}`, init);
		});
	}
	const post = async ({ path, body, multipart }: (typeof billedPaths)[0]) =>
		await app.request(path, {
			method: "POST",
			headers: {
				Authorization: headers.Authorization,
				Origin: headers.Origin,
				...(!multipart && { "Content-Type": "application/json" }),
				...(path.includes("/ai/") && {
					"ai-language-model-id": "gpt-4o-mini",
				}),
			},
			body: multipart ? multipart() : JSON.stringify(body),
		});

	test.each(billedPaths)(
		"$path runs for a funded wallet once a cap is reached",
		async (endpoint) => {
			await redisClient.set(spendDailyKey("org-id", Date.now()), "25");
			await setWallet("50");
			answerEveryProvider();
			const res = await post(endpoint);
			expect(res.status, await res.text()).toBe(200);
		},
	);

	test.each(billedPaths)(
		"$path names only the wallet when it is empty",
		async (endpoint) => {
			await redisClient.set(spendDailyKey("org-id", Date.now()), "25");
			await db
				.update(tables.organization)
				.set({ chatPlan: "starter" })
				.where(eq(tables.organization.id, "org-id"));
			await setWallet("0");
			const res = await post(endpoint);
			const body = await res.text();
			expect(res.status, body).toBe(402);
			expect(body).toMatch(/wallet/i);
			expect(body).not.toMatch(/org-id|organization/i);
			expect(res.headers.get("RateLimit-Limit")).not.toBe("25");
		},
	);

	test.each([
		["embeddings", 0],
		["chat above the hold ceiling", 3],
	])("%s follow the wallet's balance at a reached cap", async (_, tier) => {
		const hits = limitHitsKey(spendUtcDateKey(Date.now()));
		await redisClient.del(hits);
		await harness.setTrustTierOverride(tier);
		await redisClient.set(spendDailyKey("org-id", Date.now()), "1000000");
		await setWallet("5");
		if (tier !== 3) {
			answerEveryProvider();
		}
		const send =
			tier === 3
				? chat
				: async () =>
						await post(
							billedPaths.find(({ path }) => path.endsWith("/embeddings"))!,
						);
		const funded = await send();
		expect(funded.status, await funded.text()).toBe(200);
		expect(await redisClient.exists(hits)).toBe(0);
		await setWallet("0");
		await vi.waitFor(
			async () => {
				const res = await send();
				expect([402, 429]).toContain(res.status);
				expect(await res.text()).not.toMatch(/org-id|organization/i);
			},
			{ timeout: 5_000, interval: 500 },
		);
	});

	test("counts the shortfall of a request without a hold", async () => {
		await harness.setTrustTierOverride(3);
		await setWallet("0.05");
		expect((await chat()).status).toBe(200);
		await expectNothingHeld();
		const before = await recordedSpend();
		await bill();
		expect((await recordedSpend()) - before).toBeCloseTo(COST - 0.05, 6);
	});
});
