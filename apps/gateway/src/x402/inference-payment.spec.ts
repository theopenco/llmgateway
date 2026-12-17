import { randomBytes } from "node:crypto";
import { createServer } from "node:http";

import { Decimal } from "decimal.js";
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
import { batchProcessLogs } from "worker";

import { app } from "@/app.js";
import { createSessionProviderStore } from "@/lib/preferred-provider.js";
import {
	checkProviderRateLimit,
	peekProviderRateLimit,
} from "@/lib/provider-rate-limit.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import {
	clearCache,
	waitForLogByRequestId,
} from "@/test-utils/test-helpers.js";

import * as actions from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import * as urls from "@llmgateway/shared/url-safety-node";

import type { PaymentPayload, Requirements } from "./facilitator.js";

const body = {
	model: "openai/gpt-4o-mini",
	messages: [{ role: "user", content: "test" }],
	max_tokens: 128,
};
const payTo = `0x${"11".repeat(20)}`;
const payer = `0x${"22".repeat(20)}`;
const txHash = () => `0x${randomBytes(32).toString("hex")}`;
const fakeSignature = `0x${"33".repeat(65)}`;
const encode = (data: unknown) =>
	Buffer.from(JSON.stringify(data)).toString("base64");
function decode(response: Response, header: string) {
	const encoded = response.headers.get(header);
	expect(encoded).toBeTruthy();
	return JSON.parse(Buffer.from(encoded!, "base64").toString("utf8"));
}

function request(
	payload?: PaymentPayload,
	options: {
		body?: object;
		headers?: Record<string, string>;
		path?: string;
		signal?: AbortSignal;
	} = {},
) {
	return app.request(options.path ?? "/v1/chat/completions", {
		method: "POST",
		signal: options.signal,
		headers: {
			"content-type": "application/json",
			authorization: "Bearer test-token",
			"x-payment-mode": "x402",
			...(payload && { "payment-signature": encode(payload) }),
			...options.headers,
		},
		body: JSON.stringify(options.body ?? body),
	});
}

async function quote(input: object = body, headers?: Record<string, string>) {
	const res = await request(undefined, { body: input, headers });
	expect(res.status, await res.clone().text()).toBe(402);
	const required = decode(res, "payment-required") as {
		x402Version: number;
		resource: PaymentPayload["resource"];
		accepts: Requirements[];
	};
	expect(required.x402Version).toBe(2);
	expect(required.resource.url).toBe(
		"https://gateway.example/v1/chat/completions",
	);
	expect(required.accepts).toHaveLength(1);
	const [accepted] = required.accepts;
	expect(accepted).toMatchObject({
		scheme: "exact",
		network: "eip155:8453",
		payTo,
	});
	expect(new Decimal(accepted.amount).isPositive()).toBe(true);
	return {
		x402Version: 2,
		resource: required.resource,
		accepted,
		payload: {
			signature: fakeSignature,
			authorization: {
				from: payer,
				to: payTo,
				value: accepted.amount,
				nonce: accepted.extra.nonce,
				validAfter: "0",
				validBefore: accepted.extra.validBefore,
			},
		},
	} satisfies PaymentPayload;
}

async function credits() {
	const org = await db.query.organization.findFirst({
		where: { id: "org-id" },
		columns: { credits: true },
	});
	return new Decimal(org!.credits);
}

async function paymentRow(payment: PaymentPayload) {
	return await db.query.inferencePayment.findFirst({
		where: { nonce: payment.payload.authorization.nonce },
	});
}

