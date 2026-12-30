import { afterEach, expect, test, vi } from "vitest";

import { redisClient } from "@llmgateway/cache";
import { db, eq, tables } from "@llmgateway/db";
import { botHookContext, botQueue } from "@llmgateway/shared/channel-bots";
import { encryptProviderKey } from "@llmgateway/shared/provider-key-crypto";

import { deliverBotAlerts } from "./channel-bot-alerts.js";
import { answerBotCommand, consumeBotCommand } from "./channel-bots.js";

const userId = "bot-test-owner";
async function ask(input: string, platform = "slack") {
	return (await answerBotCommand(input, "test-token", userId, platform)).result;
}
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await redisClient.del(botQueue);
	await db
		.delete(tables.providerCompany)
		.where(eq(tables.providerCompany.id, "bot-company"));
	await db.delete(tables.user).where(eq(tables.user.id, userId));
});
test("sends questions, billing reads and generation only to the requested MCP tool", async () => {
	vi.stubEnv("GATEWAY_BACKEND_URL", "http://localhost:5401");
	const calls: { name: string; arguments: Record<string, unknown> }[] = [];
	const fetcher = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async (url, options) => {
			expect(String(url)).toBe("http://localhost:5401/mcp");
			expect(options?.redirect).toBe("error");
			expect(new Headers(options?.headers).get("Accept")).toContain(
				"text/event-stream",
			);
			expect(
				new Headers(options?.headers).get("Authorization") ===
					"Bearer test-token",
			).toBe(true);
			const params = JSON.parse(String(options?.body)).params;
			calls.push(params);
			const text =
				params.name === "get-account"
					? JSON.stringify({ creditsBalanceUsd: null })
					: params.name === "generate-video"
						? JSON.stringify({ id: "job1", status: "queued" })
						: "Hi";
			return Response.json({ result: { content: [{ type: "text", text }] } });
		});
	expect(await ask("How many credits do I have?")).toContain("owner");
	expect(await ask("ask --model my-model Hello")).toContain("Hi");
	expect(calls[1].arguments.model).toBe("my-model");
	await ask("image --model art A sailboat");
	await ask("audio --model voice Welcome");
	expect(await ask("video --model clip A wave")).toContain("job1");
	expect(calls.map((c) => c.name)).toEqual([
		"get-account",
		"chat",
		"generate-image",
		"generate-audio",
		"generate-video",
	]);
	const chatQuestions = [
		"Use simple words to explain caches",
		"How many tokens fit in a model's context?",
		"What is token usage?",
		"What is the token usage?",
		"What is the usage breakdown?",
		"What are credits?",
		"What is a credit balance?",
		"How do I top up my remaining credit balance?",
	];
	for (const question of chatQuestions) {
		await ask(question);
		expect(calls.at(-1)).toMatchObject({
			name: "chat",
			arguments: { messages: [{ role: "user", content: question }] },
		});
	}
	expect(calls[5].arguments.model).not.toBe("simple");
	expect(fetcher).toHaveBeenCalledTimes(5 + chatQuestions.length);
});

test.each([
	["seedream-4-5", "2048x2048"],
	["bytedance/seedream-5-0-lite", "2048x2048"],
	["gemini-nano-banana-3", undefined],
	["unlisted-model", undefined],
])("asks %s for an image of %s", async (model, size) => {
	const fetcher = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(
			Response.json({ result: { content: [{ type: "text", text: "Hi" }] } }),
		);
	await ask(`image --model ${model} A wave`);
	expect(
		JSON.parse(String(fetcher.mock.calls[0][1]?.body)).params.arguments,
	).toEqual({ model, prompt: "A wave", size });
});

test.each([
	["veo-3.1-generate-preview", 4],
	["google-vertex/veo-3.1-generate-preview", 4],
	["minimax-hailuo-2-3", 6],
	["seedance-2-6", 5],
	["unlisted-model", 5],
])("asks %s for a %i-second video", async (model, seconds) => {
	const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
		Response.json({
			result: {
				content: [
					{
						type: "text",
						text: JSON.stringify({ id: "job1", status: "queued" }),
					},
				],
			},
		}),
	);
	await ask(`video --model ${model} A wave`);
	expect(
		JSON.parse(String(fetcher.mock.calls[0][1]?.body)).params.arguments,
	).toEqual({ model, prompt: "A wave", seconds });
});

