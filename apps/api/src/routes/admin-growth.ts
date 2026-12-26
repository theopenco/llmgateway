import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	GMAIL_SENT_REF,
	GmailSendUnconfirmedError,
	sendGmail,
} from "@/lib/crm-integrations.js";
import {
	canUseMailbox,
	logCrmMail,
	notRecorded,
	salesAddress,
	SENT_NOT_LOGGED,
	sharedMailbox,
} from "@/lib/crm-mail.js";
import {
	growthMailConfig,
	OUTREACH_EMAIL_CATEGORY,
	outreachOptOut,
	OutreachSendError,
	reservedAddressMessage,
	sendOutreachEmail,
} from "@/lib/growth-mail.js";
import {
	computeKpis,
	DAY_MS,
	defaultGoal,
	GROWTH_METRICS,
	type GrowthGoal,
	loadDailySeries,
	loadSignupMix,
	measureBaseline,
	parseGoal,
	shiftDays,
	startOfUtcDay,
	startOfUtcWeek,
	weeklyRows,
} from "@/lib/growth-metrics.js";
import { findPlaybook, GROWTH_PLAYBOOKS } from "@/lib/growth-playbooks.js";
import {
	promoteProspectToCrm,
	syncGrowthReplies,
} from "@/lib/growth-replies.js";
import {
	loadTrafficReport,
	measureTrafficBaseline,
} from "@/lib/growth-traffic.js";
import { AdminOnlyHTTPException, errorClass } from "@/lib/log-safe.js";
import {
	draftShownFromToken,
	enforceSendGuard,
	issueDraftToken,
	type OutreachAccount,
	resolveOutreachAccounts,
	sendGuardFields,
	withOutreachLock,
} from "@/lib/outreach-guard.js";
import { adminMiddleware } from "@/middleware/admin.js";
import { createRoute } from "@/utils/create-route.js";
import { isReservedEmailAddress } from "@/utils/email.js";

import {
	and,
	count,
	db,
	desc,
	eq,
	GROWTH_CHANNELS,
	GROWTH_PROSPECT_STATUSES,
	type GrowthSequenceStep,
	gte,
	ilike,
	inArray,
	isEmailSuppressed,
	isNotNull,
	isNull,
	lte,
	or,
	sql,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import type { ServerTypes } from "@/vars.js";

/**
 * Growth: weekly funnel and 10x goal tracking, plus the outbound engine
 * (cold email sequences, newsletter, podcast, directory, community and
 * partner outreach) that feeds it.
 */
export const adminGrowth = new OpenAPIHono<ServerTypes>();

adminGrowth.use("/*", adminMiddleware);

const GOAL_SETTING_ID = "growth_goal";
const DEFAULT_FOLLOW_UP_DAYS = 4;
const PROSPECT_PAGE_SIZE = 200;
// Its row is locked while a live send is reserved, so two sends cannot both
// take the last slot under the daily cap.
const SEND_CAP_SETTING_ID = "growth_send_cap";
// Resend keeps an idempotency key for 24 hours. An unresolved attempt older
// than this is not retried blindly: the same key could deliver a second copy.
const REPLAY_WINDOW_MS = 23 * 60 * 60 * 1000;

const channelSchema = z.enum(GROWTH_CHANNELS);
const statusSchema = z.enum(GROWTH_PROSPECT_STATUSES);
const prioritySchema = z.enum(["low", "medium", "high"]);
const metricSchema = z.enum(GROWTH_METRICS);

const sequenceStepSchema = z.object({
	delayDays: z.number().int().min(0).max(90),
	subject: z.string().min(1).max(200),
	body: z.string().min(1).max(10_000),
});

const goalSchema = z.object({
	baselineEnd: z.string(),
	multiplier: z.number(),
	deadline: z.string().nullable(),
});

const campaignSchema = z.object({
	id: z.string(),
	name: z.string(),
	channel: channelSchema,
	status: z.enum(["active", "paused", "done"]),
	goal: z.string().nullable(),
	ownerEmail: z.string().nullable(),
	utmCampaign: z.string().nullable(),
	sequence: z.array(sequenceStepSchema),
	playbookKey: z.string().nullable(),
	createdAt: z.string(),
	stats: z.object({
		prospects: z.number(),
		contacted: z.number(),
		replied: z.number(),
		won: z.number(),
		dueNow: z.number(),
	}),
});

const prospectSchema = z.object({
	id: z.string(),
	campaignId: z.string().nullable(),
	channel: channelSchema,
	name: z.string(),
	url: z.string().nullable(),
	category: z.string().nullable(),
	contactName: z.string().nullable(),
	contactEmail: z.string().nullable(),
	audienceSize: z.number().nullable(),
	status: statusSchema,
	priority: prioritySchema,
	sequenceStep: z.number(),
	lastContactedAt: z.string().nullable(),
	nextFollowUpAt: z.string().nullable(),
	repliedAt: z.string().nullable(),
	wonAt: z.string().nullable(),
	cost: z.number().nullable(),
	ownerEmail: z.string().nullable(),
	notes: z.string().nullable(),
	crmAccountId: z.string().nullable(),
	createdAt: z.string(),
});

const touchSchema = z.object({
	id: z.string(),
	messageId: z.string().nullable(),
	kind: z.enum(["sent", "reply", "note", "status"]),
	step: z.number().nullable(),
	subject: z.string().nullable(),
	body: z.string().nullable(),
	authorEmail: z.string().nullable(),
	createdAt: z.string(),
});

const prospectInputSchema = z.object({
	campaignId: z.string().nullable().optional(),
	channel: channelSchema,
	name: z.string().trim().min(1).max(200),
	url: z.string().trim().url().max(500).nullable().optional(),
	category: z.string().trim().max(100).nullable().optional(),
	contactName: z.string().trim().max(200).nullable().optional(),
	contactEmail: z.string().trim().email().max(320).nullable().optional(),
	audienceSize: z.number().int().min(0).nullable().optional(),
	priority: prioritySchema.optional(),
	cost: z.number().min(0).nullable().optional(),
	notes: z.string().max(10_000).nullable().optional(),
});

type ProspectRow = typeof tables.growthProspect.$inferSelect;
type CampaignRow = typeof tables.growthCampaign.$inferSelect;

function iso(date: Date | null): string | null {
	return date ? date.toISOString() : null;
}

function serializeProspect(row: ProspectRow): z.infer<typeof prospectSchema> {
	return {
		id: row.id,
		campaignId: row.campaignId,
		channel: row.channel,
		name: row.name,
		url: row.url,
		category: row.category,
		contactName: row.contactName,
		contactEmail: row.contactEmail,
		audienceSize: row.audienceSize,
		status: row.status,
		priority: row.priority,
		sequenceStep: row.sequenceStep,
		lastContactedAt: iso(row.lastContactedAt),
		nextFollowUpAt: iso(row.nextFollowUpAt),
		repliedAt: iso(row.repliedAt),
		wonAt: iso(row.wonAt),
		cost: row.cost === null ? null : Number(row.cost),
		ownerEmail: row.ownerEmail,
		notes: row.notes,
		crmAccountId: row.crmAccountId,
		createdAt: row.createdAt.toISOString(),
	};
}

const REPLIED_STATUSES = ["replied", "negotiating", "won"] as const;
// No more emails go to these, by hand or through Resend.
const CLOSED_STATUSES = ["won", "lost", "bounced", "unsubscribed"] as const;

function isClosed(status: string): boolean {
	return (CLOSED_STATUSES as readonly string[]).includes(status);
}

function isContacted(row: { status: string; sequenceStep: number }): boolean {
	return row.status !== "new" || row.sequenceStep > 0;
}

function isReplied(row: { status: string; repliedAt: Date | null }): boolean {
	return (
		row.repliedAt !== null ||
		(REPLIED_STATUSES as readonly string[]).includes(row.status)
	);
}

function publicGoal(goal: GrowthGoal): z.infer<typeof goalSchema> {
	return {
		baselineEnd: goal.baselineEnd,
		multiplier: goal.multiplier,
		deadline: goal.deadline,
	};
}

type GrowthTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Holds the setting's row lock until the transaction ends, creating an empty
 * row first so the first writer has one to lock.
 */
async function lockSetting(tx: GrowthTx, id: string): Promise<void> {
	await tx
		.insert(tables.systemSetting)
		.values({ id, enabled: false })
		.onConflictDoNothing();
	await tx
		.select({ id: tables.systemSetting.id })
		.from(tables.systemSetting)
		.where(eq(tables.systemSetting.id, id))
		.for("update");
}

async function readGoal(
	now: Date,
	executor: Pick<typeof db, "query"> = db,
): Promise<{ goal: GrowthGoal; saved: boolean }> {
	const row = await executor.query.systemSetting.findFirst({
		where: { id: { eq: GOAL_SETTING_ID } },
	});
	const goal = parseGoal(row?.value);
	return goal
		? { goal, saved: true }
		: { goal: defaultGoal(now), saved: false };
}

// ---------------------------------------------------------------- overview

const overview = createRoute({
	method: "get",
	path: "/growth/overview",
	request: {
		query: z.object({
			weeks: z.coerce.number().int().min(4).max(52).default(12),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							goal: goalSchema,
							goalSaved: z.boolean(),
							metrics: z.array(
								z.object({
									metric: metricSchema,
									last7d: z.number(),
									previous7d: z.number(),
									baselineWeekly: z.number(),
									targetWeekly: z.number(),
									progressPct: z.number(),
								}),
							),
							weekly: z.array(
								z
									.object({ weekStart: z.string() })
									.extend(
										Object.fromEntries(
											GROWTH_METRICS.map((metric) => [metric, z.number()]),
										) as Record<(typeof GROWTH_METRICS)[number], z.ZodNumber>,
									),
							),
							signupMix: z.array(
								z.object({
									kind: z.enum(["default", "chat", "devpass"]),
									count: z.number(),
								}),
							),
							channels: z.array(
								z.object({
									channel: channelSchema,
									prospects: z.number(),
									contacted: z.number(),
									replied: z.number(),
									won: z.number(),
									spend: z.number(),
								}),
							),
						})
						.openapi({}),
				},
			},
			description: "Weekly growth funnel against the 10x goal.",
		},
	},
});

