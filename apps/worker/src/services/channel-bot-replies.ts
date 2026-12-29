import { setTimeout as delay } from "node:timers/promises";

import {
	assertSlackOk,
	callSlackApi,
	SlackApiError,
	uploadSlackFiles,
} from "@chat-adapter/slack/api";
import { z } from "zod";

import { sniffRasterImageMimeType } from "@llmgateway/actions";
import { storageRedisClient } from "@llmgateway/cache";
import { db } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	botHookContext,
	botMedia,
	botMediaContext,
	botWebhook,
	type BotFile,
	type BotJob,
} from "@llmgateway/shared/channel-bots";
import { limitResponseBody } from "@llmgateway/shared/limit-response";
import { decryptProviderKey } from "@llmgateway/shared/provider-key-crypto";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

import type { channelBot } from "@llmgateway/db";

export interface BotAnswer {
	text: string;
	file?: BotFile;
	video?: BotJob["video"];
}
type Destination = Pick<BotJob, "botId" | "actorId" | "reply">;
type DiscordReply = Extract<BotJob["reply"], { platform: "discord" }>;

const mebibyte = 1024 * 1024;
const maxFileBytes = 50 * mebibyte;
const discordFileBytes = 20 * mebibyte;
const transferTimeoutMs = 60_000;
const suppressEmbeds = 4;
const slackInbox = "your messages with LLM Gateway";
const extensions: Record<string, string> = {
	"audio/mpeg": "mp3",
	"audio/x-wav": "wav",
	"image/jpeg": "jpg",
	"image/svg+xml": "svg",
	"video/quicktime": "mov",
};

export function openBotWebhook(bot: typeof channelBot.$inferSelect) {
	return botWebhook.parse(
		JSON.parse(
			decryptProviderKey(bot.encryptedWebhook, bot.id, botHookContext(bot)),
		),
	);
}

function fileName(title: string, mimeType: string) {
	const slug = title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.slice(0, 48)
		.replace(/^-|-$/g, "");
	const extension = extensions[mimeType] ?? mimeType.split("/")[1];
	return (slug || "llm-gateway") + "." + extension;
}

async function openStoredFile({ id, userId }: NonNullable<BotFile["stored"]>) {
	const context = botMediaContext(userId);
	const saved = await storageRedisClient.get(context + ":" + id);
	if (!saved) {
		throw new Error("Stored file expired");
	}
	const { data, mimeType } = botMedia.parse(
		JSON.parse(decryptProviderKey(saved, id, context)),
	);
	return { data: Buffer.from(data, "base64"), mimeType };
}

async function downloadFile(url: string, limit: number) {
	const response = limitResponseBody(
		await fetchSafeUserUrl(url, {
			signal: AbortSignal.timeout(transferTimeoutMs),
		}),
		limit,
	);
	const data = Buffer.from(await response.arrayBuffer());
	if (!response.ok) {
		throw new Error("File returned HTTP " + response.status);
	}
	const declared = response.headers.get("content-type")?.split(";")[0].trim();
	const mimeType =
		declared && /^(?:image|audio|video)\/[\w.+-]+$/i.test(declared)
			? declared.toLowerCase()
			: sniffRasterImageMimeType(data);
	if (!mimeType) {
		throw new Error("Unexpected file type");
	}
	return { data, mimeType };
}

async function openFile(file: BotFile, limit: number) {
	const { data, mimeType } = file.stored
		? await openStoredFile(file.stored)
		: await downloadFile(file.url, limit);
	if (!data.length || data.length > limit) {
		throw new Error("File size not supported");
	}
	return { data, mimeType, name: fileName(file.title, mimeType) };
}

function warnNotAttached(platform: string, error: unknown) {
	logger.warn("Channel bot could not attach a file", {
		platform,
		reason:
			error instanceof SlackApiError
				? (error.response?.error ?? error.message)
				: error instanceof Error
					? error.message
					: "unknown",
	});
}

async function post(reply: BotJob["reply"], body: FormData | object) {
	const slack = reply.platform === "slack";
	const url = slack
		? reply.url
		: "https://discord.com/api/v10/webhooks/" +
			reply.appId +
			"/" +
			reply.token +
			"/messages/@original";
	const upload = body instanceof FormData;
	const retries = upload ? [750] : [750, 2500];
	let awaitingDiscordAck = !slack;
	while (true) {
		const result = await fetch(url, {
			method: slack ? "POST" : "PATCH",
			headers: upload ? undefined : { "Content-Type": "application/json" },
			body: upload ? body : JSON.stringify(body),
			redirect: "error",
			signal: AbortSignal.timeout(upload ? transferTimeoutMs : 8000),
		}).catch(() => null);
		const detail = (await result?.text().catch(() => "")) ?? "";
		const refused = slack && /"ok":\s*false/.test(detail);
		if (result?.ok && !refused) {
			return true;
		}
		if (awaitingDiscordAck && result?.status === 404) {
			awaitingDiscordAck = false;
			await delay(750);
			continue;
		}
		if (
			result &&
			(refused ||
				(result.status < 500 && ![408, 425, 429].includes(result.status)))
		) {
			logger.warn("Channel bot reply rejected", {
				platform: reply.platform,
				status: result.status,
			});
			return false;
		}
		const wait = retries.shift();
		if (wait === undefined) {
			throw new Error("Could not deliver bot reply");
		}
		await delay(wait);
	}
}

