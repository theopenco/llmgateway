import { z } from "zod";

export const botQueue = "channel-bot:commands";
export const botPlatform = z.enum(["slack", "discord"]);
const botFile = z.object({
	title: z.string(),
	url: z.url(),
	stored: z.object({ id: z.string(), userId: z.string() }).optional(),
});
export type BotFile = z.infer<typeof botFile>;
export const botJob = z.object({
	linkId: z.string(),
	queuedAt: z.number(),
	result: z.string().optional(),
	file: botFile.optional(),
	video: z.object({ id: z.string(), title: z.string() }).optional(),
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
			fileLimit: z.number().int().positive().optional(),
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