adminGrowth.openapi(overview, async (c) => {
	const { weeks } = c.req.valid("query");
	const now = new Date();
	const { goal, saved } = await readGoal(now);
	const windowStart = shiftDays(startOfUtcWeek(now), -7 * (weeks - 1));
	const baselineStart = shiftDays(new Date(goal.baselineEnd), -28);
	const from = new Date(
		Math.min(
			windowStart.getTime(),
			baselineStart.getTime(),
			shiftDays(now, -14).getTime(),
		),
	);
	const [series, signupMix, prospects] = await Promise.all([
		loadDailySeries(from),
		loadSignupMix(shiftDays(now, -30)),
		db
			.select({
				channel: tables.growthProspect.channel,
				status: tables.growthProspect.status,
				sequenceStep: tables.growthProspect.sequenceStep,
				repliedAt: tables.growthProspect.repliedAt,
				cost: tables.growthProspect.cost,
			})
			.from(tables.growthProspect),
	]);
	const channels = GROWTH_CHANNELS.map((channel) => {
		const rows = prospects.filter((row) => row.channel === channel);
		const won = rows.filter((row) => row.status === "won");
		return {
			channel,
			prospects: rows.length,
			contacted: rows.filter(isContacted).length,
			replied: rows.filter(isReplied).length,
			won: won.length,
			spend: won.reduce((sum, row) => sum + Number(row.cost ?? 0), 0),
		};
	});
	return c.json({
		goal: publicGoal(goal),
		goalSaved: saved,
		metrics: computeKpis(series, goal, now),
		weekly: weeklyRows(series, now, weeks),
		signupMix,
		channels,
	});
});

const updateGoal = createRoute({
	method: "put",
	path: "/growth/goal",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						multiplier: z.number().min(1).max(1000),
						deadline: z.string().date().nullable(),
						// Re-measure the baseline from the last 28 days.
						resetBaseline: z.boolean().default(false),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: { "application/json": { schema: goalSchema.openapi({}) } },
			description: "Saved growth goal.",
		},
	},
});

adminGrowth.openapi(updateGoal, async (c) => {
	const body = c.req.valid("json");
	const now = new Date();
	const freshEnd = defaultGoal(now).baselineEnd;
	// PostHog is read before the transaction, so no connection or lock is
	// held while it answers. Only a new baseline, or one saved without
	// traffic, needs it.
	const before = await readGoal(now);
	const measureTraffic =
		!before.saved ||
		body.resetBaseline ||
		typeof before.goal.trafficBaseline !== "number";
	const trafficEnd =
		before.saved && !body.resetBaseline ? before.goal.baselineEnd : freshEnd;
	const measuredTraffic = measureTraffic
		? await measureTrafficBaseline(new Date(trafficEnd))
		: null;
	// One save at a time: an edit must not write back a baseline that a reset
	// replaced while it ran.
	const next = await db.transaction(async (tx) => {
		await lockSetting(tx, GOAL_SETTING_ID);
		const { goal, saved } = await readGoal(now, tx);
		const keep = saved && !body.resetBaseline;
		const baselineEnd = keep ? goal.baselineEnd : freshEnd;
		// Measured once when the baseline is set; a multiplier or deadline edit
		// reuses it.
		const baseline =
			keep && goal.baseline
				? goal.baseline
				: measureBaseline(
						await loadDailySeries(
							shiftDays(startOfUtcDay(new Date(baselineEnd)), -28),
							tx,
						),
						baselineEnd,
					);
		const trafficBaseline =
			keep && typeof goal.trafficBaseline === "number"
				? goal.trafficBaseline
				: baselineEnd === trafficEnd
					? measuredTraffic
					: null;
		const value: GrowthGoal = {
			baselineEnd,
			multiplier: body.multiplier,
			deadline: body.deadline ? new Date(body.deadline).toISOString() : null,
			baseline,
			trafficBaseline,
		};
		await tx
			.insert(tables.systemSetting)
			.values({
				id: GOAL_SETTING_ID,
				enabled: true,
				value: JSON.stringify(value),
			})
			.onConflictDoUpdate({
				target: tables.systemSetting.id,
				set: { value: JSON.stringify(value), enabled: true },
			});
		return value;
	});
	return c.json(publicGoal(next));
});

const traffic = createRoute({
	method: "get",
	path: "/growth/traffic",
	request: {
		query: z.object({
			weeks: z.coerce.number().int().min(4).max(52).default(12),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							configured: z.boolean(),
							error: z.string().nullable(),
							weeks: z.array(z.string()),
							weeklyVisitors: z.array(z.number()),
							baselineWeekly: z.number().nullable(),
							weekly: z.array(
								z.object({
									weekStart: z.string(),
									host: z.string(),
									pageviews: z.number(),
									visitors: z.number(),
								}),
							),
							referrers: z.array(
								z.object({ domain: z.string(), visitors: z.number() }),
							),
							campaigns: z.array(
								z.object({
									source: z.string(),
									campaign: z.string(),
									visitors: z.number(),
									signups: z.number(),
								}),
							),
						})
						.openapi({}),
				},
			},
			description: "Web traffic from PostHog.",
		},
	},
});

adminGrowth.openapi(traffic, async (c) => {
	const { weeks } = c.req.valid("query");
	const now = new Date();
	const { goal, saved } = await readGoal(now);
	return c.json(
		await loadTrafficReport({
			weeks,
			now,
			baselineEnd: startOfUtcDay(new Date(goal.baselineEnd)),
			// Stored with the goal, so late PostHog data cannot move the target.
			savedBaseline:
				saved && typeof goal.trafficBaseline === "number"
					? goal.trafficBaseline
					: undefined,
		}),
	);
});

// --------------------------------------------------------------- campaigns

async function campaignStats(now: Date) {
	const rows = await db
		.select({
			campaignId: tables.growthProspect.campaignId,
			status: tables.growthProspect.status,
			sequenceStep: tables.growthProspect.sequenceStep,
			repliedAt: tables.growthProspect.repliedAt,
			nextFollowUpAt: tables.growthProspect.nextFollowUpAt,
		})
		.from(tables.growthProspect)
		.where(isNotNull(tables.growthProspect.campaignId));
	const stats = new Map<
		string,
		{
			prospects: number;
			contacted: number;
			replied: number;
			won: number;
			dueNow: number;
		}
	>();
	for (const row of rows) {
		const entry = stats.get(row.campaignId!) ?? {
			prospects: 0,
			contacted: 0,
			replied: 0,
			won: 0,
			dueNow: 0,
		};
		entry.prospects++;
		entry.contacted += isContacted(row) ? 1 : 0;
		entry.replied += isReplied(row) ? 1 : 0;
		entry.won += row.status === "won" ? 1 : 0;
		entry.dueNow += row.nextFollowUpAt && row.nextFollowUpAt <= now ? 1 : 0;
		stats.set(row.campaignId!, entry);
	}
	return stats;
}

function serializeCampaign(
	row: CampaignRow,
	stats: z.infer<typeof campaignSchema>["stats"] | undefined,
): z.infer<typeof campaignSchema> {
	return {
		id: row.id,
		name: row.name,
		channel: row.channel,
		status: row.status,
		goal: row.goal,
		ownerEmail: row.ownerEmail,
		utmCampaign: row.utmCampaign,
		sequence: row.sequence,
		playbookKey: row.playbookKey,
		createdAt: row.createdAt.toISOString(),
		stats: stats ?? {
			prospects: 0,
			contacted: 0,
			replied: 0,
			won: 0,
			dueNow: 0,
		},
	};
}

const listCampaigns = createRoute({
	method: "get",
	path: "/growth/campaigns",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							campaigns: z.array(campaignSchema),
							playbooks: z.array(
								z.object({
									key: z.string(),
									name: z.string(),
									channel: channelSchema,
									goal: z.string(),
									targetCount: z.number(),
									steps: z.number(),
									loadedCampaignId: z.string().nullable(),
								}),
							),
						})
						.openapi({}),
				},
			},
			description: "Outreach campaigns and the built-in playbooks.",
		},
	},
});

