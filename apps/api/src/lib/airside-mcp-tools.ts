import { z } from "zod";

import { priceUnits, priceWarning } from "@/lib/airside-mcp-prices.js";
import { airsideModelMetadataSchema } from "@/lib/airside-metadata.js";
import {
	createListingSchema,
	proposedCapabilitiesSchema,
	verificationMappingSchema,
} from "@/lib/airside-models.js";
import {
	filingTypeSchema,
	pricingInputSchema,
	publicFilingSchema,
	publicModelSchema,
	publicProviderSchema,
} from "@/lib/airside-public.js";
import { routingChangeSchema } from "@/lib/airside-routing.js";
import {
	incidentErrorTypesSchema,
	incidentsWindowSchema,
} from "@/lib/mapping-error-shapes.js";
import { modelVerificationSchema } from "@/lib/model-verification.js";
import { AIRSIDE_API_PATH, v1Airside } from "@/routes/v1-airside.js";

import type { AirsideActor } from "@/lib/airside-api-keys.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const id = z
	.string()
	.max(200)
	.regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/);
const listingId = id.describe(
	"Listing ID from airside_list_models, not the public model ID.",
);
const providerId = id.describe("Provider ID from airside_providers.");
const page = {
	limit: z
		.number()
		.int()
		.min(1)
		.max(50)
		.default(20)
		.describe("Number of results, default 20."),
	cursor: z
		.string()
		.max(500)
		.optional()
		.describe(
			"pagination.nextCursor from the previous page, with the same filters.",
		),
};
const idempotencyKey = z
	.string()
	.min(1)
	.max(128)
	.regex(/^[a-zA-Z0-9_.-]+$/)
	.describe(
		"Unique operation ID (e.g. a UUID). Reuse it on retries of the same action, for up to 24 hours.",
	);
const pricing = pricingInputSchema.extend({
	inputPerMillion: pricingInputSchema.shape.inputPerMillion
		.max(64)
		.describe("Decimal string in USD per million input tokens."),
	outputPerMillion: pricingInputSchema.shape.outputPerMillion
		.max(64)
		.describe("Decimal string in USD per million output tokens."),
	cachedInputPerMillion: pricingInputSchema.shape.inputPerMillion
		.max(64)
		.optional()
		.describe("Decimal string in USD per million cached input tokens."),
	perRequest: pricingInputSchema.shape.inputPerMillion
		.max(64)
		.optional()
		.describe("Decimal string in USD per request."),
	regions: pricingInputSchema.shape.regions.describe(
		"Replace regional prices; token prices in USD per million, perRequest in USD per request.",
	),
});
const newPreflight = verificationMappingSchema
	.omit({ providerCompanyId: true, modelName: true, promptCaching: true })
	.extend({
		providerId,
		modelId: verificationMappingSchema.shape.modelName,
		pricing,
	})
	.strict();
const newModel = createListingSchema
	.omit({
		providerCompanyId: true,
		verificationId: true,
		modelName: true,
		pricing: true,
	})
	.extend({
		providerId,
		preflightId: id,
		modelId: createListingSchema.shape.modelName,
		pricing,
	});
const filingStatus = publicFilingSchema.shape.status;
const errorPayload = z.object({ code: z.string(), message: z.string() });
const modelReply = z.object({ model: publicModelSchema });
const preflightReply = z.object({ preflight: modelVerificationSchema });
const filingReply = z.object({ filing: publicFilingSchema });
const operations = new Map(
	v1Airside.openAPIRegistry.definitions.flatMap((definition) =>
		definition.type === "route" && definition.route.operationId
			? [[definition.route.operationId, definition.route] as const]
			: [],
	),
);

interface ApiArguments {
	params?: Record<string, string>;
	query?: Record<string, string | number | boolean | undefined>;
	body?: unknown;
	idempotencyKey?: string;
}

type ApiCall = ReturnType<typeof airsideMcpApi>;