test.each([
	"Which model handled most of the requests this week?",
	"Which model handled the most requests this week?",
	"What was our most used model this week?",
])("answers %s from scoped analytics without a model call", async (input) => {
	const upstream = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
		Response.json({
			result: {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							scope: { type: "member" },
							from: "2026-12-23",
							to: "2026-12-29",
							rows: [
								{
									name: "Demo model",
									requestCount: 14,
									totalTokens: 21,
									creditsCostUsd: 0,
									byokCostUsd: 0,
								},
							],
						}),
					},
				],
			},
		}),
	);
	const answer = await ask(input);
	expect(upstream).toHaveBeenCalledOnce();
	const { params } = JSON.parse(String(upstream.mock.calls[0][1]?.body));
	expect(params).toMatchObject({
		name: "get-usage-breakdown",
		arguments: { group_by: "model", limit: 1, sort_by: "requests" },
	});
	expect(
		Date.parse(params.arguments.to) - Date.parse(params.arguments.from),
	).toBe(518400000);
	expect(answer).toContain("Demo model");
	expect(answer).toContain("14 requests");
});

test.each([
	[
		"What's my usage by model this month?",
		"model",
		5,
		"2026-12-01",
		"2026-12-29",
	],
	[
		"What’s our usage this week by provider?",
		"provider",
		5,
		"2026-12-23",
		"2026-12-29",
	],
	[
		"Show me my usage by app for the last 7 days.",
		"app",
		5,
		"2026-12-23",
		"2026-12-29",
	],
	[
		"Can you break down our usage by API key yesterday?",
		"api_key",
		5,
		"2026-12-28",
		"2026-12-28",
	],
	["Usage: today by model?", "model", 5, "2026-12-29", "2026-12-29"],
	[
		"How many requests did I make per model today?",
		"model",
		5,
		"2026-12-29",
		"2026-12-29",
	],
	[
		"What was my usage by API keys last month?",
		"api_key",
		5,
		"2026-11-01",
		"2026-11-30",
	],
	[
		"What's my usage by provider over the past 3 days?",
		"provider",
		5,
		"2026-12-27",
		"2026-12-29",
	],
	["Show my usage today grouped by app", "app", 5, "2026-12-29", "2026-12-29"],
	["What are our most used models?", "model", 5, "2026-11-30", "2026-12-29"],
	[
		"Which model did we use most last  week?",
		"model",
		1,
		"2026-12-21",
		"2026-12-27",
	],
	[
		"Which provider handled the most requests last  month?",
		"provider",
		1,
		"2026-11-01",
		"2026-11-30",
	],
	[
		"Which model handled the most requests in the last week?",
		"model",
		1,
		"2026-12-21",
		"2026-12-27",
	],
	[
		"What’s our most used provider over the past month?",
		"provider",
		1,
		"2026-11-30",
		"2026-12-29",
	],
	[
		"Which apps did we use most in the past week?",
		"app",
		5,
		"2026-12-23",
		"2026-12-29",
	],
	[
		"Which model did we use most last week?",
		"model",
		1,
		"2026-12-21",
		"2026-12-27",
	],
	["What’s my most used app this month?", "app", 1, "2026-12-01", "2026-12-29"],
	[
		"Which provider handled the most requests last month?",
		"provider",
		1,
		"2026-11-01",
		"2026-11-30",
	],
] as const)(
	"reads the right period and ranking for %s",
	async (input, group, limit, from, to) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-29T11:15:00Z"));
		try {
			const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
				Response.json({
					result: {
						content: [
							{
								type: "text",
								text: JSON.stringify({
									scope: { type: "project" },
									from,
									to,
									coverage: {
										requestCount: 0,
										totalRequestCount: 0,
										complete: true,
									},
									rows: [],
								}),
							},
						],
					},
				}),
			);
			expect(await ask(input, "discord")).toContain("No usage");
			expect(
				JSON.parse(String(fetcher.mock.calls[0][1]?.body)).params,
			).toMatchObject({
				name: "get-usage-breakdown",
				arguments: { group_by: group, limit, from, to, sort_by: "requests" },
			});
		} finally {
			vi.useRealTimers();
		}
	},
);