adminGrowth.openapi(listCampaigns, async (c) => {
	const now = new Date();
	const [rows, stats] = await Promise.all([
		db
			.select()
			.from(tables.growthCampaign)
			.orderBy(desc(tables.growthCampaign.createdAt)),
		campaignStats(now),
	]);
	const byPlaybook = new Map(
		rows
			.filter((row) => row.playbookKey)
			.map((row) => [row.playbookKey!, row.id]),
	);
	return c.json({
		campaigns: rows.map((row) => serializeCampaign(row, stats.get(row.id))),
		playbooks: GROWTH_PLAYBOOKS.map((playbook) => ({
			key: playbook.key,
			name: playbook.name,
			channel: playbook.channel,
			goal: playbook.goal,
			targetCount: playbook.targets.length,
			steps: playbook.sequence.length,
			loadedCampaignId: byPlaybook.get(playbook.key) ?? null,
		})),
	});
});

const campaignInputSchema = z.object({
	name: z.string().trim().min(1).max(200),
	channel: channelSchema,
	goal: z.string().max(2000).nullable().optional(),
	utmCampaign: z
		.string()
		.regex(/^[a-z0-9_-]+$/i, "Use letters, numbers, - and _")
		.max(100)
		.nullable()
		.optional(),
	sequence: z.array(sequenceStepSchema).max(10).optional(),
});

const createCampaign = createRoute({
	method: "post",
	path: "/growth/campaigns",
	request: {
		body: { content: { "application/json": { schema: campaignInputSchema } } },
	},
	responses: {
		200: {
			content: { "application/json": { schema: campaignSchema.openapi({}) } },
			description: "Created campaign.",
		},
	},
});

adminGrowth.openapi(createCampaign, async (c) => {
	const body = c.req.valid("json");
	const [row] = await db
		.insert(tables.growthCampaign)
		.values({
			name: body.name,
			channel: body.channel,
			goal: body.goal ?? null,
			utmCampaign: body.utmCampaign ?? null,
			sequence: body.sequence ?? [],
			ownerEmail: c.get("user")?.email ?? null,
		})
		.returning();
	return c.json(serializeCampaign(row!, undefined));
});

const idParam = z.object({ id: z.string().min(1) });

const updateCampaign = createRoute({
	method: "patch",
	path: "/growth/campaigns/{id}",
	request: {
		params: idParam,
		body: {
			content: {
				"application/json": {
					schema: campaignInputSchema.partial().extend({
						status: z.enum(["active", "paused", "done"]).optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: { "application/json": { schema: campaignSchema.openapi({}) } },
			description: "Updated campaign.",
		},
	},
});

adminGrowth.openapi(updateCampaign, async (c) => {
	const { id } = c.req.valid("param");
	const body = c.req.valid("json");
	const [row] = await db
		.update(tables.growthCampaign)
		.set(body)
		.where(eq(tables.growthCampaign.id, id))
		.returning();
	if (!row) {
		throw new HTTPException(404, { message: "Campaign not found" });
	}
	const stats = await campaignStats(new Date());
	return c.json(serializeCampaign(row, stats.get(row.id)));
});

const loadPlaybook = createRoute({
	method: "post",
	path: "/growth/playbooks/{key}/load",
	request: { params: z.object({ key: z.string().min(1) }) },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({ campaignId: z.string(), added: z.number() })
						.openapi({}),
				},
			},
			description: "Playbook campaign and targets loaded (idempotent).",
		},
	},
});

adminGrowth.openapi(loadPlaybook, async (c) => {
	const { key } = c.req.valid("param");
	const playbook = findPlaybook(key);
	if (!playbook) {
		throw new HTTPException(404, { message: "Playbook not found" });
	}
	const ownerEmail = c.get("user")?.email ?? null;
	const result = await db.transaction(async (tx) => {
		await tx
			.insert(tables.growthCampaign)
			.values({
				name: playbook.name,
				channel: playbook.channel,
				goal: playbook.goal,
				utmCampaign: playbook.utmCampaign,
				sequence: playbook.sequence,
				ownerEmail,
				playbookKey: playbook.key,
			})
			.onConflictDoNothing({ target: tables.growthCampaign.playbookKey });
		const campaign = await tx.query.growthCampaign.findFirst({
			where: { playbookKey: { eq: playbook.key } },
		});
		if (!campaign) {
			throw new HTTPException(500, { message: "Playbook campaign missing" });
		}
		const added =
			playbook.targets.length === 0
				? []
				: await tx
						.insert(tables.growthProspect)
						.values(
							playbook.targets.map((target) => ({
								campaignId: campaign.id,
								channel: playbook.channel,
								name: target.name,
								url: target.url,
								category: target.category,
								notes: target.notes ?? null,
								externalKey: `${playbook.key}:${target.key}`,
							})),
						)
						.onConflictDoNothing({ target: tables.growthProspect.externalKey })
						.returning({ id: tables.growthProspect.id });
		return { campaignId: campaign.id, added: added.length };
	});
	return c.json(result);
});

// --------------------------------------------------------------- prospects

// Follow-ups due first (soonest first), then the newest; the id makes the
// order total. Created-at is negated as epoch seconds, so the whole key sorts
// ascending and pages can resume after a row with a single comparison.
const PROSPECT_SORT_KEY = sql`(${tables.growthProspect.nextFollowUpAt} IS NULL, coalesce(${tables.growthProspect.nextFollowUpAt}, 'infinity'::timestamp), -extract(epoch from ${tables.growthProspect.createdAt}), ${tables.growthProspect.id})`;

// The sort key of a row as Postgres renders it, so no precision is lost.
const PROSPECT_CURSOR_KEY = sql<string>`concat_ws('|', (${tables.growthProspect.nextFollowUpAt} IS NULL)::text, coalesce(${tables.growthProspect.nextFollowUpAt}, 'infinity'::timestamp)::text, (-extract(epoch from ${tables.growthProspect.createdAt}))::text, ${tables.growthProspect.id})`;

function parseProspectCursor(
	cursor: string,
): [boolean, string, string, string] {
	const parts = Buffer.from(cursor, "base64url").toString("utf8").split("|");
	const [noFollowUp, followUp, created, id] = parts;
	if (
		parts.length !== 4 ||
		(noFollowUp !== "true" && noFollowUp !== "false") ||
		!/^(infinity|\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?)$/.test(
			followUp ?? "",
		) ||
		!/^-?\d+(\.\d+)?$/.test(created ?? "") ||
		!id
	) {
		throw new HTTPException(400, { message: "Invalid cursor" });
	}
	return [noFollowUp === "true", followUp!, created!, id];
}

const listProspects = createRoute({
	method: "get",
	path: "/growth/prospects",
	request: {
		query: z.object({
			channel: channelSchema.optional(),
			status: statusSchema.optional(),
			campaignId: z.string().optional(),
			search: z.string().optional(),
			due: z.enum(["true", "false"]).optional(),
			// nextCursor from the previous page.
			cursor: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							prospects: z.array(prospectSchema),
							// Prospects matching every filter, across all pages.
							total: z.number(),
							// Pass as `cursor` for the next page; null on the last one.
							nextCursor: z.string().nullable(),
							statusCounts: z.record(z.string(), z.number()),
							dueNow: z.number(),
						})
						.openapi({}),
				},
			},
			description: "Outreach prospects, filtered.",
		},
	},
});

adminGrowth.openapi(listProspects, async (c) => {
	const query = c.req.valid("query");
	const now = new Date();
	const scope = and(
		query.channel
			? eq(tables.growthProspect.channel, query.channel)
			: undefined,
		query.campaignId
			? eq(tables.growthProspect.campaignId, query.campaignId)
			: undefined,
		query.search
			? or(
					ilike(tables.growthProspect.name, `%${query.search}%`),
					ilike(tables.growthProspect.contactEmail, `%${query.search}%`),
					ilike(tables.growthProspect.contactName, `%${query.search}%`),
				)
			: undefined,
	);
	const after = query.cursor ? parseProspectCursor(query.cursor) : null;
	const filters = and(
		scope,
		query.status ? eq(tables.growthProspect.status, query.status) : undefined,
		query.due === "true"
			? lte(tables.growthProspect.nextFollowUpAt, now)
			: undefined,
	);
	const [rows, matching, counts, due] = await Promise.all([
		db
			.select({ prospect: tables.growthProspect, key: PROSPECT_CURSOR_KEY })
			.from(tables.growthProspect)
			.where(
				and(
					filters,
					// Rows after the previous page's last one, by value: a row that
					// moves between requests never shifts the others out of a page.
					after
						? sql`${PROSPECT_SORT_KEY} > (${after[0]}::boolean, ${after[1]}::timestamp, ${after[2]}::numeric, ${after[3]})`
						: undefined,
				),
			)
			.orderBy(sql`${PROSPECT_SORT_KEY}`)
			.limit(PROSPECT_PAGE_SIZE + 1),
		db.select({ n: count() }).from(tables.growthProspect).where(filters),
		db
			.select({ status: tables.growthProspect.status, n: count() })
			.from(tables.growthProspect)
			.where(scope)
			.groupBy(tables.growthProspect.status),
		db
			.select({ n: count() })
			.from(tables.growthProspect)
			.where(and(scope, lte(tables.growthProspect.nextFollowUpAt, now))),
	]);
	const page = rows.slice(0, PROSPECT_PAGE_SIZE);
	// The key read with the page, so a later edit or delete of that row
	// cannot move or lose the cursor.
	const last = rows.length > PROSPECT_PAGE_SIZE ? page.at(-1) : undefined;
	return c.json({
		prospects: page.map((row) => serializeProspect(row.prospect)),
		total: matching[0]?.n ?? 0,
		nextCursor: last ? Buffer.from(last.key).toString("base64url") : null,
		statusCounts: Object.fromEntries(counts.map((row) => [row.status, row.n])),
		dueNow: due[0]?.n ?? 0,
	});
});

