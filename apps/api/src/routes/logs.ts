import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { apiKeyScopeFilter } from "@/lib/api-key-scope-filter.js";
import { buildLogErrorFilter } from "@/lib/log-error-filter.js";
import {
	acquireLogQuerySlot,
	withLogQueryLimits,
} from "@/lib/log-query-guard.js";
import {
	getActiveUserOrganizationIds,
	getApiKeyScope,
	getUserProjectIds,
	userHasProjectAccess,
} from "@/utils/authorization.js";
import { createRoute } from "@/utils/create-route.js";
import { scrubMessagesBase64 } from "@/utils/scrub-messages-base64.js";

import {
	and,
	API_ORIGINS,
	asc,
	db,
	desc,
	eq,
	errorDetails,
	LOG_ERROR_CATEGORIES,
	getTableColumns,
	gt,
	gte,
	type InferSelectModel,
	type SQL,
	inArray,
	lt,
	lte,
	or,
	sql,
	tables,
	toolChoice,
	toolResults,
	tools,
	rootModelIdSql,
} from "@llmgateway/db";
import { LOG_ERROR_TYPES } from "@llmgateway/shared";
import { toCustomerLog } from "@llmgateway/shared/customer-log";
import { buildSignedGatewayVideoLogContentUrl } from "@llmgateway/shared/video-access";

import type { ServerTypes } from "@/vars.js";
import type { LogErrorType } from "@llmgateway/shared";

export const logs = new OpenAPIHono<ServerTypes>();

// Admin-only columns are omitted: public log queries never select them.
type LogRecord = Omit<
	InferSelectModel<typeof tables.log>,
	| "internalErrorDetails"
	| "gatewayContentFilterEvaluation"
	| "gatewayContentFilterResponse"
	| "internalContentFilter"
>;

// internalErrorDetails holds the raw upstream error for stealth providers.
// The gateway content filter columns hold our moderation verdicts (scores,
// classifier rules and prompt fingerprints), the admin-set pin and exemption
// state, and whether the filter flagged the request. None may leave the
// internal admin surface, so strip them from the public logs endpoints.
const {
	internalErrorDetails: _internalErrorDetails,
	gatewayContentFilterEvaluation: _gatewayContentFilterEvaluation,
	gatewayContentFilterResponse: _gatewayContentFilterResponse,
	internalContentFilter: _internalContentFilter,
	...publicLogColumns
} = getTableColumns(tables.log);

// Log queries select from `log` alone and names are looked up afterwards by
// primary key: a join would hold a lock on organization/project/api_key for as
// long as the log scan runs, and a schema change queued on one of those tables
// then blocks every query on it.
async function withNames<
	T extends { organizationId: string; projectId: string; apiKeyId: string },
>(
	rows: T[],
): Promise<
	Array<
		T & {
			organizationName: string | null;
			projectName: string | null;
			apiKeyName: string | null;
		}
	>
> {
	if (!rows.length) {
		return [];
	}
	const unique = (values: string[]) => [...new Set(values)];
	const [organizations, projects, apiKeys] = await Promise.all([
		db
			.select({ id: tables.organization.id, name: tables.organization.name })
			.from(tables.organization)
			.where(
				inArray(
					tables.organization.id,
					unique(rows.map((row) => row.organizationId)),
				),
			),
		db
			.select({ id: tables.project.id, name: tables.project.name })
			.from(tables.project)
			.where(
				inArray(tables.project.id, unique(rows.map((row) => row.projectId))),
			),
		db
			.select({ id: tables.apiKey.id, name: tables.apiKey.description })
			.from(tables.apiKey)
			.where(
				inArray(tables.apiKey.id, unique(rows.map((row) => row.apiKeyId))),
			),
	]);
	const organizationNames = new Map(organizations.map((o) => [o.id, o.name]));
	const projectNames = new Map(projects.map((p) => [p.id, p.name]));
	const apiKeyNames = new Map(apiKeys.map((k) => [k.id, k.name]));
	return rows.map((row) => ({
		...row,
		organizationName: organizationNames.get(row.organizationId) ?? null,
		projectName: projectNames.get(row.projectId) ?? null,
		apiKeyName: apiKeyNames.get(row.apiKeyId) ?? null,
	}));
}