test("only sends matching, qualifying mappings to a current Airside member, once per cooldown", async () => {
	await db.insert(tables.user).values({
		id: userId,
		email: "bot@example.com",
		name: "Example",
		emailVerified: true,
	});
	await db
		.insert(tables.providerCompany)
		.values({ id: "bot-company", name: "Example" });
	await db
		.insert(tables.providerCompanyMember)
		.values({ providerCompanyId: "bot-company", userId });
	await db.insert(tables.providerClaim).values({
		providerCompanyId: "bot-company",
		providerId: "alpha-test",
		matchedDomain: "example.com",
		status: "active",
	});
	const bot = {
		id: crypto.randomUUID(),
		platform: "slack" as const,
		teamId: "T1",
		channelId: "C1",
		label: "Channel",
		ownerId: userId,
		alertProviderId: "alpha-test",
	};
	const encryptedWebhook = encryptProviderKey(
		JSON.stringify({
			platform: "slack",
			url: "https://hooks.slack.com/services/T1/demo",
		}),
		bot.id,
		botHookContext(bot),
	);
	await db.insert(tables.channelBot).values({ ...bot, encryptedWebhook });
	const send = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async () => new Response("ok"));
	const row = {
		mappingId: "test",
		modelId: "first",
		region: null,
		providerId: "alpha-test",
		logsCount: 252,
		cachedCount: 0,
		clientErrorsCount: 0,
		gatewayErrorsCount: 0,
		upstreamErrorsCount: 102,
		retriedGatewayErrorsCount: 0,
		retriedUpstreamErrorsCount: 2,
	};
	const rows = [
		row,
		{ ...row, modelId: "secret", providerId: "other" },
		{ ...row, modelId: "too-few", logsCount: 251 },
	];
	await deliverBotAlerts(rows);
	await deliverBotAlerts(rows);
	expect(send).toHaveBeenCalledTimes(1);
	const body = String(send.mock.calls[0][1]?.body);
	expect(body).toContain("100/250");
	expect(body).not.toContain("secret");
	expect(body).not.toContain("too-few");
	const second = { ...bot, channelId: "C2", id: crypto.randomUUID() };
	const webhook = encryptProviderKey(
		JSON.stringify({
			platform: "slack",
			url: "https://hooks.slack.com/services/T1/second",
		}),
		second.id,
		botHookContext(second),
	);
	await db
		.insert(tables.channelBot)
		.values({ ...second, encryptedWebhook: webhook });
	const remaining = (url: unknown) =>
		String(url).endsWith("/second") ? bot.id : second.id;
	send.mockImplementationOnce(async (url) => {
		await db
			.update(tables.channelBot)
			.set({ alertProviderId: null })
			.where(eq(tables.channelBot.id, remaining(url)));
		return new Response("ok");
	});
	await deliverBotAlerts([{ ...row, mappingId: "changed" }]);
	expect(send).toHaveBeenCalledTimes(2);
	await db
		.update(tables.channelBot)
		.set({ alertProviderId: second.alertProviderId })
		.where(eq(tables.channelBot.ownerId, userId));
	send.mockImplementationOnce(async (url) => {
		await db
			.delete(tables.channelBot)
			.where(eq(tables.channelBot.id, remaining(url)));
		return new Response("ok");
	});
	await deliverBotAlerts([{ ...row, mappingId: "removed" }]);
	expect(send).toHaveBeenCalledTimes(3);
	await db
		.delete(tables.providerCompanyMember)
		.where(eq(tables.providerCompanyMember.userId, userId));
	await deliverBotAlerts([{ ...row, mappingId: "fresh" }]);
	expect(send).toHaveBeenCalledTimes(3);
});

