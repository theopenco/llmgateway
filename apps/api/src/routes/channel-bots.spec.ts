import { createHmac, generateKeyPairSync, randomUUID, sign } from "node:crypto";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { redisClient } from "@llmgateway/cache";
import { db, tables, eq } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { botQueue } from "@llmgateway/shared/channel-bots";
import { decryptProviderKey } from "@llmgateway/shared/provider-key-crypto";

let cookie: string;
const secret = randomUUID();
function post(path: string, body: object) {
	return app.request("/bots/" + path, {
		method: "POST",
		headers: { cookie, "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}
function command(
	text: string,
	actor = "U1",
	channel = "C1",
	id: string = randomUUID(),
	time = Math.floor(Date.now() / 1000),
) {
	const body = new URLSearchParams({
		api_app_id: "A1",
		command: "/llmgateway",
		team_id: "T1",
		channel_id: channel,
		user_id: actor,
		response_url: "https://hooks.slack.com/commands/T1/abc",
		trigger_id: id,
		text,
	}).toString();
	return signedSlackRequest(body, time);
}

function signedSlackRequest(
	body: string,
	time = Math.floor(Date.now() / 1000),
) {
	const signature = createHmac("sha256", secret)
		.update("v0:" + time + ":" + body)
		.digest("hex");
	return app.request("/public/bots/slack", {
		method: "POST",
		body,
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			"x-slack-signature": "v0=" + signature,
			"x-slack-request-timestamp": String(time),
		},
	});
}
beforeEach(async () => {
	await redisClient.del(botQueue);
	cookie = await createTestUser();
	vi.stubEnv("SLACK_BOT_CLIENT_ID", "client");
	vi.stubEnv("SLACK_BOT_CLIENT_SECRET", secret);
	vi.stubEnv("SLACK_BOT_SIGNING_SECRET", secret);
	vi.stubEnv("SLACK_BOT_APP_ID", "A1");
	await db.insert(tables.organization).values({
		id: "org",
		name: "Test Organization",
		billingEmail: "admin@example.com",
	});
	await db
		.insert(tables.userOrganization)
		.values({ userId: "test-user-id", organizationId: "org", role: "owner" });
	await db
		.insert(tables.project)
		.values({ id: "proj", name: "Test Project", organizationId: "org" });
	await db.insert(tables.apiKey).values({
		id: "key",
		...hashApiKeyForStorage("test-token"),
		projectId: "proj",
		description: "Key",
		createdBy: "test-user-id",
	});
});
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await deleteAll();
	await redisClient.del(botQueue);
});

test("installs only after a single-use OAuth grant; scopes each key by actor and channel", async () => {
	expect((await app.request("/bots")).status).toBe(401);
	const start = await post("install", { platform: "slack" });
	expect(start.status).toBe(200);
	const { searchParams } = new URL((await start.json()).url);
	expect(searchParams.get("scope")?.split(",")).toContain("files:write");
	const state = searchParams.get("state");
	const accessToken = ["xoxb", "1", "demo"].join("-");
	const callback = () =>
		app.request("/bots/callback/slack?code=test&state=" + state, {
			headers: { cookie },
		});
	const exchange = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
		Response.json({
			ok: true,
			access_token: accessToken,
			app_id: "A1",
			team: { id: "T1", name: "Team" },
			incoming_webhook: {
				channel_id: "C1",
				channel: "#test",
				url: "https://hooks.slack.com/services/T1/abc",
			},
		}),
	);
	expect((await callback()).headers.get("location")).toContain(
		"installed=slack",
	);
	await callback();
	expect(exchange).toHaveBeenCalledTimes(1);
	const installed = await db.query.channelBot.findFirst();
	expect(installed?.encryptedWebhook.includes(accessToken)).toBe(false);
	const list = await (
		await app.request("/bots", { headers: { cookie } })
	).json();
	expect(JSON.stringify(list)).not.toContain("hooks.slack.com");
	expect(
		(await post("alerts", { id: list.channels[0].id, providerId: "unrelated" }))
			.status,
	).toBe(403);
	expect(
		(await post("pair", { platform: "slack", token: "unknown" })).status,
	).toBe(403);
	const { code } = await (
		await post("pair", { platform: "slack", token: "test-token" })
	).json();
	expect((await (await command("link " + code)).json()).text).toContain(
		"Linked",
	);
	await command("link " + code, "U2");
	await command("credits", "U2");
	await command("credits", "U1", "C2");
	expect(await redisClient.llen(botQueue)).toBe(0);
	const id = randomUUID();
	await command("credits", "U1", "C1", id);
	await command("credits", "U1", "C1", id);
	expect(await redisClient.llen(botQueue)).toBe(1);
	const link = await db.query.channelBotLink.findFirst();
	expect(link?.encryptedToken.includes("test-token")).toBe(false);
	expect((await (await command("usage")).json()).text).toContain(
		"previous command",
	);
	const next = await (await post("install", { platform: "slack" })).json();
	const nextState = new URL(next.url).searchParams.get("state");
	exchange.mockResolvedValueOnce(
		Response.json({
			ok: true,
			access_token: accessToken,
			app_id: "A1",
			team: { id: "T1", name: "Studio" },
			incoming_webhook: {
				channel_id: "C1",
				channel: "#team",
				url: "https://hooks.slack.com/services/T1/new",
			},
		}),
	);
	const reinstalled = await app.request(
		"/bots/callback/slack?code=test2&state=" + nextState,
		{ headers: { cookie } },
	);
	expect(reinstalled.headers.get("location")).toContain("installed=slack");
	expect((await db.query.channelBotLink.findFirst())?.id).toBe(link?.id);
	expect((await db.query.channelBot.findFirst())?.label).toContain("#team");
	await command("Unlink");
	expect(await db.query.channelBotLink.findFirst()).toBeUndefined();
});