const DAY_MS = 24 * 60 * 60 * 1000;
// Filters no index can satisfy: Postgres walks the project's log history in
// created_at order and checks each row, so a rare match scans everything.
// Searches using them are bounded to a date window.
const FILTERED_DEFAULT_WINDOW_DAYS = 7;
const FILTERED_DEFAULT_WINDOW_MS = FILTERED_DEFAULT_WINDOW_DAYS * DAY_MS;
const FILTERED_MAX_WINDOW_DAYS = 31;
const FILTERED_MAX_WINDOW_MS = FILTERED_MAX_WINDOW_DAYS * DAY_MS;
// Filter options come from hourly aggregates over this many days.
const UNIQUE_MODELS_WINDOW_MS = 90 * DAY_MS;

function parseDateParam(value: string | undefined, name: string) {
	if (value === undefined) {
		return undefined;
	}
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) {
		throw new HTTPException(400, { message: `Invalid ${name}` });
	}
	return date;
}

async function enrichLogsWithVideoContentUrls<T extends LogRecord>(
	logEntries: T[],
): Promise<T[]> {
	const hasVideoLogState = (log: T) =>
		log.videoOutputCost !== null ||
		log.videoDownloadCount > 0 ||
		log.lastVideoDownloadedAt !== null;

	return logEntries.map((log) =>
		hasVideoLogState(log) &&
		(log.content !== null || (log.videoOutputCost ?? 0) > 0)
			? { ...log, content: buildSignedGatewayVideoLogContentUrl(log.id) }
			: log,
	);
}