test.each(["expired", "interrupted"])(
	"answers a %s job without replaying generation",
	async (state) => {
		const id = crypto.randomUUID();
		const linkId = crypto.randomUUID();
		const reply = {
			platform: "discord",
			appId: "123",
			token: crypto.randomUUID(),
		};
		const job = {
			linkId,
			botId: "bot",
			actorId: "actor",
			queuedAt: Date.now() - (state === "expired" ? 660_000 : 0),
			input: "video mountains",
			reply,
		};
		const key = "channel-bot:job:" + id;
		await redisClient.set(
			key,
			encryptProviderKey(JSON.stringify(job), id, "channel-bot:job"),
			"EX",
			900,
		);
		if (state === "interrupted") {
			await redisClient.set(key + ":started", "1", "EX", 900);
		}
		await redisClient.set("channel-bot:busy:" + linkId, id, "EX", 900);
		await redisClient.rpush(botQueue, id);
		const deliver = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(new Response(null, { status: 503 }))
			.mockResolvedValueOnce(new Response("ok"));
		expect(await consumeBotCommand("test:" + id)).toBe(true);
		expect(deliver).toHaveBeenCalledTimes(2);
		for (const [url, init] of deliver.mock.calls) {
			expect(new URL(String(url)).hostname).toBe("discord.com");
			expect(init?.method).toBe("PATCH");
			expect(JSON.parse(String(init?.body)).content).toContain(state);
		}
		expect(await redisClient.get("channel-bot:busy:" + linkId)).toBeNull();
	},
);

test("distinguishes refusals and read errors from uncertain generation outcomes", async () => {
	const mock = vi.spyOn(globalThis, "fetch");
	const failure = (text: string) =>
		Response.json({
			result: { isError: true, content: [{ type: "text", text }] },
		});
	mock.mockResolvedValueOnce(failure("Error: 400 - Model not found"));
	expect(await ask("ask --model wrong Hi")).toContain("Model not found");
	mock.mockResolvedValueOnce(failure("Unsupported duration"));
	expect(await ask("video Test")).toContain("Unsupported duration");
	mock.mockResolvedValueOnce(new Response(null, { status: 403 }));
	expect(await ask("credits")).not.toContain("charged");
	mock.mockRejectedValueOnce(new Error("offline"));
	expect(await ask("usage")).not.toContain("charged");
	mock.mockRejectedValueOnce(new Error("timeout"));
	expect(await ask("image Test")).toContain("charged");
	mock.mockResolvedValueOnce(
		failure(
			"Could not complete the media request. Check your key, limits and job status.",
		),
	);
	expect(await ask("audio Test")).toContain("charged");
});

test("keeps an external image link when an earlier text block describes it", async () => {
	vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
		Response.json({
			result: {
				content: [
					{ type: "text", text: "A view of the harbor" },
					{ type: "text", text: "Image URL: https://example.com/image.png" },
				],
			},
		}),
	);
	const url = "https://example.com/image.png";
	expect(
		await answerBotCommand("image A harbor", "test-token", userId, "slack"),
	).toEqual({ result: "Image URL: " + url, file: { title: "A harbor", url } });
});

test("cuts a long media title at a word", async () => {
	const url = "https://example.com/image.png";
	vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
		Response.json({
			result: { content: [{ type: "text", text: "Image URL: " + url }] },
		}),
	);
	const { file } = await answerBotCommand(
		"image " + "lighthouse ".repeat(20),
		"test-token",
		userId,
		"slack",
	);
	expect(file?.title).toBe("lighthouse ".repeat(9).trim() + "…");
});

async function queueSavedReply(platform: "slack" | "discord" = "slack") {
	const id = crypto.randomUUID();
	const linkId = crypto.randomUUID();
	const key = "channel-bot:job:" + id;
	const busy = "channel-bot:busy:" + linkId;
	const job = {
		linkId,
		botId: "bot",
		actorId: "actor",
		queuedAt: Date.now(),
		input: "",
		reply:
			platform === "discord"
				? { platform, appId: "123", token: crypto.randomUUID() }
				: { platform, url: "https://hooks.slack.com/commands/T1/demo" },
		result: "Recovered answer",
	};
	await redisClient.set(
		key,
		encryptProviderKey(JSON.stringify(job), id, "channel-bot:job"),
		"EX",
		900,
	);
	await redisClient.set(busy, id, "EX", 900);
	await redisClient.rpush(botQueue, id);
	return { id, key, busy, job };
}

