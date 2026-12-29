import {
	createHmac,
	createPublicKey,
	randomUUID,
	timingSafeEqual,
	verify,
} from "node:crypto";

import { Hono } from "hono";
import { z } from "zod";

import { redisClient } from "@llmgateway/cache";
import { and, db, eq, tables } from "@llmgateway/db";
import { getApiKeyFingerprints } from "@llmgateway/shared/api-key-hash";
import {
	botJob,
	botLinkContext,
	botQueue,
	type BotJob,
	botZeroRetention,
} from "@llmgateway/shared/channel-bots";
import {
	encryptProviderKey,
	decryptProviderKey,
} from "@llmgateway/shared/provider-key-crypto";

export const channelCommands = new Hono();
function fresh(time: string) {
	return (
		/^\d{10}$/.test(time) &&
		Math.abs(Math.floor(Date.now() / 1000) - Number(time)) <= 300
	);
}
function slackSigned(time: string, body: string, signature: string) {
	const secret = process.env.SLACK_BOT_SIGNING_SECRET;
	if (!secret || !fresh(time) || !/^v0=[a-f0-9]{64}$/.test(signature)) {
		return false;
	}
	const expected = createHmac("sha256", secret)
		.update("v0:" + time + ":" + body)
		.digest();
	return timingSafeEqual(expected, Buffer.from(signature.slice(3), "hex"));
}
function discordSigned(time: string, body: string, signature: string) {
	const key = process.env.DISCORD_BOT_PUBLIC_KEY;
	if (
		!key ||
		!fresh(time) ||
		!/^[a-fA-F0-9]{64}$/.test(key) ||
		!/^[a-fA-F0-9]{128}$/.test(signature)
	) {
		return false;
	}
	const publicKey = createPublicKey({
		format: "jwk",
		key: {
			kty: "OKP",
			crv: "Ed25519",
			x: Buffer.from(key, "hex").toString("base64url"),
		},
	});
	return verify(
		null,
		Buffer.from(time + body),
		publicKey,
		Buffer.from(signature, "hex"),
	);
}
const pairing = z.object({
	token: z.string(),
	userId: z.string(),
	apiKeyId: z.string(),
});
const links = tables.channelBotLink;
async function pair(
	code: string,
	botId: string,
	actorId: string,
	platform: BotJob["reply"]["platform"],
) {
	const encrypted = await redisClient.getdel(
		"channel-bot:pair:" + platform + ":" + code,
	);
	if (!encrypted) {
		return "Code expired or already used. Create another in LLM Gateway.";
	}
	const { token, userId, apiKeyId } = pairing.parse(
		JSON.parse(
			decryptProviderKey(encrypted, code, "channel-bot:pair:" + platform),
		),
	);
	const id = randomUUID();
	const encryptedToken = encryptProviderKey(
		token,
		id,
		botLinkContext(botId, actorId, userId, apiKeyId),
	);
	return await db.transaction(async (tx) => {
		const [key] = await tx
			.select({
				hash: tables.apiKey.tokenHash,
				expiresAt: tables.apiKey.expiresAt,
				keyPolicy: tables.apiKey.providerCompliancePolicy,
				orgPolicy: tables.organization.providerCompliancePolicy,
			})
			.from(tables.apiKey)
			.innerJoin(tables.project, eq(tables.apiKey.projectId, tables.project.id))
			.innerJoin(
				tables.organization,
				eq(tables.organization.id, tables.project.organizationId),
			)
			.where(
				and(
					eq(tables.apiKey.id, apiKeyId),
					eq(tables.apiKey.createdBy, userId),
					eq(tables.apiKey.status, "active"),
				),
			)
			.for("update", { of: tables.apiKey });
		if (
			!key?.hash ||
			!getApiKeyFingerprints(token).includes(key.hash) ||
			(key.expiresAt && key.expiresAt <= new Date())
		) {
			return "Key changed or expired. Create another link code.";
		}
		if (botZeroRetention(key.keyPolicy, key.orgPolicy)) {
			return "Zero data retention is enabled. This key cannot be linked.";
		}
		await tx
			.insert(links)
			.values({ id, botId, actorId, userId, apiKeyId, encryptedToken })
			.onConflictDoUpdate({
				target: [links.botId, links.actorId],
				set: { id, userId, apiKeyId, encryptedToken, createdAt: new Date() },
			});
		return "Linked your project key to your account in this channel. Try /llmgateway credits.";
	});
}
interface Command {
	teamId: string;
	channelId: string;
	actorId: string;
	eventId: string;
	input: string;
	reply: BotJob["reply"];
}
async function handleCommand({
	teamId,
	channelId,
	actorId,
	eventId,
	input,
	reply,
}: Command) {
	const { platform } = reply;
	const url = new URL("/bots", process.env.UI_URL ?? "http://localhost:3002")
		.href;
	if (
		!teamId ||
		!channelId ||
		!actorId ||
		!eventId ||
		!botJob.shape.reply.safeParse(reply).success
	) {
		return "Run the command in an installed channel.";
	}
	const bot = await db.query.channelBot.findFirst({
		where: { platform, teamId, channelId },
		columns: { id: true },
	});
	if (!bot) {
		return "Install LLM Gateway in this channel first: " + url;
	}
	if (
		!(await redisClient.set(
			"channel-bot:event:" + platform + ":" + eventId,
			"1",
			"EX",
			660,
			"NX",
		))
	) {
		return "Already received this command.";
	}
	const text = input.trim();
	if (!text || text.toLowerCase() === "help") {
		return (
			"Use /llmgateway followed by a question, credits, usage, image, audio or video. Select a model with --model ID before the prompt. Link or manage a key at " +
			url
		);
	}
	if (text.toLowerCase() === "unlink") {
		await db
			.delete(links)
			.where(and(eq(links.botId, bot.id), eq(links.actorId, actorId)));
		return "Unlinked your key in this channel.";
	}
	if (/^link(?:\s|$)/i.test(text)) {
		const code = /^link\s+([a-zA-Z0-9_-]{24})$/i.exec(text)?.[1];
		return code
			? await pair(code, bot.id, actorId, platform)
			: "Use a five-minute code from " + url + ". Never paste a key in chat.";
	}
	if (text.length > 3500) {
		return "Please shorten your message to 3,500 characters.";
	}
	const [link] = await db
		.select({
			id: links.id,
			keyPolicy: tables.apiKey.providerCompliancePolicy,
			orgPolicy: tables.organization.providerCompliancePolicy,
		})
		.from(links)
		.innerJoin(tables.apiKey, eq(tables.apiKey.id, links.apiKeyId))
		.innerJoin(tables.project, eq(tables.project.id, tables.apiKey.projectId))
		.innerJoin(
			tables.organization,
			eq(tables.organization.id, tables.project.organizationId),
		)
		.where(
			and(
				eq(links.botId, bot.id),
				eq(links.actorId, actorId),
				eq(tables.apiKey.createdBy, links.userId),
				eq(tables.apiKey.status, "active"),
			),
		)
		.limit(1);
	if (!link) {
		return (
			"Link your own project first at " + url + ". Never paste a key in chat."
		);
	}
	if (botZeroRetention(link.keyPolicy, link.orgPolicy)) {
		return "Zero data retention is enabled. This command was not queued.";
	}
	const job: BotJob = {
		queuedAt: Date.now(),
		linkId: link.id,
		botId: bot.id,
		actorId,
		input: text,
		reply,
	};
	const id = randomUUID();
	const data = encryptProviderKey(JSON.stringify(job), id, "channel-bot:job");
	const queued = await redisClient.eval(
		`
 if redis.call('LLEN',KEYS[1])>=64 then return 0 end
 if not redis.call('SET',KEYS[2],ARGV[1],'EX',900,'NX') then return -1 end
 redis.call('SET',KEYS[3],ARGV[2],'EX',900)
 redis.call('RPUSH',KEYS[1],ARGV[1])
 return 1`,
		3,
		botQueue,
		"channel-bot:busy:" + link.id,
		"channel-bot:job:" + id,
		id,
		data,
	);
	if (queued === -1) {
		return "Wait for your previous command to finish before starting another.";
	}
	if (queued !== 1) {
		return "The queue is full. Try again later.";
	}
	return null;
}
channelCommands.post("/slack", async (c) => {
	const body = await c.req.text();
	if (
		!slackSigned(
			c.req.header("x-slack-request-timestamp") ?? "",
			body,
			c.req.header("x-slack-signature") ?? "",
		)
	) {
		return c.body(null, 401);
	}
	const params = Object.fromEntries(new URLSearchParams(body));
	if (params.ssl_check === "1") {
		return c.body(null, 200);
	}
	if (
		!process.env.SLACK_BOT_APP_ID ||
		params.api_app_id !== process.env.SLACK_BOT_APP_ID ||
		params.command !== "/llmgateway"
	) {
		return c.body(null, 400);
	}
	const message = await handleCommand({
		teamId: params.team_id,
		actorId: params.user_id,
		channelId: params.channel_id,
		eventId: params.trigger_id,
		input: (params.text ?? "")
			.replaceAll("&lt;", "<")
			.replaceAll("&gt;", ">")
			.replaceAll("&amp;", "&"),
		reply: { platform: "slack", url: params.response_url },
	});
	return c.json({
		response_type: "ephemeral",
		text: message ?? "Working on it…",
	});
});
const discordInteraction = z.object({
	type: z.literal(2),
	id: z.string(),
	application_id: z.string(),
	guild_id: z.string(),
	channel_id: z.string(),
	channel: z
		.object({ type: z.number(), parent_id: z.string().nullable().optional() })
		.optional(),
	token: z.string(),
	attachment_size_limit: z
		.number()
		.int()
		.positive()
		.optional()
		.catch(undefined),
	member: z.object({ user: z.object({ id: z.string() }) }),
	data: z.object({
		name: z.literal("llmgateway"),
		options: z
			.array(z.object({ name: z.literal("prompt"), value: z.string() }))
			.max(1)
			.optional(),
	}),
});
channelCommands.post("/discord", async (c) => {
	const body = await c.req.text();
	if (
		!discordSigned(
			c.req.header("x-signature-timestamp") ?? "",
			body,
			c.req.header("x-signature-ed25519") ?? "",
		)
	) {
		return c.body(null, 401);
	}
	const payload = JSON.parse(body);
	if (payload.type === 1) {
		return c.json({ type: 1 });
	}
	const parsed = discordInteraction.safeParse(payload);
	if (
		!parsed.success ||
		parsed.data.application_id !== process.env.DISCORD_BOT_CLIENT_ID
	) {
		return c.body(null, 400);
	}
	const data = parsed.data;
	const message = await handleCommand({
		teamId: data.guild_id,
		channelId:
			data.channel && [10, 11, 12].includes(data.channel.type)
				? (data.channel.parent_id ?? data.channel_id)
				: data.channel_id,
		actorId: data.member.user.id,
		eventId: data.id,
		input: data.data.options?.[0]?.value ?? "",
		reply: {
			platform: "discord",
			appId: data.application_id,
			token: data.token,
			fileLimit: data.attachment_size_limit,
		},
	});
	return message
		? c.json({
				type: 4,
				data: { flags: 64, content: message, allowed_mentions: { parse: [] } },
			})
		: c.json({ type: 5, data: { flags: 64 } });
});