class UpstreamError extends Error {
	public constructor(public readonly result: Record<string, unknown>) {
		super("Airside API refused the operation.");
	}
}

export function airsideMcpApi(
	request: (path: string, init: RequestInit) => Response | Promise<Response>,
	authorization: string | undefined,
) {
	return async (operationId: string, args: ApiArguments = {}) => {
		const operation = operations.get(operationId);
		if (!operation) {
			throw new Error("Unknown Airside operation.");
		}
		const path = operation.path.replace(/\{(\w+)\}/g, (_, name: string) => {
			const value = args.params?.[name];
			if (value === undefined) {
				throw new Error("Missing Airside path parameter.");
			}
			return encodeURIComponent(value);
		});
		const query = new URLSearchParams();
		for (const [name, value] of Object.entries(args.query ?? {})) {
			if (value !== undefined) {
				query.set(name, String(value));
			}
		}
		const headers = new Headers();
		if (authorization) {
			headers.set("Authorization", authorization);
		}
		if (args.body !== undefined) {
			headers.set("Content-Type", "application/json");
		}
		if (args.idempotencyKey) {
			headers.set("Idempotency-Key", args.idempotencyKey);
		}
		const response = await request(
			`${AIRSIDE_API_PATH}${path}${query.size ? `?${query}` : ""}`,
			{
				method: operation.method.toUpperCase(),
				headers,
				body: args.body === undefined ? undefined : JSON.stringify(args.body),
			},
		);
		const content: unknown = await response.json();
		const requestId = response.headers.get("X-Request-Id");
		if (!response.ok) {
			const error = errorPayload.safeParse(content);
			const retry = response.headers.get("Retry-After");
			throw new UpstreamError({
				status: response.status,
				code: error.success ? error.data.code : "api_error",
				requestId,
				...(retry ? { retryAfterSeconds: Number(retry) } : {}),
				...(error.success && response.status < 500
					? { untrustedData: { message: error.data.message } }
					: {}),
			});
		}
		return {
			content,
			requestId,
			idempotencyReplayed:
				response.headers.get("Idempotency-Replayed") === "true",
		};
	};
}

type Answer = Awaited<ReturnType<ApiCall>>;

function result(structuredContent: Record<string, unknown>, isError = false) {
	return {
		structuredContent,
		content: [
			{ type: "text" as const, text: JSON.stringify(structuredContent) },
		],
		...(isError ? { isError } : {}),
	};
}

function answer(
	response: Answer,
	data: unknown = response.content,
	fields: Record<string, unknown> = {},
) {
	return result({
		...fields,
		...(response.idempotencyReplayed ? { idempotencyReplayed: true } : {}),
		requestId: response.requestId,
		untrustedData: data,
	});
}

function safePreflight(preflight: z.infer<typeof modelVerificationSchema>) {
	const { id, status, checks, createdAt, completedAt, demotedCapabilities } =
		preflight;
	return {
		id,
		status,
		createdAt,
		completedAt,
		demotedCapabilities,
		checks: checks.map((check) => ({
			id: check.id,
			label: check.label,
			status: check.status,
		})),
	};
}

function preflightAnswer(response: Answer) {
	return answer(response, {
		preflight: safePreflight(preflightReply.parse(response.content).preflight),
	});
}

function modelAnswer(
	response: Answer,
	filingType?: "new_model" | "model_details" | "relist",
) {
	const { latestPreflight, ...model } = modelReply.parse(
		response.content,
	).model;
	const currentFiling = model.pendingFiling;
	const status =
		filingType === "relist"
			? model.relistRequestedAt
				? "pending"
				: null
			: currentFiling?.type === filingType
				? currentFiling?.status
				: null;
	return answer(
		response,
		{
			model: {
				...model,
				latestPreflight: latestPreflight
					? safePreflight(latestPreflight)
					: null,
			},
		},
		{
			...priceUnits,
			...(filingType ? { filingStatus: status ?? null } : {}),
		},
	);
}