test("redelivers the encrypted reply after a delivery outage without rerunning a tool", async () => {
	const { id, key, busy, job } = await queueSavedReply();
	const deliver = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(new Response(null, { status: 429 }))
		.mockResolvedValueOnce(new Response(null, { status: 503 }))
		.mockRejectedValueOnce(new Error("offline"))
		.mockResolvedValueOnce(new Response("ok"));
	await expect(consumeBotCommand("test:" + id)).rejects.toThrow("deliver");
	const saved = await redisClient.get(key);
	expect(saved).toBeTruthy();
	expect(saved?.includes(job.result)).toBe(false);
	expect(await redisClient.get(busy)).toBe(id);
	expect(await consumeBotCommand("test:" + id)).toBe(true);
	expect(await redisClient.mget(key, busy)).toEqual([null, null]);
	expect(deliver).toHaveBeenCalledTimes(4);
	for (const [url, init] of deliver.mock.calls) {
		expect(url).toBe(job.reply.url);
		expect(init?.body).toContain(job.result);
	}
});

test.each([400, 403, 404, 410])(
	"retires a reply rejected with HTTP %i and releases the link",
	async (status) => {
		const { id, key, busy } = await queueSavedReply();
		const deliver = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => new Response(null, { status }));
		expect(await consumeBotCommand("test:" + id)).toBe(true);
		expect(deliver).toHaveBeenCalledOnce();
		expect(await redisClient.mget(key, busy)).toEqual([null, null]);
		expect(await consumeBotCommand("test:" + id)).toBe(false);
	},
);

test.each([
	"credits?",
	"Credits!",
	"What’s my credit balance?!",
	"How many credits do I have left?",
	"How much credit do we have remaining?",
	"What’s my current credit balance?",
	"What are my current credits?",
	"What is my remaining credit balance?",
	"What are our remaining credits?",
	"What’s our available balance?",
	"Show me my available credits, please.",
	"How many credits do we have available?",
	"What are my credits remaining?",
])("reads the balance without a chat charge for %s", async (input) => {
	const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
		Response.json({
			result: {
				content: [
					{ type: "text", text: JSON.stringify({ creditsBalanceUsd: 24.75 }) },
				],
			},
		}),
	);
	const answer = await ask(input, "discord");
	expect(fetcher).toHaveBeenCalledOnce();
	expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body)).params).toEqual({
		name: "get-account",
		arguments: {},
	});
	expect(answer).toContain("$24.75");
});

test.each([
	["Usage?", "2026-11-30", "2026-12-29"],
	["Usage: 7d!", "2026-12-23", "2026-12-29"],
	["What's my usage this month?", "2026-12-01", "2026-12-29"],
	["What's my usage for this month?", "2026-12-01", "2026-12-29"],
	["What’s my usage for today?", "2026-12-29", "2026-12-29"],
	[
		"How many requests did we make over the last 7 days?",
		"2026-12-23",
		"2026-12-29",
	],
	["What’s our usage last  month?", "2026-11-01", "2026-11-30"],
	[
		"How many tokens have we used in the past 3 days?",
		"2026-12-27",
		"2026-12-29",
	],
	["How much did I spend yesterday?", "2026-12-28", "2026-12-28"],
	["How many credits have we spent this month?", "2026-12-01", "2026-12-29"],
])(
	"reads scoped usage without a chat charge for %s",
	async (input, from, to) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-29T11:15:00Z"));
		try {
			const report = {
				scope: { type: "member" },
				from,
				to,
				totals: {
					requestCount: 3,
					totalTokens: 81,
					creditsCostUsd: 0.25,
					byokCostUsd: 0,
				},
			};
			const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
				Response.json({
					result: { content: [{ type: "text", text: JSON.stringify(report) }] },
				}),
			);
			const answer = await ask(input);
			expect(fetcher).toHaveBeenCalledOnce();
			expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body)).params).toEqual(
				{ name: "get-usage", arguments: { from, to } },
			);
			expect(answer).toContain("Your keys");
			expect(answer).toContain("81 tokens");
		} finally {
			vi.useRealTimers();
		}
	},
);

