import { OpenAPIHono } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { createRoute } from "@/utils/create-route.js";

import { logAuditEvent } from "@llmgateway/audit";
import {
	and,
	apiKeyPeriodDurationUnits,
	cdb,
	eq,
	MAX_MODEL_BUDGETS,
	readScopedBudgets,
	scopedBudgetWindow,
	tables,
	withScopedBudgetLock,
	type BudgetKey,
} from "@llmgateway/db";
import {
	isLiveMapping,
	models,
	type ModelDefinition,
} from "@llmgateway/models";
import { isOrganizationAdmin } from "@llmgateway/shared/organization-roles";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

function assertScopedWritesEnabled() {
	if (process.env.API_KEY_SCOPED_BUDGETS_ENABLED !== "true") {
		throw new HTTPException(503, {
			message: "Scoped budget writes are not enabled for this deployment",
		});
	}
}

export async function rejectMisplacedBudgets(c: Context<ServerTypes>) {
	if ("scopedBudgets" in (await c.req.json<Record<string, unknown>>())) {
		throw new HTTPException(400, {
			message: "Use the scoped key creation endpoint for scoped budgets",
		});
	}
}

const amount = z
	.string()
	.max(25)
	.regex(/^\d{1,12}(?:\.\d{1,12})?$/);
const period = z.enum(apiKeyPeriodDurationUnits).nullable().optional();
const tagName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);
const modelId = z.string().min(1).max(160);
const modelBudget = z.strictObject({
	model: modelId,
	usageLimit: amount,
	period,
	backupModel: modelId.optional(),
});

export const scopedBudgetsSchema = z
	.strictObject({
		tag: z
			.strictObject({ name: tagName, usageLimit: amount, period })
			.optional(),
		models: z.array(modelBudget).min(1).max(MAX_MODEL_BUDGETS).optional(),
	})
	.refine(
		(value) => value.tag || value.models,
		"Specify a tag or model budgets",
	);

export type ScopedBudgetInput = z.infer<typeof scopedBudgetsSchema>;

function validateModels(entries: NonNullable<ScopedBudgetInput["models"]>) {
	const byId = new Map(entries.map((entry) => [entry.model, entry]));
	if (byId.size !== entries.length) {
		throw new HTTPException(400, { message: "Duplicate model budget" });
	}
	for (const { model, backupModel } of entries) {
		const definition: ModelDefinition | undefined = models.find(
			(entry) => entry.id === model,
		);
		if (
			!definition ||
			model.includes("/") ||
			["auto", "smart", "custom"].includes(model) ||
			!(definition.output ?? ["text"]).some(
				(format) => format === "text" || format === "image",
			) ||
			!definition.providers.some(
				(mapping) => isLiveMapping(mapping) && !mapping.realtime,
			)
		) {
			throw new HTTPException(400, {
				message: "Use a live, canonical chat model ID",
			});
		}
		if (
			backupModel &&
			(!byId.has(backupModel) || byId.get(backupModel)?.backupModel)
		) {
			throw new HTTPException(400, {
				message: "The backup must have its own budget and no further backup",
			});
		}
	}
}

export async function insertBudgetedKey(
	key: typeof tables.apiKey.$inferInsert,
	organization: { id: string; kind: string },
	role: Parameters<typeof isOrganizationAdmin>[0],
	budgets?: ScopedBudgetInput,
) {
	if (!budgets) {
		return await cdb.insert(tables.apiKey).values(key).returning();
	}
	if (!isOrganizationAdmin(role) || organization.kind !== "default") {
		throw new HTTPException(403, {
			message:
				"Only organization owners and admins can assign scoped budgets in a standard organization",
		});
	}
	assertScopedWritesEnabled();
	const { tag, models: entries = [] } = budgets;
	validateModels(entries);
	const organizationId = organization.id;
	return await withScopedBudgetLock(organizationId, async (tx) => {
		if (tag) {
			const existing = await tx.query.scopedBudget.findFirst({
				where: {
					organizationId: { eq: organizationId },
					apiKeyId: { isNull: true },
					name: { eq: tag.name },
				},
			});
			if (!existing) {
				await tx.insert(tables.scopedBudget).values({ organizationId, ...tag });
			} else if (
				existing.period !== (tag.period ?? null) ||
				!new Decimal(existing.usageLimit).eq(tag.usageLimit)
			) {
				throw new HTTPException(409, {
					message: "Tag already exists with a different limit or period",
				});
			}
		}
		const [created] = await tx
			.insert(tables.apiKey)
			.values({
				...key,
				budgetScopes: {
					tag: tag?.name ?? null,
					models: entries.map(({ model }) => model),
				},
			})
			.returning();
		if (entries.length) {
			await tx.insert(tables.scopedBudget).values(
				entries.map(({ model, ...limits }) => ({
					organizationId,
					apiKeyId: created.id,
					name: model,
					...limits,
				})),
			);
		}
		return [created];
	});
}