const createProspect = createRoute({
	method: "post",
	path: "/growth/prospects",
	request: {
		body: { content: { "application/json": { schema: prospectInputSchema } } },
	},
	responses: {
		200: {
			content: { "application/json": { schema: prospectSchema.openapi({}) } },
			description: "Created prospect.",
		},
	},
});

const PROSPECT_EMAIL_INDEXES = new Set([
	"growth_prospect_campaign_email_idx",
	"growth_prospect_unassigned_email_idx",
]);

function rethrowDuplicateEmail(error: unknown): never {
	const cause = error instanceof Error && error.cause ? error.cause : error;
	if (
		typeof cause === "object" &&
		cause !== null &&
		"code" in cause &&
		cause.code === "23505" &&
		"constraint" in cause &&
		typeof cause.constraint === "string" &&
		PROSPECT_EMAIL_INDEXES.has(cause.constraint)
	) {
		throw new HTTPException(409, {
			message: "A target with this contact email is already in this campaign.",
		});
	}
	throw error;
}

function prospectValues(body: z.infer<typeof prospectInputSchema>) {
	return {
		campaignId: body.campaignId ?? null,
		channel: body.channel,
		name: body.name,
		url: body.url ?? null,
		category: body.category ?? null,
		contactName: body.contactName ?? null,
		contactEmail: body.contactEmail?.toLowerCase() ?? null,
		audienceSize: body.audienceSize ?? null,
		priority: body.priority ?? "medium",
		cost: body.cost?.toString() ?? null,
		notes: body.notes ?? null,
	};
}

adminGrowth.openapi(createProspect, async (c) => {
	const body = c.req.valid("json");
	const [row] = await db
		.insert(tables.growthProspect)
		.values({
			...prospectValues(body),
			ownerEmail: c.get("user")?.email ?? null,
		})
		.returning()
		.catch(rethrowDuplicateEmail);
	return c.json(serializeProspect(row!));
});

const importProspects = createRoute({
	method: "post",
	path: "/growth/prospects/import",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						campaignId: z.string().nullable(),
						channel: channelSchema,
						rows: z
							.array(
								prospectInputSchema.omit({ channel: true, campaignId: true }),
							)
							.min(1)
							.max(1000),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({ added: z.number(), skipped: z.number() })
						.openapi({}),
				},
			},
			description:
				"Imported prospects; rows whose contact email already exists in the campaign are skipped.",
		},
	},
});

adminGrowth.openapi(importProspects, async (c) => {
	const body = c.req.valid("json");
	const ownerEmail = c.get("user")?.email ?? null;
	const seen = new Set<string>();
	const values = body.rows.flatMap((row) => {
		const email = row.contactEmail?.toLowerCase();
		if (email) {
			if (seen.has(email)) {
				return [];
			}
			seen.add(email);
		}
		return [
			{
				...prospectValues({
					...row,
					channel: body.channel,
					campaignId: body.campaignId,
				}),
				ownerEmail,
			},
		];
	});
	// The unique email indexes skip contacts already in the campaign (or, with
	// no campaign, among unassigned targets), also when two imports overlap.
	const inserted = await db
		.insert(tables.growthProspect)
		.values(values)
		.onConflictDoNothing()
		.returning({ id: tables.growthProspect.id });
	return c.json({
		added: inserted.length,
		skipped: body.rows.length - inserted.length,
	});
});

const getProspect = createRoute({
	method: "get",
	path: "/growth/prospects/{id}",
	request: { params: idParam },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							prospect: prospectSchema,
							touches: z.array(touchSchema),
							campaign: campaignSchema.nullable(),
							// An unresolved live attempt at the next step holds today's
							// slot, so a retry goes through even at the daily cap.
							pendingSend: z.boolean(),
							// Where a send goes: a CRM mailbox for companies already
							// in the CRM, Growth Resend for cold prospects.
							sendsFrom: z.enum(["crm", "resend"]),
							// Vouches for the newest email this panel shows (its
							// touches); pass it back on send. Null when it shows none.
							draftToken: z.string().nullable(),
						})
						.openapi({}),
				},
			},
			description: "Prospect with its touch history and campaign.",
		},
	},
});

async function loadProspect(id: string): Promise<ProspectRow> {
	const row = await db.query.growthProspect.findFirst({
		where: { id: { eq: id } },
	});
	if (!row) {
		throw new HTTPException(404, { message: "Prospect not found" });
	}
	return row;
}

adminGrowth.openapi(getProspect, async (c) => {
	const { id } = c.req.valid("param");
	const prospect = await loadProspect(id);
	const [touches, campaign, pending, accounts] = await Promise.all([
		db
			.select()
			.from(tables.growthTouch)
			.where(eq(tables.growthTouch.prospectId, id))
			.orderBy(desc(tables.growthTouch.createdAt)),
		prospect.campaignId
			? db.query.growthCampaign.findFirst({
					where: { id: { eq: prospect.campaignId } },
				})
			: undefined,
		db.query.growthSend.findFirst({
			where: {
				idempotencyKey: {
					eq: sendKey(prospect, prospect.sequenceStep + 1),
				},
				messageId: { isNull: true },
				attemptedAt: { gte: startOfUtcDay(new Date()) },
			},
		}),
		prospect.contactEmail
			? resolveOutreachAccounts(prospect.contactEmail, prospect.crmAccountId)
			: [],
	]);
	return c.json({
		prospect: serializeProspect(prospect),
		pendingSend: !!pending,
		sendsFrom: accounts.length > 0 ? "crm" : "resend",
		// Vouches for the replies this panel lists, under the address that
		// wrote each one (the prospect's for rows from before that was kept,
		// as the guard reads them), nothing else.
		draftToken: issueDraftToken(
			touches.flatMap((t) => {
				const from = t.contactEmail ?? prospect.contactEmail;
				return t.kind === "reply" && from ? [[from, t.createdAt] as const] : [];
			}),
		),
		touches: touches.map((touch) => ({
			id: touch.id,
			messageId: touch.messageId,
			kind: touch.kind,
			step: touch.step,
			subject: touch.subject,
			body: touch.body,
			authorEmail: touch.authorEmail,
			createdAt: touch.createdAt.toISOString(),
		})),
		campaign: campaign ? serializeCampaign(campaign, undefined) : null,
	});
});

const updateProspect = createRoute({
	method: "patch",
	path: "/growth/prospects/{id}",
	request: {
		params: idParam,
		body: {
			content: {
				"application/json": {
					schema: prospectInputSchema.partial().extend({
						status: statusSchema.optional(),
						nextFollowUpAt: z.string().datetime().nullable().optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: { "application/json": { schema: prospectSchema.openapi({}) } },
			description: "Updated prospect.",
		},
	},
});

adminGrowth.openapi(updateProspect, async (c) => {
	const { id } = c.req.valid("param");
	const body = c.req.valid("json");
	const now = new Date();
	const row = await db
		.transaction(async (tx) => {
			// Checked against the locked row, so a close or reopen saved meanwhile
			// is never overwritten from a stale read.
			const [current] = await tx
				.select()
				.from(tables.growthProspect)
				.where(eq(tables.growthProspect.id, id))
				.for("update");
			if (!current) {
				throw new HTTPException(404, { message: "Prospect not found" });
			}
			const statusChanged =
				body.status !== undefined && body.status !== current.status;
			const status = statusChanged ? body.status! : current.status;
			if (body.nextFollowUpAt && isClosed(status)) {
				throw new HTTPException(400, {
					message: `This target is ${status}; reopen it before scheduling a follow-up.`,
				});
			}
			const closing =
				body.status !== undefined &&
				(isClosed(body.status) || body.status === "unresponsive");
			const set: Partial<typeof tables.growthProspect.$inferInsert> = {
				...(body.campaignId !== undefined
					? { campaignId: body.campaignId }
					: {}),
				...(body.channel ? { channel: body.channel } : {}),
				...(body.name ? { name: body.name } : {}),
				...(body.url !== undefined ? { url: body.url } : {}),
				...(body.category !== undefined ? { category: body.category } : {}),
				...(body.contactName !== undefined
					? { contactName: body.contactName }
					: {}),
				...(body.contactEmail !== undefined
					? { contactEmail: body.contactEmail?.toLowerCase() ?? null }
					: {}),
				...(body.audienceSize !== undefined
					? { audienceSize: body.audienceSize }
					: {}),
				...(body.priority ? { priority: body.priority } : {}),
				...(body.cost !== undefined
					? { cost: body.cost?.toString() ?? null }
					: {}),
				...(body.notes !== undefined ? { notes: body.notes } : {}),
				...(body.nextFollowUpAt !== undefined
					? {
							nextFollowUpAt: body.nextFollowUpAt
								? new Date(body.nextFollowUpAt)
								: null,
						}
					: {}),
				...(statusChanged ? { status: body.status } : {}),
				...(statusChanged && body.status === "won" ? { wonAt: now } : {}),
				...(statusChanged && closing ? { nextFollowUpAt: null } : {}),
			};
			const [updated] = await tx
				.update(tables.growthProspect)
				.set(set)
				.where(eq(tables.growthProspect.id, id))
				.returning();
			if (statusChanged) {
				await tx.insert(tables.growthTouch).values({
					prospectId: id,
					kind: "status",
					subject: `${current.status} → ${body.status}`,
					authorEmail: c.get("user")?.email ?? null,
				});
			}
			return updated!;
		})
		.catch(rethrowDuplicateEmail);
	return c.json(serializeProspect(row));
});

const deleteProspect = createRoute({
	method: "delete",
	path: "/growth/prospects/{id}",
	request: { params: idParam },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }).openapi({}),
				},
			},
			description: "Prospect deleted.",
		},
	},
});