// Use the log schema directly from the database
// Using z.object directly instead of createSelectSchema due to compatibility issues
const logSchema = z.object({
	id: z.string(),
	requestId: z.string(),
	traceId: z.string().nullable().optional(),
	createdAt: z.date(),
	updatedAt: z.date(),
	organizationId: z.string(),
	organizationName: z.string().nullable().optional(),
	projectId: z.string(),
	projectName: z.string().nullable().optional(),
	apiKeyId: z.string(),
	apiKeyName: z.string().nullable().optional(),
	providerKeyId: z.string().nullable().optional(),
	duration: z.number(),
	requestedModel: z.string(),
	requestedProvider: z.string().nullable(),
	usedModel: z.string(),
	usedProvider: z.string(),
	responseSize: z.number(),
	content: z.string().nullable(),
	reasoningContent: z.string().nullable(),
	unifiedFinishReason: z.string().nullable(),
	finishReason: z.string().nullable(),
	promptTokens: z.string().nullable(),
	completionTokens: z.string().nullable(),
	totalTokens: z.string().nullable(),
	reasoningTokens: z.string().nullable(),
	cachedTokens: z.string().nullable().optional(),
	cacheWriteTokens: z.string().nullable().optional(),
	cacheWrite5mTokens: z.string().nullable().optional(),
	cacheWrite1hTokens: z.string().nullable().optional(),
	messages: z.any(),
	temperature: z.number().nullable(),
	maxTokens: z.number().nullable(),
	topP: z.number().nullable(),
	frequencyPenalty: z.number().nullable(),
	presencePenalty: z.number().nullable(),
	reasoningEffort: z.string().nullable(),
	reasoningMaxTokens: z.number().nullable(),
	responseFormat: z.any().nullable(),
	tools: tools.nullable(),
	toolChoice: toolChoice.nullable(),
	toolResults: toolResults.nullable(),
	hasError: z.boolean().nullable(),
	errorDetails: errorDetails.omit({ customerText: true }).nullable(),
	errorCategory: z.enum(LOG_ERROR_CATEGORIES).nullable(),
	cost: z.number().nullable(),
	inputCost: z.number().nullable(),
	outputCost: z.number().nullable(),
	requestCost: z.number().nullable(),
	cachedInputCost: z.number().nullable().optional(),
	cacheWriteInputCost: z.number().nullable().optional(),
	webSearchCost: z.number().nullable().optional(),
	webSearchEngine: z.string().nullable().optional(),
	webSearchType: z.enum(["native", "gateway"]).nullable().optional(),
	webSearchCount: z.number().nullable().optional(),
	contentFilterCost: z.number().nullable().optional(),
	imageInputTokens: z.string().nullable(),
	audioInputTokens: z.string().nullable(),
	audioOutputTokens: z.string().nullable(),
	imageOutputTokens: z.string().nullable(),
	imageInputCost: z.number().nullable(),
	audioInputCost: z.number().nullable(),
	audioOutputCost: z.number().nullable(),
	imageOutputCost: z.number().nullable(),
	videoOutputCost: z.number().nullable(),
	videoDownloadCount: z.number().nullable(),
	lastVideoDownloadedAt: z.date().nullable(),
	estimatedCost: z.boolean().nullable(),
	canceled: z.boolean().nullable(),
	streamed: z.boolean().nullable(),
	cached: z.boolean().nullable(),
	customHeaders: z.any().nullable(),
	mode: z.enum(["api-keys", "credits", "hybrid"]),
	usedMode: z.enum(["api-keys", "credits"]),
	apiOrigin: z.enum(API_ORIGINS).nullable(),
	source: z.string().nullable(),
	sessionId: z.string().nullable().optional(),
	promptId: z.string().nullable().optional(),
	promptVersion: z.number().nullable().optional(),
	promptLabel: z.string().nullable().optional(),
	routingMetadata: z
		.object({
			availableProviders: z.array(z.string()).optional(),
			selectedProvider: z.string().optional(),
			selectionReason: z.string().optional(),
			usedApiKeyHash: z.string().optional(),
			usedCredentialSource: z.enum(["byok", "platform"]).optional(),
			usedProviderKeyId: z.string().optional(),
			usedProviderKeyLabel: z.string().optional(),
			eligibleProviderKeys: z
				.array(
					z.object({
						id: z.string(),
						label: z.string().optional(),
					}),
				)
				.optional(),
			providerScores: z
				.array(
					z.object({
						providerId: z.string(),
						region: z.string().optional(),
						score: z.number(),
						uptime: z.number().optional(),
						latency: z.number().optional(),
						throughput: z.number().optional(),
						price: z.number().optional(),
						priority: z.number().optional(),
						cacheSupported: z.boolean().optional(),
						failed: z.boolean().optional(),
						status_code: z.number().optional(),
						error_type: z.string().optional(),
						rate_limited: z.boolean().optional(),
						contentFilterProvider: z.boolean().optional(),
						excludedByContentFilter: z.boolean().optional(),
					}),
				)
				.optional(),
			contentFilterMatched: z.boolean().optional(),
			contentFilterRerouted: z.boolean().optional(),
			contentFilterExcludedProviders: z.array(z.string()).optional(),
			routing: z
				.array(
					z.object({
						provider: z.string(),
						model: z.string(),
						region: z.string().optional(),
						status_code: z.number(),
						error_type: z.string(),
						succeeded: z.boolean(),
						apiKeyHash: z.string().optional(),
						credentialSource: z.enum(["byok", "platform"]).optional(),
						providerKeyId: z.string().optional(),
						providerKeyLabel: z.string().optional(),
						logId: z.string().optional(),
					}),
				)
				.optional(),
			filteredProviders: z
				.array(
					z.object({
						providerId: z.string(),
						reasons: z.array(z.string()),
					}),
				)
				.optional(),
			strippedParameters: z.array(z.string()).optional(),
			serviceTierSource: z.enum(["request", "coding-plan-default"]).optional(),
		})
		.nullable()
		.optional(),
	discount: z.number().nullable().optional(),
	pricingTier: z.string().nullable().optional(),
	pricingPeriod: z.string().nullable().optional(),
	routingBaselineModel: z.string().nullable().optional(),
	routingBaselineCost: z.number().nullable().optional(),
	requestedServiceTier: z.string().nullable().optional(),
	usedServiceTier: z.string().nullable().optional(),
	retried: z.boolean().nullable().optional(),
	retriedByLogId: z.string().nullable().optional(),
});

// GET /logs/:id - Fetch a single log by ID
const getById = createRoute({
	method: "get",
	path: "/{id}",
	request: {
		params: z.object({
			id: z.string().openapi({ description: "Log ID" }),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ log: logSchema }),
				},
			},
			description: "Single log entry",
		},
		404: {
			description: "Log not found",
		},
	},
});

