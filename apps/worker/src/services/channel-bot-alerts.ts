import { redisClient } from "@llmgateway/cache";
import { db, botAlertProviders } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { botHookContext, botWebhook } from "@llmgateway/shared/channel-bots";
import { decryptProviderKey } from "@llmgateway/shared/provider-key-crypto";

import {
	buildAlertPayload,
	findMappingsOverThreshold,
	queryMappingErrorCounts,
	type MappingErrorCounts,
} from "./model-error-rate-alerts.js";

import type { channelBot } from "@llmgateway/db";

type Destination = typeof channelBot.$inferSelect;
const rule = {
	id: "airside",
	label: "4h warning",
	enabled: true,
	windowMinutes: 240,
	minRequests: 250,
	errorRatePercent: 40,
	includeRetriedErrors: false,
	cooldownMinutes: 240,
};
async function notify(
	bot: Destination,
	hits: ReturnType<typeof findMappingsOverThreshold>,
) {
	const hook = botWebhook.parse(
		JSON.parse(
			decryptProviderKey(bot.encryptedWebhook, bot.id, botHookContext(bot)),
		),
	);
	if (bot.platform !== hook.platform) {
		throw new Error("Destination changed");
	}
	const payload = buildAlertPayload(rule, hits, undefined);
	const settings = {
		redirect: "error" as const,
		signal: AbortSignal.timeout(8000),
	};
	let url: string;
	let body: unknown;
	if (hook.platform === "discord") {
		url = "https://discord.com/api/v10/webhooks/" + hook.id + "/" + hook.token;
		const response = await fetch(url, settings);
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error("Webhook unavailable");
		}
		const destination = await response.json();
		if (
			destination.channel_id !== bot.channelId ||
			destination.guild_id !== bot.teamId
		) {
			throw new Error("Webhook moved");
		}
		body = { ...payload, allowed_mentions: { parse: [] } };
	} else {
		url = hook.url;
		const embed = payload.embeds![0];
		const text = [
			embed.title,
			embed.description,
			...(embed.fields ?? []).map(
				(field) => field.name + "\n" + field.value.replaceAll("**", ""),
			),
		].join("\n");
		body = {
			text: embed.title,
			blocks: [
				{
					type: "section",
					text: { type: "plain_text", text: text.slice(0, 3000) },
				},
			],
		};
	}
	const current = await db.query.channelBot.findFirst({
		where: {
			id: bot.id,
			ownerId: bot.ownerId,
			platform: bot.platform,
			teamId: bot.teamId,
			channelId: bot.channelId,
			alertProviderId: hits[0].providerId,
		},
		columns: { encryptedWebhook: true },
	});
	if (current?.encryptedWebhook !== bot.encryptedWebhook) {
		return false;
	}
	const response = await fetch(url, {
		...settings,
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	await response.body?.cancel();
	if (!response.ok) {
		throw new Error("Alert not delivered");
	}
	return true;
}
export async function deliverBotAlerts(rows?: MappingErrorCounts[]) {
	const channels = await db.query.channelBot.findMany({
		where: { alertProviderId: { isNotNull: true } },
	});
	if (!channels.length) {
		return;
	}
	const hits = findMappingsOverThreshold(
		rule,
		rows ?? (await queryMappingErrorCounts(rule.windowMinutes)),
	);
	for (const bot of channels) {
		const matches = hits.filter(
			(hit) => hit.providerId === bot.alertProviderId,
		);
		if (!matches.length) {
			continue;
		}
		const reserved: string[] = [];
		try {
			if (
				!(await botAlertProviders(bot.ownerId)).includes(matches[0].providerId)
			) {
				continue;
			}
			const fresh: typeof matches = [];
			for (const hit of matches) {
				const key = "channel-bot:alert:" + bot.id + ":" + hit.mappingId;
				if (
					await redisClient.set(key, "1", "EX", rule.cooldownMinutes * 60, "NX")
				) {
					reserved.push(key);
					fresh.push(hit);
				}
				if (fresh.length === 10) {
					break;
				}
			}
			if (fresh.length && !(await notify(bot, fresh))) {
				await redisClient.del(...reserved);
			}
		} catch {
			if (reserved.length) {
				await redisClient.del(...reserved);
			}
			logger.warn("Could not deliver Airside channel alert", {
				platform: bot.platform,
			});
		}
	}
}
