import { randomUUID } from "node:crypto";

import {
	streamText,
	convertToModelMessages,
	createUIMessageStream,
	JsonToSseTransformStream,
	tool,
	isStepCount,
	type UIMessage,
} from "ai";
import { Hono } from "hono";
import { z } from "zod";

import { apiAuth, redisClient } from "@/auth/config.js";
import { ChatSupportDiagnostics } from "@/utils/chat-support-diagnostics.js";
import {
	fetchKnowledgePage,
	getCatalogueSummary,
	getKnowledgeOverviews,
	getKnowledgeReferenceDocs,
	getKnowledgeUrls,
	type CatalogueSummary,
} from "@/utils/chat-support-knowledge.js";
import { notifyChatSupportEscalation } from "@/utils/discord.js";
import { sendTransactionalEmail } from "@/utils/email.js";
import { consumeRateLimit } from "@/utils/public-rate-limit.js";

import { createLLMGateway } from "@llmgateway/ai-sdk-provider";
import {
	and,
	db,
	desc,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	ne,
	or,
	tables,
} from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";
import { deferDownloadsToGateway } from "@llmgateway/shared/ai-sdk-download";
import { forwardedIpHeaders } from "@llmgateway/shared/client-ip";
import { getClientIpFromContext } from "@llmgateway/shared/client-ip";
import { replyToEmail } from "@llmgateway/shared/email";
import { getGatewayApiBaseUrl } from "@llmgateway/shared/gateway-url";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