const querySchema = z.object({
	apiKeyId: z.string().optional().openapi({
		description: "Filter logs by API key ID",
	}),
	providerKeyId: z.string().optional().openapi({
		description: "Filter logs by provider key ID",
	}),
	projectId: z.string().optional().openapi({
		description: "Filter logs by project ID",
	}),
	orgId: z.string().optional().openapi({
		description: "Filter logs by organization ID",
	}),
	startDate: z.string().optional().openapi({
		description: "Filter logs created after this date (ISO string)",
	}),
	endDate: z.string().optional().openapi({
		description: "Filter logs created before this date (ISO string)",
	}),
	finishReason: z.string().optional().openapi({
		description: "Filter logs by finish reason",
	}),
	unifiedFinishReason: z.string().optional().openapi({
		description: "Filter logs by unified finish reason",
	}),
	provider: z.string().optional().openapi({
		description: "Filter logs by provider",
	}),
	model: z.string().optional().openapi({
		description: "Filter logs by model",
	}),
	source: z.string().optional().openapi({
		description: "Filter logs by source",
	}),
	cursor: z.string().optional().openapi({
		description: "Cursor for pagination (log ID to start after)",
	}),
	orderBy: z.enum(["createdAt_asc", "createdAt_desc"]).optional().openapi({
		description: "Order results by creation date (default: createdAt_desc)",
		example: "createdAt_desc",
	}),
	limit: z
		.string()
		.optional()
		.transform((val) => (val ? parseInt(val, 10) : undefined))
		.pipe(z.number().int().min(1).max(100).optional())
		.openapi({
			description: "Number of items to return (default: 50, max: 100)",
			example: "50",
		}),
	customHeaderKey: z.string().optional().openapi({
		description:
			"Filter logs by custom header key (without x-llmgateway- prefix)",
		example: "uid",
	}),
	customHeaderValue: z.string().optional().openapi({
		description: "Filter logs by custom header value",
		example: "12345",
	}),
	requestId: z.string().optional().openapi({
		description: "Filter logs by request ID",
	}),
	sessionId: z.string().optional().openapi({
		description: "Filter logs by session ID",
		example: "conversation-9f8e7d6c",
	}),
	promptId: z.string().optional().openapi({
		description: "Filter logs by the managed prompt that served them",
	}),
	promptVersion: z.coerce.number().int().min(1).optional().openapi({
		description:
			"Filter logs by prompt version. Combine with promptId to compare versions",
		example: 2,
	}),
	usedMode: z.enum(["all", "credits", "api-keys"]).optional().openapi({
		description:
			"Filter logs by billing mode: credits (billed against the organization balance) or api-keys (BYOK provider keys, not billed)",
		example: "credits",
	}),
	errorType: z.enum(LOG_ERROR_TYPES).optional().openapi({
		description:
			"Filter logs by error class: any (all errored requests), client_error, gateway_error or upstream_error",
		example: "any",
	}),
});

const get = createRoute({
	method: "get",
	path: "/",
	request: {
		query: querySchema,
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string().optional().openapi({
							description: "Optional message about the response",
						}),
						logs: z.array(logSchema).openapi({
							description: "Array of log entries",
						}),
						pagination: z
							.object({
								nextCursor: z.string().nullable().openapi({
									description:
										"Cursor to use for the next page of results, null if no more results",
								}),
								hasMore: z.boolean().openapi({
									description: "Whether there are more results available",
								}),
								limit: z.number().int().openapi({
									description: "Number of items requested per page",
								}),
							})
							.openapi({
								description: "Pagination metadata",
							}),
					}),
				},
			},
			description: "User logs response with pagination.",
		},
	},
});

