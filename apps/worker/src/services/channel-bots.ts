import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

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
	botQueue,
	type BotJob,
	botZeroRetention,
} from "@llmgateway/shared/channel-bots";
import { getGatewayBackendBaseUrl } from "@llmgateway/shared/gateway-url";
import {
	decryptProviderKey,
	encryptProviderKey,
} from "@llmgateway/shared/provider-key-crypto";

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
		signal: AbortSignal.timeout(130_000),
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

function videoResult(text: string) {
	const job = jobSchema.parse(JSON.parse(text));
	const url = job.content?.[0]?.url;
	if (job.status === "completed" && url) {
		return "Video ready: " + url;
	}
	if (job.status === "failed" && job.error?.message) {
		return "Video failed: " + job.error.message;
	}
	const pending = ["queued", "in_progress"].includes(job.status);
	return (
		"Video " +
		job.id +
		" · " +
		job.status +
		(pending ? "\nCheck progress with /llmgateway status " + job.id : "")
	);
}

async function storeMedia(file: unknown, userId: string) {
	const media = botMedia.parse(file);
	const id = randomUUID();
	const encrypted = encryptProviderKey(
		JSON.stringify(media),
		id,
		"channel-bot:media:" + userId,
	);
	await storageRedisClient.set(
		"channel-bot:media:" + userId + ":" + id,
		encrypted,
		"EX",
		600,
	);
	const url = new URL(
		"/bots/media/" + id,
		process.env.API_URL ?? "http://localhost:4002",
	);
	return (
		"Open your file within 10 minutes while signed in to LLM Gateway: " +
		url.href
	);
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
) {
	try {
		return await runBotCommand(input, token, userId, platform);
	} catch (error) {
		if (error instanceof CommandRefused) {
			return error.message;
		}
		logger.warn("Channel bot tool unavailable", {
			platform,
			mode: commandMode(input).mode,
		});
		return isReadOnly(input)
			? "Could not read this information. Check your key and try again."
			: "Could not confirm the result. Generation may still finish and be charged. Check activity before trying again.";
	}
}

async function runBotCommand(
	input: string,
	token: string,
	userId: string,
	platform: string,
) {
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
		return videoResult((await call("get-video", { video_id: rest })).text);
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
	if (mode === "video") {
		return videoResult(
			(
				await call("generate-video", {
					prompt,
					model: model ?? "seedance-2-0",
					seconds: 5,
				})
			).text,
		);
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
			return await storeMedia(file, userId);
		}
		return /^Image URL: https:\/\/\S+$/.test(text) ? text : fallback;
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

async function sendReply(reply: BotJob["reply"], text: string) {
	const slack = reply.platform === "slack";
	const url = slack
		? reply.url
		: "https://discord.com/api/v10/webhooks/" +
			reply.appId +
			"/" +
			reply.token +
			"/messages/@original";
	const limit = slack ? 2900 : 1950;
	const content = text.length > limit ? text.slice(0, limit) + "…" : text;
	const link = content.match(
		/^(Video ready: |Image URL: |Open your file within 10 minutes while signed in to LLM Gateway: )(https?:\/\/[^\s<>|]+)$/,
	);
	const section = link
		? {
				type: "mrkdwn",
				verbatim: true,
				text: link[1] + "<" + link[2].replaceAll("&", "&amp;") + "|Open file>",
			}
		: { type: "plain_text", text: content };
	const body = slack
		? {
				response_type: "ephemeral",
				replace_original: true,
				unfurl_links: false,
				unfurl_media: false,
				blocks: [{ type: "section", text: section }],
			}
		: { content, allowed_mentions: { parse: [] }, flags: 4 };
	const retries = [750, 2500];
	let awaitingDiscordAck = !slack;
	while (true) {
		const result = await fetch(url, {
			method: slack ? "POST" : "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
			redirect: "error",
			signal: AbortSignal.timeout(8000),
		}).catch(() => null);
		await result?.body?.cancel();
		if (result?.ok) {
			return;
		}
		if (awaitingDiscordAck && result?.status === 404) {
			awaitingDiscordAck = false;
			await delay(750);
			continue;
		}
		if (
			result &&
			result.status < 500 &&
			![408, 425, 429].includes(result.status)
		) {
			logger.warn("Channel bot reply rejected", {
				platform: reply.platform,
				status: result.status,
			});
			return;
		}
		const wait = retries.shift();
		if (wait === undefined) {
			throw new Error("Could not deliver bot reply");
		}
		await delay(wait);
	}
}

async function answer(job: BotJob) {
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
	return await answerBotCommand(job.input, token, userId, job.reply.platform);
}

async function generateReply(job: BotJob, key: string) {
	if (job.result !== undefined) {
		return job.result;
	}
	const started = await redisClient.set(key + ":started", "1", "EX", 900, "NX");
	if (!started) {
		return isReadOnly(job.input)
			? "The read was interrupted. Try again."
			: "Processing was interrupted. A generation may have finished and been charged. Check activity before trying again.";
	}
	if (Date.now() - job.queuedAt > 600_000) {
		return "The command expired before it ran. No request was sent.";
	}
	return await answer(job).catch(() => {
		logger.warn("Channel bot request failed", { platform: job.reply.platform });
		return "Could not check your connection. Try again.";
	});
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
		const job = botJob.parse(
			JSON.parse(decryptProviderKey(data, id, "channel-bot:job")),
		);
		const text = await generateReply(job, key);
		if (job.result === undefined) {
			const saved = encryptProviderKey(
				JSON.stringify({ ...job, input: "", result: text.slice(0, 3000) }),
				id,
				"channel-bot:job",
			);
			if (!(await redisClient.set(key, saved, "KEEPTTL", "XX"))) {
				await ackClaimed(botQueue, consumerId);
				return true;
			}
		}
		try {
			await sendReply(job.reply, text);
		} catch (error) {
			await requeueClaimedLast(botQueue, consumerId, [0]);
			throw error;
		}
		await redisClient.eval(
			`if redis.call('GET',KEYS[1])==ARGV[1] then redis.call('DEL',KEYS[1]) end
 redis.call('DEL',KEYS[2])`,
			2,
			"channel-bot:busy:" + job.linkId,
			key,
			id,
		);
		await ackClaimed(botQueue, consumerId);
		return true;
	} finally {
		clearInterval(heartbeat);
	}
}