describe("x402 exact chat inference", () => {
	const harness = createGatewayApiTestHarness();
	const calls: {
		path: string;
		body: {
			x402Version: number;
			paymentRequirements: Requirements;
			paymentPayload: PaymentPayload;
		};
	}[] = [];
	let facilitatorUrl: string;
	let scenario = "success";
	let providerCalls = 0;
	let transaction = txHash();
	const facilitator = createServer(async (req, res) => {
		let data = "";
		for await (const chunk of req) {
			data += chunk.toString();
		}
		const path = req.url!;
		calls.push({ path, body: JSON.parse(data) });
		res.setHeader("content-type", "application/json");
		if (scenario === "stalled-headers") {
			return;
		}
		if (scenario === "redirect") {
			res.writeHead(302, { location: "/not-allowed" }).end();
		} else if (scenario === "stalled-body") {
			res.write("{");
		} else if (scenario === "oversize") {
			res.end("a".repeat(18000));
		} else if (path === "/v2/verify") {
			res.end(JSON.stringify({ isValid: scenario !== "invalid", payer }));
		} else if (scenario === "failed") {
			res.end(JSON.stringify({ success: false, transaction: "" }));
		} else {
			if (scenario === "record-interrupted") {
				vi.spyOn(db, "update").mockImplementationOnce(() => {
					throw new Error("Simulated confirmation write failure");
				});
			}
			if (scenario === "interrupted") {
				vi.spyOn(db, "transaction").mockRejectedValueOnce(
					new Error("Simulated credit transaction failure"),
				);
			}
			res.end(
				JSON.stringify({
					success: true,
					network: "eip155:8453",
					payer: scenario === "mismatch" ? payTo : payer,
					transaction,
				}),
			);
		}
	});
	beforeAll(async () => {
		await new Promise<void>((resolve) =>
			facilitator.listen(0, "127.0.0.1", resolve),
		);
		const address = facilitator.address();
		if (!address || typeof address === "string") {
			throw new Error("Missing local facilitator port");
		}
		facilitatorUrl = `http://127.0.0.1:${address.port}`;
	});
	afterAll(() => {
		facilitator.closeAllConnections();
		facilitator.close();
	});
	beforeEach(async () => {
		scenario = "success";
		transaction = txHash();
		calls.length = 0;
		providerCalls = 0;
		const localFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.startsWith(harness.mockServerUrl)) {
				providerCalls++;
			} else if (!url.startsWith(facilitatorUrl)) {
				throw new Error("Only local payment and provider requests are allowed");
			}
			return await localFetch(input, init);
		});
		vi.stubEnv("X402_ENABLED", "true");
		vi.stubEnv("X402_PAY_TO", payTo);
		vi.stubEnv("X402_FACILITATOR_URL", "https://facilitator.example/v2");
		vi.stubEnv("GATEWAY_URL", "https://gateway.example");
		vi.stubEnv("LLM_OPENAI_API_KEY", "local-only");
		vi.stubEnv("LLM_OPENAI_BASE_URL", harness.mockServerUrl);
		vi.spyOn(urls, "fetchSafeUserUrl").mockImplementation(
			async (input, init) => {
				const url = new URL(input);
				expect(url.origin).toBe("https://facilitator.example");
				expect(init?.redirect).toBe("error");
				expect(init?.method).toBe("POST");
				return await fetch(`${facilitatorUrl}${url.pathname}`, init);
			},
		);
		await harness.setProjectMode("credits");
		await harness.setOrganizationCredits("0");
		await db.insert(tables.apiKey).values(
			["test-token", "other-key"].map((token, i) => ({
				id: `payment-key-${i}`,
				...hashApiKeyForStorage(token),
				projectId: "project-id",
				description: "Payment test",
				createdBy: "user-id",
			})),
		);
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await db
			.delete(tables.inferencePayment)
			.where(eq(tables.inferencePayment.organizationId, "org-id"));
	});

	test("publishes the quote, retry and receipt headers in OpenAPI", async () => {
		const spec = await app.request("/openapi.json");
		expect(await spec.json()).toMatchObject({
			paths: {
				"/v1/chat/completions": {
					post: {
						parameters: expect.arrayContaining([
							expect.objectContaining({ in: "header", name: "x-payment-mode" }),
							expect.objectContaining({
								in: "header",
								name: "payment-signature",
							}),
						]),
						responses: {
							200: {
								headers: { "Payment-Response": { schema: { type: "string" } } },
							},
							402: {
								headers: { "Payment-Required": { schema: { type: "string" } } },
							},
							409: { description: expect.stringContaining("already claimed") },
						},
					},
				},
			},
		});
	});

	async function limitProvider() {
		await db.insert(tables.rateLimit).values({
			id: "x402-one-slot",
			organizationId: "org-id",
			provider: "openai",
			model: "gpt-4o-mini",
			mode: "strict",
			maxRpm: 1,
		});
	}

	test("quotes round storage and inference up together and reject totals over the cap", async () => {
		expect((await quote({ ...body, max_tokens: 130 })).accepted.amount).toBe(
			"95",
		);
		const calculate = actions.calculateCosts;
		vi.spyOn(actions, "calculateCosts").mockImplementationOnce(
			async (...args) => {
				const costs = await calculate(...args);
				if (costs.totalCost === null) {
					throw new Error("Expected a priced model");
				}
				return { ...costs, totalCost: 10 };
			},
		);
		const response = await request();
		expect(response.status).toBe(400);
		expect(await response.text()).toContain("exceeds the x402 payment limit");
	});

	test("only one concurrent payment can reserve the last provider slot", async () => {
		await limitProvider();
		const payments = await Promise.all([quote(), quote()]);
		const replies = await Promise.all(
			payments.map((payment) => request(payment)),
		);
		expect(replies.map((reply) => reply.status).sort()).toEqual([200, 429]);
		expect(calls.filter((call) => call.path === "/v2/settle")).toHaveLength(1);
		expect(providerCalls).toBe(1);
	});

	test("only funded requests advance round-robin credentials", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		await db.insert(tables.providerKey).values(
			["round-a", "round-b"].map((id, sortOrder) => ({
				id,
				sortOrder,
				provider: "openai",
				managed: true,
				organizationId: null,
				selectionStrategy: "round_robin" as const,
				config: { baseUrl: harness.mockServerUrl },
				...actions.encryptProviderKeyForStorage(`local-${id}`, id, null),
			})),
		);

		for (let i = 0; i < 2; i++) {
			transaction = txHash();
			const paid = await request(await quote());
			expect(paid.status).toBe(200);
		}
		const credentials = vi
			.mocked(globalThis.fetch)
			.mock.calls.filter(([input]) =>
				String(input).startsWith(harness.mockServerUrl),
			)
			.map(([, init]) => new Headers(init?.headers).get("authorization"));
		expect(credentials.every(Boolean)).toBe(true);
		expect(new Set(credentials).size).toBe(2);
	});

	test("rejected and duplicate proofs leave the last provider slot and session pin intact", async () => {
		const headers = { "x-session-id": "payment-session" };
		const store = createSessionProviderStore(
			"org-id",
			"gpt-4o-mini",
			headers["x-session-id"],
			3600,
		);
		const spent = await quote(body, headers);
		expect((await request(spent, { headers })).status).toBe(200);
		await limitProvider();
		await clearCache();
		await store.set("other");
		const signed = await quote(body, headers);
		expect((await request(spent, { headers })).status).toBe(409);
		expect(
			(
				await request(signed, {
					headers: { ...headers, "payment-signature": "invalid" },
				})
			).status,
		).toBe(402);
		scenario = "invalid";
		expect((await request(signed, { headers })).status).toBe(402);
		scenario = "failed";
		expect((await request(signed, { headers })).status).toBe(402);
		expect((await store.get())?.providerId).toBe("other");
		scenario = "success";
		transaction = txHash();
		expect(
			(await request(await quote(body, headers), { headers })).status,
		).toBe(200);
		expect((await store.get())?.providerId).toBe("openai");
		expect((await request()).status).toBe(429);
	});

	test("rechecks capacity after verification and before transfer", async () => {
		await limitProvider();
		const signed = await quote();
		const verify = vi.mocked(urls.fetchSafeUserUrl).getMockImplementation()!;
		vi.mocked(urls.fetchSafeUserUrl).mockImplementationOnce(async (...args) => {
			await checkProviderRateLimit("org-id", "openai", "gpt-4o-mini");
			return await verify(...args);
		});
		expect((await request(signed)).status).toBe(429);
		expect(calls.map((c) => c.path)).toEqual(["/v2/verify"]);
		expect(await paymentRow(signed)).toBeUndefined();
	});

	test("disconnect during nonce insertion leaves an unsubmitted, non-replayable claim", async () => {
		await limitProvider();
		const signed = await quote();
		const controller = new AbortController();
		const insert = db.insert.bind(db);
		vi.spyOn(db, "insert").mockImplementation((table) => {
			if (table === tables.inferencePayment) {
				controller.abort();
			}
			return insert(table);
		});
		await request(signed, { signal: controller.signal });
		expect((await paymentRow(signed))?.status).toBe("unsubmitted");
		const retry = await request(signed);
		expect(retry.status).toBe(402);
		expect(await retry.text()).toContain("not submitted");
		expect(
			(
				await request({
					...signed,
					payload: { ...signed.payload, signature: `0x${"44".repeat(65)}` },
				})
			).status,
		).toBe(409);
		expect(
			(await peekProviderRateLimit("org-id", "openai", "gpt-4o-mini")).limits
				.rpm.currentCount,
		).toBe(0);
		expect(calls.map((c) => c.path)).toEqual(["/v2/verify"]);
		expect(providerCalls).toBe(0);
	});

	test("an unsigned quote does not consume the only provider slot", async () => {
		await limitProvider();
		const signed = await quote();
		expect(providerCalls).toBe(0);
		expect((await request(signed)).status).toBe(200);
		expect((await request()).status).toBe(429);
		expect(providerCalls).toBe(1);
		expect(calls.map((c) => c.path)).toEqual(["/v2/verify", "/v2/settle"]);
	});

	test("refuses time-based pricing before quoting", async () => {
		vi.stubEnv("LLM_DEEPSEEK_API_KEY", "local-only");
		vi.stubEnv("LLM_DEEPSEEK_BASE_URL", harness.mockServerUrl);
		const result = await request(undefined, {
			body: { ...body, model: "deepseek/deepseek-v4-pro" },
		});
		expect(result.status, await result.clone().text()).toBe(400);
		expect(await result.text()).toContain("time-based pricing");
		expect(result.headers.has("payment-required")).toBe(false);
		expect(calls).toHaveLength(0);
		expect(providerCalls).toBe(0);
	});

	test("requires authentication and opt-in; disabled mode never silently bills", async () => {
		expect(
			(
				await request(undefined, {
					headers: { authorization: "Bearer invalid" },
				})
			).status,
		).toBe(401);
		const signed = await quote();
		vi.stubEnv("X402_ENABLED", undefined);
		expect((await request(signed)).status).toBe(403);
		expect(await paymentRow(signed)).toBeUndefined();
		expect(providerCalls).toBe(0);
		expect((await request()).status).toBe(403);
		const normal = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer test-token",
			},
			body: JSON.stringify(body),
		});
		expect(normal.status).toBe(402);
		expect(normal.headers.has("payment-required")).toBe(false);
		expect(calls).toHaveLength(0);
	});

	test("refuses alternate routes, missing opt-in, streaming, unsafe configuration and BYOK", async () => {
		for (const path of [
			"/v1/messages",
			"/v1/responses",
			"/v1/embeddings",
			"/v4/ai/language-model",
			"/mcp",
		]) {
			expect((await request(undefined, { path })).status).toBe(400);
		}
		expect(
			(
				await request(undefined, {
					headers: { "x-payment-mode": "", "payment-signature": "bad" },
				})
			).status,
		).toBe(400);
		expect(
			(await request(undefined, { body: { ...body, stream: true } })).status,
		).toBe(400);
		await harness.setProjectMode("api-keys");
		await clearCache();
		expect((await request()).status).toBe(400);
		vi.stubEnv("X402_FACILITATOR_URL", "https://127.0.0.1");
		expect((await request()).status).toBe(403);
		expect(calls).toHaveLength(0);
	});

	test("rechecks the configured IP rule and key budget before payment", async () => {
		const signed = await quote();
		vi.stubEnv("CLIENT_IP_HEADER", "X-Client-Ip");
		await db.insert(tables.apiKeyIamRule).values({
			apiKeyId: "payment-key-0",
			ruleType: "allow_ip_cidrs",
			ruleValue: { ipCidrs: ["192.0.2.0/24"] },
			status: "active",
		});
		await clearCache();
		expect(
			(
				await request(signed, {
					headers: {
						"x-forwarded-for": "192.0.2.1",
						"x-client-ip": "198.51.100.1",
					},
				})
			).status,
		).toBe(403);
		await db
			.update(tables.apiKey)
			.set({ usageLimit: "1", usage: "1" })
			.where(eq(tables.apiKey.id, "payment-key-0"));
		await clearCache();
		expect(
			(await request(signed, { headers: { "x-client-ip": "192.0.2.1" } }))
				.status,
		).toBe(401);
		expect(calls).toHaveLength(0);
	});

	test("binds the signed nonce to terms, inference and API key", async () => {
		const signed = await quote();
		const otherBody = {
			...body,
			messages: [{ role: "user", content: "same" }],
		};
		const other = await quote(otherBody);
		const auth = signed.payload.authorization;
		for (const authorization of [
			{ ...auth, to: payer },
			{ ...auth, value: "1" },
			{ ...auth, validBefore: "1" },
			{ ...auth, nonce: txHash() },
		]) {
			expect(
				(
					await request({
						...signed,
						payload: { ...signed.payload, authorization },
					})
				).status,
			).toBe(402);
		}
		expect(
			(
				await request(signed, {
					headers: {
						"payment-signature": encode({
							...signed,
							accepted: { ...signed.accepted, network: "eip155:1" },
						}),
					},
				})
			).status,
		).toBe(402);
		expect(
			(await request(signed, { headers: { "payment-signature": "invalid" } }))
				.status,
		).toBe(402);
		expect((await request(signed, { body: otherBody })).status).toBe(402);
		expect(
			(
				await request(
					{ ...other, payload: signed.payload },
					{ body: otherBody },
				)
			).status,
		).toBe(402);
		expect(
			(
				await request(signed, {
					headers: { authorization: "Bearer other-key" },
				})
			).status,
		).toBe(402);
		expect(
			(await request(signed, { headers: { "x-session-id": "different" } }))
				.status,
		).toBe(402);
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(new Date(Number(auth.validBefore) * 1000));
			expect((await request(signed)).status).toBe(402);
		} finally {
			vi.useRealTimers();
		}
		expect(calls).toHaveLength(0);
		expect(await paymentRow(signed)).toBeUndefined();
	});

	test("settles and funds once under parallel retries, then bills actual usage", async () => {
		const signed = await quote();
		expect(calls).toHaveLength(0);
		expect((await credits()).isZero()).toBe(true);
		const replies = await Promise.all([request(signed), request(signed)]);
		expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
		const paid = replies.find((r) => r.ok)!;
		expect(decode(paid, "payment-response")).toMatchObject({
			success: true,
			transaction,
			payer,
			network: "eip155:8453",
		});
		expect((await request(signed)).status).toBe(409);
		expect(providerCalls).toBe(1);
		expect(calls[0].path).toBe("/v2/verify");
		expect(calls.filter((c) => c.path === "/v2/settle")).toHaveLength(1);
		for (const call of calls) {
			expect(call.body).toEqual({
				x402Version: 2,
				paymentPayload: signed,
				paymentRequirements: signed.accepted,
			});
		}
		const log = await waitForLogByRequestId(paid.headers.get("x-request-id")!);
		const row = await paymentRow(signed);
		expect(row).toMatchObject({
			status: "credited",
			logId: log.id,
			transactionHash: transaction,
			apiKeyId: "payment-key-0",
			organizationId: "org-id",
			projectId: "project-id",
		});
		expect(JSON.stringify(row).includes(fakeSignature)).toBe(false);
		const funding = new Decimal(signed.accepted.amount).div(1_000_000);
		expect((await credits()).eq(funding)).toBe(true);
		const events = await db.query.transaction.findMany({
			where: { externalReference: transaction },
		});
		expect(events).toHaveLength(1);
		expect(new Decimal(events[0].creditAmount!).eq(funding)).toBe(true);
		expect(log.cost).toBeGreaterThan(0);
		await batchProcessLogs();
		await batchProcessLogs();
		expect((await credits()).toNumber()).toBeCloseTo(
			funding
				.minus(log.cost!)
				.minus(log.dataStorageCost ?? 0)
				.toNumber(),
			9,
		);
		const key = await db.query.apiKey.findFirst({
			where: { id: "payment-key-0" },
		});
		expect(new Decimal(key!.usage).toNumber()).toBeCloseTo(log.cost!, 9);
	});

	test.each([
		"invalid",
		"stalled-headers",
		"stalled-body",
		"oversize",
		"redirect",
	])("verification fails closed: %s", async (mode) => {
		const signed = await quote();
		scenario = mode;
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
			timeout(ms === 5000 ? 150 : ms),
		);
		expect((await request(signed)).status).toBe(mode === "invalid" ? 402 : 503);
		expect(calls.map((c) => c.path)).toEqual(["/v2/verify"]);
		expect(await paymentRow(signed)).toBeUndefined();
		expect((await credits()).isZero()).toBe(true);
	});

	test.each(["failed", "mismatch"])(
		"unsettled funds cannot be used or replayed: %s",
		async (mode) => {
			const signed = await quote();
			scenario = mode;
			expect((await request(signed)).status).toBe(
				mode === "failed" ? 402 : 503,
			);
			expect((await request(signed)).status).toBe(409);
			expect(calls.map((c) => c.path)).toEqual(["/v2/verify", "/v2/settle"]);
			expect((await paymentRow(signed))?.status).toBe(
				mode === "failed" ? "failed" : "pending",
			);
			expect((await credits()).isZero()).toBe(true);
		},
	);

	test("retries a lost confirmation write by nonce, not the transfer", async () => {
		const signed = await quote();
		scenario = "record-interrupted";
		expect((await request(signed)).status).toBe(200);
		expect((await request(signed)).status).toBe(409);
		expect(await paymentRow(signed)).toMatchObject({
			status: "credited",
			transactionHash: transaction,
		});
		expect((await credits()).mul(1_000_000).eq(signed.accepted.amount)).toBe(
			true,
		);
		expect(calls.map((c) => c.path)).toEqual(["/v2/verify", "/v2/settle"]);
		expect(providerCalls).toBe(1);
	});

	test("only the original proof can recover confirmed funds after expiry", async () => {
		const signed = await quote();
		scenario = "interrupted";
		const interrupted = await request(signed);
		expect(interrupted.status).toBe(503);
		expect(interrupted.headers.has("payment-response")).toBe(false);
		expect((await paymentRow(signed))?.status).toBe("confirmed");
		expect((await credits()).isZero()).toBe(true);
		expect(
			(
				await request({
					...signed,
					payload: { ...signed.payload, signature: `0x${"44".repeat(65)}` },
				})
			).status,
		).toBe(409);
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime((Number(signed.accepted.extra.validBefore) + 1) * 1000);
			expect(
				(
					await request(signed, {
						headers: { authorization: "Bearer other-key" },
					})
				).status,
			).toBe(402);
			expect((await request(signed)).status).toBe(200);
			expect((await request(signed)).status).toBe(409);
		} finally {
			vi.useRealTimers();
		}
		expect(providerCalls).toBe(1);
		expect(
			await db.query.transaction.findMany({
				where: { externalReference: transaction },
			}),
		).toHaveLength(1);
		expect((await paymentRow(signed))?.status).toBe("credited");
		expect((await credits()).mul(1_000_000).eq(signed.accepted.amount)).toBe(
			true,
		);
		expect(calls.map((c) => c.path)).toEqual(["/v2/verify", "/v2/settle"]);
	});

	test("a duplicate transaction cannot fund a second quote", async () => {
		expect((await request(await quote())).status).toBe(200);
		const balance = await credits();
		const other = await quote();
		expect((await request(other)).status).toBe(503);
		expect((await paymentRow(other))?.status).toBe("pending");
		expect((await credits()).eq(balance)).toBe(true);
	});

	test("provider failure leaves the payment credited and the proof spent", async () => {
		const input = {
			...body,
			messages: [{ role: "user", content: "TRIGGER_ERROR" }],
		};
		const signed = await quote(input);
		const response = await request(signed, { body: input });
		expect(response.ok).toBe(false);
		expect(decode(response, "payment-response").transaction).toBe(transaction);
		await waitForLogByRequestId(response.headers.get("x-request-id")!);
		await batchProcessLogs();
		expect((await credits()).mul(1_000_000).eq(signed.accepted.amount)).toBe(
			true,
		);
		expect((await request(signed, { body: input })).status).toBe(409);
		expect(calls.filter((c) => c.path === "/v2/settle")).toHaveLength(1);
	});
});