logs.openapi(get, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	// Get query parameters
	const query = c.req.valid("query");

	const sanitize = (value: string | undefined) =>
		value === "all" ? undefined : value;

	const {
		apiKeyId,
		providerKeyId,
		projectId,
		orgId,
		startDate,
		endDate,
		finishReason,
		unifiedFinishReason,
		provider,
		model,
		source,
		cursor,
		orderBy = "createdAt_desc",
		limit: queryLimit,
		customHeaderKey,
		customHeaderValue,
		requestId,
		sessionId,
		promptId,
		promptVersion,
		usedMode,
		errorType,
	} = {
		...query,
		apiKeyId: sanitize(query.apiKeyId),
		providerKeyId: sanitize(query.providerKeyId),
		projectId: sanitize(query.projectId),
		orgId: sanitize(query.orgId),
		startDate: sanitize(query.startDate),
		endDate: sanitize(query.endDate),
		finishReason: sanitize(query.finishReason),
		unifiedFinishReason: sanitize(query.unifiedFinishReason),
		provider: sanitize(query.provider),
		model: sanitize(query.model),
		source: sanitize(query.source),
		customHeaderKey: sanitize(query.customHeaderKey),
		customHeaderValue: sanitize(query.customHeaderValue),
		requestId: sanitize(query.requestId),
		sessionId: sanitize(query.sessionId),
		promptId: sanitize(query.promptId),
		usedMode: sanitize(query.usedMode) as "credits" | "api-keys" | undefined,
		errorType: sanitize(query.errorType) as LogErrorType | undefined,
	};

	// Set default limit if not provided or enforce max limit
	const limit = queryLimit ? Math.min(queryLimit, 100) : 50;

	// Get all active organizations the user is a member of
	const organizationIds = await getActiveUserOrganizationIds(user.id);

	if (!organizationIds.length) {
		return c.json({
			logs: [],
			message: "No organizations found",
			pagination: {
				nextCursor: null,
				hasMore: false,
				limit,
			},
		});
	}

	// If org filter is provided, check if user has access to it
	if (orgId && !organizationIds.includes(orgId)) {
		throw new HTTPException(403, {
			message: "You don't have access to this organization",
		});
	}

	// Get all projects associated with the user's organizations
	const projects = await db.query.project.findMany({
		where: {
			organizationId: {
				in: orgId ? [orgId] : organizationIds,
			},
			status: {
				ne: "deleted",
			},
			// If projectId is provided, check it belongs to the user's organizations
			...(projectId ? { id: { eq: projectId } } : {}),
		},
	});

	if (!projects.length) {
		return c.json({
			logs: [],
			message: "No projects found",
			pagination: {
				nextCursor: null,
				hasMore: false,
				limit,
			},
		});
	}

	// Intersect with RBAC-aware access so project-scoped "developer" members only
	// see logs for the projects granted to them.
	const accessibleProjectIds = new Set(await getUserProjectIds(user.id));
	const projectIds = projects
		.map((project) => project.id)
		.filter((id) => accessibleProjectIds.has(id));

	// If projectId is provided but not found in user's accessible projects, deny
	if (projectId && !projectIds.includes(projectId)) {
		throw new HTTPException(403, {
			message: "You don't have access to this project",
		});
	}

	// Developers only see logs for the keys they created — a project grant does
	// not entitle them to a teammate's request and response payloads.
	const scope = await getApiKeyScope(user.id, projectIds);

	// Check apiKeyId authorization if provided
	if (apiKeyId) {
		const apiKey = await db.query.apiKey.findFirst({
			where: {
				id: apiKeyId,
			},
		});

		if (!apiKey) {
			throw new HTTPException(404, {
				message: "API key not found",
			});
		}

		// Check if the API key belongs to one of the user's projects
		if (!projectIds.includes(apiKey.projectId)) {
			throw new HTTPException(403, {
				message: "You don't have access to this API key",
			});
		}

		if (
			scope.restrictedProjectIds.includes(apiKey.projectId) &&
			!scope.ownApiKeyIds.includes(apiKey.id)
		) {
			throw new HTTPException(403, {
				message: "You don't have access to this API key",
			});
		}
	}

	// Check providerKeyId authorization if provided
	if (providerKeyId) {
		const providerKey = await db.query.providerKey.findFirst({
			where: {
				id: providerKeyId,
			},
		});

		if (!providerKey) {
			throw new HTTPException(404, {
				message: "Provider key not found",
			});
		}

		// Check if the provider key belongs to one of the user's organizations.
		// Platform-managed credentials have no owning organization, so they are
		// never accessible here.
		if (
			!providerKey.organizationId ||
			!organizationIds.includes(providerKey.organizationId)
		) {
			throw new HTTPException(403, {
				message: "You don't have access to this provider key",
			});
		}
	}

	// Build where conditions for the select query
	const whereConditions: Array<SQL | undefined> = [];

	// The project filter is applied per project below.
	const searchedProjectIds = projectId ? [projectId] : projectIds;

	const scopeCondition = apiKeyScopeFilter(
		scope,
		tables.log.projectId,
		tables.log.apiKeyId,
	);
	if (scopeCondition) {
		whereConditions.push(scopeCondition);
	}

	// Add date range filters. Searches with a filter no index covers are
	// bounded to a window so they cannot scan a project's full history.
	let start = parseDateParam(startDate, "startDate");
	const end = parseDateParam(endDate, "endDate");
	const usesUnindexedFilter = Boolean(
		finishReason ||
		unifiedFinishReason ||
		provider ||
		model ||
		source ||
		customHeaderKey ||
		promptId ||
		promptVersion !== undefined ||
		usedMode,
	);
	let windowMessage: string | undefined;
	if (usesUnindexedFilter) {
		const windowEnd = end ?? new Date();
		if (!start) {
			start = new Date(windowEnd.getTime() - FILTERED_DEFAULT_WINDOW_MS);
			windowMessage = `Filtered results cover the last ${FILTERED_DEFAULT_WINDOW_DAYS} days. Pick a date range to search further back.`;
		} else if (windowEnd.getTime() - start.getTime() > FILTERED_MAX_WINDOW_MS) {
			throw new HTTPException(400, {
				message: `Filtered log searches can span at most ${FILTERED_MAX_WINDOW_DAYS} days. Narrow the date range.`,
			});
		}
	}
	if (start) {
		whereConditions.push(gte(tables.log.createdAt, start));
	}
	if (end) {
		whereConditions.push(lte(tables.log.createdAt, end));
	}

	if (model) {
		whereConditions.push(eq(rootModelIdSql(tables.log.usedModel), model));
	}

	// Add provider filter
	if (provider) {
		whereConditions.push(eq(tables.log.usedProvider, provider));
	}

	// Add finish reason filter
	if (finishReason) {
		whereConditions.push(eq(tables.log.finishReason, finishReason));
	}

	// Add unified finish reason filter
	if (unifiedFinishReason) {
		whereConditions.push(
			eq(tables.log.unifiedFinishReason, unifiedFinishReason),
		);
	}

	// Add error class filter
	const errorFilter = buildLogErrorFilter(errorType);
	if (errorFilter) {
		whereConditions.push(errorFilter);
	}

	// Add billing mode filter
	if (usedMode) {
		whereConditions.push(eq(tables.log.usedMode, usedMode));
	}

	// Add apiKeyId filter
	if (apiKeyId) {
		whereConditions.push(eq(tables.log.apiKeyId, apiKeyId));
	}

	// Add providerKeyId filter
	if (providerKeyId) {
		whereConditions.push(eq(tables.log.providerKeyId, providerKeyId));
	}

	// Add custom header filter
	if (customHeaderKey && customHeaderValue) {
		whereConditions.push(
			sql`${tables.log.customHeaders}
			->>
			${customHeaderKey}
			=
			${customHeaderValue}`,
		);
	}

	// Add source filter if provided (supports comma-separated values)
	if (source) {
		const sources = new Set(source.split(",").map((s) => s.trim()));
		if (sources.has("mezair") || sources.has("anvil")) {
			sources.add("mezair");
			sources.add("anvil");
		}
		whereConditions.push(inArray(tables.log.source, [...sources]));
	}

	// Add requestId filter
	if (requestId) {
		whereConditions.push(eq(tables.log.requestId, requestId));
	}

	// Add sessionId filter
	if (sessionId) {
		whereConditions.push(eq(tables.log.sessionId, sessionId));
	}

	if (promptId) {
		whereConditions.push(eq(tables.log.promptId, promptId));
	}
	if (promptVersion !== undefined) {
		whereConditions.push(eq(tables.log.promptVersion, promptVersion));
	}

	// Build order by clauses
	const orderByClauses =
		orderBy === "createdAt_asc"
			? [asc(tables.log.createdAt), asc(tables.log.id)]
			: [desc(tables.log.createdAt), desc(tables.log.id)];

	const release = await acquireLogQuerySlot({
		userId: user.id,
		organizationIds: projects
			.filter((project) => projectIds.includes(project.id))
			.map((project) => project.organizationId),
	});
	let logs: Array<LogRecord>;
	try {
		logs = await withLogQueryLimits(async (tx) => {
			// Add cursor-based pagination conditions
			if (cursor) {
				const [cursorLog] = await tx
					.select({ createdAt: tables.log.createdAt })
					.from(tables.log)
					.where(eq(tables.log.id, cursor))
					.limit(1);

				if (cursorLog) {
					const cursorCreatedAt = cursorLog.createdAt;

					if (orderBy === "createdAt_asc") {
						whereConditions.push(
							or(
								gt(tables.log.createdAt, cursorCreatedAt),
								and(
									eq(tables.log.createdAt, cursorCreatedAt),
									gt(tables.log.id, cursor),
								),
							),
						);
					} else {
						whereConditions.push(
							or(
								lt(tables.log.createdAt, cursorCreatedAt),
								and(
									eq(tables.log.createdAt, cursorCreatedAt),
									lt(tables.log.id, cursor),
								),
							),
						);
					}
				}
			}

			// One index-ordered scan per project, merged here. `project_id IN
			// (...) ORDER BY created_at` cannot use the (project_id, created_at)
			// index for ordering, so Postgres may walk the whole table
			// newest-first instead; such a scan ran for 8 hours on 2026-10-19.
			// Each scan stops after limit + 1 keys; full rows are read for the
			// merged page only.
			// created_at as text keeps its microseconds, which a JS Date drops.
			const keys: Array<{ id: string; createdAt: string }> = [];
			for (const id of searchedProjectIds) {
				keys.push(
					...(await tx
						.select({
							id: tables.log.id,
							createdAt: sql<string>`${tables.log.createdAt}::text`,
						})
						.from(tables.log)
						.where(and(eq(tables.log.projectId, id), ...whereConditions))
						.orderBy(...orderByClauses)
						.limit(limit + 1)),
				);
			}
			const direction = orderBy === "createdAt_asc" ? 1 : -1;
			const page = keys
				.sort((a, b) => {
					if (a.createdAt !== b.createdAt) {
						return a.createdAt < b.createdAt ? -direction : direction;
					}
					return a.id < b.id ? -direction : direction;
				})
				.slice(0, limit + 1); // Fetch one extra for pagination
			if (!page.length) {
				return [];
			}
			const rows = await tx
				.select(publicLogColumns)
				.from(tables.log)
				.where(
					inArray(
						tables.log.id,
						page.map((key) => key.id),
					),
				);
			const position = new Map(page.map((key, index) => [key.id, index]));
			return rows.sort(
				(a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0),
			);
		});
	} finally {
		await release();
	}

	// Check if there are more results
	const hasMore = logs.length > limit;
	// Remove the extra item if we fetched more than the limit
	const paginatedLogs = hasMore ? logs.slice(0, limit) : logs;

	// Determine the next cursor (ID of the last item)
	const nextCursor =
		hasMore && paginatedLogs.length > 0
			? paginatedLogs[paginatedLogs.length - 1].id
			: null;

	if (!paginatedLogs.length) {
		return c.json({
			logs: [],
			message: windowMessage ?? "No logs found",
			pagination: {
				nextCursor: null,
				hasMore: false,
				limit,
			},
		});
	}

	const enrichedLogs = await withNames(
		await enrichLogsWithVideoContentUrls(paginatedLogs.map(toCustomerLog)),
	);

	const logsForResponse = enrichedLogs.map((log) => {
		const scrubbedMessages = scrubMessagesBase64(log.messages);
		const next =
			log.content && log.content.includes(";base64,")
				? { ...log, content: "[image_generated]" }
				: log;
		return { ...next, messages: scrubbedMessages };
	});

	return c.json({
		...(windowMessage ? { message: windowMessage } : {}),
		logs: logsForResponse,
		pagination: {
			nextCursor,
			hasMore,
			limit,
		},
	});
});