adminGrowth.openapi(deleteProspect, async (c) => {
	const { id } = c.req.valid("param");
	await db
		.delete(tables.growthProspect)
		.where(eq(tables.growthProspect.id, id));
	return c.json({ success: true });
});

/** Prospect fields after a send: the step, contact time, status and follow-up. */
function sentUpdate(
	prospect: ProspectRow,
	sequence: GrowthSequenceStep[],
	now: Date,
): Partial<typeof tables.growthProspect.$inferInsert> {
	const step = prospect.sequenceStep + 1;
	return {
		sequenceStep: step,
		lastContactedAt: now,
		// A send re-opens a prospect that went quiet; closed ones stay closed.
		status:
			prospect.status === "new" || prospect.status === "unresponsive"
				? "contacted"
				: prospect.status,
		nextFollowUpAt:
			(REPLIED_STATUSES as readonly string[]).includes(prospect.status) ||
			isClosed(prospect.status)
				? null
				: nextFollowUp(sequence, step, now),
	};
}

export function nextFollowUp(
	sequence: GrowthSequenceStep[],
	stepsSent: number,
	from: Date,
): Date | null {
	if (sequence.length === 0) {
		const delay = DEFAULT_FOLLOW_UP_DAYS * DAY_MS;
		return stepsSent === 1 ? new Date(from.getTime() + delay) : null;
	}
	const next = sequence[stepsSent];
	if (!next) {
		return null;
	}
	const delay = next.delayDays * DAY_MS;
	return new Date(from.getTime() + delay);
}

const logTouch = createRoute({
	method: "post",
	path: "/growth/prospects/{id}/touches",
	request: {
		params: idParam,
		body: {
			content: {
				"application/json": {
					schema: z.object({
						kind: z.enum(["sent", "reply", "note"]),
						subject: z.string().max(500).nullable().optional(),
						body: z.string().max(20_000).nullable().optional(),
						// With "sent": the unconfirmed send that did go out (the 428's
						// attemptId), so the touch belongs to the address it went to.
						confirmsAttempt: z.string().min(1).optional(),
						// With "confirmsAttempt": the 502's address, used only when it
						// could not be saved at the time.
						sentTo: z.string().trim().email().max(320).optional(),
						// With "sent" alone: what the page showed. Refused when that is
						// not current any more; a page from before this sends none.
						seen: z
							.object({
								contactEmail: z.string().nullable(),
								step: z.number().int(),
								campaignId: z.string().nullable(),
							})
							.optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: { "application/json": { schema: prospectSchema.openapi({}) } },
			description: "Touch logged; status, step and next follow-up advanced.",
		},
	},
});

adminGrowth.openapi(logTouch, async (c) => {
	const { id } = c.req.valid("param");
	const body = c.req.valid("json");
	const now = new Date();
	const row = await db.transaction(async (tx) => {
		// The locked row, not an earlier read: a bounce, unsubscribe or send
		// recorded meanwhile must survive this touch.
		const [current] = await tx
			.select()
			.from(tables.growthProspect)
			.where(eq(tables.growthProspect.id, id))
			.for("update");
		if (!current) {
			throw new HTTPException(404, { message: "Prospect not found" });
		}
		let set: Partial<typeof tables.growthProspect.$inferInsert> = {};
		let step: number | null = null;
		let contactEmail = current.contactEmail;
		let confirmed: string | null = null;
		if (body.kind === "sent") {
			const campaign = current.campaignId
				? await tx.query.growthCampaign.findFirst({
						where: { id: { eq: current.campaignId } },
					})
				: undefined;
			step = current.sequenceStep + 1;
			if (body.confirmsAttempt) {
				const open = await tx.query.growthSend.findFirst({
					where: {
						id: { eq: body.confirmsAttempt },
						idempotencyKey: { eq: sendKey(current, step) },
						messageId: { isNull: true },
					},
				});
				if (!open) {
					throw new HTTPException(409, {
						message:
							"That send is no longer the open one at this step. Reload and try again.",
					});
				}
				const note = await tx.query.growthTouch.findFirst({
					where: { eventId: { eq: unconfirmedSendRef(open.id) } },
				});
				const sentTo = note?.contactEmail ?? body.sentTo;
				if (!sentTo) {
					throw new HTTPException(409, {
						message:
							'The address that send went to was not kept. Look it up where it was sent from; if it is the current contact, use "Mark as sent elsewhere".',
					});
				}
				contactEmail = sentTo;
				confirmed = open.id;
			} else if (body.seen) {
				if (
					body.seen.step !== step ||
					body.seen.campaignId !== current.campaignId
				) {
					throw new HTTPException(409, {
						message:
							"This target moved to another step or campaign after you opened it, so nothing was logged. Mark it again only if the email belongs to the step shown now.",
					});
				}
				if (body.seen.contactEmail !== current.contactEmail) {
					throw new HTTPException(409, {
						message:
							"The contact of this target changed after you opened it, so nothing was logged. Mark it again only if the email went to the address shown now.",
					});
				}
			}
			set = sentUpdate(current, campaign?.sequence ?? [], now);
		} else if (body.kind === "reply") {
			set = {
				repliedAt: current.repliedAt ?? now,
				status: ["new", "contacted", "unresponsive"].includes(current.status)
					? "replied"
					: current.status,
				nextFollowUpAt: null,
			};
		}
		await tx.insert(tables.growthTouch).values({
			prospectId: id,
			kind: body.kind,
			step,
			subject: body.subject ?? null,
			body: body.body ?? null,
			authorEmail: c.get("user")?.email ?? null,
			contactEmail,
		});
		if (confirmed) {
			// Settled, so no retry can take the attempt for an open one.
			await tx
				.update(tables.growthSend)
				.set({ messageId: `confirmed:${confirmed}` })
				.where(eq(tables.growthSend.id, confirmed));
		} else if (step !== null) {
			// The step is done, so an attempt left open at it is closed: without
			// its key nothing finds it again. Only for a page that says which step
			// it showed. Its note still says where it may have gone.
			if (body.seen) {
				await tx
					.update(tables.growthSend)
					.set({ idempotencyKey: null })
					.where(
						and(
							eq(tables.growthSend.idempotencyKey, sendKey(current, step)),
							isNull(tables.growthSend.messageId),
						),
					);
			}
			await tx.insert(tables.growthSend).values({
				prospectId: id,
				campaignId: current.campaignId,
				mode: "manual",
				step,
			});
		}
		if (Object.keys(set).length === 0) {
			return current;
		}
		const [updated] = await tx
			.update(tables.growthProspect)
			.set(set)
			.where(eq(tables.growthProspect.id, id))
			.returning();
		return updated!;
	});
	return c.json(serializeProspect(row));
});

// ------------------------------------------------------------ sending

const mailConfig = createRoute({
	method: "get",
	path: "/growth/mail",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							mode: z.enum(["live", "dry_run"]),
							from: z.string().nullable(),
							replyTo: z.string().nullable(),
							dailyLimit: z.number(),
							sentToday: z.number(),
							problem: z.string().nullable(),
							// Set when no live send may go out, on either route.
							mailboxProblem: z.string().nullable(),
						})
						.openapi({}),
				},
			},
			description: "How outreach email is sent, and today's usage.",
		},
	},
});

/**
 * Why no live Growth email may go out, on either route: with no Gmail mailbox
 * connected, the send guard has no recent mail to check.
 */
async function mailboxProblem(): Promise<string | null> {
	if (growthMailConfig().mode === "dry_run") {
		return null;
	}
	const connected = await db.query.crmIntegration.findFirst({
		columns: { id: true },
		where: { provider: "gmail" },
	});
	return connected
		? null
		: "Growth emails need a connected Gmail mailbox: without one, recent mail with this contact cannot be checked. Connect a mailbox in the CRM settings first.";
}

/** A missing requirement, not a guard warning: no override lifts it. */
async function refuseWithoutMailbox(): Promise<void> {
	const problem = await mailboxProblem();
	if (problem) {
		throw new HTTPException(409, { message: problem });
	}
}

// Every growth email that really goes out counts, Resend or Gmail.
function liveSendsSince(now: Date) {
	return and(
		inArray(tables.growthSend.mode, ["live", "gmail"]),
		gte(tables.growthSend.attemptedAt, startOfUtcDay(now)),
	);
}

/** Sends today, including reserved ones not confirmed yet. */
async function liveSendsToday(now: Date): Promise<number> {
	const [row] = await db
		.select({ n: count() })
		.from(tables.growthSend)
		.where(liveSendsSince(now));
	return row?.n ?? 0;
}

