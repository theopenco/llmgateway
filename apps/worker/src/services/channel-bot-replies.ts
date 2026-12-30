import { setTimeout as delay } from "node:timers/promises";

import {
	assertSlackOk,
	callSlackApi,
	SlackApiError,
	uploadSlackFiles,
} from "@chat-adapter/slack/api";
import { z } from "zod";

import { sniffRasterImageMimeType } from "@llmgateway/actions";
import { redisClient, storageRedisClient } from "@llmgateway/cache";
import { db } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	botHookContext,
	botMedia,
	botMediaContext,
	botWebhook,
	type BotAnswer,
	type BotFile,
	type BotJob,
} from "@llmgateway/shared/channel-bots";
import { limitResponseBody } from "@llmgateway/shared/limit-response";
import { decryptProviderKey } from "@llmgateway/shared/provider-key-crypto";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

import { saveBotJob } from "./channel-bot-jobs.js";

import type { channelBot } from "@llmgateway/db";

type AnsweredJob = BotJob & BotAnswer;
type DiscordReply = Extract<BotJob["reply"], { platform: "discord" }>;

const maxFileBytes = 20 * 1024 * 1024;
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

async function downloadFile({ url, mimeType: expected }: BotFile) {
	const response = limitResponseBody(
		await fetchSafeUserUrl(url, {
			signal: AbortSignal.timeout(transferTimeoutMs),
		}),
		maxFileBytes,
	);
	const data = Buffer.from(await response.arrayBuffer());
	if (!response.ok) {
		throw new Error("File returned HTTP " + response.status);
	}
	const declared = response.headers.get("content-type")?.split(";")[0].trim();
	const mimeType = [declared, sniffRasterImageMimeType(data), expected].find(
		(type) => type && /^(?:image|audio|video)\/[\w.+-]+$/i.test(type),
	);
	if (!mimeType) {
		throw new Error("Unexpected file type");
	}
	return { data, mimeType: mimeType.toLowerCase() };
}

async function openFile(file: BotFile) {
	const { data, mimeType } = file.stored
		? await openStoredFile(file.stored)
		: await downloadFile(file);
	if (!data.length || data.length > maxFileBytes) {
		throw new Error("File size not supported");
	}
	return { data, mimeType, name: fileName(file.title, mimeType) };
}

function describeError(error: unknown) {
	if (error instanceof SlackApiError) {
		return error.response?.error ?? error.message;
	}
	return error instanceof Error ? error.message : "unknown";
}

let transfers: Promise<unknown> = Promise.resolve();
async function transfer<T>(
	id: string,
	platform: string,
	run: () => Promise<T>,
) {
	const marker = "channel-bot:transfer:" + id;
	const turn = transfers.then(async () => {
		if (!(await redisClient.set(marker, "1", "EX", 1800, "NX"))) {
			throw new Error("An earlier transfer did not finish");
		}
		try {
			return await run();
		} finally {
			await redisClient.del(marker);
		}
	});
	transfers = turn.catch(() => undefined);
	return await turn.catch((error: unknown) => {
		logger.warn("Channel bot could not attach a file", {
			platform,
			reason: describeError(error),
		});
		return undefined;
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
	const { data, mimeType, name } = await openFile(file);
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

async function sendToDiscord(
	id: string,
	reply: DiscordReply,
	{ result, file }: AnsweredJob,
) {
	if (
		file &&
		(await transfer(id, reply.platform, () => attachInDiscord(reply, file)))
	) {
		return true;
	}
	const publicLink = file && !file.stored;
	await post(reply, {
		content: clip(result, 1950),
		allowed_mentions: { parse: [] },
		flags: publicLink ? 0 : suppressEmbeds,
	});
	return false;
}

async function readSlackToken(botId: string) {
	const bot = await db.query.channelBot.findFirst({ where: { id: botId } });
	const hook = bot && openBotWebhook(bot);
	return hook?.platform === "slack" ? hook.token : undefined;
}

async function shareInSlack(token: string, actorId: string, file: BotFile) {
	const options = {
		token,
		fetch: async (input: string | URL | Request, init?: RequestInit) =>
			await fetch(input, {
				...init,
				redirect: "error",
				signal: AbortSignal.timeout(transferTimeoutMs),
			}),
	};
	const { data, mimeType, name } = await openFile(file);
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
	const { data: sent } = z
		.object({ files: z.array(z.object({ permalink: z.url() })).min(1) })
		.safeParse(raw);
	return {
		id: fileIds[0],
		mimeType,
		inbox: sent
			? `<${new URL("/archives/" + channel.id, sent.files[0].permalink).href}|${slackInbox}>`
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
	{ id, mimeType, inbox }: NonNullable<BotAnswer["shared"]>,
	title: string,
) {
	const kind = mimeType.split("/")[0];
	if (/^image\/(?:png|jpeg|gif)$/.test(mimeType)) {
		const image = { type: "image", slack_file: { id }, alt_text: title };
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

async function answerInSlack(
	reply: BotJob["reply"],
	{ result, markdown }: AnsweredJob,
) {
	const content = clip(result, 2900);
	const formatted =
		markdown &&
		(await post(
			reply,
			slackMessage(content, { type: "markdown", text: content }),
		));
	if (!formatted) {
		await post(
			reply,
			slackMessage(content, {
				type: "section",
				text: { type: "plain_text", text: content },
			}),
		);
	}
}

async function sendToSlack(id: string, job: AnsweredJob) {
	const { reply, file, result } = job;
	if (!file) {
		await answerInSlack(reply, job);
		return false;
	}
	const token = job.shared ? undefined : await readSlackToken(job.botId);
	const shared =
		job.shared ??
		(token &&
			(await transfer(id, reply.platform, async () => {
				const sent = await shareInSlack(token, job.actorId, file);
				await saveBotJob(id, { ...job, shared: sent });
				return sent;
			})));
	if (shared) {
		await announceInSlack(reply, shared, file.title);
		return true;
	}
	const link = `<${file.url.replaceAll("&", "&amp;")}|Open file>`;
	const reconnect = token
		? ""
		: "Reconnect this channel in LLM Gateway to get files in Slack.\n";
	await post(
		reply,
		slackMessage(
			"Your file is ready",
			slackNote(reconnect + result.replace(file.url, () => link)),
		),
	);
	return false;
}

export async function deliverReply(id: string, job: AnsweredJob) {
	const { reply } = job;
	const attached =
		reply.platform === "discord"
			? await sendToDiscord(id, reply, job)
			: await sendToSlack(id, job);
	const stored = job.file?.stored;
	if (attached && stored) {
		await storageRedisClient
			.del(botMediaContext(stored.userId) + ":" + stored.id)
			.catch(() => logger.warn("Channel bot file not removed"));
	}
}