const uniqueModelsGet = createRoute({
	method: "get",
	path: "/unique-models",
	request: {
		query: z.object({
			projectId: z.string().optional().openapi({
				description: "Filter models by project ID",
			}),
			orgId: z.string().optional().openapi({
				description: "Filter models by organization ID",
			}),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						models: z.array(z.string()).openapi({
							description:
								"Array of unique model names (extracted from provider/model)",
						}),
						providers: z.array(z.string()).openapi({
							description:
								"Array of unique provider names (extracted from provider/model)",
						}),
					}),
				},
			},
			description: "Unique models response.",
		},
	},
});

logs.openapi(uniqueModelsGet, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const query = c.req.valid("query");
	const { projectId, orgId } = query;

	// Get all active organizations the user is a member of
	const organizationIds = await getActiveUserOrganizationIds(user.id);

	if (!organizationIds.length) {
		return c.json({
			models: [],
			providers: [],
		});
	}

	// If org filter is provided, check if user has access to it
	if (orgId && !organizationIds.includes(orgId)) {
		throw new HTTPException(403, {
			message: "You don't have access to this organization",
		});
	}

	// Get all projects associated with the user's organizations
	const projects = await db.query.project.findMany({
		where: {
			organizationId: {
				in: orgId ? [orgId] : organizationIds,
			},
			status: {
				ne: "deleted",
			},
			// If projectId is provided, check it belongs to the user's organizations
			...(projectId ? { id: { eq: projectId } } : {}),
		},
	});

	if (!projects.length) {
		return c.json({
			models: [],
			providers: [],
		});
	}

	// Intersect with RBAC-aware access so project-scoped "developer" members only
	// see logs for the projects granted to them.
	const accessibleProjectIds = new Set(await getUserProjectIds(user.id));
	const projectIds = projects
		.map((project) => project.id)
		.filter((id) => accessibleProjectIds.has(id));

	// If projectId is provided but not found in user's accessible projects, deny
	if (projectId && !projectIds.includes(projectId)) {
		throw new HTTPException(403, {
			message: "You don't have access to this project",
		});
	}

	// Read the hourly aggregates, not `log`: a DISTINCT over a project's log
	// history scans every row it ever wrote.
	const stats = tables.apiKeyHourlyModelStats;
	const whereConditions = [
		projectId
			? eq(stats.projectId, projectId)
			: inArray(stats.projectId, projectIds),
		gte(stats.hourTimestamp, new Date(Date.now() - UNIQUE_MODELS_WINDOW_MS)),
	];

	// The filter options must describe the logs the caller can actually read, so
	// a developer sees only the models and providers their own keys used.
	const scopeCondition = apiKeyScopeFilter(
		await getApiKeyScope(user.id, projectIds),
		stats.projectId,
		stats.apiKeyId,
	);
	if (scopeCondition) {
		whereConditions.push(scopeCondition);
	}

	const rows = await withLogQueryLimits(
		async (tx) =>
			await tx
				.selectDistinct({
					usedModel: stats.usedModel,
					usedProvider: stats.usedProvider,
				})
				.from(stats)
				.where(and(...whereConditions)),
	);
	const modelNames = new Set<string>();
	const providerNames = new Set<string>();

	for (const row of rows) {
		if (row.usedProvider) {
			providerNames.add(row.usedProvider);
		}
		const usedModel = row.usedModel;
		if (!usedModel) {
			continue;
		}

		const slashIndex = usedModel.indexOf("/");
		if (slashIndex !== -1) {
			providerNames.add(usedModel.substring(0, slashIndex));
			modelNames.add(usedModel.substring(slashIndex + 1));
		} else {
			modelNames.add(usedModel);
		}
	}

	return c.json({
		models: Array.from(modelNames).sort(),
		providers: Array.from(providerNames).sort(),
	});
});