// One Resend idempotency key per prospect, campaign and step: a double click
// or a retry mails once, and a move to another campaign starts fresh keys.
function sendKey(
	prospect: Pick<ProspectRow, "id" | "campaignId">,
	step: number,
): string {
	return `growth-${prospect.id}-${prospect.campaignId ?? "none"}-step-${step}`;
}

// A Gmail send answers within its request timeout; a lock older than this
// belongs to an attempt that ended without confirming.
const GMAIL_LOCK_STALE_MS = 60_000;
const GMAIL_SENT_FOLDER = "the Sent folder of the CRM mailbox it was sent from";

/** Only a stale lock may go, never one a concurrent send just took. */
function refuseGmailInProgress(lock: { createdAt: Date }): void {
	if (lock.createdAt.getTime() > Date.now() - GMAIL_LOCK_STALE_MS) {
		throw new HTTPException(409, {
			message:
				"A send at this step started less than a minute ago. Try again in a minute.",
		});
	}
}

/**
 * A send at this step got no clear answer: just now (502) or earlier (428).
 * The admin's answer names the attempt, so it cannot settle a newer one.
 */
class UnconfirmedAttemptError extends HTTPException {
	public constructor(
		public readonly attemptId: string,
		message: string,
		public readonly code: 428 | 502 = 428,
		// Where the attempt went, when this request made it.
		public readonly sentTo?: string,
	) {
		super(code, { message });
	}
}

/**
 * Refuses a send whose target was edited, closed, contacted or moved since it
 * was read. In a transaction the target stays locked until it ends.
 */
async function refuseIfChanged(
	read: ProspectRow,
	tx?: GrowthTx,
): Promise<ProspectRow> {
	const [current] = tx
		? await tx
				.select()
				.from(tables.growthProspect)
				.where(eq(tables.growthProspect.id, read.id))
				.for("update")
		: [await loadProspect(read.id)];
	if (!current) {
		throw new HTTPException(404, { message: "Prospect not found" });
	}
	if (current.status !== read.status) {
		throw new HTTPException(409, {
			message: `This target is ${current.status} now, so nothing was sent.`,
		});
	}
	if (
		current.contactEmail !== read.contactEmail ||
		current.sequenceStep !== read.sequenceStep ||
		current.campaignId !== read.campaignId
	) {
		throw new HTTPException(409, {
			message:
				"This target changed since you opened it, so nothing was sent. Reload and try again.",
		});
	}
	return current;
}

interface SendReservation {
	id: string;
	// False when an earlier attempt for this step holds the slot.
	owner: boolean;
	// Whether the attempt went to the current contact: a retry only knows that
	// while nobody has edited the target since.
	sameContact: boolean;
	messageId: string | null;
}

/**
 * Takes a slot under the daily cap before Resend is called. A retry of a step
 * whose earlier attempt timed out reuses that attempt's slot and key, within
 * Resend's idempotency window; after it, only "send anyway" replaces it.
 */
async function reserveLiveSend(
	prospect: ProspectRow,
	step: number,
	idempotencyKey: string,
	dailyLimit: number,
	now: Date,
	replacesAttempt: string | undefined,
): Promise<SendReservation> {
	return await db.transaction(async (tx) => {
		const current = await refuseIfChanged(prospect, tx);
		await lockSetting(tx, SEND_CAP_SETTING_ID);
		const existing = await tx.query.growthSend.findFirst({
			where: { idempotencyKey: { eq: idempotencyKey } },
		});
		const sameContact = !existing || current.updatedAt < existing.createdAt;
		const refuseOverCap = async () => {
			const [used] = await tx
				.select({ n: count() })
				.from(tables.growthSend)
				.where(liveSendsSince(now));
			if ((used?.n ?? 0) >= dailyLimit) {
				throw new HTTPException(429, {
					message: `Today's limit of ${dailyLimit} outreach emails is reached.`,
				});
			}
		};
		if (existing?.messageId) {
			return {
				id: existing.id,
				owner: false,
				sameContact,
				messageId: existing.messageId,
			};
		}
		// Resend's key cannot catch an attempt that went through Gmail.
		const viaGmail = existing?.mode === "gmail";
		if (
			existing &&
			!viaGmail &&
			now.getTime() - existing.createdAt.getTime() <= REPLAY_WINDOW_MS
		) {
			// A retry on a later day takes a slot under that day's cap.
			if (existing.attemptedAt < startOfUtcDay(now)) {
				await refuseOverCap();
				await tx
					.update(tables.growthSend)
					.set({ attemptedAt: now })
					.where(eq(tables.growthSend.id, existing.id));
			}
			return { id: existing.id, owner: false, sameContact, messageId: null };
		}
		if (existing) {
			if (existing.id !== replacesAttempt) {
				throw new UnconfirmedAttemptError(
					existing.id,
					viaGmail
						? `An earlier send at this step was not confirmed. Check ${GMAIL_SENT_FOLDER}: if it went out, confirm that; if not, send anyway.`
						: "An attempt at this step more than a day ago may have been delivered. Check the Resend logs: if it went out, confirm that; if not, send anyway.",
				);
			}
			if (viaGmail) {
				refuseGmailInProgress(existing);
			}
			// The admin checked: the old attempt never went out.
			await tx
				.delete(tables.growthSend)
				.where(eq(tables.growthSend.id, existing.id));
		}
		await refuseOverCap();
		const [row] = await tx
			.insert(tables.growthSend)
			.values({
				prospectId: prospect.id,
				campaignId: prospect.campaignId,
				mode: "live",
				step,
				idempotencyKey,
			})
			.returning({ id: tables.growthSend.id });
		return { id: row!.id, owner: true, sameContact: true, messageId: null };
	});
}

interface Delivery {
	mode: "live" | "dry_run" | "gmail";
	// The ledger row that held the slot; null for a dry run.
	sendId: string | null;
	// Resend id, or `gmail:<id>` for a CRM mailbox send.
	messageId: string | null;
	gmailId: string | null;
	mailbox: string | null;
	threadId: string | null;
}

interface DeliveryInput {
	prospect: ProspectRow;
	to: string;
	step: number;
	idempotencyKey: string;
	subject: string;
	text: string;
	// The unconfirmed attempt the admin checked: it never went out.
	replacesAttempt: string | undefined;
}

// Without the note, only this answer still knows the address (`sentTo`).
const CONFIRM_HERE =
	'If it went out, press "It went out" on this message: later the address is no longer known.';
const ADDRESS_LOST =
	"This target was edited after the first attempt, so the address it went to is not known.";

function unconfirmedSendRef(sendId: string): string {
	return `unconfirmed-send:${sendId}`;
}

/**
 * Keeps the address of a send that got no clear answer, so confirming it
 * later credits the right person even when the target's address has changed.
 * A retry keeps the first attempt's note, and saves a lost one only while the
 * contact is still the same. False when there is none; the caller then says so.
 */
async function noteUnconfirmedSend(
	input: DeliveryInput,
	sendId: string,
	sameContact: boolean,
): Promise<boolean> {
	const eventId = unconfirmedSendRef(sendId);
	try {
		const note = await db.query.growthTouch.findFirst({
			columns: { id: true },
			where: { eventId: { eq: eventId } },
		});
		if (note || !sameContact) {
			return note !== undefined;
		}
		await db.insert(tables.growthTouch).values({
			prospectId: input.prospect.id,
			kind: "note",
			step: input.step,
			subject: `Send not confirmed: ${input.subject}`,
			body: `The email to ${input.to} may have gone out.`,
			eventId,
			contactEmail: input.to,
		});
		return true;
	} catch (error) {
		logger.error("Unconfirmed outreach send could not be noted", {
			prospectId: input.prospect.id,
			error: errorClass(error),
		});
		return false;
	}
}

/** A first touch to a cold prospect, through Growth Resend. */
async function deliverViaResend(
	input: DeliveryInput & { now: Date; replyTo: string },
): Promise<Delivery> {
	const config = growthMailConfig();
	const reservation =
		config.mode === "live" && !config.problem
			? await reserveLiveSend(
					input.prospect,
					input.step,
					input.idempotencyKey,
					config.dailyLimit,
					input.now,
					input.replacesAttempt,
				)
			: null;
	if (reservation?.messageId) {
		throw new HTTPException(409, { message: "This step was already sent." });
	}
	try {
		const sent = await sendOutreachEmail({
			to: input.to,
			subject: input.subject,
			text: input.text,
			replyTo: input.replyTo,
			prospectId: input.prospect.id,
			idempotencyKey: input.idempotencyKey,
		});
		return {
			...sent,
			sendId: reservation?.id ?? null,
			gmailId: null,
			mailbox: null,
			threadId: null,
		};
	} catch (error) {
		const delivered =
			error instanceof OutreachSendError ? error.delivered : "unknown";
		// A definite rejection frees the slot. When Resend may have taken the
		// email, the slot stays taken and a retry reuses it with the same key.
		if (reservation?.owner && delivered === "no") {
			await db
				.delete(tables.growthSend)
				.where(
					and(
						eq(tables.growthSend.id, reservation.id),
						isNull(tables.growthSend.messageId),
					),
				);
		}
		const noted =
			reservation && delivered === "unknown"
				? await noteUnconfirmedSend(
						input,
						reservation.id,
						reservation.sameContact,
					)
				: true;
		if (error instanceof OutreachSendError) {
			if (reservation && delivered === "unknown") {
				const sentTo = reservation.sameContact ? input.to : undefined;
				throw new UnconfirmedAttemptError(
					reservation.id,
					`${error.message} If it went out, confirm that. Send again to retry; this step still goes out only once.${noted ? "" : `${notRecorded("the Resend logs")} ${sentTo ? CONFIRM_HERE : ADDRESS_LOST}`}`,
					502,
					sentTo,
				);
			}
			throw new AdminOnlyHTTPException(error.status, {
				message: error.message,
			});
		}
		throw error;
	}
}