test("requires fresh Slack and Discord signatures and handles Discord verification", async () => {
	expect((await command("credits", "U1", "C1", "old", 1)).status).toBe(401);
	expect(
		(
			await app.request("/public/bots/slack", {
				method: "POST",
				body: "text=credits",
			})
		).status,
	).toBe(401);
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	vi.stubEnv(
		"DISCORD_BOT_PUBLIC_KEY",
		publicKey
			.export({ format: "der", type: "spki" })
			.subarray(-32)
			.toString("hex"),
	);
	vi.stubEnv("DISCORD_BOT_CLIENT_ID", "123");
	const time = String(Math.floor(Date.now() / 1000));
	const body = JSON.stringify({ type: 1 });
	const headers = {
		"content-type": "application/json",
		"x-signature-timestamp": time,
		"x-signature-ed25519": sign(
			null,
			Buffer.from(time + body),
			privateKey,
		).toString("hex"),
	};
	const ping = (data: string) =>
		app.request("/public/bots/discord", {
			method: "POST",
			body: data,
			headers,
		});
	expect(await (await ping(body)).json()).toEqual({ type: 1 });
	expect((await ping(body + " ")).status).toBe(401);
});

test("answers 404 on a callback for an unknown platform without logging an error", async () => {
	const logged = vi.spyOn(logger, "error");
	for (const platform of ["teams", "Slack", "slack%20", ":platform"]) {
		const response = await app.request(
			"/bots/callback/" + platform + "?code=test&state=test",
			{ headers: { cookie } },
		);
		expect(response.status, platform).toBe(404);
	}
	expect(logged).not.toHaveBeenCalled();
});