logs.openapi(getById, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.valid("param");

	const found = await withLogQueryLimits(async (tx) => {
		const byId = await tx
			.select(publicLogColumns)
			.from(tables.log)
			.where(eq(tables.log.id, id))
			.limit(1);
		if (byId.length) {
			return byId;
		}
		return await tx
			.select(publicLogColumns)
			.from(tables.log)
			.where(eq(tables.log.requestId, id))
			.limit(1);
	});
	const [log] = await withNames(found.map(toCustomerLog));

	// An inaccessible log answers exactly like a missing one, so the response
	// never confirms that an id exists outside the caller's access.
	const notFound = () => new HTTPException(404, { message: "Log not found" });

	if (!log) {
		throw notFound();
	}

	// Verify the user can access this log's project (RBAC-aware: developers are
	// limited to their granted projects).
	if (!(await userHasProjectAccess(user.id, log.projectId))) {
		throw notFound();
	}

	// Within a granted project, a developer may still only read their own keys'
	// requests — the payload carries the full prompt and completion.
	const scope = await getApiKeyScope(user.id, [log.projectId]);
	if (
		scope.restrictedProjectIds.includes(log.projectId) &&
		!scope.ownApiKeyIds.includes(log.apiKeyId)
	) {
		throw notFound();
	}

	return c.json({ log });
});