test.each([
	{ statuses: [404, 200], attempts: 2 },
	{ statuses: [404, 404], attempts: 2 },
	{ statuses: [503, 404, 200], attempts: 3 },
])(
	"gives the first Discord 404 one retry for $statuses",
	async ({ statuses, attempts }) => {
		const { id, key, busy } = await queueSavedReply("discord");
		const send = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(
				async () => new Response(null, { status: statuses.shift() ?? 400 }),
			);
		expect(await consumeBotCommand("test:" + id)).toBe(true);
		expect(send).toHaveBeenCalledTimes(attempts);
		expect(await redisClient.mget(key, busy)).toEqual([null, null]);
		expect(await redisClient.llen(botQueue)).toBe(0);
	},
);

test("counts one request as one and groups large numbers", async () => {
	const row = {
		name: "Demo model",
		requestCount: 1,
		totalTokens: 1,
		creditsCostUsd: 0.03,
		byokCostUsd: 0,
	};
	const report = {
		scope: { type: "project" },
		from: "2026-12-29",
		to: "2026-12-29",
		rows: [row],
		totals: { ...row, requestCount: 1204, totalTokens: 98765 },
	};
	vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
		Response.json({
			result: { content: [{ type: "text", text: JSON.stringify(report) }] },
		}),
	);
	expect(await ask("usage today by model")).toContain(
		"Demo model: 1 request · $0.03 credits",
	);
	expect(await ask("usage today")).toContain("1,204 requests · 98,765 tokens");
});

test.each([
	[0, 1, "0 of 1 request included"],
	[0, 1204, "0 of 1,204 requests included"],
	[0, 50, "0 of 50 requests"],
	[12, 50, "12 of 50 requests"],
	[12, 0, "counts disagree"],
] as const)(
	"warns about incomplete coverage (%i grouped, %i total)",
	async (requestCount, totalRequestCount, notice) => {
		const row = {
			name: "Demo app",
			requestCount,
			totalTokens: 42,
			creditsCostUsd: 0.25,
			byokCostUsd: 0,
		};
		const report = {
			scope: { type: "member" },
			from: "2026-12-01",
			to: "2026-12-29",
			coverage: { requestCount, totalRequestCount, complete: false },
			rows: requestCount ? [row] : [],
		};
		const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			Response.json({
				result: { content: [{ type: "text", text: JSON.stringify(report) }] },
			}),
		);
		const answer = await ask(
			requestCount ? "Which app did we use most?" : "usage by app",
			"discord",
		);
		expect(fetcher).toHaveBeenCalledOnce();
		expect(answer).toMatch(/partial|incomplete/i);
		expect(answer).toContain(notice);
		expect(answer).not.toContain("No usage");
		if (requestCount) {
			expect(answer).toContain("Demo app: 12 requests");
		}
	},
);

test.each(["slack", "discord"])(
	"offers a usable %s status command after uncertain video submission",
	async (platform) => {
		const id = "mcp-video-" + crypto.randomUUID();
		const fetcher = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				Response.json({
					result: {
						isError: true,
						content: [
							{
								type: "text",
								text:
									"Video submission outcome unknown. A job may exist and may be billed. Do not resubmit. Use get-video with video_id " +
									id +
									" within 24 hours.",
							},
						],
					},
				}),
			)
			.mockResolvedValueOnce(
				Response.json({
					result: {
						content: [
							{
								type: "text",
								text: JSON.stringify({ id: "job1", status: "queued" }),
							},
						],
					},
				}),
			);
		const answer = await ask("video A sailboat", platform);
		expect(answer).toContain("Do not resubmit");
		expect(answer).toContain("within 24 hours");
		expect(answer).not.toContain("get-video");
		const instruction =
			platform === "discord"
				? "Select /llmgateway and enter status "
				: "Use /llmgateway status ";
		expect(answer).toContain(instruction + id);
		expect(await ask("status " + id, platform)).toContain("rendering");
		const calls = fetcher.mock.calls.map(
			([, request]) => JSON.parse(String(request?.body)).params,
		);
		expect(calls.map((call) => call.name)).toEqual([
			"generate-video",
			"get-video",
		]);
		expect(calls[1].arguments).toEqual({ video_id: id });
	},
);
