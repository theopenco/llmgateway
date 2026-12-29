import { randomUUID } from "node:crypto";

import { z } from "zod";

import {
	redisClient,
	claimFromQueue,
	ackClaimed,
	storageRedisClient,
	requeueClaimedLast,
	refreshConsumerHeartbeat,
} from "@llmgateway/cache";
import { db } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { mcpUsageBreakdownSchema } from "@llmgateway/shared";
import { getApiKeyFingerprints } from "@llmgateway/shared/api-key-hash";
import {
	botJob,
	botLinkContext,
	botMedia,
	botMediaContext,
	botQueue,
	type BotJob,
	botZeroRetention,
} from "@llmgateway/shared/channel-bots";
import { getGatewayBackendBaseUrl } from "@llmgateway/shared/gateway-url";
import {
	decryptProviderKey,
	encryptProviderKey,
} from "@llmgateway/shared/provider-key-crypto";

import { deliverReply, type BotAnswer } from "./channel-bot-replies.js";

function asksForBalance(query: string) {
	const subject = query
		.replace(/^what(?:'s| is| are) /, "")
		.replace(/ (?:left|remaining|available)$/, "");
	return (
		/^(?:my|our) (?:(?:current|remaining|available) )?(?:(?:credit )?balance|credits)$/.test(
			subject,
		) ||
		/^how (?:many credits|much credit) do (?:i|we) have$/.test(subject) ||
		/^how (?:many credits|much credit) (?:is|are) (?:left|remaining|available)$/.test(
			query,
		)
	);
}

const resultSchema = z.object({
	result: z.object({
		isError: z.boolean().optional(),
		content: z.array(
			z.object({
				type: z.string(),
				text: z.string().optional(),
				data: z.string().optional(),
				mimeType: z.string().optional(),
			}),
		),
	}),
});
const costs = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	maximumFractionDigits: 6,
});
const totals = z.object({
	requestCount: z.number(),
	totalTokens: z.number(),
	creditsCostUsd: z.number(),
	byokCostUsd: z.number(),
});
const jobSchema = z.object({
	id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
	status: z.string(),
	error: z.object({ message: z.string().optional() }).nullish(),
	content: z
		.array(z.object({ url: z.url({ protocol: /^https$/ }) }))
		.optional(),
});
const fallback =
	"The model returned no usable output. The request may have been charged. Check activity before retrying.";
const botVideos = "channel-bot:videos";
const videoPollMs = 5_000;
const videoLeaseMs = 300_000;
const videoWindowMs = { discord: 14 * 60_000, slack: 29 * 60_000 };

class CommandRefused extends Error {}

