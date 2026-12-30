import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import {
	estimateMaxRequestCostUsd,
	resetSpendHoldsForTests,
} from "@/lib/spend-reservation.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import { cdb, db, tables } from "@llmgateway/db";
import { spendHoldKey } from "@llmgateway/shared";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

/**
 * In-flight spend holds through the full chat path: credits-funded requests of
 * a tier-0 org against a slow upstream.
 */

const MODEL = "claude-sonnet-4-6";
const MAX_TOKENS = 64_000;
const HOLD_KEY = spendHoldKey("org-id");

describe("in-flight spend holds", () => {
	const harness = createGatewayApiTestHarness();
	let previousEnvKey: string | undefined;
	let upstreamCalls = 0;
	let releaseUpstream: () => void = () => undefined;
	let upstreamGate: Promise<void> = Promise.resolve();
	let failUpstream = false;
	/** Upstream calls held open; later ones answer at once, so a request
	 * that should have been rejected fails the test instead of hanging it. */
	let holdOpenCalls = Number.POSITIVE_INFINITY;

	beforeEach(async () => {
		vi.stubEnv("GATEWAY_SPEND_HOLD_MODE", "enforce");
		resetSpendHoldsForTests();
		await redisClient.del(HOLD_KEY);
		previousEnvKey = process.env.LLM_ANTHROPIC_API_KEY;
		delete process.env.LLM_ANTHROPIC_API_KEY;
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await cdb.insert(tables.providerKey).values({
			id: "managed-anthropic",
			provider: "anthropic",
			...encryptProviderKeyForStorage("sk-ant", "managed-anthropic", null),
			managed: true,
			organizationId: null,
		});
		await harness.setProjectMode("credits");

		upstreamCalls = 0;
		failUpstream = false;
		holdOpenCalls = Number.POSITIVE_INFINITY;
		upstreamGate = new Promise((resolve) => {
			releaseUpstream = resolve;
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			upstreamCalls++;
			if (upstreamCalls <= holdOpenCalls) {
				await upstreamGate;
			}
			if (failUpstream) {
				return new Response(
					JSON.stringify({
						type: "error",
						error: { type: "api_error", message: "Internal server error" },
					}),
					{ status: 500, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify({
					id: "msg_hold",
					type: "message",
					role: "assistant",
					model: MODEL,
					content: [{ type: "text", text: "Done" }],
					stop_reason: "end_turn",
					usage: { input_tokens: 5, output_tokens: 5 },
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});
	});

	afterEach(async () => {
		releaseUpstream();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		resetSpendHoldsForTests();
		await redisClient.del(HOLD_KEY);
		if (previousEnvKey === undefined) {
			delete process.env.LLM_ANTHROPIC_API_KEY;
		} else {
			process.env.LLM_ANTHROPIC_API_KEY = previousEnvKey;
		}
	});

	const chat = async () =>
		await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				Authorization: "Bearer real-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				model: `anthropic/${MODEL}`,
				max_tokens: MAX_TOKENS,
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

	async function untilUpstreamCalls(count: number) {
		await vi.waitFor(() => expect(upstreamCalls).toBe(count), {
			timeout: 10_000,
		});
	}

	/** Credits for `n` worst-case requests plus half of one more. */
	async function fundFor(n: number) {
		const estimate = await estimateMaxRequestCostUsd({
			model: MODEL,
			provider: "anthropic",
			region: null,
			organizationId: "org-id",
			promptTokens: 10,
			maxOutputTokens: MAX_TOKENS,
		});
		expect(estimate).toBeGreaterThan(0);
		await harness.setOrganizationCredits(((n + 0.5) * estimate!).toFixed(6));
	}

	test("rejects a request the balance cannot cover next to running ones", async () => {
		await fundFor(2);
		holdOpenCalls = 2;

		const first = chat();
		await untilUpstreamCalls(1);
		const second = chat();
		await untilUpstreamCalls(2);
		expect(await redisClient.hlen(HOLD_KEY)).toBe(2);

		const third = await chat();
		expect(third.status).toBe(429);
		expect(third.headers.get("Retry-After")).toBe("5");
		expect((await third.json()).error.message).toContain(
			"2 running request(s)",
		);
		expect(upstreamCalls).toBe(2);

		releaseUpstream();
		expect((await first).status).toBe(200);
		expect((await second).status).toBe(200);

		// Every hold is returned once its request ends.
		await vi.waitFor(async () => {
			expect(await redisClient.hlen(HOLD_KEY)).toBe(0);
		});
		expect((await chat()).status).toBe(200);
	});

	test("returns the hold of a request whose upstream fails", async () => {
		await fundFor(2);
		failUpstream = true;

		const failing = chat();
		await untilUpstreamCalls(1);
		expect(await redisClient.hlen(HOLD_KEY)).toBe(1);

		releaseUpstream();
		expect((await failing).status).toBeGreaterThanOrEqual(500);
		await vi.waitFor(async () => {
			expect(await redisClient.hlen(HOLD_KEY)).toBe(0);
		});
	});

	test("never holds for trust tier 3", async () => {
		await fundFor(0);
		await harness.setTrustTierOverride(3);

		const running = [chat(), chat(), chat()];
		await untilUpstreamCalls(3);
		expect(await redisClient.exists(HOLD_KEY)).toBe(0);

		releaseUpstream();
		for (const response of await Promise.all(running)) {
			expect(response.status).toBe(200);
		}
	});

	test("never holds for enterprise orgs", async () => {
		await fundFor(0);
		await harness.setOrganizationPlan("enterprise");

		const running = [chat(), chat()];
		await untilUpstreamCalls(2);
		expect(await redisClient.exists(HOLD_KEY)).toBe(0);

		releaseUpstream();
		for (const response of await Promise.all(running)) {
			expect(response.status).toBe(200);
		}
	});
});
