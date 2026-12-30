import { randomUUID } from "node:crypto";

import { z } from "zod";

import { redisClient } from "@llmgateway/cache";
import { db, tables, and, eq } from "@llmgateway/db";
import {
	botHookContext,
	botWebhook,
	type botPlatform,
} from "@llmgateway/shared/channel-bots";
import { encryptProviderKey } from "@llmgateway/shared/provider-key-crypto";

type Platform = z.infer<typeof botPlatform>;
export function botConfig(platform: Platform) {
	const slack = platform === "slack";
	const id = slack
		? process.env.SLACK_BOT_CLIENT_ID
		: process.env.DISCORD_BOT_CLIENT_ID;
	const secret = slack
		? process.env.SLACK_BOT_CLIENT_SECRET
		: process.env.DISCORD_BOT_CLIENT_SECRET;
	const verify = slack
		? process.env.SLACK_BOT_SIGNING_SECRET && process.env.SLACK_BOT_APP_ID
		: process.env.DISCORD_BOT_PUBLIC_KEY;
	if (!id || !secret || !verify) {
		return null;
	}
	return {
		id,
		secret,
		redirect: new URL(
			"/bots/callback/" + platform,
			process.env.API_URL ?? "http://localhost:4002",
		).href,
	};
}
export async function beginBotInstall(platform: Platform, sessionId: string) {
	const config = botConfig(platform);
	if (!config) {
		return null;
	}
	const slack = platform === "slack";
	const url = new URL(
		slack
			? "https://slack.com/oauth/v2/authorize"
			: "https://discord.com/oauth2/authorize",
	);
	const state = randomUUID();
	url.search = new URLSearchParams({
		client_id: config.id,
		redirect_uri: config.redirect,
		state,
		scope: slack
			? "commands,incoming-webhook,chat:write,files:write,im:write"
			: "applications.commands webhook.incoming",
		...(!slack
			? { integration_type: "0", response_type: "code", prompt: "consent" }
			: {}),
	}).toString();
	await redisClient.set(
		"channel-bot:oauth:" + platform + ":" + state,
		sessionId,
		"EX",
		600,
	);
	return url.href;
}
const slackGrant = z.object({
	ok: z.literal(true),
	access_token: z.string(),
	app_id: z.string().optional(),
	team: z.object({ id: z.string(), name: z.string().optional() }),
	incoming_webhook: z.object({
		channel_id: z.string(),
		channel: z.string(),
		url: z.string(),
	}),
});
const discordGrant = z.object({
	webhook: z.object({
		guild_id: z.string(),
		channel_id: z.string(),
		id: z.string(),
		token: z.string(),
	}),
});
function destination(platform: Platform, grant: unknown) {
	if (platform === "slack") {
		const {
			team,
			incoming_webhook: hook,
			app_id: app,
			access_token: token,
		} = slackGrant.parse(grant);
		if (app && app !== process.env.SLACK_BOT_APP_ID) {
			throw new Error("Unexpected Slack app");
		}
		return {
			teamId: team.id,
			channelId: hook.channel_id,
			label: (team.name ?? team.id) + " / " + hook.channel,
			webhook: botWebhook.parse({ platform, url: hook.url, token }),
		};
	}
	const { webhook: hook } = discordGrant.parse(grant);
	return {
		teamId: hook.guild_id,
		channelId: hook.channel_id,
		label: "Discord / " + hook.channel_id,
		webhook: botWebhook.parse({ platform, id: hook.id, token: hook.token }),
	};
}
export async function finishBotInstall(
	platform: Platform,
	sessionId: string,
	ownerId: string,
	state: string,
	code: string,
) {
	const config = botConfig(platform);
	if (
		!config ||
		!z.uuid().safeParse(state).success ||
		!code ||
		code.length > 2048 ||
		(await redisClient.getdel(
			"channel-bot:oauth:" + platform + ":" + state,
		)) !== sessionId
	) {
		return false;
	}
	const response = await fetch(
		platform === "slack"
			? "https://slack.com/api/oauth.v2.access"
			: "https://discord.com/api/v10/oauth2/token",
		{
			method: "POST",
			redirect: "error",
			signal: AbortSignal.timeout(10000),
			body: new URLSearchParams({
				grant_type: "authorization_code",
				client_id: config.id,
				client_secret: config.secret,
				redirect_uri: config.redirect,
				code,
			}),
		},
	);
	if (!response.ok) {
		await response.body?.cancel();
		return false;
	}
	const { webhook, ...channel } = destination(platform, await response.json());
	const bot = { ...channel, platform, ownerId };
	const table = tables.channelBot;
	const existing = await db.query.channelBot.findFirst({
		where: { ownerId, platform, teamId: bot.teamId, channelId: bot.channelId },
		columns: { id: true },
	});
	const id = existing?.id ?? randomUUID();
	const encryptedWebhook = encryptProviderKey(
		JSON.stringify(webhook),
		id,
		botHookContext(bot),
	);
	if (existing) {
		const updated = await db
			.update(table)
			.set({ label: bot.label, encryptedWebhook })
			.where(and(eq(table.id, id), eq(table.ownerId, ownerId)))
			.returning({ id: table.id });
		return updated.length === 1;
	}
	const inserted = await db
		.insert(tables.channelBot)
		.values({ ...bot, id, encryptedWebhook })
		.onConflictDoNothing()
		.returning({ id: tables.channelBot.id });
	return inserted.length === 1;
}