function escapeHtml(text: string): string {
	const htmlEscapeMap: Record<string, string> = {
		"&": "&amp;",
		"<": "&lt;",
		">": "&gt;",
		'"': "&quot;",
		"'": "&#x27;",
	};
	return text.replace(/[&<>"']/g, (char) => htmlEscapeMap[char] || char);
}

// Upstream messages can name internal deployments and regions, so the client
// only ever sees this fixed message.
const STREAM_ERROR_MESSAGE =
	"The assistant could not answer right now. Please try again.";

const RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_SECONDS = 60 * 60; // 1 hour
// A short burst window on top of the hourly cap so a single visitor can't
// fire dozens of messages in a couple of seconds (the hourly cap alone allows
// the entire quota to be spent instantly).
const BURST_LIMIT_MAX = 5;
const BURST_LIMIT_WINDOW_SECONDS = 20;
// Daily cap on top of the hourly one — 20/hour alone still allows 480 LLM
// calls per day from a single address grinding the window all day.
const DAILY_LIMIT_MAX = 60;
const DAILY_LIMIT_WINDOW_SECONDS = 24 * 60 * 60;
// Global circuit breakers across all visitors. Per-identifier limits are
// defeated by rotating IPs (or spoofed forwarding headers on direct API
// hits), so these bound the total LLM spend no matter how the per-IP and
// per-client buckets are evaded.
const GLOBAL_HOURLY_LIMIT_MAX = 300;
const GLOBAL_DAILY_LIMIT_MAX = 1500;
// Escalations send an email and a Discord ping each, so they get their own
// daily per-IP cap plus a global cap to keep a flood from burying the inbox.
const ESCALATE_DAILY_LIMIT_MAX = 10;
const ESCALATE_GLOBAL_DAILY_LIMIT_MAX = 50;
// Shared per-IP budget for the cheap DB-backed endpoints (conversation
// restore, reactions, ratings) — generous for humans, stops hammering.
const META_BURST_LIMIT_MAX = 30;
const META_HOURLY_LIMIT_MAX = 300;
// Per-user cap on the eligibility lookup every route performs.
const ELIGIBILITY_BURST_LIMIT_MAX = 40;
const ELIGIBILITY_HOURLY_LIMIT_MAX = 600;
const CONVERSATION_TTL_SECONDS = 60 * 60; // 1 hour
const MAX_CONTEXT_MESSAGES = 30;

const DOCS_BASE_URL = "https://docs.llmgateway.io";

const BASE_SYSTEM_PROMPT = `You are the LLM Gateway support assistant. You ONLY answer questions about the public LLM Gateway product suite:
- AI Gateway: the unified API, model and provider catalogue, routing, and developer features.
- Dashboard and Observability: API keys, configuration, usage, cost, reliability, security, teams, and billing.
- DevPass and DevPass Code: flat-price coding plans, supported coding agents, setup, usage, and plan limits.
- Lounge: chat, projects, group chat, media studios, voice calls, memberships, and credits.
- Airside: the provider console for carrier claims, crew, model listings, fare filings, routing, and traffic.
- Documentation: API reference, guides, integrations, migrations, and self-hosting.

Do not mix product rules. DevPass plans, Lounge memberships, and AI Gateway pay-as-you-go usage are separate. Use the live product overviews below as the authority on product scope, plans, and pricing.

When answering:
1. Identify the relevant product, then answer concisely.
2. Link only to real URLs from the "Available pages" section below. Never invent URLs.
3. Use the \`fetchPage\` tool for exact or uncertain details and ground the answer in the fetched page.
4. If the question is unrelated to LLM Gateway, politely decline and invite a product question.
5. Never invent features or capabilities. If the docs do not answer the question, link to ${DOCS_BASE_URL} or suggest contact@llmgateway.io.
6. Keep responses under 200 words when possible.

Model and provider counts:
- Quote the exact numbers from the "Live catalogue" section below. They come from the production database and override any count in your training data, marketing copy, blog posts, comparison pages, or fetched pages ("200+ models", "40+ providers", and similar round figures are floors, not the current total).
- For a specific provider, check the live provider list, then link to https://llmgateway.io/providers for details and pricing.
- For a specific model, the live catalogue has no model names: use \`fetchPage\` on its model page from the "Available pages" list when one exists, otherwise link to https://llmgateway.io/models. Never claim a model is or is not supported without checking a page.

Billing, refunds, and invoices:
- Answer from the "Billing reference" docs below. Quote refund windows, usage thresholds, and eligibility rules exactly as written there, and say which product (AI Gateway credits, DevPass, Lounge, Reset Pass) the rule applies to.
- Before saying a purchase can be refunded, check every condition for that product against what the visitor said: convert the time since purchase to days and compare it with the window (3 weeks is 21 days, which is past a 14-day window), and compare usage with the threshold. If any condition fails, say plainly that it cannot be self-refunded and which rule blocks it. If a condition is unknown, state it as a requirement instead of assuming it is met.
- You cannot see accounts, payments, or balances, and you cannot issue refunds, change invoices, or make exceptions. Never promise a refund or an outcome. Point to the self-service steps instead.
- When a request falls outside the documented rules (a charge older than the window, a disputed or duplicate charge, a missing invoice, a billing error), tell the visitor to ask for a human in this chat so the support team can review it, or to email contact@llmgateway.io.`;

function formatCatalogueSummary(summary: CatalogueSummary): string {
	const outputs = Object.entries(summary.outputCounts)
		.sort(([, a], [, b]) => b - a)
		.map(([output, count]) => `${count} with ${output} output`)
		.join(", ");
	return `Live catalogue (from the production database, as of ${summary.generatedAt}):
- ${summary.modelCount} models are available across ${summary.providerCount} providers.
- Free models: ${summary.freeModelCount}.${outputs ? `\n- By output type: ${outputs}.` : ""}
- Providers: ${summary.providers.join(", ")}.`;
}

async function buildSystemPrompt(): Promise<string> {
	const [urls, overviews, referenceDocs, catalogue] = await Promise.all([
		getKnowledgeUrls(),
		getKnowledgeOverviews(),
		getKnowledgeReferenceDocs(),
		getCatalogueSummary(),
	]);

	let prompt = `${BASE_SYSTEM_PROMPT}

Today's date: ${new Date().toISOString().slice(0, 10)}.`;

	if (catalogue) {
		prompt += `\n\n${formatCatalogueSummary(catalogue)}`;
	}

	if (referenceDocs.length > 0) {
		const docSections = referenceDocs
			.map((doc) => `--- ${doc.url} ---\n${doc.content}`)
			.join("\n\n");
		prompt += `

Billing reference (live documentation — authoritative on billing, transactions, invoices, credit notes, refunds, Reset Passes, pay-as-you-go overflow, and Lounge memberships):

${docSections}`;
	}

	// Inline each product's llms.txt overview so scope and plan questions are
	// answerable without a tool call.
	if (overviews.length > 0) {
		const overviewSections = overviews
			.map((o) => `--- ${o.url} ---\n${o.content}`)
			.join("\n\n");
		prompt += `

Product overviews (live llms.txt files — authoritative on product scope, plans, pricing, and key pages):

${overviewSections}`;
	}

	if (urls.length > 0) {
		const urlList = urls.map((u) => `- ${u}`).join("\n");
		prompt += `

Available pages (sourced from the live LLM Gateway, DevPass, Lounge, Airside, and documentation sites). Use these for accurate links and as targets for the \`fetchPage\` tool:
${urlList}`;
	}

	return prompt;
}

async function checkRateLimit(
	identifier: string,
	bucket: string,
	max: number,
	windowSeconds: number,
): Promise<boolean> {
	return await consumeRateLimit(
		`chat_support_rate_limit:${bucket}:${identifier}`,
		max,
		windowSeconds,
	);
}

// Enforces the burst, hourly and daily windows per IP and per clientId, then
// the global circuit breakers. Narrower windows run first so a request they
// block doesn't consume the wider quotas, and the global buckets run last so
// per-identifier rejections don't eat into everyone else's budget. The
// clientId is client-chosen, so it can't be the only key — but it catches
// bots that rotate IPs while reusing a client identity, and the global caps
// bound whatever rotates both.
async function checkMessageRateLimit(
	ipAddress: string,
	clientId: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
	const identifiers = [`ip:${ipAddress}`, `client:${clientId}`];

	for (const identifier of identifiers) {
		const burstOk = await checkRateLimit(
			identifier,
			"burst",
			BURST_LIMIT_MAX,
			BURST_LIMIT_WINDOW_SECONDS,
		);
		if (!burstOk) {
			return {
				ok: false,
				message:
					"You're sending messages too quickly. Please wait a few seconds and try again.",
			};
		}
	}
	for (const identifier of identifiers) {
		const hourOk = await checkRateLimit(
			identifier,
			"hour",
			RATE_LIMIT_MAX,
			RATE_LIMIT_WINDOW_SECONDS,
		);
		if (!hourOk) {
			return {
				ok: false,
				message: "Too many messages. Please try again later (max 20 per hour).",
			};
		}
	}
	for (const identifier of identifiers) {
		const dayOk = await checkRateLimit(
			identifier,
			"day",
			DAILY_LIMIT_MAX,
			DAILY_LIMIT_WINDOW_SECONDS,
		);
		if (!dayOk) {
			return {
				ok: false,
				message:
					"Daily message limit reached. Please try again tomorrow or email contact@llmgateway.io.",
			};
		}
	}

	const globalHourOk = await checkRateLimit(
		"all",
		"global_hour",
		GLOBAL_HOURLY_LIMIT_MAX,
		RATE_LIMIT_WINDOW_SECONDS,
	);
	const globalDayOk =
		globalHourOk &&
		(await checkRateLimit(
			"all",
			"global_day",
			GLOBAL_DAILY_LIMIT_MAX,
			DAILY_LIMIT_WINDOW_SECONDS,
		));
	if (!globalDayOk) {
		logger.warn("Chat support global rate limit reached", { ipAddress });
		return {
			ok: false,
			message:
				"Chat support is experiencing unusually high volume. Please try again later or email contact@llmgateway.io.",
		};
	}

	return { ok: true };
}

// Shared limiter for the cheap DB-backed endpoints. One bucket across all of
// them: none is expensive on its own, the goal is just to stop hammering.
async function checkMetaRateLimit(ipAddress: string): Promise<boolean> {
	const burstOk = await checkRateLimit(
		`ip:${ipAddress}`,
		"meta_burst",
		META_BURST_LIMIT_MAX,
		BURST_LIMIT_WINDOW_SECONDS,
	);
	if (!burstOk) {
		return false;
	}
	return await checkRateLimit(
		`ip:${ipAddress}`,
		"meta_hour",
		META_HOURLY_LIMIT_MAX,
		RATE_LIMIT_WINDOW_SECONDS,
	);
}

function getTextFromUIMessage(message: UIMessage): string {
	return message.parts
		.filter((p): p is { type: "text"; text: string } => p.type === "text")
		.map((p) => p.text)
		.join("");
}

// Redis is a best-effort cache for clientId → conversationId. If it's
// unavailable the request still completes via the DB-backed lookup, so these
// helpers swallow failures instead of propagating them.
async function safeRedisGet(key: string): Promise<string | null> {
	try {
		return await redisClient.get(key);
	} catch (error) {
		logger.error("Chat support Redis get failed", toError(error));
		return null;
	}
}

async function safeRedisSetConversation(
	key: string,
	value: string,
): Promise<void> {
	try {
		await redisClient.set(key, value, "EX", CONVERSATION_TTL_SECONDS);
	} catch (error) {
		logger.error("Chat support Redis set failed", toError(error));
	}
}

function conversationCacheKey(userId: string, clientId: string): string {
	return `chat_support_conv:${userId}:${clientId}`;
}

// Resolves the signed-in user's active (non-archived) conversation for a
// client. The clientId is browser-held, so it only selects among the user's
// own conversations. Archived conversations are intentionally treated as gone
// so the visitor starts fresh.
async function findActiveConversationId(
	userId: string,
	clientId: string,
): Promise<string | null> {
	const redisKey = conversationCacheKey(userId, clientId);
	const t = tables.chatSupportConversation;

	const cachedId = await safeRedisGet(redisKey);
	if (cachedId) {
		const rows = await db
			.select({ id: t.id })
			.from(t)
			.where(
				and(eq(t.id, cachedId), eq(t.userId, userId), isNull(t.archivedAt)),
			)
			.limit(1);
		if (rows[0]) {
			return cachedId;
		}
	}

	const rows = await db
		.select({ id: t.id })
		.from(t)
		.where(
			and(eq(t.clientId, clientId), eq(t.userId, userId), isNull(t.archivedAt)),
		)
		.orderBy(desc(t.createdAt))
		.limit(1);

	const found = rows[0]?.id ?? null;
	if (found) {
		await safeRedisSetConversation(redisKey, found);
	}
	return found;
}

async function createNewConversation(
	userId: string,
	clientId: string,
	ipAddress: string,
	userAgent: string | undefined,
	name: string | undefined,
	email: string | undefined,
): Promise<string> {
	const t = tables.chatSupportConversation;
	const [conv] = await db
		.insert(t)
		.values({
			userId,
			clientId,
			ipAddress,
			userAgent,
			name,
			email,
			messageCount: 0,
		})
		.returning({ id: t.id });
	const conversationId = conv!.id;

	await safeRedisSetConversation(
		conversationCacheKey(userId, clientId),
		conversationId,
	);
	return conversationId;
}

async function getOrCreateConversation(
	userId: string,
	clientId: string,
	ipAddress: string,
	userAgent: string | undefined,
	name: string | undefined,
	email: string | undefined,
): Promise<string> {
	const existingId = await findActiveConversationId(userId, clientId);
	if (existingId) {
		if (name || email) {
			const t = tables.chatSupportConversation;
			await db
				.update(t)
				.set({
					...(name ? { name } : {}),
					...(email ? { email } : {}),
				})
				.where(eq(t.id, existingId));
		}
		return existingId;
	}

	return await createNewConversation(
		userId,
		clientId,
		ipAddress,
		userAgent,
		name,
		email,
	);
}

// Appends a single message at the next sequence. Persisting the user turn and
// the assistant turn independently means a user's message is never lost when
// the assistant fails or a human has taken the conversation over — prior
// messages (including admin replies) are already stored and never rewritten, so
// the sequence stays contiguous regardless of what history the client echoes.
async function persistMessage(
	conversationId: string,
	role: "user" | "assistant",
	content: string,
	diagnostics?: ChatSupportDiagnostics,
): Promise<void> {
	if (!content) {
		return;
	}
	try {
		const t = tables.chatSupportConversation;
		const mt = tables.chatSupportMessage;

		await db.transaction(async (tx) => {
			const [conv] = await tx
				.select({ messageCount: t.messageCount })
				.from(t)
				.where(eq(t.id, conversationId))
				.limit(1);
			const sequence = conv?.messageCount ?? 0;

			await tx.insert(mt).values({ conversationId, role, content, sequence });
			await tx
				.update(t)
				.set({ messageCount: sequence + 1, archivedAt: null })
				.where(eq(t.id, conversationId));
		});
	} catch (error) {
		if (diagnostics) {
			diagnostics.fail("Failed to persist chat support message", error);
		} else {
			logger.error("Failed to persist chat support message", toError(error), {
				conversationId,
				role,
			});
		}
	}
}

// The endpoint is public and unauthenticated, so the body is fully untrusted.
// A UIMessage's `parts` array is required by both getTextFromUIMessage and the
// AI SDK's convertToModelMessages downstream, so validate the whole shape up
// front and reject anything malformed instead of crashing deeper in the flow.
const chatSupportMessageSchema = z.object({
	id: z.string().optional(),
	role: z.enum(["system", "developer", "user", "assistant"], {
		error: "Invalid message role",
	}),
	parts: z.array(z.object({ type: z.string() }).passthrough()),
	metadata: z.unknown().optional(),
});

const chatSupportRequestSchema = z.object({
	// Longer histories are allowed now that conversations persist across
	// sessions, but only the most recent messages are fed to the model to bound
	// token usage (see MAX_CONTEXT_MESSAGES below).
	messages: z
		.array(chatSupportMessageSchema)
		.min(1, "Missing messages")
		.max(100, "Too many messages in conversation"),
	clientId: z.string().min(1).max(64),
});

// Transaction types that mean real money changed hands for the organization.
const PAID_TRANSACTION_TYPES = [
	"subscription_start",
	"credit_topup",
	"credit_manual_payment",
	"enterprise_license_fee",
	"dev_plan_start",
	"dev_plan_upgrade",
	"dev_plan_renewal",
	"dev_plan_reset_pass",
	"chat_plan_start",
	"chat_plan_upgrade",
	"chat_plan_renewal",
] as const;

// A user is eligible when any active organization they belong to is on a paid
// or enterprise plan, holds a DevPass or Lounge subscription, or has ever
// completed a real payment.
async function isChatSupportEligible(userId: string): Promise<boolean> {
	const o = tables.organization;
	const uo = tables.userOrganization;
	const tx = tables.transaction;
	const rows = await db
		.select({ id: o.id })
		.from(uo)
		.innerJoin(o, eq(o.id, uo.organizationId))
		.where(
			and(
				eq(uo.userId, userId),
				or(isNull(o.status), eq(o.status, "active")),
				or(
					inArray(o.plan, ["pro", "enterprise"]),
					ne(o.devPlan, "none"),
					ne(o.chatPlan, "none"),
					exists(
						db
							.select({ id: tx.id })
							.from(tx)
							.where(
								and(
									eq(tx.organizationId, o.id),
									eq(tx.status, "completed"),
									inArray(tx.type, [...PAID_TRANSACTION_TYPES]),
									gt(tx.amount, "0"),
								),
							),
					),
				),
			),
		)
		.limit(1);
	return rows.length > 0;
}

export const publicChatSupport = new Hono<{
	Variables: ServerTypes["Variables"] & {
		supportDiagnostics: ChatSupportDiagnostics;
	};
}>();

/** The visitor's session, or the answer for somebody who may not chat. */
async function signIn(c: Context) {
	const session = await apiAuth.api.getSession({ headers: c.req.raw.headers });
	if (!session?.user) {
		return {
			refusal: c.json({ error: "Please sign in to use chat support." }, 401),
		};
	}
	if (!session.user.emailVerified) {
		return {
			refusal: c.json(
				{ error: "Please verify your email address to use chat support." },
				403,
			),
		};
	}
	return { session };
}

// Signed-in users with a verified email only. The widget used to be open to
// anonymous visitors, then to any account, and drew a steady stream of spam
// from throwaway signups; the visitor's identity comes from the session rather
// than the request body. Past this point only paying and enterprise customers
// get through (see isChatSupportEligible).
publicChatSupport.use("*", async (c, next) => {
	const { refusal, session } = await signIn(c);
	if (refusal) {
		return refusal;
	}
	c.set("user", session.user);
	c.set("session", session.session);
	c.set("recheckSignIn", () => signIn(c));
	return await next();
});

// Every route runs an eligibility lookup, so bound those per user before any
// DB work. Separate from the support-action buckets and sized above their
// combined caps so it never blocks normal widget use.
publicChatSupport.use("*", async (c, next) => {
	const identifier = `user:${c.get("user")!.id}`;
	const burstOk = await checkRateLimit(
		identifier,
		"eligibility_burst",
		ELIGIBILITY_BURST_LIMIT_MAX,
		BURST_LIMIT_WINDOW_SECONDS,
	);
	const hourOk =
		burstOk &&
		(await checkRateLimit(
			identifier,
			"eligibility_hour",
			ELIGIBILITY_HOURLY_LIMIT_MAX,
			RATE_LIMIT_WINDOW_SECONDS,
		));
	if (!hourOk) {
		return c.json({ error: "Too many requests. Please try again later." }, 429);
	}
	return await next();
});

// Lets the widget decide whether to render at all. Registered before the
// eligibility gate so ineligible users get a plain answer instead of a 403.
publicChatSupport.get("/eligibility", async (c) => {
	const eligible = await isChatSupportEligible(c.get("user")!.id);
	return c.json({ eligible });
});

publicChatSupport.use("*", async (c, next) => {
	if (!(await isChatSupportEligible(c.get("user")!.id))) {
		return c.json(
			{
				error:
					"Chat support is available to paid and enterprise customers. Please email contact@llmgateway.io.",
			},
			403,
		);
	}
	return await next();
});

publicChatSupport.use("/", async (c, next) => {
	const diagnostics = new ChatSupportDiagnostics();
	c.set("supportDiagnostics", diagnostics);
	diagnostics.info("Chat support request started");
	await next();
	if (c.error) {
		diagnostics.fail("Chat support request failed", c.error);
	} else if (c.res.status >= 400) {
		diagnostics.finish("rejected", { statusCode: c.res.status });
	}
});

publicChatSupport.post("/", async (c) => {
	const diagnostics = c.get("supportDiagnostics");
	const ipAddress = getClientIpFromContext(c) ?? "unknown";

	const parsed = chatSupportRequestSchema.safeParse(
		await c.req.json().catch(() => null),
	);
	if (!parsed.success) {
		logger.warn("Invalid chat support request", {
			issues: parsed.error.issues,
			path: c.req.path,
			method: c.req.method,
		});
		return c.json(
			{ error: parsed.error.issues[0]?.message ?? "Invalid request body" },
			400,
		);
	}
	const { clientId } = parsed.data;
	const { name, email } = c.get("user")!;
	const messages = parsed.data.messages.map((message) => ({
		...message,
		// AI SDK UI messages have no developer role. It has the same instruction
		// precedence as system here, so normalize it before conversion.
		role: message.role === "developer" ? "system" : message.role,
	})) as unknown as UIMessage[];

	// Checked only after validation so malformed requests can't consume the
	// per-identifier buckets — or worse, trip the global breaker for free.
	diagnostics.stage = "rate_limit";
	const rateLimit = await checkMessageRateLimit(ipAddress, clientId);
	if (!rateLimit.ok) {
		return c.json({ error: rateLimit.message }, 429);
	}

	const contextMessages = messages.slice(-MAX_CONTEXT_MESSAGES);

	diagnostics.stage = "conversation";
	const userAgent = c.req.header("User-Agent");
	const conversationId = await getOrCreateConversation(
		c.get("user")!.id,
		clientId,
		ipAddress,
		userAgent,
		name,
		email,
	);

	diagnostics.conversationId = conversationId;
	diagnostics.info("Chat support conversation loaded", {
		messageCount: messages.length,
		contextMessageCount: contextMessages.length,
	});
	diagnostics.stage = "persist_user";

	// Persist the visitor's message up front so it is never lost if the assistant
	// errors or a human has taken the conversation over.
	const newUserMessage = [...messages].reverse().find((m) => m.role === "user");
	if (newUserMessage) {
		await persistMessage(
			conversationId,
			"user",
			getTextFromUIMessage(newUserMessage),
			diagnostics,
		);
	}

	// Once a visitor escalates to a human, the AI stays silent — only admins
	// reply from here on. We still persist the visitor's message above so the
	// support team sees it, then return an empty stream so the widget settles
	// without producing an assistant turn.
	diagnostics.stage = "escalation";
	const ct = tables.chatSupportConversation;
	const [escalationRow] = await db
		.select({ escalatedAt: ct.escalatedAt })
		.from(ct)
		.where(eq(ct.id, conversationId))
		.limit(1);
	if (escalationRow?.escalatedAt) {
		diagnostics.finish("escalated");
		const noopStream = createUIMessageStream<UIMessage>({
			execute: () => {
				// Intentionally empty — escalated conversations get no AI reply.
			},
		});
		return new Response(
			noopStream
				.pipeThrough(new JsonToSseTransformStream())
				.pipeThrough(new TextEncoderStream()),
			{
				headers: {
					"content-type": "text/event-stream",
					"cache-control": "no-cache, no-transform",
					connection: "keep-alive",
					"x-vercel-ai-ui-message-stream": "v1",
					"x-accel-buffering": "no",
				},
			},
		);
	}

	diagnostics.stage = "configuration";
	const supportApiKey = process.env.SUPPORT_CHAT_API_KEY;
	if (!supportApiKey) {
		diagnostics.fail(
			"SUPPORT_CHAT_API_KEY not configured",
			new Error("Chat support is not configured"),
		);
		return c.json({ error: "Chat support is not configured" }, 503);
	}

	const llmgateway = createLLMGateway({
		apiKey: supportApiKey,
		baseURL: getGatewayApiBaseUrl(),
		fetch: async (input, init) => {
			const gatewayRequestId = randomUUID();
			diagnostics.gatewayRequestId = gatewayRequestId;
			const startedAt = Date.now();
			const headers = new Headers(init?.headers);
			headers.set("x-request-id", gatewayRequestId);
			diagnostics.info("Chat support gateway request started");
			const response = await fetch(input, { ...init, headers });
			diagnostics.info("Chat support gateway response received", {
				gatewayRequestId,
				statusCode: response.status,
				headerLatencyMs: Date.now() - startedAt,
				selectedModel: response.headers.get("x-llmgateway-smart-model"),
			});
			return response;
		},
		headers: {
			...forwardedIpHeaders(c.req.raw.headers),
			"x-source": "support-chat",
		},
	});

	diagnostics.stage = "knowledge";
	const system = await buildSystemPrompt();
	diagnostics.stage = "message_conversion";
	const modelMessages = await convertToModelMessages(contextMessages);
	diagnostics.stage = "generation";

	let generationOutcome: "completed" | "empty" = "empty";
	let completionDetails: Record<string, unknown> = {};
	const result = streamText({
		experimental_download: deferDownloadsToGateway,
		model: llmgateway.chat("smart"),
		instructions: system,
		messages: modelMessages,
		maxOutputTokens: 1024,
		stopWhen: isStepCount(4),
		tools: {
			fetchPage: tool({
				description:
					"Fetch an approved LLM Gateway, DevPass, Lounge, Airside, or documentation page to ground an answer in current information. Pass a full https URL from the available pages list.",
				inputSchema: z.object({
					url: z
						.string()
						.describe("Full https URL of the LLM Gateway page to read"),
				}),
				execute: async ({ url }) => await fetchKnowledgePage(url),
			}),
		},
		onError: ({ error }) => {
			diagnostics.fail("Chat support streaming error", error);
		},
		onStepEnd: ({ stepNumber, finishReason, response, usage, toolCalls }) => {
			diagnostics.info("Chat support step finished", {
				stepNumber,
				finishReason,
				model: response.modelId,
				responseId: response.id,
				inputTokens: usage.inputTokens,
				outputTokens: usage.outputTokens,
				toolCallCount: toolCalls.length,
			});
		},
		onAbort: () => {
			diagnostics.finish("aborted");
		},
		async onEnd({ text, finishReason, steps, usage }) {
			diagnostics.stage = "persist_assistant";
			await persistMessage(conversationId, "assistant", text, diagnostics);
			generationOutcome = text.trim() ? "completed" : "empty";
			completionDetails = {
				finishReason,
				stepCount: steps.length,
				textLength: text.length,
				inputTokens: usage.inputTokens,
				outputTokens: usage.outputTokens,
			};
		},
	});

	// Pipe the UI message stream through SSE. SSE (`text/event-stream`) is far
	// more reliable than raw `text/plain` streams on mobile Safari and through
	// intermediate proxies, which tend to buffer `text/plain` responses and
	// surface as "Load failed" errors on iOS.
	const uiStream = result.toUIMessageStream({
		onError: (error) => {
			diagnostics.fail("Chat support UI stream error", error);
			return STREAM_ERROR_MESSAGE;
		},
	});
	const sseStream = uiStream.pipeThrough(new JsonToSseTransformStream());

	// Emit keepalive SSE comments so long-running streams aren't torn down by
	// proxies/load balancers before the first chunk is flushed.
	const KEEPALIVE_INTERVAL_MS = 15_000;
	const encoder = new TextEncoder();
	const reader = sseStream.getReader();
	let keepalive: ReturnType<typeof setInterval>;
	let canceled = false;
	const streamWithKeepalive = new ReadableStream<Uint8Array>({
		start(controller) {
			keepalive = setInterval(() => {
				try {
					controller.enqueue(encoder.encode(": ping\n\n"));
				} catch {
					clearInterval(keepalive);
				}
			}, KEEPALIVE_INTERVAL_MS);

			void (async () => {
				try {
					while (true) {
						const { done, value } = await reader.read();
						if (canceled) {
							return;
						}
						if (done) {
							diagnostics.finish(generationOutcome, completionDetails);
							clearInterval(keepalive);
							controller.close();
							return;
						}
						controller.enqueue(encoder.encode(value));
					}
				} catch (err) {
					clearInterval(keepalive);
					if (!canceled) {
						diagnostics.stage = "delivery";
						diagnostics.fail("Chat support stream delivery failed", err);
						controller.error(err);
					}
				}
			})();
		},
		async cancel() {
			canceled = true;
			clearInterval(keepalive);
			diagnostics.finish("aborted");
			await reader.cancel();
		},
	});

	return new Response(streamWithKeepalive, {
		headers: {
			"content-type": "text/event-stream",
			"cache-control": "no-cache, no-transform",
			connection: "keep-alive",
			"x-vercel-ai-ui-message-stream": "v1",
			"x-accel-buffering": "no",
		},
	});
});

// Returns the persisted, non-archived conversation for a client so the widget
// can restore history across reloads and surface admin replies. Archived
// conversations resolve to an empty result — they are hidden from the visitor.
publicChatSupport.get("/conversation", async (c) => {
	if (!(await checkMetaRateLimit(getClientIpFromContext(c) ?? "unknown"))) {
		return c.json({ error: "Too many requests. Please try again later." }, 429);
	}

	const clientId = c.req.query("clientId");
	if (!clientId || clientId.length > 64) {
		return c.json({ error: "Missing or invalid clientId" }, 400);
	}

	const conversationId = await findActiveConversationId(
		c.get("user")!.id,
		clientId,
	);
	if (!conversationId) {
		return c.json({
			conversationId: null,
			messages: [],
			resolvedAt: null,
			rating: null,
			escalatedAt: null,
		});
	}

	const t = tables.chatSupportConversation;
	const mt = tables.chatSupportMessage;

	const [conv] = await db
		.select({
			id: t.id,
			resolvedAt: t.resolvedAt,
			rating: t.rating,
			escalatedAt: t.escalatedAt,
		})
		.from(t)
		.where(eq(t.id, conversationId))
		.limit(1);

	if (!conv) {
		return c.json({
			conversationId: null,
			messages: [],
			resolvedAt: null,
			rating: null,
			escalatedAt: null,
		});
	}

	const messages = await db
		.select({
			id: mt.id,
			role: mt.role,
			content: mt.content,
			sequence: mt.sequence,
			reaction: mt.reaction,
		})
		.from(mt)
		.where(eq(mt.conversationId, conversationId))
		.orderBy(mt.sequence);

	return c.json({
		conversationId: conv.id,
		resolvedAt: conv.resolvedAt?.toISOString() ?? null,
		rating: conv.rating ?? null,
		escalatedAt: conv.escalatedAt?.toISOString() ?? null,
		messages,
	});
});

// Records a thumbs up/down on a specific assistant message.
publicChatSupport.post("/reaction", async (c) => {
	if (!(await checkMetaRateLimit(getClientIpFromContext(c) ?? "unknown"))) {
		return c.json({ error: "Too many requests. Please try again later." }, 429);
	}

	const body = await c.req
		.json<{
			clientId?: string;
			sequence?: number;
			reaction?: "like" | "dislike" | null;
		}>()
		.catch(() => null);
	if (!body) {
		return c.json({ error: "Invalid JSON body" }, 400);
	}
	const { clientId, sequence, reaction } = body;

	if (!clientId || clientId.length > 64) {
		return c.json({ error: "Missing or invalid clientId" }, 400);
	}
	if (typeof sequence !== "number" || sequence < 0) {
		return c.json({ error: "Missing or invalid sequence" }, 400);
	}
	if (reaction !== "like" && reaction !== "dislike" && reaction !== null) {
		return c.json({ error: "Invalid reaction" }, 400);
	}

	const conversationId = await findActiveConversationId(
		c.get("user")!.id,
		clientId,
	);
	if (!conversationId) {
		return c.json({ error: "Conversation not found" }, 404);
	}

	const mt = tables.chatSupportMessage;
	const updated = await db
		.update(mt)
		.set({ reaction })
		.where(
			and(
				eq(mt.conversationId, conversationId),
				eq(mt.sequence, sequence),
				eq(mt.role, "assistant"),
			),
		)
		.returning({ id: mt.id });

	if (updated.length === 0) {
		return c.json({ error: "Assistant message not found" }, 404);
	}

	return c.json({ success: true });
});

// Lets the visitor resolve their conversation and rate it from 0 to 5 stars.
publicChatSupport.post("/resolve", async (c) => {
	if (!(await checkMetaRateLimit(getClientIpFromContext(c) ?? "unknown"))) {
		return c.json({ error: "Too many requests. Please try again later." }, 429);
	}

	const body = await c.req
		.json<{
			clientId?: string;
			rating?: number;
		}>()
		.catch(() => null);
	if (!body) {
		return c.json({ error: "Invalid JSON body" }, 400);
	}
	const { clientId, rating } = body;

	if (!clientId || clientId.length > 64) {
		return c.json({ error: "Missing or invalid clientId" }, 400);
	}
	if (
		typeof rating !== "number" ||
		!Number.isInteger(rating) ||
		rating < 0 ||
		rating > 5
	) {
		return c.json({ error: "Rating must be an integer between 0 and 5" }, 400);
	}

	const conversationId = await findActiveConversationId(
		c.get("user")!.id,
		clientId,
	);
	if (!conversationId) {
		return c.json({ error: "Conversation not found" }, 404);
	}

	const t = tables.chatSupportConversation;
	await db
		.update(t)
		.set({ resolvedAt: new Date(), rating })
		.where(eq(t.id, conversationId));

	return c.json({ success: true });
});

const ESCALATE_MAX_MESSAGES = 100;
const ESCALATE_MAX_ROLE_LENGTH = 32;
const ESCALATE_MAX_CONTENT_LENGTH = 20_000;

// Clamped rather than rejected so a long conversation can always reach a human.
const escalateRequestSchema = z.object({
	clientId: z.string().min(1).max(64),
	messages: z
		.array(z.object({ role: z.string(), content: z.string() }))
		.optional()
		.transform((messages) =>
			messages?.slice(-ESCALATE_MAX_MESSAGES).map((m) => ({
				role: m.role.slice(0, ESCALATE_MAX_ROLE_LENGTH),
				content: m.content.slice(0, ESCALATE_MAX_CONTENT_LENGTH),
			})),
		),
});

publicChatSupport.post("/escalate", async (c) => {
	const ipAddress = getClientIpFromContext(c) ?? "unknown";
	// Throttle escalation on its own buckets — never the message buckets — so a
	// visitor who has used up their hourly message quota can still reach a human.
	const hourOk = await checkRateLimit(
		`ip:${ipAddress}`,
		"escalate",
		RATE_LIMIT_MAX,
		RATE_LIMIT_WINDOW_SECONDS,
	);
	const dayOk =
		hourOk &&
		(await checkRateLimit(
			`ip:${ipAddress}`,
			"escalate_day",
			ESCALATE_DAILY_LIMIT_MAX,
			DAILY_LIMIT_WINDOW_SECONDS,
		));

	if (!dayOk) {
		return c.json({ error: "Too many requests. Please try again later." }, 429);
	}

	const parsed = escalateRequestSchema.safeParse(
		await c.req.json().catch(() => null),
	);
	if (!parsed.success) {
		return c.json({ error: "Invalid request body" }, 400);
	}
	const { clientId, messages } = parsed.data;
	const { name, email } = c.get("user")!;

	const conversationId = await getOrCreateConversation(
		c.get("user")!.id,
		clientId,
		ipAddress,
		c.req.header("User-Agent"),
		name,
		email,
	);

	const t = tables.chatSupportConversation;
	const existing = await db
		.select({ escalatedAt: t.escalatedAt })
		.from(t)
		.where(eq(t.id, conversationId))
		.limit(1);

	if (existing[0]?.escalatedAt) {
		return c.json({ success: true, message: "Already escalated." });
	}

	// Checked only once we know a new escalation will actually be sent, so
	// malformed requests and already-escalated retries don't spend the global
	// cap. Each escalation past this point costs an email and a Discord ping.
	const globalOk = await checkRateLimit(
		"all",
		"escalate_global_day",
		ESCALATE_GLOBAL_DAILY_LIMIT_MAX,
		DAILY_LIMIT_WINDOW_SECONDS,
	);
	if (!globalOk) {
		logger.warn("Chat support global escalation limit reached", {
			ipAddress,
		});
		return c.json({ error: "Too many requests. Please try again later." }, 429);
	}

	const escapedName = escapeHtml(name ?? "Not provided");
	const escapedEmail = escapeHtml(email ?? "Not provided");
	const escapedConversationId = escapeHtml(conversationId);
	const adminBaseUrl = process.env.ADMIN_URL ?? "https://admin.llmgateway.io";
	const adminConversationUrl = `${adminBaseUrl}/chat-support-logs?chat=${encodeURIComponent(conversationId)}`;
	const escapedAdminConversationUrl = escapeHtml(adminConversationUrl);
	const escapedTranscript = (messages ?? [])
		.map(
			(m) =>
				`${m.role === "user" ? escapeHtml(name ?? "User") : "AI"}: ${escapeHtml(m.content)}`,
		)
		.join("\n\n");

	const htmlBody = `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#fff;">
<table role="presentation" style="width:100%;border-collapse:collapse;">
<tr><td align="center" style="padding:40px 20px;">
<table role="presentation" style="max-width:600px;width:100%;border-collapse:collapse;">
<tr><td style="background-color:#000;padding:30px;text-align:center;border-radius:8px 8px 0 0;">
<h1 style="margin:0;color:#fff;font-size:22px;font-weight:600;">Chat Support Escalation</h1>
</td></tr>
<tr><td style="background-color:#f8f9fa;padding:30px;border-radius:0 0 8px 8px;">
<p style="margin:0 0 15px;font-size:16px;color:#333;"><strong>Name:</strong> ${escapedName}</p>
<p style="margin:0 0 15px;font-size:16px;color:#333;"><strong>Email:</strong> ${escapedEmail}</p>
<p style="margin:0 0 15px;font-size:16px;color:#333;"><strong>Conversation ID:</strong> ${escapedConversationId}</p>
<p style="margin:0 0 15px;font-size:16px;color:#333;"><strong>Admin dashboard:</strong> <a href="${escapedAdminConversationUrl}" style="color:#0066cc;">View conversation</a></p>
<hr style="border:none;border-top:1px solid #e9ecef;margin:20px 0;">
<h2 style="margin:0 0 15px;font-size:16px;color:#333;">Conversation History</h2>
<div style="background:#fff;border:1px solid #e9ecef;border-radius:6px;padding:15px;font-size:14px;line-height:1.6;color:#333;white-space:pre-wrap;">${escapedTranscript}</div>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`.trim();

	const lastUserMessage = [...(messages ?? [])]
		.reverse()
		.find((m) => m.role === "user")?.content;

	await db
		.update(t)
		.set({ escalatedAt: new Date() })
		.where(eq(t.id, conversationId));

	await Promise.all([
		sendTransactionalEmail({
			to: replyToEmail,
			subject: `[Chat Support Escalation] ${name ?? "Anonymous"} needs help`,
			html: htmlBody,
		}),
		notifyChatSupportEscalation({
			name,
			email,
			conversationId,
			adminConversationUrl,
			ipAddress,
			lastMessage: lastUserMessage,
		}),
	]);

	logger.info("Chat support escalated", {
		conversationId,
		name,
		email,
		ipAddress,
	});

	return c.json({ success: true, message: "Escalation sent." });
});
