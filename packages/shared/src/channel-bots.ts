import { z } from "zod";

export const botQueue = "channel-bot:commands";
export const botPlatform = z.enum(["slack", "discord"]);
const botAnswer = z.object({
	result: z.string(),
	markdown: z.boolean().optional(),
	file: z
		.object({
			title: z.string(),
			url: z.url(),
			mimeType: z.string().optional(),
			stored: z.object({ id: z.string(), userId: z.string() }).optional(),
		})
		.optional(),
	shared: z
		.object({ id: z.string(), mimeType: z.string(), inbox: z.string() })
		.optional(),
	video: z
		.object({
			id: z.string(),
			title: z.string(),
			finishedAt: z.number().optional(),
		})
		.optional(),
});
export type BotAnswer = z.infer<typeof botAnswer>;
export type BotFile = NonNullable<BotAnswer["file"]>;
export const botJob = z.object({
	...botAnswer.partial().shape,
	linkId: z.string(),
	queuedAt: z.number(),
	actorId: z.string(),
	botId: z.string(),
	input: z.string().max(3500),
	reply: z.discriminatedUnion("platform", [
		z.object({
			platform: z.literal("slack"),
			url: z
				.string()
				.regex(/^https:\/\/hooks\.slack\.com\/commands\/[a-zA-Z0-9_/-]+$/),
		}),
		z.object({
			platform: z.literal("discord"),
			appId: z.string().regex(/^\d+$/),
			token: z.string().regex(/^[a-zA-Z0-9._-]+$/),
		}),
	]),
});
export type BotJob = z.infer<typeof botJob>;
export const botMedia = z.object({
	mimeType: z.enum([
		"image/png",
		"image/jpeg",
		"image/webp",
		"image/gif",
		"image/svg+xml",
		"audio/mpeg",
		"audio/wav",
		"audio/x-wav",
		"audio/ogg",
		"audio/flac",
		"audio/aac",
		"audio/mp3",
	]),
	data: z.string().max(16_000_000),
});
export const botWebhook = z
	.object({
		platform: z.literal("slack"),
		url: z
			.string()
			.regex(/^https:\/\/hooks\.slack\.com\/services\/[a-zA-Z0-9_/-]+$/),
		token: z
			.string()
			.regex(/^xoxb-[a-zA-Z0-9-]+$/)
			.optional(),
	})
	.or(
		z.object({
			platform: z.literal("discord"),
			id: z.string().regex(/^\d+$/),
			token: z.string().regex(/^[a-zA-Z0-9._-]+$/),
		}),
	);
export function botMediaContext(userId: string) {
	return "channel-bot:media:" + userId;
}
export function botLinkContext(
	botId: string,
	actorId: string,
	userId: string,
	apiKeyId: string,
) {
	return JSON.stringify(["channel-bot:link", botId, actorId, userId, apiKeyId]);
}
export function botHookContext(bot: {
	platform: string;
	teamId: string;
	channelId: string;
	ownerId: string;
}) {
	return JSON.stringify([
		"channel-bot:hook",
		bot.platform,
		bot.teamId,
		bot.channelId,
		bot.ownerId,
	]);
}
export function botZeroRetention(
	...policies: (
		{ enabled?: boolean; zeroDataRetention?: boolean } | null | undefined
	)[]
) {
	return policies.some((p) => p?.enabled && p.zeroDataRetention);
}