function clip(text: string, limit: number) {
	return text.length > limit ? text.slice(0, limit) + "…" : text;
}

async function attachInDiscord(reply: DiscordReply, file: BotFile) {
	const { data, mimeType, name } = await openFile(
		file,
		Math.min(reply.fileLimit ?? discordFileBytes, maxFileBytes),
	);
	const form = new FormData();
	form.set(
		"payload_json",
		JSON.stringify({
			content: "",
			attachments: [{ id: 0, filename: name, description: file.title }],
			allowed_mentions: { parse: [] },
		}),
	);
	form.set("files[0]", new Blob([data], { type: mimeType }), name);
	return await post(reply, form);
}

async function sendToDiscord(reply: DiscordReply, { text, file }: BotAnswer) {
	if (file) {
		const attached = await attachInDiscord(reply, file).catch(
			(error: unknown) => {
				warnNotAttached(reply.platform, error);
				return false;
			},
		);
		if (attached) {
			return true;
		}
	}
	const publicLink = file && !file.stored;
	await post(reply, {
		content: clip(text, 1950),
		allowed_mentions: { parse: [] },
		flags: publicLink ? 0 : suppressEmbeds,
	});
	return false;
}

async function shareInSlack({ botId, actorId }: Destination, file: BotFile) {
	const bot = await db.query.channelBot.findFirst({ where: { id: botId } });
	const hook = bot && openBotWebhook(bot);
	if (hook?.platform !== "slack" || !hook.token) {
		return null;
	}
	const options = {
		token: hook.token,
		fetch: async (input: string | URL | Request, init?: RequestInit) =>
			await fetch(input, {
				...init,
				redirect: "error",
				signal: AbortSignal.timeout(transferTimeoutMs),
			}),
	};
	const { data, mimeType, name } = await openFile(file, maxFileBytes);
	const opened = await callSlackApi(
		"conversations.open",
		{ users: actorId },
		options,
	);
	assertSlackOk("conversations.open", opened);
	const { channel } = z
		.object({ channel: z.object({ id: z.string() }) })
		.parse(opened);
	const { fileIds, raw } = await uploadSlackFiles(
		[
			{
				data,
				filename: name,
				title: file.title,
				altText: mimeType.startsWith("image/") ? file.title : undefined,
			},
		],
		{ ...options, channelId: channel.id },
	);
	const { data: shared } = z
		.object({ files: z.array(z.object({ permalink: z.url() })).min(1) })
		.safeParse(raw);
	return {
		id: fileIds[0],
		mimeType,
		inbox: shared
			? `<${new URL("/archives/" + channel.id, shared.files[0].permalink).href}|${slackInbox}>`
			: slackInbox,
	};
}

function slackMessage(text: string, ...blocks: object[]) {
	return {
		response_type: "ephemeral",
		replace_original: true,
		unfurl_links: false,
		unfurl_media: false,
		text,
		blocks,
	};
}

function slackNote(text: string) {
	return {
		type: "section",
		text: { type: "mrkdwn", verbatim: true, text },
	};
}

async function announceInSlack(
	reply: BotJob["reply"],
	file: BotFile,
	{ id, mimeType, inbox }: { id: string; mimeType: string; inbox: string },
) {
	const kind = mimeType.split("/")[0];
	if (/^image\/(?:png|jpeg|gif)$/.test(mimeType)) {
		const image = {
			type: "image",
			slack_file: { id },
			alt_text: file.title,
		};
		const shown = await post(
			reply,
			slackMessage("Your image", image, slackNote(`Saved in ${inbox}.`)),
		);
		if (shown) {
			return;
		}
	}
	await post(
		reply,
		slackMessage(
			`Your ${kind} is ready`,
			slackNote(`Your ${kind} is ready in ${inbox}.`),
		),
	);
}

async function sendToSlack(
	destination: Destination,
	{ text, file }: BotAnswer,
) {
	const { reply } = destination;
	if (!file) {
		const content = clip(text, 2900);
		const plain = { type: "plain_text", text: content };
		if (
			!(await post(
				reply,
				slackMessage(content, { type: "markdown", text: content }),
			))
		) {
			await post(
				reply,
				slackMessage(content, { type: "section", text: plain }),
			);
		}
		return false;
	}
	const shared = await shareInSlack(destination, file).catch(
		(error: unknown) => {
			warnNotAttached(reply.platform, error);
			return undefined;
		},
	);
	if (shared) {
		await announceInSlack(reply, file, shared).catch(() =>
			logger.warn("Channel bot note not delivered", {
				platform: reply.platform,
			}),
		);
		return true;
	}
	const link = `<${file.url.replaceAll("&", "&amp;")}|Open file>`;
	const reconnect =
		shared === null
			? "Reconnect this channel in LLM Gateway to get files in Slack.\n"
			: "";
	await post(
		reply,
		slackMessage(
			"Your file is ready",
			slackNote(reconnect + text.replace(file.url, () => link)),
		),
	);
	return false;
}

export async function deliverReply(
	destination: Destination,
	answer: BotAnswer,
) {
	const { reply } = destination;
	const attached =
		reply.platform === "discord"
			? await sendToDiscord(reply, answer)
			: await sendToSlack(destination, answer);
	const stored = answer.file?.stored;
	if (attached && stored) {
		await storageRedisClient.del(
			botMediaContext(stored.userId) + ":" + stored.id,
		);
	}
}