/**
 * Outreach to a company already in the CRM, from a CRM Gmail mailbox, so the
 * Sent copy, threading and the account's activity feed stay intact.
 */
async function deliverViaGmail(
	input: DeliveryInput & {
		account: OutreachAccount;
		integrationId: string | undefined;
		userId: string | null;
	},
): Promise<Delivery> {
	const config = growthMailConfig();
	if (isReservedEmailAddress(input.to)) {
		throw new HTTPException(400, { message: reservedAddressMessage(input.to) });
	}
	// Dry run sends nothing on any route.
	if (config.mode === "dry_run") {
		return {
			mode: "dry_run",
			sendId: null,
			messageId: null,
			gmailId: null,
			mailbox: null,
			threadId: null,
		};
	}
	const mailbox = input.integrationId
		? await db.query.crmIntegration.findFirst({
				where: { id: input.integrationId, provider: "gmail" },
			})
		: await sharedMailbox(salesAddress());
	if (!mailbox) {
		throw new HTTPException(409, {
			message: `${input.account.name} is already in the CRM, so this email goes out from a CRM mailbox, never Growth Resend. Share ${salesAddress()} in CRM settings first.`,
		});
	}
	if (!input.userId || !canUseMailbox(mailbox, input.userId)) {
		throw new HTTPException(403, {
			message: `${mailbox.accountEmail} is a private mailbox. Ask its owner to share it or connect your own.`,
		});
	}
	// Sequence mail keeps its opt-out on every route. Built first, so a failure
	// here leaves the step free.
	const optOut = outreachOptOut(input.to);
	// Gmail has no idempotency key, so the ledger row is the lock: one send
	// per step, whoever clicks. It also takes a slot under the daily cap.
	const reserved = await db.transaction(async (tx) => {
		await refuseIfChanged(input.prospect, tx);
		await lockSetting(tx, SEND_CAP_SETTING_ID);
		const existing = await tx.query.growthSend.findFirst({
			where: { idempotencyKey: { eq: input.idempotencyKey } },
		});
		if (existing?.messageId) {
			throw new HTTPException(409, { message: "This step was already sent." });
		}
		if (existing) {
			if (existing.id !== input.replacesAttempt) {
				// The earlier attempt may predate the move into the CRM and have
				// gone through Resend, or have used another mailbox than this one,
				// so no mailbox is named.
				const where =
					existing.mode === "live" ? "the Resend logs" : GMAIL_SENT_FOLDER;
				throw new UnconfirmedAttemptError(
					existing.id,
					`An earlier send at this step was not confirmed. Check ${where}: if it went out, confirm that; if not, send anyway.`,
				);
			}
			refuseGmailInProgress(existing);
			await tx
				.delete(tables.growthSend)
				.where(eq(tables.growthSend.id, existing.id));
		}
		const [used] = await tx
			.select({ n: count() })
			.from(tables.growthSend)
			.where(liveSendsSince(new Date()));
		if ((used?.n ?? 0) >= config.dailyLimit) {
			throw new HTTPException(429, {
				message: `Today's limit of ${config.dailyLimit} outreach emails is reached.`,
			});
		}
		const [row] = await tx
			.insert(tables.growthSend)
			.values({
				prospectId: input.prospect.id,
				campaignId: input.prospect.campaignId,
				mode: "gmail",
				step: input.step,
				idempotencyKey: input.idempotencyKey,
			})
			.returning({ id: tables.growthSend.id });
		return row!;
	});
	try {
		const sent = await sendGmail(mailbox, {
			from: { email: mailbox.accountEmail, name: mailbox.displayName },
			to: [{ email: input.to.toLowerCase(), name: input.prospect.contactName }],
			cc: [],
			subject: input.subject,
			text: `${input.text.trimEnd()}${optOut.footer}`,
			headers: optOut.headers,
		});
		return {
			mode: "gmail",
			sendId: reserved.id,
			messageId: `${GMAIL_SENT_REF}${sent.id}`,
			gmailId: sent.id,
			mailbox: mailbox.accountEmail,
			threadId: sent.threadId,
		};
	} catch (error) {
		// Refused, or never handed to Gmail: nothing went out and the step is
		// free again. Without a clear answer the lock stays: the email may have
		// been sent.
		if (error instanceof GmailSendUnconfirmedError) {
			const noted = await noteUnconfirmedSend(input, reserved.id, true);
			throw new UnconfirmedAttemptError(
				reserved.id,
				noted
					? error.message
					: `${error.message}${notRecorded(`the Sent folder of ${mailbox.accountEmail}`)} A second click at this step sends nothing. ${CONFIRM_HERE} If not, "Send anyway".`,
				502,
				input.to,
			);
		}
		await db
			.delete(tables.growthSend)
			.where(eq(tables.growthSend.id, reserved.id));
		throw error;
	}
}

adminGrowth.openapi(mailConfig, async (c) => {
	const config = growthMailConfig();
	return c.json({
		...config,
		mailboxProblem: await mailboxProblem(),
		replyTo: config.replyTo ?? c.get("user")?.email ?? null,
		sentToday: await liveSendsToday(new Date()),
	});
});

const unconfirmedAttemptSchema = <Status extends 428 | 502>(status: Status) =>
	z
		.object({
			error: z.literal(true),
			status: z.literal(status),
			message: z.string(),
			attemptId: z.string(),
		})
		.openapi({});

const sendEmail = createRoute({
	method: "post",
	path: "/growth/prospects/{id}/send",
	request: {
		params: idParam,
		body: {
			content: {
				"application/json": {
					schema: z
						.object({
							subject: z
								.string()
								.trim()
								.min(1)
								.max(200)
								.regex(/^[^\r\n]*$/, "The subject must be one line"),
							body: z.string().trim().min(1).max(10_000),
							// The step the sender saw, so a stale panel cannot send one
							// step's copy as the next step.
							step: z.number().int().min(1),
							// The unconfirmed attempt (the 428's attemptId) to send again,
							// once the admin checked it never went out.
							replacesAttempt: z.string().min(1).optional(),
							// CRM mailbox for a prospect already in the CRM; defaults to
							// the shared inbox replies go to.
							integrationId: z.string().min(1).optional(),
							...sendGuardFields,
						})
						// No Bcc or other unknown recipient field slips past the guard.
						.strict(),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							prospect: prospectSchema,
							mode: z.enum(["live", "dry_run", "gmail"]),
							messageId: z.string().nullable(),
							// Set when the email went out but its CRM entry failed.
							warning: z.string().nullable(),
						})
						.openapi({}),
				},
			},
			description:
				"Email sent (Resend for cold prospects, a CRM Gmail mailbox for existing leads, or recorded in dry-run mode) and the sequence advanced.",
		},
		502: {
			content: {
				"application/json": {
					schema: unconfirmedAttemptSchema(502).extend({
						sentTo: z.string().optional(),
					}),
				},
			},
			description:
				"This attempt may have gone out. Confirm it (`confirmsAttempt` and `sentTo` on a touch), or send again.",
		},
		428: {
			content: {
				"application/json": { schema: unconfirmedAttemptSchema(428) },
			},
			description:
				"An earlier attempt at this step may have gone out. Confirm it (`confirmsAttempt` on a touch) or replace it (`replacesAttempt`).",
		},
	},
});