function filingAnswer(response: Answer, withPriceUnits = false) {
	const filing = filingReply.parse(response.content).filing;
	return answer(
		response,
		{ filing },
		{ filingStatus: filing.status, ...(withPriceUnits ? priceUnits : {}) },
	);
}

const review =
	"Approval may be required; pending filings are not live until approved.";

export function registerAirsideTools(
	server: McpServer,
	api: ApiCall,
	access: AirsideActor["access"],
) {
	function tool<S extends z.ZodObject>(
		name: string,
		description: string,
		inputSchema: S,
		mode: "read" | "write" | "destructive",
		run: (args: z.output<S>) => Promise<ReturnType<typeof result>>,
	) {
		if (mode !== "read" && access !== "read_write") {
			return;
		}
		server.registerTool(
			name,
			{
				description,
				inputSchema: inputSchema as z.ZodObject,
				annotations: {
					readOnlyHint: mode === "read",
					destructiveHint: mode === "destructive",
					idempotentHint: mode === "read",
					openWorldHint: name === "airside_preflight",
				},
			},
			async (args) => {
				try {
					return await run(inputSchema.parse(args));
				} catch (error) {
					if (error instanceof UpstreamError) {
						return result(error.result, true);
					}
					throw new Error("Airside could not complete the operation.");
				}
			},
		);
	}

	tool(
		"airside_account",
		"Show the company, access level, name and expiry of this key. Never returns the token.",
		z.strictObject({}),
		"read",
		async () => answer(await api("airside_key_retrieve")),
	);
	tool(
		"airside_providers",
		"List your providers, or get one by provider ID. Includes claim status and billing mode.",
		z.strictObject({ providerId: providerId.optional() }),
		"read",
		async ({ providerId }) => {
			if (providerId) {
				const response = await api("airside_providers_retrieve", {
					params: { providerId },
				});
				const data = z
					.object({ provider: publicProviderSchema.omit({ baseUrl: true }) })
					.parse(response.content);
				return answer(response, data);
			}
			const response = await api("airside_providers_list");
			const { providers } = z
				.object({
					providers: z.array(
						publicProviderSchema.pick({
							id: true,
							name: true,
							status: true,
							billingMode: true,
							autoApprovesPrices: true,
						}),
					),
				})
				.parse(response.content);
			return answer(response, { providers });
		},
	);
	tool(
		"airside_list_models",
		"List your model listings with live prices and open filing status. Page with nextCursor.",
		z.strictObject({
			...page,
			providerId: providerId.optional(),
			status: publicModelSchema.shape.status.optional(),
		}),
		"read",
		async (query) => {
			const response = await api("airside_models_list", { query });
			const compactModel = publicModelSchema
				.pick({
					id: true,
					providerId: true,
					modelId: true,
					displayName: true,
					status: true,
					pausedAt: true,
					pricing: true,
				})
				.extend({
					pendingFiling: publicFilingSchema
						.pick({ id: true, type: true, status: true })
						.nullable(),
				});
			const data = z
				.object({
					models: z.array(compactModel),
					pagination: z.object({
						nextCursor: z.string().nullable(),
						hasMore: z.boolean(),
						limit: z.number(),
					}),
				})
				.parse(response.content);
			return answer(response, data, priceUnits);
		},
	);
	tool(
		"airside_get_model",
		"Get one listing with metadata, live prices and open filing, or check one preflight by ID. Supply exactly one ID.",
		z.strictObject({
			listingId: listingId.optional(),
			preflightId: id.optional(),
		}),
		"read",
		async ({ listingId, preflightId }) => {
			if (listingId && !preflightId) {
				return modelAnswer(
					await api("airside_models_retrieve", { params: { id: listingId } }),
				);
			}
			if (preflightId && !listingId) {
				return preflightAnswer(
					await api("airside_preflights_retrieve", {
						params: { id: preflightId },
					}),
				);
			}
			return result(
				{
					code: "invalid_request",
					message: "Provide exactly one listingId or preflightId.",
				},
				true,
			);
		},
	);
	tool(
		"airside_filings",
		"List filings with review status and notes, or get one by filing ID. Page with nextCursor.",
		z.strictObject({
			...page,
			filingId: id.optional(),
			listingId: listingId.optional(),
			type: filingTypeSchema.optional(),
			status: filingStatus.optional(),
		}),
		"read",
		async ({ filingId, ...query }) =>
			filingId
				? filingAnswer(
						await api("airside_filings_retrieve", { params: { id: filingId } }),
						true,
					)
				: answer(
						await api("airside_filings_list", { query }),
						undefined,
						priceUnits,
					),
	);
	tool(
		"airside_landing_fees",
		"Show live landing fees and traffic discounts per provider and model, with open filings. Fractions: 0.2 is 20%.",
		z.strictObject({}),
		"read",
		async () => answer(await api("airside_landing_fees_list")),
	);
	tool(
		"airside_stats",
		"Show requests, errors, tokens and billed USD in total, per model and per UTC day.",
		z.strictObject({
			providerId: providerId.optional(),
			days: z.number().int().min(1).max(90).default(7),
		}),
		"read",
		async (query) => answer(await api("airside_stats_retrieve", { query })),
	);
	tool(
		"airside_incidents",
		"Show failed requests by model or top grouped errors. Error details include safe status codes and counts, not raw responses or credentials.",
		z.strictObject({
			providerId: providerId.optional(),
			mapping: z
				.string()
				.min(1)
				.max(500)
				.optional()
				.describe("provider/model[:region]"),
			window: incidentsWindowSchema.optional(),
			view: z.enum(["summary", "errors"]).default("summary"),
			includeByok: z.boolean().optional(),
		}),
		"read",
		async ({ view, ...query }) => {
			if (view === "summary") {
				return answer(await api("airside_incidents_list", { query }));
			}
			const response = await api("airside_incidents_errors_list", { query });
			const { errors, ...sample } = incidentErrorTypesSchema.parse(
				response.content,
			);
			return answer(response, {
				...sample,
				errors: errors.map(
					({ statusCode, classification, count, streamedCount, models }) => ({
						statusCode,
						classification,
						count,
						streamedCount,
						models,
					}),
				),
			});
		},
	);
	tool(
		"airside_payouts",
		"List monthly payout statements in USD, or get one by statement ID. Page with nextCursor.",
		z.strictObject({ ...page, statementId: id.optional() }),
		"read",
		async ({ statementId, ...query }) =>
			answer(
				statementId
					? await api("airside_payouts_retrieve", {
							params: { id: statementId },
						})
					: await api("airside_payouts_list", { query }),
			),
	);

	tool(
		"airside_preflight",
		"Run live checks for a new or existing listing before filing. Nothing is filed or made live. Poll the returned ID with airside_get_model.",
		z.strictObject({
			idempotencyKey,
			listingId: listingId.optional(),
			proposed: proposedCapabilitiesSchema.strict().optional(),
			newModel: newPreflight.optional(),
		}),
		"write",
		async ({ idempotencyKey, listingId, proposed, newModel }) => {
			if (listingId && !newModel) {
				return preflightAnswer(
					await api("airside_models_preflights_create", {
						params: { id: listingId },
						body: { proposed },
						idempotencyKey,
					}),
				);
			}
			if (newModel && !listingId && !proposed) {
				return preflightAnswer(
					await api("airside_preflights_create", {
						body: newModel,
						idempotencyKey,
					}),
				);
			}
			return result(
				{
					code: "invalid_request",
					message:
						"Provide a listingId (optionally with proposed capabilities) or newModel, not both.",
				},
				true,
			);
		},
	);
	tool(
		"airside_submit_model",
		`Submit a model with its passed preflight and file launch prices. ${review}`,
		z.strictObject({ model: newModel, idempotencyKey }),
		"write",
		async ({ model, idempotencyKey }) =>
			modelAnswer(
				await api("airside_models_create", { body: model, idempotencyKey }),
				"new_model",
			),
	);
	tool(
		"airside_change_metadata",
		`Change listing metadata or caps. Draft changes apply immediately. ${review}`,
		z.strictObject({ listingId, changes: airsideModelMetadataSchema.strict() }),
		"write",
		async ({ listingId, changes }) =>
			modelAnswer(
				await api("airside_models_update", {
					params: { id: listingId },
					body: changes,
				}),
				"model_details",
			),
	);
	tool(
		"airside_set_paused",
		"Pause or resume a live model immediately, without approval. This changes traffic, not filings.",
		z.strictObject({ listingId, paused: z.boolean(), idempotencyKey }),
		"destructive",
		async ({ listingId, paused, idempotencyKey }) =>
			modelAnswer(
				await api(paused ? "airside_models_pause" : "airside_models_resume", {
					params: { id: listingId },
					idempotencyKey,
				}),
			),
	);
	tool(
		"airside_file_prices",
		`File complete prices, in USD per million tokens. Warns before large changes. ${review}`,
		z.strictObject({
			listingId,
			pricing,
			note: z.string().max(1000).optional(),
			idempotencyKey,
			confirmation: z
				.string()
				.regex(/^[a-f0-9]{64}$/)
				.optional()
				.describe(
					"Only return the warning's confirmation value after the operator verifies the exact prices and units.",
				),
		}),
		"write",
		async ({ listingId, pricing, note, idempotencyKey, confirmation }) => {
			const params = { id: listingId };
			const current = modelReply.parse(
				(await api("airside_models_retrieve", { params })).content,
			).model;
			const warning = priceWarning(
				listingId,
				current.pricing,
				pricing,
				confirmation,
			);
			if (warning) {
				return result(warning, true);
			}
			return filingAnswer(
				await api("airside_models_price_filings_create", {
					params,
					body: { ...pricing, note },
					idempotencyKey,
				}),
				true,
			);
		},
	);
	tool(
		"airside_file_landing_fee",
		`File a provider or model landing fee and traffic discount. Fractions: 0.2 is 20%. ${review}`,
		z.strictObject({
			providerId,
			idempotencyKey,
			modelId: routingChangeSchema.shape.modelId,
			landingFee: routingChangeSchema.shape.marginPercent,
			trafficDiscount: routingChangeSchema.shape.discountPercent,
		}),
		"write",
		async ({ providerId, idempotencyKey, ...body }) =>
			filingAnswer(
				await api("airside_landing_fee_filings_create", {
					params: { providerId },
					body,
					idempotencyKey,
				}),
			),
	);
	tool(
		"airside_delist",
		"Immediately delist a live model or delete an unlaunched draft. No approval. Ask the operator to confirm the exact listing ID first.",
		z.strictObject({
			listingId,
			confirmListingId: listingId.describe(
				"Repeat the exact listingId after the operator confirms.",
			),
		}),
		"destructive",
		async ({ listingId, confirmListingId }) => {
			if (listingId !== confirmListingId) {
				return result(
					{
						code: "confirmation_required",
						message: "The confirmed listing ID must match. Nothing changed.",
					},
					true,
				);
			}
			return answer(
				await api("airside_models_delete", { params: { id: listingId } }),
			);
		},
	);
	tool(
		"airside_request_relist",
		"Request a relist after a passing preflight on the delisted model. It stays offline until approved.",
		z.strictObject({ listingId, idempotencyKey }),
		"write",
		async ({ listingId, idempotencyKey }) =>
			modelAnswer(
				await api("airside_models_relist_create", {
					params: { id: listingId },
					idempotencyKey,
				}),
				"relist",
			),
	);
}