function commandMode(input: string) {
	const command = /^(ask|image|audio|video|status)(?:\s+|$)/i.exec(input);
	if (command) {
		return {
			mode: command[1].toLowerCase(),
			rest: input.slice(command[0].length),
		};
	}
	const normalized = input
		.toLowerCase()
		.replaceAll("’", "'")
		.replace(/[?.!,:;…]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	const grouping =
		/ (?:(?:grouped|broken down|split) )?(?:by|per) (model|provider|app|api[ _-]?key)s?\b/;
	const dimension = normalized.match(grouping)?.[1];
	const group = dimension?.startsWith("api") ? "api_key" : dimension;
	const query = normalized
		.replace(grouping, "")
		.replace(/^(?:can|could|would) you /, "")
		.replace(/^please | please$/g, "")
		.replace(
			/^(?:show(?: me)?|give me|tell me|break down|list) (?:a breakdown of )?/,
			"",
		)
		.replace(
			/ (?:(?:for|in|over|during) )?(?:the )?(?:today|yesterday|(?:this|last|past) (?:week|month)|(?:(?:last|past) )?\d{1,3} ?(?:days?|d))$/,
			"",
		);
	if (/^credits(?: |$)/.test(normalized) || asksForBalance(query)) {
		return { mode: "credits", rest: "" };
	}
	if (
		/^usage(?: |$)/.test(normalized) ||
		/^(?:(?:what(?:'s| is| was) )?(?:my|our) )?(?:current )?(?:token )?usage(?: breakdown)?$/.test(
			query,
		) ||
		/^how many (?:requests|tokens|credits) (?:did (?:i|we) (?:make|use|spend)|have (?:i|we) (?:made|used|spent))$/.test(
			query,
		) ||
		/^how much (?:did (?:i|we) spend|have (?:i|we) spent)$/.test(query)
	) {
		return { mode: "usage", group, rest: input };
	}
	const ranked =
		query.match(
			/^(?:which|what) (models?|providers?|apps?) (?:handled|served|received|had) (?:the )?most (?:of (?:the |our |my )?)?requests$/,
		) ??
		query.match(
			/^(?:which|what) (models?|providers?|apps?) (?:did|do) (?:i|we) use (?:the )?most$/,
		) ??
		query.match(
			/^what(?: was| is| are| were|'s) (?:our|my|the) most[- ]used (models?|providers?|apps?)$/,
		);
	if (ranked) {
		return {
			mode: "ranking",
			group: ranked[1].replace(/s$/, ""),
			rest: input,
			limit: ranked[1].endsWith("s") ? 5 : 1,
		};
	}
	return { mode: "ask", rest: input };
}
function isReadOnly(input: string) {
	return ["usage", "ranking", "credits", "status"].includes(
		commandMode(input).mode,
	);
}

async function mcp(
	token: string,
	platform: string,
	name: string,
	args: Record<string, unknown>,
) {
	const base = getGatewayBackendBaseUrl();
	if (
		!process.env.GATEWAY_BACKEND_URL &&
		process.env.NODE_ENV === "production" &&
		new URL(base).protocol !== "https:"
	) {
		throw new Error("HTTPS required");
	}
	const response = await fetch(base + "/mcp", {
		method: "POST",
		headers: {
			Authorization: "Bearer " + token,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"x-source": "llmgateway-" + platform,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: randomUUID(),
			method: "tools/call",
			params: { name, arguments: args },
		}),
		redirect: "error",
		signal: AbortSignal.timeout(name === "get-video" ? 30_000 : 130_000),
	});
	if (!response.ok) {
		await response.body?.cancel();
		if (response.status === 401 || response.status === 403) {
			throw new CommandRefused(
				"Access denied. Check your linked key and IP restrictions.",
			);
		}
		if (
			response.status >= 400 &&
			response.status < 500 &&
			response.status !== 408
		) {
			throw new CommandRefused(
				"Request rejected (" +
					response.status +
					"). Check permissions and limits.",
			);
		}
		throw new Error("MCP unavailable");
	}
	const { result } = resultSchema.parse(await response.json());
	const texts = result.content.flatMap((part) =>
		part.type === "text" && part.text ? [part.text] : [],
	);
	const text =
		(name === "generate-image"
			? texts.find((value) => /^Image URL: https:\/\/\S+$/.test(value))
			: undefined) ?? texts.join("\n");
	if (result.isError) {
		const uncertain =
			/^Could not complete the media request|^Error: (?:5\d\d|408)\b|^Media request failed \((?:5\d\d|408)\)|timeout|timed out|fetch failed/i.test(
				text,
			);
		if (uncertain) {
			throw new Error("MCP outcome unknown");
		}
		const message =
			name === "generate-video"
				? text.replace(
						"Use get-video with video_id ",
						platform === "discord"
							? "Select /llmgateway and enter status "
							: "Use /llmgateway status ",
					)
				: text;
		const safeText = message.replaceAll(token, "[hidden]").slice(0, 400);
		throw new CommandRefused(
			safeText || "Request rejected. Check your key, model and parameters.",
		);
	}
	return {
		text,
		file: result.content.find(
			(part) => part.type === "image" || part.type === "audio",
		),
	};
}

function videoAnswer(text: string, title: string, platform: string): BotAnswer {
	const job = jobSchema.parse(JSON.parse(text));
	const url = job.content?.[0]?.url;
	if (job.status === "completed" && url) {
		return { text: "Video ready: " + url, file: { title, url } };
	}
	if (job.status === "failed" && job.error?.message) {
		return { text: "Video failed: " + job.error.message };
	}
	const state = "Video " + job.id + " · " + job.status.replaceAll("_", " ");
	if (!["queued", "in_progress"].includes(job.status)) {
		return { text: state };
	}
	const place =
		platform === "slack" ? "in your messages with LLM Gateway" : "here";
	return {
		text: `${state}\nIt will appear ${place} when it’s ready.`,
		video: { id: job.id, title },
	};
}

async function storeMedia(
	file: unknown,
	userId: string,
	title: string,
): Promise<BotAnswer> {
	const media = botMedia.parse(file);
	const id = randomUUID();
	const context = botMediaContext(userId);
	await storageRedisClient.set(
		context + ":" + id,
		encryptProviderKey(JSON.stringify(media), id, context),
		"EX",
		600,
	);
	const { href: url } = new URL(
		"/bots/media/" + id,
		process.env.API_URL ?? "http://localhost:4002",
	);
	return {
		text:
			"Open your file within 10 minutes while signed in to LLM Gateway: " + url,
		file: { title, url, stored: { id, userId } },
	};
}

function dateRange(question: string) {
	const input = question.replace(/\s+/g, " ");
	const days = input.match(/\b(\d{1,3})\s*(?:d|days?)\b/i)?.[1];
	const today = new Date();
	if (/\b(?:last|this) month\b/i.test(input)) {
		if (/\blast month\b/i.test(input)) {
			today.setUTCDate(0);
		}
		const to = today.toISOString().slice(0, 10);
		today.setUTCDate(1);
		return { from: today.toISOString().slice(0, 10), to };
	}
	const daysBack = /\blast week\b/i.test(input)
		? today.getUTCDay() || 7
		: /yesterday/i.test(input)
			? 1
			: 0;
	today.setUTCDate(today.getUTCDate() - daysBack);
	const to = today.toISOString().slice(0, 10);
	const count = days
		? Math.min(366, Math.max(1, Number(days)))
		: /today|yesterday/i.test(input)
			? 1
			: /week/i.test(input)
				? 7
				: 30;
	today.setUTCDate(today.getUTCDate() - count + 1);
	return { from: today.toISOString().slice(0, 10), to };
}

export async function answerBotCommand(
	input: string,
	token: string,
	userId: string,
	platform: string,
): Promise<BotAnswer> {
	try {
		const answer = await runBotCommand(input, token, userId, platform);
		return typeof answer === "string" ? { text: answer } : answer;
	} catch (error) {
		if (error instanceof CommandRefused) {
			return { text: error.message };
		}
		logger.warn("Channel bot tool unavailable", {
			platform,
			mode: commandMode(input).mode,
		});
		return {
			text: isReadOnly(input)
				? "Could not read this information. Check your key and try again."
				: "Could not confirm the result. Generation may still finish and be charged. Check activity before trying again.",
		};
	}
}

async function runBotCommand(
	input: string,
	token: string,
	userId: string,
	platform: string,
): Promise<string | BotAnswer> {
	const call = async (name: string, args: Record<string, unknown>) =>
		await mcp(token, platform, name, args);
	const { mode, rest, group, limit } = commandMode(input);
	if (mode === "credits") {
		const { text } = await call("get-account", {});
		const { creditsBalanceUsd } = z
			.object({ creditsBalanceUsd: z.number().nullable() })
			.parse(JSON.parse(text));
		return creditsBalanceUsd === null
			? "Only an organization owner or admin can see the credit balance."
			: "Organization credits: " + costs.format(creditsBalanceUsd);
	}
	if (mode === "usage" || mode === "ranking") {
		const range = dateRange(input);
		const { text } = await call(
			group ? "get-usage-breakdown" : "get-usage",
			group
				? {
						...range,
						group_by: group,
						sort_by: "requests",
						limit: limit ?? 5,
					}
				: range,
		);
		const report = JSON.parse(text);
		const label =
			(report.scope.type === "member" ? "Your keys" : "Project") +
			" · " +
			report.from +
			" to " +
			report.to +
			" UTC";
		if (group) {
			const rows = z
				.array(totals.extend({ name: z.string() }))
				.parse(report.rows);
			const { data: coverage } =
				mcpUsageBreakdownSchema.shape.coverage.safeParse(report.coverage);
			const lines = [label];
			if (!coverage) {
				lines.push("Breakdown coverage is unavailable.");
			} else if (coverage.requestCount > coverage.totalRequestCount) {
				lines.push(
					"Incomplete breakdown: request counts disagree. Totals may still be updating.",
				);
			} else if (!coverage.complete) {
				lines.push(
					`Partial coverage: ${coverage.requestCount} of ${coverage.totalRequestCount} requests included.`,
				);
			}
			if (!rows.length) {
				lines.push(
					coverage?.complete && coverage.totalRequestCount === 0
						? "No usage in this range."
						: "No breakdown rows are available for this range.",
				);
			}
			for (const row of rows) {
				lines.push(
					`${row.name}: ${row.requestCount} requests · ${costs.format(row.creditsCostUsd)} credits`,
				);
			}
			return lines.join("\n");
		}
		const total = totals.parse(report.totals);
		return (
			label +
			"\n" +
			total.requestCount +
			" requests · " +
			total.totalTokens +
			" tokens\n" +
			costs.format(total.creditsCostUsd) +
			" credits · " +
			costs.format(total.byokCostUsd) +
			" billed by providers"
		);
	}
	if (mode === "status") {
		if (!/^[a-zA-Z0-9_-]{1,128}$/.test(rest)) {
			return "Use /llmgateway status followed by your video ID.";
		}
		const { text } = await call("get-video", { video_id: rest });
		return videoAnswer(text, "Video", platform);
	}
	const option = /^--model\s+(\S+)\s+/i.exec(rest);
	if (!option && rest.startsWith("--model")) {
		return "Add a model ID and prompt after --model.";
	}
	const model = option?.[1];
	const prompt = rest.slice(option?.[0].length ?? 0).trim();
	if (!prompt) {
		return "Add a prompt after the command.";
	}
	const title = prompt.replace(/\s+/g, " ").slice(0, 100);
	if (mode === "video") {
		const { text } = await call("generate-video", {
			prompt,
			model: model ?? "seedance-2-0",
			seconds: 5,
		});
		return videoAnswer(text, title, platform);
	}
	if (mode === "image" || mode === "audio") {
		const { file, text } =
			mode === "image"
				? await call("generate-image", { model, prompt })
				: await call("generate-audio", {
						model: model ?? "gemini-3.8-flash-tts",
						input: prompt,
					});
		if (file) {
			return await storeMedia(file, userId, title);
		}
		const url = text.match(/^Image URL: (https:\/\/\S+)$/)?.[1];
		return url ? { text, file: { title, url } } : fallback;
	}
	return (
		(
			await call("chat", {
				model: model ?? "gpt-5.4-mini",
				messages: [{ role: "user", content: prompt }],
				max_tokens: 2048,
			})
		).text || fallback
	);
}

async function openLink(job: BotJob) {
	const link = await db.query.channelBotLink.findFirst({
		where: { id: job.linkId, botId: job.botId, actorId: job.actorId },
	});
	if (!link) {
		return "Your connection is no longer active.";
	}
	const { id, apiKeyId, userId, actorId, botId } = link;
	const [key, user] = await Promise.all([
		db.query.apiKey.findFirst({
			where: {
				id: apiKeyId,
				createdBy: userId,
				status: "active",
				kind: "regular",
				keyType: "user",
			},
			with: { project: { with: { organization: true } } },
		}),
		db.query.user.findFirst({
			where: { id: userId, emailVerified: true, status: "active" },
			columns: { id: true },
		}),
	]);
	if (
		!user ||
		!key ||
		key.project?.status !== "active" ||
		key.project.organization?.status !== "active" ||
		botZeroRetention(
			key.providerCompliancePolicy,
			key.project.organization.providerCompliancePolicy,
		) ||
		(key.expiresAt && key.expiresAt <= new Date())
	) {
		return "Check your linked key and project access.";
	}
	const token = decryptProviderKey(
		link.encryptedToken,
		id,
		botLinkContext(botId, actorId, userId, apiKeyId),
	);
	if (!key.tokenHash || !getApiKeyFingerprints(token).includes(key.tokenHash)) {
		return "Your key has changed. Link the replacement before sending another command.";
	}
	return { token, userId };
}

async function answer(job: BotJob): Promise<BotAnswer> {
	const link = await openLink(job);
	return typeof link === "string"
		? { text: link }
		: await answerBotCommand(
				job.input,
				link.token,
				link.userId,
				job.reply.platform,
			);
}

async function generateReply(job: BotJob, key: string): Promise<BotAnswer> {
	if (job.result !== undefined) {
		return { text: job.result, file: job.file, video: job.video };
	}
	const started = await redisClient.set(key + ":started", "1", "EX", 900, "NX");
	if (!started) {
		return {
			text: isReadOnly(job.input)
				? "The read was interrupted. Try again."
				: "Processing was interrupted. A generation may have finished and been charged. Check activity before trying again.",
		};
	}
	if (Date.now() - job.queuedAt > 600_000) {
		return { text: "The command expired before it ran. No request was sent." };
	}
	return await answer(job).catch(() => {
		logger.warn("Channel bot request failed", { platform: job.reply.platform });
		return { text: "Could not check your connection. Try again." };
	});
}

function readJob(data: string, id: string) {
	return botJob.parse(
		JSON.parse(decryptProviderKey(data, id, "channel-bot:job")),
	);
}

export async function consumeBotCommand(consumerId: string) {
	const [id] = await claimFromQueue(botQueue, consumerId, 1);
	if (!id) {
		return false;
	}
	const heartbeat = setInterval(() => {
		void refreshConsumerHeartbeat(botQueue, consumerId).catch(() =>
			logger.warn("Bot heartbeat failed"),
		);
	}, 10_000);
	try {
		const key = "channel-bot:job:" + id;
		const data = await redisClient.get(key);
		if (!data) {
			await ackClaimed(botQueue, consumerId);
			return true;
		}
		const job = readJob(data, id);
		const reply = await generateReply(job, key);
		if (job.result === undefined) {
			const saved = encryptProviderKey(
				JSON.stringify({
					...job,
					input: "",
					result: reply.text.slice(0, 3000),
					file: reply.file,
					video: reply.video,
				}),
				id,
				"channel-bot:job",
			);
			if (!(await redisClient.set(key, saved, "KEEPTTL", "XX"))) {
				await ackClaimed(botQueue, consumerId);
				return true;
			}
		}
		try {
			await deliverReply(job, reply);
		} catch (error) {
			await requeueClaimedLast(botQueue, consumerId, [0]);
			throw error;
		}
		if (reply.video) {
			await redisClient
				.multi()
				.expire(key, 1800)
				.zadd(botVideos, Date.now() + videoPollMs, id)
				.exec();
		} else {
			await redisClient.del(key);
		}
		await redisClient.eval(
			`if redis.call('GET',KEYS[1])==ARGV[1] then redis.call('DEL',KEYS[1]) end`,
			1,
			"channel-bot:busy:" + job.linkId,
			id,
		);
		await ackClaimed(botQueue, consumerId);
		return true;
	} finally {
		clearInterval(heartbeat);
	}
}

async function checkVideo(
	job: BotJob,
	video: NonNullable<BotJob["video"]>,
): Promise<BotAnswer> {
	const { platform } = job.reply;
	const link = await openLink(job);
	if (typeof link === "string") {
		return { text: link };
	}
	const { text } = await mcp(link.token, platform, "get-video", {
		video_id: video.id,
	});
	return videoAnswer(text, video.title, platform);
}

export async function deliverBotVideo() {
	const now = Date.now();
	const id = await redisClient.eval(
		`local due = redis.call('ZRANGEBYSCORE',KEYS[1],'-inf',ARGV[1],'LIMIT',0,1)
 if due[1] then redis.call('ZADD',KEYS[1],ARGV[2],due[1]) end
 return due[1]`,
		1,
		botVideos,
		now,
		now + videoLeaseMs,
	);
	if (typeof id !== "string") {
		return false;
	}
	const key = "channel-bot:job:" + id;
	const data = await redisClient.get(key);
	const job = data ? readJob(data, id) : undefined;
	if (job?.video) {
		const { platform } = job.reply;
		const reply = await checkVideo(job, job.video).catch(() => undefined);
		const finished = reply && !reply.video;
		if (!finished && now - job.queuedAt < videoWindowMs[platform]) {
			await redisClient.zadd(botVideos, "XX", Date.now() + videoPollMs, id);
			return true;
		}
		await deliverReply(
			job,
			finished
				? reply
				: {
						text:
							"This video is taking longer than usual. " +
							(platform === "discord"
								? "Select /llmgateway and enter status "
								: "Use /llmgateway status ") +
							job.video.id +
							" to check it.",
					},
		);
	}
	await redisClient.multi().zrem(botVideos, id).del(key).exec();
	return true;
}