const params = z.object({ id: z.string().min(1).max(160) });
const update = z.discriminatedUnion("scope", [
	z.strictObject({
		scope: z.literal("tag"),
		name: tagName,
		usageLimit: amount,
	}),
	z.strictObject({
		scope: z.literal("model"),
		name: modelId,
		usageLimit: amount,
	}),
]);
const responses = {
	200: {
		description: "Current tag and per-model budgets for this key",
		content: {
			"application/json": {
				schema: z.object({
					budgets: z.array(
						z.object({
							scope: z.enum(["tag", "model"]),
							name: z.string(),
							usageLimit: z.string(),
							usage: z.string(),
							period: z.enum(apiKeyPeriodDurationUnits).nullable(),
							resetAt: z.date().nullable(),
							backupModel: z.string().nullable(),
							reservedAt: z.date().nullable(),
						}),
					),
				}),
			},
		},
	},
};

interface Access {
	key: BudgetKey;
	organizationId: string;
	userId: string;
}

async function currentBudgets({ key, organizationId }: Access) {
	const rows = await readScopedBudgets(organizationId, key);
	const now = new Date();
	return {
		budgets: rows.map((row) => {
			const { usage, resetAt, isExpired } = scopedBudgetWindow(row, now);
			return {
				scope: row.apiKeyId === null ? ("tag" as const) : ("model" as const),
				name: row.name,
				usageLimit: row.usageLimit,
				usage,
				period: row.period,
				resetAt,
				backupModel: row.backupModel,
				reservedAt: isExpired ? null : row.reservedAt,
			};
		}),
	};
}

export function scopedBudgetRoutes(
	authorize: (c: Context<ServerTypes>, id: string) => Promise<Access>,
) {
	const routes = new OpenAPIHono<ServerTypes>();
	const path = "/{id}/budgets";
	routes.openapi(
		createRoute({ method: "get", path, request: { params }, responses }),
		async (c) => {
			const access = await authorize(c, c.req.param("id"));
			return c.json(await currentBudgets(access));
		},
	);
	routes.openapi(
		createRoute({
			method: "patch",
			path,
			request: {
				params,
				body: { content: { "application/json": { schema: update } } },
			},
			responses,
		}),
		async (c) => {
			const access = await authorize(c, c.req.param("id"));
			assertScopedWritesEnabled();
			const { organizationId, userId, key } = access;
			const { scope, name, usageLimit } = c.req.valid("json");
			const previous = await withScopedBudgetLock(
				organizationId,
				async (tx) => {
					const rows = await readScopedBudgets(organizationId, key, tx);
					const row = rows.find(
						(entry) =>
							entry.name === name &&
							entry.apiKeyId === (scope === "tag" ? null : key.id),
					);
					if (!row) {
						throw new HTTPException(404, {
							message: "Budget not found on this key",
						});
					}
					await tx
						.update(tables.scopedBudget)
						.set({ usageLimit })
						.where(
							and(
								eq(tables.scopedBudget.organizationId, organizationId),
								eq(tables.scopedBudget.id, row.id),
							),
						);
					return row.usageLimit;
				},
			);
			await logAuditEvent({
				organizationId,
				userId,
				action: "api_key.update_limit",
				resourceType: "api_key",
				resourceId: key.id,
				metadata: { scope, name, usageLimit, previous },
			});
			return c.json(await currentBudgets(access));
		},
	);
	return routes;
}
