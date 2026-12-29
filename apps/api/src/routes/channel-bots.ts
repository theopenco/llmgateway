import { randomBytes } from "node:crypto";

import { OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import {
	botConfig,
	beginBotInstall,
	finishBotInstall,
} from "@/lib/channel-bot-oauth.js";
import { userHasProjectAccess } from "@/utils/authorization.js";
import { createRoute } from "@/utils/create-route.js";

import { redisClient, storageRedisClient } from "@llmgateway/cache";
import { db, tables, and, eq, botAlertProviders } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { getApiKeyFingerprints } from "@llmgateway/shared/api-key-hash";
import {
	botMedia,
	botMediaContext,
	botPlatform,
	botZeroRetention,
} from "@llmgateway/shared/channel-bots";
import {
	encryptProviderKey,
	decryptProviderKey,
} from "@llmgateway/shared/provider-key-crypto";

import type { ServerTypes } from "@/vars.js";

export const channelBots = new OpenAPIHono<ServerTypes>();
const bot = tables.channelBot;
const link = tables.channelBotLink;
function json<T extends z.ZodType>(schema: T) {
	return {
		content: { "application/json": { schema } },
		description: "Channel bot",
	};
}
const success = { 200: json(z.object({ success: z.boolean() })) };
channelBots.use("*", async (c, next) => {
	if (!c.get("user")?.emailVerified) {
		throw new HTTPException(403, { message: "Verify your email first." });
	}
	c.header("Cache-Control", "no-store");
	await next();
});
channelBots.openapi(
	createRoute({
		method: "get",
		path: "/",
		responses: {
			200: json(
				z.object({
					available: z.array(botPlatform),
					providers: z.array(z.string()),
					channels: z.array(
						z.object({
							id: z.string(),
							platform: botPlatform,
							label: z.string(),
							alertProviderId: z.string().nullable(),
						}),
					),
					links: z.array(
						z.object({
							id: z.string(),
							platform: botPlatform,
							label: z.string(),
							keyName: z.string(),
						}),
					),
				}),
			),
		},
	}),
	async (c) => {
		const userId = c.get("user")!.id;
		const [channels, links, providers] = await Promise.all([
			db.query.channelBot.findMany({
				where: { ownerId: userId },
				columns: {
					id: true,
					label: true,
					platform: true,
					alertProviderId: true,
				},
			}),
			db
				.select({
					id: link.id,
					platform: bot.platform,
					label: bot.label,
					keyName: tables.apiKey.description,
				})
				.from(link)
				.innerJoin(bot, eq(link.botId, bot.id))
				.innerJoin(tables.apiKey, eq(link.apiKeyId, tables.apiKey.id))
				.where(eq(link.userId, userId)),
			botAlertProviders(userId),
		]);
		return c.json(
			{
				available: botPlatform.options.filter((platform) =>
					botConfig(platform),
				),
				channels,
				links,
				providers,
			},
			200,
		);
	},
);
channelBots.openapi(
	createRoute({
		method: "post",
		path: "/install",
		request: { body: json(z.object({ platform: botPlatform })) },
		responses: { 200: json(z.object({ url: z.string() })) },
	}),
	async (c) => {
		const url = await beginBotInstall(
			c.req.valid("json").platform,
			c.get("session")!.id,
		);
		if (!url) {
			throw new HTTPException(503, {
				message: "This integration is not configured.",
			});
		}
		return c.json({ url }, 200);
	},
);
channelBots.get("/callback/:platform", async (c) => {
	const { data: platform } = botPlatform.safeParse(c.req.param("platform"));
	if (!platform) {
		throw new HTTPException(404, { message: "Unknown bot platform." });
	}
	const result = await finishBotInstall(
		platform,
		c.get("session")!.id,
		c.get("user")!.id,
		c.req.query("state") ?? "",
		c.req.query("code") ?? "",
	).catch(() => {
		logger.warn("Channel installation failed", { platform });
		return false;
	});
	const url = new URL("/bots", process.env.UI_URL ?? "http://localhost:3002");
	url.searchParams.set(result ? "installed" : "failed", platform);
	c.header("Referrer-Policy", "no-referrer");
	return c.redirect(url.href);
});
channelBots.openapi(
	createRoute({
		method: "post",
		path: "/pair",
		request: {
			body: json(
				z.object({
					platform: botPlatform,
					token: z.string().trim().min(1).max(512),
				}),
			),
		},
		responses: { 200: json(z.object({ code: z.string() })) },
	}),
	async (c) => {
		const { token, platform } = c.req.valid("json");
		const userId = c.get("user")!.id;
		const key = await db.query.apiKey.findFirst({
			where: {
				createdBy: userId,
				status: "active",
				kind: "regular",
				keyType: "user",
				tokenHash: { in: getApiKeyFingerprints(token) },
			},
			with: { project: { with: { organization: true } } },
		});
		if (
			!key ||
			key.project?.status !== "active" ||
			key.project.organization?.status !== "active" ||
			key.project.organization.kind !== "default" ||
			(key.expiresAt && key.expiresAt <= new Date()) ||
			!(await userHasProjectAccess(userId, key.projectId))
		) {
			throw new HTTPException(403, {
				message: "Use an active project key you created.",
			});
		}
		if (
			botZeroRetention(
				key.providerCompliancePolicy,
				key.project.organization.providerCompliancePolicy,
			)
		) {
			throw new HTTPException(403, {
				message: "Bots cannot queue requests under zero data retention.",
			});
		}
		const code = randomBytes(18).toString("base64url");
		await redisClient.set(
			"channel-bot:pair:" + platform + ":" + code,
			encryptProviderKey(
				JSON.stringify({ token, userId, apiKeyId: key.id }),
				code,
				"channel-bot:pair:" + platform,
			),
			"EX",
			300,
		);
		return c.json({ code }, 200);
	},
);
channelBots.openapi(
	createRoute({
		method: "post",
		path: "/alerts",
		request: {
			body: json(
				z.object({ id: z.string(), providerId: z.string().min(1).nullable() }),
			),
		},
		responses: success,
	}),
	async (c) => {
		const userId = c.get("user")!.id;
		const { id, providerId } = c.req.valid("json");
		if (providerId && !(await botAlertProviders(userId)).includes(providerId)) {
			throw new HTTPException(403, {
				message: "Active Airside claim required.",
			});
		}
		const updated = await db
			.update(bot)
			.set({ alertProviderId: providerId })
			.where(and(eq(bot.id, id), eq(bot.ownerId, userId)))
			.returning({ id: bot.id });
		if (!updated.length) {
			throw new HTTPException(404);
		}
		return c.json({ success: true }, 200);
	},
);
channelBots.openapi(
	createRoute({
		method: "post",
		path: "/disconnect",
		request: {
			body: json(
				z.object({ id: z.string(), kind: z.enum(["channel", "link"]) }),
			),
		},
		responses: success,
	}),
	async (c) => {
		const userId = c.get("user")!.id;
		const { id, kind } = c.req.valid("json");
		if (kind === "channel") {
			await db.delete(bot).where(and(eq(bot.id, id), eq(bot.ownerId, userId)));
		} else {
			await db
				.delete(link)
				.where(and(eq(link.id, id), eq(link.userId, userId)));
		}
		return c.json({ success: true }, 200);
	},
);
channelBots.get("/media/:id", async (c) => {
	const id = c.req.param("id");
	const context = botMediaContext(c.get("user")!.id);
	const data = await storageRedisClient.get(context + ":" + id);
	if (!data) {
		throw new HTTPException(404, {
			message: "Sign in with the linked account or generate a new file.",
		});
	}
	const file = botMedia.parse(
		JSON.parse(decryptProviderKey(data, id, context)),
	);
	c.header("Content-Type", file.mimeType);
	c.header("X-Content-Type-Options", "nosniff");
	c.header(
		"Content-Security-Policy",
		file.mimeType.startsWith("image/")
			? "default-src 'none'; style-src 'unsafe-inline'; sandbox"
			: "default-src 'none'; media-src 'self'",
	);
	return c.body(new Uint8Array(Buffer.from(file.data, "base64")));
});