test("pairs a Discord guild channel, accepts its threads and rejects other guilds", async () => {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	vi.stubEnv(
		"DISCORD_BOT_PUBLIC_KEY",
		publicKey
			.export({ format: "der", type: "spki" })
			.subarray(-32)
			.toString("hex"),
	);
	vi.stubEnv("DISCORD_BOT_CLIENT_ID", "123");
	vi.stubEnv("DISCORD_BOT_CLIENT_SECRET", secret);
	const url = new URL(
		(await (await post("install", { platform: "discord" })).json()).url,
	);
	const grant = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
		Response.json({
			webhook: {
				guild_id: "101",
				channel_id: "202",
				id: "303",
				token: randomUUID(),
			},
		}),
	);
	const callback = await app.request(
		"/bots/callback/discord?code=example&state=" +
			url.searchParams.get("state"),
		{ headers: { cookie } },
	);
	expect(callback.headers.get("location")).toContain("installed=discord");
	expect(grant).toHaveBeenCalledOnce();
	const { code } = await (
		await post("pair", { platform: "discord", token: "test-token" })
	).json();
	async function interact(text: string, guild = "101", type = 11) {
		const time = String(Math.floor(Date.now() / 1000));
		const body = JSON.stringify({
			type: 2,
			id: randomUUID(),
			application_id: "123",
			guild_id: guild,
			channel_id: "404",
			channel: { type, parent_id: "202" },
			token: randomUUID(),
			attachment_size_limit: 52_428_800,
			member: { user: { id: "505" } },
			data: { name: "llmgateway", options: [{ name: "prompt", value: text }] },
		});
		const response = await app.request("/public/bots/discord", {
			method: "POST",
			body,
			headers: {
				"Content-Type": "application/json",
				"x-signature-timestamp": time,
				"x-signature-ed25519": sign(
					null,
					Buffer.from(time + body),
					privateKey,
				).toString("hex"),
			},
		});
		return await response.json();
	}
	const other = await (
		await post("pair", { platform: "slack", token: "test-token" })
	).json();
	expect((await interact("link " + other.code)).data.content).not.toContain(
		"Linked",
	);
	expect((await interact("link " + code)).data.content).toContain("Linked");
	expect((await interact("credits", "999")).type).toBe(4);
	expect((await interact("credits", "101", 0)).type).toBe(4);
	expect(await interact("usage")).toMatchObject({
		type: 5,
		data: { flags: 64 },
	});
	expect(await redisClient.llen(botQueue)).toBe(1);
	const jobId = (await redisClient.lindex(botQueue, 0))!;
	const saved = (await redisClient.get("channel-bot:job:" + jobId))!;
	expect(
		JSON.parse(decryptProviderKey(saved, jobId, "channel-bot:job")).reply
			.fileLimit,
	).toBe(52_428_800);
});

test("rolling a project key removes linked copies and invalidates outstanding link codes", async () => {
	await db.insert(tables.channelBot).values({
		platform: "slack",
		teamId: "T1",
		channelId: "C1",
		ownerId: "test-user-id",
		label: "Test",
		encryptedWebhook: "unused",
	});
	const create = async () =>
		(
			await (
				await post("pair", { platform: "slack", token: "test-token" })
			).json()
		).code;
	await command("link " + (await create()));
	const pending = await create();
	expect(await db.query.channelBotLink.findFirst()).toBeDefined();
	const response = await app.request("/keys/api/key/roll", {
		method: "POST",
		headers: { cookie },
	});
	expect(response.status).toBe(200);
	expect(await db.query.channelBotLink.findFirst()).toBeUndefined();
	await command("link " + pending);
	expect(await db.query.channelBotLink.findFirst()).toBeUndefined();
});

test.each(["organization", "key"])(
	"checks a changed %s ZDR policy before queueing a linked message",
	async (scope) => {
		await db.insert(tables.channelBot).values({
			platform: "slack",
			teamId: "T1",
			channelId: "C1",
			ownerId: "test-user-id",
			label: "Test",
			encryptedWebhook: "unused",
		});
		const { code } = await (
			await post("pair", { platform: "slack", token: "test-token" })
		).json();
		await command("link " + code);
		const pending = await (
			await post("pair", { platform: "slack", token: "test-token" })
		).json();
		const update = {
			providerCompliancePolicy: { enabled: true, zeroDataRetention: true },
		};
		if (scope === "key") {
			await db
				.update(tables.apiKey)
				.set(update)
				.where(eq(tables.apiKey.id, "key"));
		} else {
			await db
				.update(tables.organization)
				.set(update)
				.where(eq(tables.organization.id, "org"));
		}
		const rejected = await (
			await command("link " + pending.code, "second")
		).json();
		expect(rejected.text).toMatch(/retention/i);
		expect(
			await db.query.channelBotLink.findFirst({ where: { actorId: "second" } }),
		).toBeUndefined();
		const reply = await (await command("a private question")).json();
		expect(reply.text).toMatch(/retention/i);
		expect(await redisClient.llen(botQueue)).toBe(0);
	},
);

test("acknowledges signed Slack SSL checks without dispatching a command", async () => {
	const body = "ssl_check=1&token=test";
	const response = await signedSlackRequest(body);
	expect(response.status).toBe(200);
	expect(await response.text()).toBe("");
	expect((await signedSlackRequest(body, 1)).status).toBe(401);
	expect((await signedSlackRequest("ssl_check=0&token=test")).status).toBe(400);
	expect(await redisClient.llen(botQueue)).toBe(0);
});