adminGrowth.openapi(sendEmail, async (c) => {
	const { id } = c.req.valid("param");
	const body = c.req.valid("json");
	const user = c.get("user");
	const prospect = await loadProspect(id);
	const now = new Date();
	if (!prospect.contactEmail) {
		throw new HTTPException(400, { message: "Add a contact email first." });
	}
	if (isClosed(prospect.status)) {
		throw new HTTPException(409, {
			message: `This target is ${prospect.status}; no more emails go to it.`,
		});
	}
	if (body.step !== prospect.sequenceStep + 1) {
		throw new HTTPException(409, {
			message: "This target changed since you opened it. Reload and try again.",
		});
	}
	const unfilled = /\{\{\s*\w+\s*\}\}/.exec(`${body.subject}\n${body.body}`);
	if (unfilled) {
		throw new HTTPException(400, {
			message: `Fill in ${unfilled[0]} before sending.`,
		});
	}
	if (await isEmailSuppressed(prospect.contactEmail, OUTREACH_EMAIL_CATEGORY)) {
		await db.transaction(async (tx) => {
			await tx
				.update(tables.growthProspect)
				.set({ status: "unsubscribed", nextFollowUpAt: null })
				.where(eq(tables.growthProspect.id, id));
			await tx.insert(tables.growthTouch).values({
				prospectId: id,
				kind: "status",
				subject: `${prospect.status} → unsubscribed`,
				body: "The address is on the unsubscribe list.",
				authorEmail: user?.email ?? null,
			});
		});
		throw new HTTPException(409, {
			message: "This address unsubscribed; it was marked unsubscribed.",
		});
	}
	await refuseWithoutMailbox();
	// A reply that already reached the shared inbox stops the sequence first,
	// and the guard below then refuses the send.
	await syncGrowthReplies({ prospectIds: [id] });
	// The sync may have moved the target on (a reply, a bounce): never send
	// on the earlier read.
	await refuseIfChanged(prospect);
	const contactEmail = prospect.contactEmail;
	// The prospect's own CRM account and the account its address belongs to:
	// both are checked, and the first one gets the CRM mail.
	const accounts = await resolveOutreachAccounts(
		contactEmail,
		prospect.crmAccountId,
		now,
	);
	const account = accounts[0] ?? null;
	const shown = draftShownFromToken(body.draftToken);
	// Locked per contact and account, so two sends to one person cannot both
	// pass the guard before either is recorded.
	const outcome = await withOutreachLock(
		[contactEmail],
		accounts.map((a) => a.id),
		async (renewLock) => {
			await enforceSendGuard({
				recipients: [contactEmail],
				accounts,
				purpose: "outreach",
				shown,
				override: body.override,
				actorEmail: user?.email ?? null,
				channel: account
					? "Growth outreach through a CRM mailbox"
					: "Growth outreach through Resend",
				noteOn: { prospectId: id },
			});
			await renewLock();
			// The checks take a while; a colleague may have edited the target or
			// disconnected the last mailbox.
			await refuseWithoutMailbox();
			await refuseIfChanged(prospect);
			const step = prospect.sequenceStep + 1;
			// Same key for the same step, so a double click or a retry mails once.
			const idempotencyKey = sendKey(prospect, step);
			const delivery = {
				prospect,
				to: contactEmail,
				step,
				idempotencyKey,
				subject: body.subject,
				text: body.body,
				replacesAttempt: body.replacesAttempt,
			};
			// Existing leads and customers hear from a CRM mailbox, which keeps the
			// thread and a Sent copy; Growth Resend is for cold first touches only.
			const sent = account
				? await deliverViaGmail({
						...delivery,
						account,
						integrationId: body.integrationId,
						userId: user?.id ?? null,
					})
				: await deliverViaResend({
						...delivery,
						now,
						replyTo: user?.email ?? "contact@llmgateway.io",
					});
			const record = async () =>
				await db.transaction(async (tx) => {
					// The prospect is locked before the ledger row, the same order a
					// prospect delete takes them in, so the two cannot deadlock.
					const [current] = await tx
						.select()
						.from(tables.growthProspect)
						.where(eq(tables.growthProspect.id, id))
						.for("update");
					const reserved = sent.sendId
						? await tx.query.growthSend.findFirst({
								where: { id: { eq: sent.sendId } },
							})
						: undefined;
					// A mark by hand closed the attempt meanwhile and has its own row.
					const markedByHand = reserved?.idempotencyKey === null;
					if (markedByHand) {
						logger.warn("Outreach email accepted after a mark by hand", {
							prospectId: id,
							messageId: sent.messageId,
						});
					}
					// Every other accepted email stays on the ledger, whatever happened
					// to the prospect meanwhile.
					if (sent.mode !== "dry_run" && !markedByHand) {
						await tx
							.insert(tables.growthSend)
							.values({
								prospectId: current ? id : null,
								campaignId: prospect.campaignId,
								mode: sent.mode,
								step,
								idempotencyKey,
								messageId: sent.messageId,
							})
							// attemptedAt stays as reserved: a later retry may have moved it
							// to a newer day, and this request's time must not undo that.
							.onConflictDoUpdate({
								target: tables.growthSend.idempotencyKey,
								set: { messageId: sent.messageId },
							});
					}
					// Deleted meanwhile, or a concurrent request already recorded this
					// step (Resend's key kept it to one email).
					if (!current || current.sequenceStep !== prospect.sequenceStep) {
						return { row: current ?? null, recorded: false, moved: false };
					}
					// Moved to another campaign during the send: the email belongs to
					// the old sequence, so it is logged without advancing the new one.
					const moved = current.campaignId !== prospect.campaignId;
					if (sent.mode === "dry_run") {
						await tx.insert(tables.growthSend).values({
							prospectId: id,
							campaignId: prospect.campaignId,
							mode: "dry_run",
							step,
						});
					}
					await tx
						.insert(tables.growthTouch)
						.values({
							prospectId: id,
							kind: "sent",
							step,
							subject: body.subject,
							body: body.body,
							authorEmail: user?.email ?? null,
							messageId: sent.messageId,
							mailbox: sent.mailbox,
							threadId: sent.threadId,
							contactEmail,
						})
						.onConflictDoNothing();
					if (moved) {
						const [updated] = await tx
							.update(tables.growthProspect)
							.set({ lastContactedAt: now })
							.where(eq(tables.growthProspect.id, id))
							.returning();
						return { row: updated!, recorded: false, moved: true };
					}
					const campaign = current.campaignId
						? await tx.query.growthCampaign.findFirst({
								where: { id: { eq: current.campaignId } },
							})
						: undefined;
					// From the locked row: a reply, bounce or unsubscribe recorded during
					// the send keeps its status and its cleared follow-up.
					const [updated] = await tx
						.update(tables.growthProspect)
						.set(sentUpdate(current, campaign?.sequence ?? [], now))
						.where(eq(tables.growthProspect.id, id))
						.returning();
					return { row: updated!, recorded: true, moved: false };
				});
			let result: Awaited<ReturnType<typeof record>>;
			try {
				result = await record();
			} catch (error) {
				// The email is out; keep its id so the send can be traced and the
				// webhook still matches events through the prospect tag.
				logger.error("Outreach email sent but not recorded", {
					prospectId: id,
					messageId: sent.messageId,
					error: errorClass(error),
				});
				throw error;
			}
			let warning: string | null = null;
			if (account && sent.mailbox && sent.gmailId) {
				try {
					await logCrmMail({
						accountId: account.id,
						mailbox: sent.mailbox,
						messageId: sent.gmailId,
						to: [{ email: contactEmail.toLowerCase(), name: null }],
						subject: body.subject,
						text: body.body,
						reply: false,
						authorEmail: user?.email ?? null,
					});
				} catch (error) {
					// The email is out and on the prospect; a retry would be refused,
					// so only the CRM feed entry is missing.
					warning = SENT_NOT_LOGGED;
					logger.error(
						"Outreach email sent but not logged on its CRM account",
						{
							prospectId: id,
							messageId: sent.messageId,
							error: errorClass(error),
						},
					);
				}
			}
			return { sent, result, warning };
		},
	).catch((error: unknown) => {
		if (error instanceof UnconfirmedAttemptError) {
			return error;
		}
		throw error;
	});
	if (outcome instanceof UnconfirmedAttemptError) {
		const { code, message, attemptId, sentTo } = outcome;
		if (code === 502) {
			logger.error("Outreach email not confirmed", {
				prospectId: id,
				attemptId,
			});
		}
		return code === 502
			? c.json(
					{
						error: true,
						status: code,
						message,
						attemptId,
						sentTo,
					},
					code,
				)
			: c.json({ error: true, status: code, message, attemptId }, code);
	}
	const { sent, result, warning } = outcome;
	if (!result.row) {
		throw new HTTPException(409, {
			message:
				sent.mode !== "dry_run"
					? "The email went out, but the target was deleted meanwhile."
					: "The target was deleted meanwhile.",
		});
	}
	if (result.moved) {
		throw new HTTPException(409, {
			message: `The email ${sent.mode === "dry_run" ? "was recorded" : "went out"}, but the target moved to another campaign meanwhile, so that sequence did not advance.`,
		});
	}
	if (!result.recorded) {
		throw new HTTPException(409, { message: "This step was already sent." });
	}
	return c.json(
		{
			prospect: serializeProspect(result.row),
			mode: sent.mode,
			messageId: sent.messageId,
			warning,
		},
		200,
	);
});

const promoteProspect = createRoute({
	method: "post",
	path: "/growth/prospects/{id}/promote",
	request: { params: idParam },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ crmAccountId: z.string() }).openapi({}),
				},
			},
			description: "Prospect added to the enterprise CRM as a lead.",
		},
	},
});

adminGrowth.openapi(promoteProspect, async (c) => {
	const { id } = c.req.valid("param");
	const prospect = await loadProspect(id);
	const crmAccountId = await promoteProspectToCrm(
		prospect,
		prospect.ownerEmail ?? c.get("user")?.email ?? null,
		{ mustLink: true },
	);
	if (!crmAccountId) {
		throw new HTTPException(400, {
			message:
				"Add a work email or the company's homepage URL before promoting.",
		});
	}
	return c.json({ crmAccountId });
});

const syncReplies = createRoute({
	method: "post",
	path: "/growth/replies/sync",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							checked: z.number(),
							matched: z.number(),
							bounced: z.number(),
							// Auto-replies noted on their prospects, not counted.
							autoReplies: z.number(),
							errors: z.array(
								z.object({ mailbox: z.string(), message: z.string() }),
							),
						})
						.openapi({}),
				},
			},
			description:
				"Replies from contacted prospects found in the CRM mailboxes: each is marked replied, its sequence stopped and the reply logged on its CRM account.",
		},
	},
});

adminGrowth.openapi(syncReplies, async (c) => {
	return c.json(await syncGrowthReplies());
});
