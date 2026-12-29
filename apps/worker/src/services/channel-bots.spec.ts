import { afterEach, expect, test, vi } from "vitest";

import { redisClient } from "@llmgateway/cache";
import { db, eq, tables } from "@llmgateway/db";
import { botHookContext, botQueue } from "@llmgateway/shared/channel-bots";
import { encryptProviderKey } from "@llmgateway/shared/provider-key-crypto";

import { deliverBotAlerts } from "./channel-bot-alerts.js";
import { answerBotCommand, consumeBotCommand } from "./channel-bots.js";

const userId = "bot-test-owner";
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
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
	const ask = (input: string) =>
		answerBotCommand(input, "test-token", userId, "slack");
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
	await ask("Use simple words to explain caches");
	await ask("How many tokens fit in a model's context?");
	expect(calls.slice(-2).map((c) => c.name)).toEqual(["chat", "chat"]);
	expect(calls[5].arguments.model).not.toBe("simple");
	expect(fetcher).toHaveBeenCalledTimes(7);
});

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
	await db
		.delete(tables.providerCompanyMember)
		.where(eq(tables.providerCompanyMember.userId, userId));
	await deliverBotAlerts([{ ...row, mappingId: "fresh" }]);
	expect(send).toHaveBeenCalledTimes(1);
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
	const ask = (input: string) =>
		answerBotCommand(input, "test-token", userId, "discord");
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
	expect(
		await answerBotCommand("image A harbor", "test-token", userId, "slack"),
	).toContain("https://example.com/image.png");
});
test("redelivers the encrypted reply after a delivery outage without rerunning a tool", async () => {
	const id = crypto.randomUUID();
	const linkId = crypto.randomUUID();
	const key = "channel-bot:job:" + id;
	const job = {
		linkId,
		botId: "bot",
		actorId: "actor",
		queuedAt: Date.now(),
		input: "",
		reply: {
			platform: "slack",
			url: "https://hooks.slack.com/commands/T1/demo",
		},
		result: "Recovered answer",
	};
	await redisClient.set(
		key,
		encryptProviderKey(JSON.stringify(job), id, "channel-bot:job"),
		"EX",
		900,
	);
	await redisClient.rpush(botQueue, id);
	const deliver = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(new Response(null, { status: 400 }))
		.mockResolvedValueOnce(new Response("ok"));
	await expect(consumeBotCommand("test:" + id)).rejects.toThrow("deliver");
	const saved = await redisClient.get(key);
	expect(saved).toBeTruthy();
	expect(saved?.includes(job.result)).toBe(false);
	expect(await consumeBotCommand("test:" + id)).toBe(true);
	expect(await redisClient.get(key)).toBeNull();
	expect(deliver).toHaveBeenCalledTimes(2);
	for (const [url, init] of deliver.mock.calls) {
		expect(url).toBe(job.reply.url);
		expect(init?.body).toContain(job.result);
	}
});
