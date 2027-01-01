import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { matchedRoutes } from "hono/route";
import { z } from "zod";

import { getActiveClaimedProviderIds } from "@/lib/airside-access.js";
import { airsideKeyAccessSchema } from "@/lib/airside-api-keys.js";
import {
	airsideActor,
	airsideIdempotency,
	airsideJsonBody,
	airsideKeyAuth,
	airsideKeyRateLimit,
	airsideRequestId,
	airsideWriteLog,
	limitErrorDetails,
	noteWrite,
	withPreflightLimit,
	checkFilingPreview,
	filingPreviewCheck,
} from "@/lib/airside-api-middleware.js";
import {
	approvalHistoryQuery,
	listAirsideApprovalHistory,
} from "@/lib/airside-approval-history.js";
import {
	fileListingPrices,
	filingOutcome,
	hasFilingOutcome,
	serializeFiling,
	serializeRoutingFiling,
} from "@/lib/airside-filings.js";
import { carrierImageLimitValue } from "@/lib/airside-image-limit.js";
import {
	queryCompanyIncidentErrors,
	queryCompanyIncidents,
} from "@/lib/airside-incidents.js";
import { regionPricing } from "@/lib/airside-mcp-prices.js";
import {
	airsideModelMetadataSchema,
	diffMetadataChanges,
	pickMetadataChanges,
} from "@/lib/airside-metadata.js";
import {
	createListing,
	createListingSchema,
	findCompanyListings,
	findListing,
	proposedCapabilitiesSchema,
	queueListingPreflight,
	queueNewListingPreflight,
	removeListing,
	removeListingRegion,
	requestRelist,
	serializeModel,
	setListingPaused,
	updateListing,
	updateListingImageLimit,
	verificationMappingSchema,
	withdrawRelistRequest,
} from "@/lib/airside-models.js";
import {
	buildPayoutReport,
	carrierNames,
	findPayoutStatements,
	payoutCarrierIds,
} from "@/lib/airside-payouts.js";
import {
	publicIncidentErrors,
	publicIncidentErrorsSchema,
	publicIncidents,
	publicIncidentsSchema,
	publicIncidentsWindowSchema,
	publicStats,
	publicStatsSchema,
	statsWindowDays,
	statsWindowSchema,
} from "@/lib/airside-public-traffic.js";
import {
	ARCHIVED_FILING_TYPES,
	filingKinds,
	filingStatus,
	filingTypeSchema,
	landingFeesSchema,
	pricingInputSchema,
	publicApproval,
	publicApprovalSchema,
	publicApprovalTypeSchema,
	publicArchivedFiling,
	publicFilingSchema,
	publicLandingFees,
	publicModel,
	publicModelSchema,
	publicPayout,
	publicPayoutSchema,
	publicPreflight,
	publicPreflightRun,
	publicPreflightRunSchema,
	publicPreflightSchema,
	publicPriceFiling,
	publicPricing,
	publicProvider,
	publicProviderSchema,
	publicRoutingFiling,
	storedApprovalType,
	toFiledPrices,
} from "@/lib/airside-public.js";
import {
	fileRoutingChange,
	queryRoutingSettings,
	routingChangeSchema,
} from "@/lib/airside-routing.js";
import { queryCompanyStats } from "@/lib/airside-stats.js";
import {
	decodeCursor,
	inPageOrder,
	keysetRows,
	toPage,
} from "@/lib/keyset-page.js";
import {
	declaresPromptCaching,
	serializeVerification,
} from "@/lib/model-verification.js";
import { createRoute } from "@/utils/create-route.js";
import { AIRSIDE_IMAGE_LIMIT_TEST_HEADER } from "@/vars.js";

import { and, db, eq, inArray, sql, tables } from "@llmgateway/db";

import type { AirsideRequester } from "@/lib/airside-approval-records.js";
import type { PublicFiling } from "@/lib/airside-public.js";
import type { ServerTypes } from "@/vars.js";
import type { RouteConfig } from "@hono/zod-openapi";
import type { AnyColumn } from "@llmgateway/db";
import type { Context } from "hono";

/**
 * The public Airside API: what a carrier does in the console, with a company API
 * key. It calls the same functions as the console (`lib/airside-*.ts`), so every
 * check, filing and approval rule is shared. The company comes from the key; a
 * resource of another company answers 404 like a missing one.
 */
export const v1Airside = new OpenAPIHono<ServerTypes>({
	defaultHook: (result) => {
		if (!result.success) {
			throw new HTTPException(400, {
				message: result.error.issues
					.slice(0, 5)
					.map((issue) =>
						issue.path.length > 0
							? `${issue.path.join(".")}: ${issue.message}`
							: issue.message,
					)
					.join("; "),
			});
		}
	},
});

export const AIRSIDE_API_PATH = "/v1/airside";
export const AIRSIDE_API_URL = `https://internal.llmgateway.io${AIRSIDE_API_PATH}`;

/** The operation a write is logged under, e.g. "models_price_filings_create". */
function operationOf(c: Context): string | undefined {
	const matched = matchedRoutes(c)
		.map(({ path }) => path)
		.filter((path) => !path.endsWith("*"))
		.at(-1);
	const path = matched
		?.slice(AIRSIDE_API_PATH.length)
		.replace(/:([^/]+)/g, "{$1}");
	const operation = v1Airside.openAPIRegistry.definitions.find(
		(definition) =>
			definition.type === "route" &&
			definition.route.path === path &&
			definition.route.method.toUpperCase() === c.req.method,
	);
	return operation?.type === "route"
		? operation.route.operationId?.replace(/^airside_/, "")
		: undefined;
}

v1Airside.openAPIRegistry.registerComponent(
	"securitySchemes",
	"airsideApiKey",
	{
		type: "http",
		scheme: "bearer",
		description: "An Airside API key, created by an owner under API keys.",
	},
);
v1Airside.use("*", airsideRequestId);
v1Airside.use("*", airsideKeyAuth);
v1Airside.use("*", airsideKeyRateLimit);
v1Airside.use("*", airsideJsonBody);
v1Airside.use("*", airsideIdempotency);
v1Airside.use("*", airsideWriteLog(operationOf));

const errorSchema = z.object({
	error: z.literal(true),
	status: z.number().int(),
	code: z.string().openapi({
		description:
			"The reason, stable. See [Errors](/features/airside-api#errors) for all of them.",
		example: "filing_pending",
	}),
	message: z.string().openapi({
		description: "The reason in words. The wording may change.",
	}),
	requestId: z.string(),
});

const ERROR_RESPONSES = Object.fromEntries(
	Object.entries({
		400: "The request is not valid.",
		401: "The key is missing, wrong, revoked or expired.",
		403: "The key may not do this.",
		404: "Your company has no such resource.",
		409: "The current state does not allow this.",
		429: "Too many requests. Wait for `Retry-After` seconds.",
		503: "We cannot do this now. Retry shortly.",
	}).map(([status, description]) => [
		status,
		{ content: { "application/json": { schema: errorSchema } }, description },
	]),
);

interface Sample {
	/** Path parameters, as shell variables a reader sets once. */
	path?: Record<string, string>;
	query?: string;
	body?: unknown;
}

function curl(method: string, path: string, sample: Sample): string {
	const url = path.replace(
		/\{(\w+)\}/g,
		(_, name: string) => sample.path?.[name] ?? `<${name}>`,
	);
	const body =
		sample.body === undefined
			? undefined
			: JSON.stringify(sample.body, null, 2);
	// A shell fills in variables of a heredoc, but not of a quoted string.
	const heredoc = body?.includes("$") ?? false;
	const command = [
		`curl ${method === "get" ? "" : `-X ${method.toUpperCase()} `}"${AIRSIDE_API_URL}${url}${sample.query ? `?${sample.query}` : ""}"`,
		'-H "Authorization: Bearer $AIRSIDE_API_KEY"',
		...(method === "post" || method === "patch"
			? ['-H "Idempotency-Key: $(uuidgen)"']
			: []),
		...(body === undefined
			? []
			: [
					'-H "Content-Type: application/json"',
					heredoc ? "-d @- <<JSON" : `-d '${body}'`,
				]),
	].join(" \\\n  ");
	return heredoc ? `${command}\n${body}\nJSON` : command;
}

const idempotencyHeader = z.object({
	"idempotency-key": z.string().min(1).max(255).optional().openapi({
		description:
			"Repeats of the same request with the same value within 24 hours get the first answer.",
	}),
});

/** A documented operation. Reads need `read`, everything else `read_write`. */
function endpoint<
	P extends string,
	R extends Omit<RouteConfig, "path"> & { path: P; operationId: string },
>(config: R, sample: Sample = {}) {
	const access = config.method === "get" ? "read" : "read_write";
	return createRoute({
		...config,
		description: [config.description, `Access: \`${access}\`.`]
			.filter(Boolean)
			.join(" "),
		tags: ["Airside"],
		security: [{ airsideApiKey: [] }],
		request: {
			...config.request,
			...(config.method === "post" || config.method === "patch"
				? { headers: idempotencyHeader }
				: {}),
		},
		responses: { ...config.responses, ...ERROR_RESPONSES },
		"x-access-level": access,
		"x-codeSamples": [
			{
				id: "curl",
				label: "cURL",
				lang: "bash",
				source: curl(config.method, config.path, sample),
			},
		],
	} as R);
}

const json = <T extends z.ZodType>(schema: T, description: string) => ({
	content: { "application/json": { schema } },
	description,
});

const jsonBody = <T extends z.ZodType>(schema: T) => ({
	content: { "application/json": { schema } },
});

const pageQuery = {
	limit: z.coerce.number().int().min(1).max(100).default(50).openapi({
		description: "Items per page.",
	}),
	cursor: z.string().max(500).optional().openapi({
		description: "`pagination.nextCursor` of the previous page.",
	}),
};

/** Whom the history names: the key's creator, and the key. */
function requester(c: Context): AirsideRequester {
	const { userId, keyId } = airsideActor(c);
	return { userId, apiKeyId: keyId };
}

const paginationSchema = z.object({
	nextCursor: z.string().nullable(),
	hasMore: z.boolean(),
	limit: z.number().int(),
});

function readCursor(cursor: string | undefined) {
	return cursor ? decodeCursor(cursor) : null;
}

const listingParams = z.object({
	id: z.string().openapi({
		description: "The listing's `id`, not its public model ID.",
	}),
});
const LISTING = { id: "$LISTING_ID" };

/** 404 for a provider the company does not run now, whoever else may. */
async function requireActiveProvider(
	providerCompanyId: string,
	providerId: string,
): Promise<void> {
	const active = await getActiveClaimedProviderIds(providerCompanyId);
	if (!active.includes(providerId)) {
		throw new HTTPException(404, { message: "Provider not found" });
	}
}

// ---------------------------------------------------------------------------
// Key
// ---------------------------------------------------------------------------

const getKey = endpoint({
	method: "get",
	path: "/key",
	operationId: "airside_key_retrieve",
	summary: "Check a key",
	description: "The company, access and expiry of the key you send.",
	responses: {
		200: json(
			z.object({
				key: z.object({
					name: z.string(),
					access: airsideKeyAccessSchema,
					expiresAt: z.string().nullable(),
				}),
				company: z.object({ name: z.string() }),
			}),
			"The key you sent.",
		),
	},
});

v1Airside.openapi(getKey, (c) => {
	const actor = airsideActor(c);
	return c.json({
		key: {
			name: actor.keyName,
			access: actor.access,
			expiresAt: actor.expiresAt?.toISOString() ?? null,
		},
		company: { name: actor.companyName },
	});
});

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

async function companyProviders(providerCompanyId: string) {
	const claims = await db.query.providerClaim.findMany({
		where: {
			providerCompanyId: { eq: providerCompanyId },
			status: { ne: "revoked" },
		},
		orderBy: { createdAt: "asc" },
	});
	const names = await carrierNames(claims);
	// A provider claimed again after a rejection shows its latest claim.
	return [
		...new Map(
			claims.map((claim) => [claim.providerId, publicProvider(claim, names)]),
		).values(),
	];
}

const listProviders = endpoint({
	method: "get",
	path: "/providers",
	operationId: "airside_providers_list",
	summary: "List providers",
	description: "The providers your company runs, with their public profile.",
	responses: {
		200: json(
			z.object({ providers: z.array(publicProviderSchema) }),
			"Your providers.",
		),
	},
});

v1Airside.openapi(listProviders, async (c) =>
	c.json({
		providers: await companyProviders(airsideActor(c).providerCompanyId),
	}),
);

const getProvider = endpoint(
	{
		method: "get",
		path: "/providers/{providerId}",
		operationId: "airside_providers_retrieve",
		summary: "Get a provider",
		description:
			"One provider with its public profile. The profile, branding and certifications are edited in the console.",
		request: { params: z.object({ providerId: z.string() }) },
		responses: {
			200: json(z.object({ provider: publicProviderSchema }), "The provider."),
		},
	},
	{ path: { providerId: "$PROVIDER_ID" } },
);

v1Airside.openapi(getProvider, async (c) => {
	const { providerId } = c.req.valid("param");
	const provider = (
		await companyProviders(airsideActor(c).providerCompanyId)
	).find(({ id }) => id === providerId);
	if (!provider) {
		throw new HTTPException(404, { message: "Provider not found" });
	}
	return c.json({ provider });
});

// ---------------------------------------------------------------------------
// Preflights
// ---------------------------------------------------------------------------

const preflightResponse = z.object({ preflight: publicPreflightSchema });

const newPreflightBody = verificationMappingSchema
	.omit({ providerCompanyId: true, modelName: true, promptCaching: true })
	.extend({
		modelId: verificationMappingSchema.shape.modelName.openapi({
			description: "The public model ID developers will send.",
		}),
		pricing: pricingInputSchema.openapi({
			description:
				"The prices you will file. A cached input price makes the preflight test prompt caching.",
		}),
	})
	.strict();

const EXAMPLE_MODEL = {
	providerId: "$PROVIDER_ID",
	modelId: "example-chat-1",
	contextSize: 131072,
	maxOutput: 8192,
	streaming: true,
	tools: true,
	pricing: { inputPerMillion: "0.5", outputPerMillion: "1.5" },
};

const createPreflight = endpoint(
	{
		method: "post",
		path: "/preflights",
		operationId: "airside_preflights_create",
		summary: "Run a preflight for a new model",
		description:
			"Tests a model that is not listed yet against your API, with the capabilities and prices you plan to submit. Poll the preflight until its `status` is `passed` or `failed`, then submit the model with its `id`.",
		request: { body: jsonBody(newPreflightBody) },
		responses: { 202: json(preflightResponse, "The queued preflight.") },
	},
	{ body: EXAMPLE_MODEL },
);

v1Airside.openapi(createPreflight, async (c) => {
	const { providerCompanyId, userId } = airsideActor(c);
	const { modelId, pricing, ...body } = c.req.valid("json");
	await requireActiveProvider(providerCompanyId, body.providerId);
	noteWrite(c, {
		changes: { model: { new: `${body.providerId}/${modelId}` } },
	});
	const filedPrices = toFiledPrices(pricing);
	const preflight = await withPreflightLimit(c, () =>
		queueNewListingPreflight(userId, {
			...body,
			providerCompanyId,
			modelName: modelId,
			pricing: filedPrices,
			promptCaching: declaresPromptCaching(filedPrices),
		}),
	);
	noteWrite(c, { resourceId: preflight.id });
	return c.json({ preflight: publicPreflight(preflight) }, 202);
});

const getPreflight = endpoint(
	{
		method: "get",
		path: "/preflights/{id}",
		operationId: "airside_preflights_retrieve",
		summary: "Get a preflight",
		description: "The status of a preflight and the result of every check.",
		request: { params: z.object({ id: z.string() }) },
		responses: { 200: json(preflightResponse, "The preflight.") },
	},
	{ path: { id: "$PREFLIGHT_ID" } },
);

v1Airside.openapi(getPreflight, async (c) => {
	const row = await db.query.providerModelVerification.findFirst({
		where: {
			id: { eq: c.req.valid("param").id },
			providerCompanyId: { eq: airsideActor(c).providerCompanyId },
		},
	});
	if (!row) {
		throw new HTTPException(404, { message: "Preflight not found" });
	}
	return c.json({ preflight: publicPreflight(serializeVerification(row)) });
});

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

const modelResponse = z.object({ model: publicModelSchema });

async function findPricedListing(providerCompanyId: string, id: string) {
	const [listing] = await findCompanyListings(providerCompanyId, [id]);
	if (!listing) {
		throw new HTTPException(404, { message: "Model not found" });
	}
	return listing;
}

const listModels = endpoint(
	{
		method: "get",
		path: "/models",
		operationId: "airside_models_list",
		summary: "List models",
		description:
			"Your listings, newest first, with metadata, status, live prices and the filing under review.",
		request: {
			query: z.object({
				providerId: z.string().optional(),
				status: z.enum(["draft", "active", "rejected", "delisted"]).optional(),
				...pageQuery,
			}),
		},
		responses: {
			200: json(
				z.object({
					models: z.array(publicModelSchema),
					pagination: paginationSchema,
				}),
				"A page of listings.",
			),
		},
	},
	{ query: "status=active&limit=20" },
);

v1Airside.openapi(listModels, async (c) => {
	const { providerCompanyId } = airsideActor(c);
	const { providerId, status, limit, cursor } = c.req.valid("query");
	const table = tables.providerDraftModel;
	const { rows, pagination } = toPage(
		await keysetRows(
			table,
			{ id: table.id, at: table.createdAt },
			{
				where: and(
					eq(table.providerCompanyId, providerCompanyId),
					providerId ? eq(table.providerId, providerId) : undefined,
					status ? eq(table.status, status) : undefined,
				),
				cursor: readCursor(cursor),
				limit: limit + 1,
			},
		),
		limit,
	);
	const listings = rows.length
		? await findCompanyListings(
				providerCompanyId,
				rows.map(({ id }) => id),
			)
		: [];
	return c.json({
		models: inPageOrder(rows, listings).map((listing) =>
			publicModel(serializeModel(listing)),
		),
		pagination,
	});
});

const getModel = endpoint(
	{
		method: "get",
		path: "/models/{id}",
		operationId: "airside_models_retrieve",
		summary: "Get a model",
		request: { params: listingParams },
		responses: { 200: json(modelResponse, "The listing.") },
	},
	{ path: LISTING },
);

v1Airside.openapi(getModel, async (c) => {
	const listing = await findPricedListing(
		airsideActor(c).providerCompanyId,
		c.req.valid("param").id,
	);
	if (c.env?.airsideMcp && listing.imageLimitVerificationId) {
		c.header(AIRSIDE_IMAGE_LIMIT_TEST_HEADER, listing.imageLimitVerificationId);
	}
	return c.json({ model: publicModel(serializeModel(listing)) });
});

const newModelBody = createListingSchema
	.omit({
		providerCompanyId: true,
		verificationId: true,
		modelName: true,
		pricing: true,
	})
	.extend({
		preflightId: z.string().openapi({
			description:
				"A preflight that passed with exactly these capabilities. If you file a cached input price, the preflight must have had one too.",
		}),
		modelId: createListingSchema.shape.modelName.openapi({
			description:
				"The public model ID developers will send. Fixed once listed.",
		}),
		pricing: pricingInputSchema,
	})
	.strict();

const createModel = endpoint(
	{
		method: "post",
		path: "/models",
		operationId: "airside_models_create",
		summary: "Submit a model",
		description:
			"Drafts the listing and files its launch prices. It goes live once we approve the filing.",
		request: { body: jsonBody(newModelBody) },
		responses: {
			201: json(modelResponse, "The draft, with its filing under review."),
		},
	},
	{
		body: {
			preflightId: "$PREFLIGHT_ID",
			...EXAMPLE_MODEL,
			displayName: "Example Chat 1",
			family: "example",
		},
	},
);

v1Airside.openapi(createModel, async (c) => {
	const { providerCompanyId } = airsideActor(c);
	const { modelId, preflightId, pricing, ...body } = c.req.valid("json");
	await requireActiveProvider(providerCompanyId, body.providerId);
	const filedPrices = toFiledPrices(pricing);
	noteWrite(c, {
		changes: {
			model: { new: `${body.providerId}/${modelId}` },
			prices: { new: publicPricing(filedPrices) },
		},
	});
	const model = await createListing(requester(c), {
		...body,
		providerCompanyId,
		verificationId: preflightId,
		modelName: modelId,
		pricing: filedPrices,
	});
	noteWrite(c, { resourceId: model.id, filingId: model.pendingFiling?.id });
	return c.json({ model: publicModel(model) }, 201);
});

const updateModel = endpoint(
	{
		method: "patch",
		path: "/models/{id}",
		operationId: "airside_models_update",
		summary: "Change a model",
		description:
			"Changes metadata, capabilities or request caps; send only the fields that change. A draft changes at once. On an active model the change is filed for review and shows as `pendingFiling`: a new change withdraws it and files another, sending the same change again does nothing, and sending the live values takes it back. Claiming more than the listing does needs a passed preflight of the change first. Prices have their own endpoint.",
		request: {
			params: listingParams,
			body: jsonBody(airsideModelMetadataSchema.strict()),
		},
		responses: { 200: json(modelResponse, "The listing.") },
	},
	{ path: LISTING, body: { description: "A fast chat model.", maxRpm: 600 } },
);

v1Airside.openapi(updateModel, async (c) => {
	const { providerCompanyId } = airsideActor(c);
	const { id } = c.req.valid("param");
	const body = c.req.valid("json");
	noteWrite(c, { resourceId: id });
	const listing = await findPricedListing(providerCompanyId, id);
	const changes = Object.entries(
		diffMetadataChanges(listing, pickMetadataChanges(body)),
	).map(([field, value]) => [
		field,
		{ old: listing[field as keyof typeof listing], new: value },
	]);
	noteWrite(c, { changes: Object.fromEntries(changes) });
	const open = serializeModel(listing).pendingFiling;
	const model = await updateListing(
		requester(c),
		listing,
		body,
		filingPreviewCheck(c, "metadata"),
	);
	if (model.pendingFiling && model.pendingFiling.id !== open?.id) {
		noteWrite(c, { filingId: model.pendingFiling.id });
	} else if (open && !model.pendingFiling) {
		noteWrite(c, {
			filingId: open.id,
			changes: { filing: { old: "pending", new: "withdrawn" } },
		});
	} else if (listing.status === "active") {
		// The same change again: it is on file already.
		noteWrite(c, { changes: {} });
	}
	return c.json({ model: publicModel(model) });
});

const updateImageLimit = endpoint(
	{
		method: "put",
		path: "/models/{id}/image-limit",
		operationId: "airside_models_image_limit_update",
		summary: "Set the image limit",
		description:
			"How many images one chat request may carry. A new limit is tested with one request and applies once the test passes; `null` removes your limit at once.",
		request: {
			params: listingParams,
			body: jsonBody(
				z.strictObject({
					maxChatInputImages: carrierImageLimitValue.nullable(),
				}),
			),
		},
		responses: { 200: json(modelResponse, "The listing.") },
	},
	{ path: LISTING, body: { maxChatInputImages: 4 } },
);

v1Airside.openapi(updateImageLimit, async (c) => {
	const { providerCompanyId, userId } = airsideActor(c);
	const { id } = c.req.valid("param");
	const { maxChatInputImages } = c.req.valid("json");
	noteWrite(c, { resourceId: id });
	const listing = await findListing(id, providerCompanyId);
	noteWrite(c, {
		changes: {
			maxChatInputImages: {
				old: listing.carrierMaxChatInputImages,
				new: maxChatInputImages,
			},
		},
	});
	return c.json({
		model: publicModel(
			await updateListingImageLimit(
				userId,
				listing,
				maxChatInputImages,
				filingPreviewCheck(c, "image"),
			),
		),
	});
});

const removeModel = endpoint(
	{
		method: "delete",
		path: "/models/{id}",
		operationId: "airside_models_delete",
		summary: "Remove a model",
		description:
			"Deletes a draft. An active model is delisted at once: it stops receiving traffic and only returns through a relist request.",
		request: { params: listingParams },
		responses: {
			200: json(
				z.object({ status: z.enum(["deleted", "delisted"]) }),
				"What happened to the listing.",
			),
		},
	},
	{ path: LISTING },
);

v1Airside.openapi(removeModel, async (c) => {
	const { id } = c.req.valid("param");
	noteWrite(c, { resourceId: id });
	const listing = await findListing(id, airsideActor(c).providerCompanyId);
	const status = await removeListing(
		requester(c),
		listing,
		c.env?.airsideFilingPreview?.type === "delete"
			? (tx, status) => checkFilingPreview(c, tx, { type: "delete", status })
			: undefined,
	);
	noteWrite(c, { changes: { status: { old: listing.status, new: status } } });
	return c.json({ status });
});

const pauseModel = endpoint(
	{
		method: "post",
		path: "/models/{id}/pause",
		operationId: "airside_models_pause",
		summary: "Pause a model",
		description:
			"Takes an active model out of service at once, without review. Open filings stay open.",
		request: { params: listingParams },
		responses: { 200: json(modelResponse, "The paused listing.") },
	},
	{ path: LISTING },
);

const resumeModel = endpoint(
	{
		method: "post",
		path: "/models/{id}/resume",
		operationId: "airside_models_resume",
		summary: "Resume a model",
		description: "Returns a paused model to service at once.",
		request: { params: listingParams },
		responses: { 200: json(modelResponse, "The resumed listing.") },
	},
	{ path: LISTING },
);

async function pauseListing(
	c: Context<ServerTypes>,
	id: string,
	paused: boolean,
) {
	noteWrite(c, { resourceId: id });
	const { pausedAt } = await findListing(id, airsideActor(c).providerCompanyId);
	noteWrite(c, {
		changes: { paused: { old: pausedAt !== null, new: paused } },
	});
	return publicModel(
		await setListingPaused(id, paused, filingPreviewCheck(c, "pause")),
	);
}

v1Airside.openapi(pauseModel, async (c) =>
	c.json({ model: await pauseListing(c, c.req.valid("param").id, true) }),
);

v1Airside.openapi(resumeModel, async (c) =>
	c.json({ model: await pauseListing(c, c.req.valid("param").id, false) }),
);

const createRelist = endpoint(
	{
		method: "post",
		path: "/models/{id}/relist",
		operationId: "airside_models_relist_create",
		summary: "Request a relist",
		description:
			"Asks us to return a delisted model to service at its last approved prices. Needs a preflight that passed after the delisting.",
		request: { params: listingParams },
		responses: { 200: json(modelResponse, "The listing, under review.") },
	},
	{ path: LISTING },
);

v1Airside.openapi(createRelist, async (c) => {
	const { providerCompanyId } = airsideActor(c);
	const { id } = c.req.valid("param");
	noteWrite(c, { resourceId: id });
	const listing = await findListing(id, providerCompanyId);
	return c.json({
		model: publicModel(await requestRelist(requester(c), listing)),
	});
});

const deleteRelist = endpoint(
	{
		method: "delete",
		path: "/models/{id}/relist",
		operationId: "airside_models_relist_delete",
		summary: "Withdraw a relist request",
		request: { params: listingParams },
		responses: { 200: json(modelResponse, "The delisted listing.") },
	},
	{ path: LISTING },
);

v1Airside.openapi(deleteRelist, async (c) => {
	const { id } = c.req.valid("param");
	noteWrite(c, { resourceId: id });
	await findListing(id, airsideActor(c).providerCompanyId);
	return c.json({
		model: publicModel(
			await withdrawRelistRequest(
				requester(c),
				id,
				filingPreviewCheck(c, "withdraw"),
			),
		),
	});
});

const listModelPreflights = endpoint(
	{
		method: "get",
		path: "/models/{id}/preflights",
		operationId: "airside_models_preflights_list",
		summary: "List a model's preflights",
		description: "Past runs of a listing, newest first, yours and ours.",
		request: { params: listingParams, query: z.object(pageQuery) },
		responses: {
			200: json(
				z.object({
					preflights: z.array(publicPreflightRunSchema),
					pagination: paginationSchema,
				}),
				"A page of preflights.",
			),
		},
	},
	{ path: LISTING, query: "limit=5" },
);

v1Airside.openapi(listModelPreflights, async (c) => {
	const { id } = c.req.valid("param");
	const { limit, cursor } = c.req.valid("query");
	await findListing(id, airsideActor(c).providerCompanyId);
	const table = tables.providerModelVerification;
	const { rows, pagination } = toPage(
		await keysetRows(
			table,
			{ id: table.id, at: table.createdAt },
			{
				where: eq(table.draftModelId, id),
				cursor: readCursor(cursor),
				limit: limit + 1,
			},
		),
		limit,
	);
	const runs = rows.length
		? await db.query.providerModelVerification.findMany({
				where: { id: { in: rows.map((row) => row.id) } },
			})
		: [];
	return c.json({
		preflights: inPageOrder(rows, runs).map((run) =>
			publicPreflightRun(serializeVerification(run), run.initiatedBy),
		),
		pagination,
	});
});

const createModelPreflight = endpoint(
	{
		method: "post",
		path: "/models/{id}/preflights",
		operationId: "airside_models_preflights_create",
		summary: "Run a preflight for a listed model",
		description:
			"Tests a listing as it is, or with the capabilities in `proposed` before you change them.",
		request: {
			params: listingParams,
			body: jsonBody(
				z.strictObject({
					proposed: proposedCapabilitiesSchema.strict().optional(),
				}),
			),
		},
		responses: { 202: json(preflightResponse, "The queued preflight.") },
	},
	{ path: LISTING, body: { proposed: { jsonOutput: true } } },
);

v1Airside.openapi(createModelPreflight, async (c) => {
	const { providerCompanyId, userId } = airsideActor(c);
	const { id } = c.req.valid("param");
	const { proposed } = c.req.valid("json");
	noteWrite(c, {
		resourceId: id,
		...(proposed ? { changes: { proposed: { new: proposed } } } : {}),
	});
	const listing = await findListing(id, providerCompanyId);
	const preflight = await withPreflightLimit(c, () =>
		queueListingPreflight(userId, listing, proposed),
	);
	return c.json({ preflight: publicPreflight(preflight) }, 202);
});

// ---------------------------------------------------------------------------
// Prices
// ---------------------------------------------------------------------------

const filingResponse = z.object({ filing: publicFilingSchema });

const createPriceFiling = endpoint(
	{
		method: "post",
		path: "/models/{id}/price-filings",
		operationId: "airside_models_price_filings_create",
		summary: "File new prices",
		description:
			"The new prices apply once we approve the filing. If we agreed with your provider that prices filed through the API need no review, they apply at once. The answer says which: `status` is `pending` or `approved`, with the reason in `statusReason`. One filing per model can be under review.",
		request: {
			params: listingParams,
			body: jsonBody(
				pricingInputSchema.extend({
					note: z.string().max(1000).optional().openapi({
						description: "A message to our reviewers.",
					}),
				}),
			),
		},
		responses: { 201: json(filingResponse, "The filing.") },
	},
	{
		path: LISTING,
		body: {
			inputPerMillion: "0.4",
			outputPerMillion: "1.2",
			note: "Lower serving cost",
		},
	},
);

v1Airside.openapi(createPriceFiling, async (c) => {
	const { providerCompanyId } = airsideActor(c);
	const { id } = c.req.valid("param");
	const { note, ...pricing } = c.req.valid("json");
	noteWrite(c, { resourceId: id });
	const listing = await findPricedListing(providerCompanyId, id);
	const { currentPricing } = serializeModel(listing);
	const filedPrices = toFiledPrices(pricing);
	noteWrite(c, {
		changes: {
			prices: {
				old: currentPricing ? publicPricing(currentPricing) : null,
				new: publicPricing(filedPrices),
			},
		},
	});
	const preview = c.env?.airsideFilingPreview;
	const filing = await fileListingPrices(
		requester(c),
		listing,
		{ ...filedPrices, note },
		preview?.type === "prices"
			? {
					status: preview.status,
					beforeFile: (tx, { current, ...state }) =>
						checkFilingPreview(c, tx, {
							type: "prices",
							...state,
							currentPricing: current ? publicPricing(current) : null,
						}),
				}
			: undefined,
	);
	noteWrite(c, { filingId: filing.id });
	return c.json({ filing: publicPriceFiling(filing, listing) }, 201);
});

const deleteRegion = endpoint(
	{
		method: "delete",
		path: "/models/{id}/regions/{region}",
		operationId: "airside_models_regions_delete",
		summary: "Stop offering a region",
		description:
			"Removes a region and its prices from an active model at once. The other prices stay.",
		request: { params: listingParams.extend({ region: z.string() }) },
		responses: { 200: json(modelResponse, "The listing without the region.") },
	},
	{ path: { ...LISTING, region: "eu" } },
);

v1Airside.openapi(deleteRegion, async (c) => {
	const { providerCompanyId } = airsideActor(c);
	const { id, region } = c.req.valid("param");
	noteWrite(c, { resourceId: id, changes: { region: { old: region } } });
	const listing = await findListing(id, providerCompanyId);
	const check = filingPreviewCheck(c, "region");
	const { model, filingId } = await removeListingRegion(
		requester(c),
		listing,
		region,
		check &&
			((tx, current, status = "active") =>
				check(tx, {
					status,
					regionPricing: regionPricing(
						current ? publicPricing(current) : null,
						region,
					),
				})),
	);
	noteWrite(c, { filingId });
	return c.json({ model: publicModel(model) });
});

// ---------------------------------------------------------------------------
// Landing fees
// ---------------------------------------------------------------------------

const listLandingFees = endpoint({
	method: "get",
	path: "/landing-fees",
	operationId: "airside_landing_fees_list",
	summary: "List landing fees",
	description:
		"The live landing fee and traffic discount of every active provider and model, with the change under review.",
	responses: { 200: json(landingFeesSchema, "The live values.") },
});

v1Airside.openapi(listLandingFees, async (c) =>
	c.json(
		publicLandingFees(
			await queryRoutingSettings(airsideActor(c).providerCompanyId),
		),
	),
);

const createLandingFeeFiling = endpoint(
	{
		method: "post",
		path: "/providers/{providerId}/landing-fee-filings",
		operationId: "airside_landing_fee_filings_create",
		summary: "File a landing fee",
		description:
			"Files a new landing fee and traffic discount for a provider, or for one of its models. It applies once we approve it, or at once if we agreed that with your provider. The answer's `status` and `statusReason` say which.",
		request: {
			params: z.object({ providerId: z.string() }),
			body: jsonBody(
				z.strictObject({
					landingFee: routingChangeSchema.shape.marginPercent.openapi({
						description: "A fraction: 0.2 is 20%.",
					}),
					trafficDiscount: routingChangeSchema.shape.discountPercent.openapi({
						description: "A fraction: 0.1 is 10%.",
					}),
					modelId: routingChangeSchema.shape.modelId.openapi({
						description:
							"The public model ID it applies to. Leave it out for the whole provider.",
					}),
				}),
			),
		},
		responses: { 201: json(filingResponse, "The filing.") },
	},
	{
		path: { providerId: "$PROVIDER_ID" },
		body: { landingFee: 0.25, trafficDiscount: 0.05 },
	},
);

v1Airside.openapi(createLandingFeeFiling, async (c) => {
	const { providerCompanyId } = airsideActor(c);
	const { providerId } = c.req.valid("param");
	const { landingFee, trafficDiscount, modelId = null } = c.req.valid("json");
	noteWrite(c, { resourceId: providerId });
	await requireActiveProvider(providerCompanyId, providerId);
	const { settings } = await queryRoutingSettings(providerCompanyId);
	const provider = settings.find((row) => row.providerId === providerId);
	const live = modelId
		? provider?.modelOverrides.find((model) => model.modelId === modelId)
		: provider;
	noteWrite(c, {
		changes: {
			...(modelId ? { model: { new: `${providerId}/${modelId}` } } : {}),
			landingFee: { old: live?.marginPercent, new: landingFee },
			trafficDiscount: { old: live?.discountPercent, new: trafficDiscount },
		},
	});
	const filing = await fileRoutingChange(
		requester(c),
		providerId,
		{
			providerCompanyId,
			modelId,
			marginPercent: landingFee,
			discountPercent: trafficDiscount,
		},
		c.env?.airsideFilingPreview?.type === "fees"
			? (tx, state) => checkFilingPreview(c, tx, { type: "fees", ...state })
			: undefined,
	);
	noteWrite(c, { filingId: filing.id });
	return c.json({ filing: publicRoutingFiling(filing) }, 201);
});

// ---------------------------------------------------------------------------
// Filings
// ---------------------------------------------------------------------------

const priceFiling = tables.providerPriceFiling;
const routingFiling = tables.providerRoutingFiling;
const history = tables.providerApprovalHistory;

/** Price filings that left their table, kept under the filing's id. */
const archivedFilings = (providerCompanyId: string) =>
	and(
		eq(history.providerCompanyId, providerCompanyId),
		sql`${history.id} = 'price:' || ${history.subjectId}`,
	);

/** The company's filings with these ids. Archived ones come last. */
async function findFilings(
	providerCompanyId: string,
	ids: string[],
): Promise<PublicFiling[]> {
	const where = {
		id: { in: ids },
		providerCompanyId: { eq: providerCompanyId },
	};
	const outcome = (
		row: Parameters<typeof filingOutcome>[0] & { autoApproved: boolean },
	) => {
		const status = filingOutcome(row);
		return {
			...filingStatus(status, row.autoApproved),
			...(status === "withdrawn" ? { reviewNote: null } : {}),
		};
	};
	const [prices, landingFees] = await Promise.all([
		db.query.providerPriceFiling.findMany({
			where,
			with: { draftModel: { columns: { modelName: true, providerId: true } } },
		}),
		db.query.providerRoutingFiling.findMany({ where }),
	]);
	// Second, so a filing that is archived meanwhile is not missed.
	const archived = await db
		.select()
		.from(history)
		.where(
			and(archivedFilings(providerCompanyId), inArray(history.subjectId, ids)),
		);
	return [
		...prices.flatMap((row) =>
			row.draftModel
				? [
						{
							...publicPriceFiling(serializeFiling(row), row.draftModel),
							...outcome(row),
						},
					]
				: [],
		),
		...landingFees.map((row) => ({
			...publicRoutingFiling(serializeRoutingFiling(row)),
			...outcome(row),
		})),
		...archived.map(publicArchivedFiling),
	];
}

const listFilings = endpoint(
	{
		method: "get",
		path: "/filings",
		operationId: "airside_filings_list",
		summary: "List filings",
		description:
			"Every filing for your models, prices and landing fees, newest first, with its status and our review note.",
		request: {
			query: z.object({
				status: publicFilingSchema.shape.status.optional(),
				type: filingTypeSchema.optional(),
				listingId: z.string().optional(),
				...pageQuery,
			}),
		},
		responses: {
			200: json(
				z.object({
					filings: z.array(publicFilingSchema),
					pagination: paginationSchema,
				}),
				"A page of filings.",
			),
		},
	},
	{ query: "status=pending" },
);

v1Airside.openapi(listFilings, async (c) => {
	const { providerCompanyId } = airsideActor(c);
	const { status, type, listingId, limit, cursor } = c.req.valid("query");
	const page = { cursor: readCursor(cursor), limit: limit + 1 };
	// An archived filing keeps its time in milliseconds only. Sorted by more, it
	// would move, and could come back on the next page.
	const filedAt = (column: AnyColumn) =>
		sql`date_trunc('milliseconds', ${column})`;
	const [priceRows, routingRows] = await Promise.all([
		type === "landing_fee"
			? []
			: keysetRows(
					priceFiling,
					{ id: priceFiling.id, at: filedAt(priceFiling.createdAt) },
					{
						where: and(
							eq(priceFiling.providerCompanyId, providerCompanyId),
							status ? hasFilingOutcome(priceFiling, status) : undefined,
							type ? inArray(priceFiling.kind, filingKinds(type)) : undefined,
							listingId ? eq(priceFiling.draftModelId, listingId) : undefined,
						),
						...page,
					},
				),
		(type && type !== "landing_fee") || listingId
			? []
			: keysetRows(
					routingFiling,
					{ id: routingFiling.id, at: filedAt(routingFiling.createdAt) },
					{
						where: and(
							eq(routingFiling.providerCompanyId, providerCompanyId),
							status ? hasFilingOutcome(routingFiling, status) : undefined,
						),
						...page,
					},
				),
	]);
	// Read after the live filings, so one that is archived meanwhile is found
	// at least once.
	const archivedRows =
		type === "landing_fee"
			? []
			: await keysetRows(
					history,
					{ id: history.subjectId, at: filedAt(history.requestedAt) },
					{
						where: and(
							archivedFilings(providerCompanyId),
							status ? eq(history.status, status) : undefined,
							type ? eq(history.type, ARCHIVED_FILING_TYPES[type]) : undefined,
							listingId ? eq(history.listingId, listingId) : undefined,
						),
						...page,
					},
				);
	const found = new Map(
		[...priceRows, ...archivedRows, ...routingRows].map((row) => [row.id, row]),
	);
	const { rows, pagination } = toPage(
		[...found.values()].sort((a, b) =>
			a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1,
		),
		limit,
	);
	const filings = rows.length
		? await findFilings(
				providerCompanyId,
				rows.map(({ id }) => id),
			)
		: [];
	return c.json({ filings: inPageOrder(rows, filings), pagination });
});

const getFiling = endpoint(
	{
		method: "get",
		path: "/filings/{id}",
		operationId: "airside_filings_retrieve",
		summary: "Get a filing",
		description:
			"One filing by its ID, also after it was replaced or withdrawn.",
		request: { params: z.object({ id: z.string() }) },
		responses: { 200: json(filingResponse, "The filing.") },
	},
	{ path: { id: "$FILING_ID" } },
);

v1Airside.openapi(getFiling, async (c) => {
	const filings = await findFilings(airsideActor(c).providerCompanyId, [
		c.req.valid("param").id,
	]);
	const filing = filings.at(-1);
	if (!filing) {
		throw new HTTPException(404, { message: "Filing not found" });
	}
	return c.json({ filing });
});

// ---------------------------------------------------------------------------
// Approval history
// ---------------------------------------------------------------------------

const listApprovalHistory = endpoint(
	{
		method: "get",
		path: "/approval-history",
		operationId: "airside_approval_history_list",
		summary: "List the approval history",
		description:
			"Every request and decision on the console's Filings page, newest first: claims, new models, prices, landing fees, model details, branding, delisting, relisting, audit report uploads, certification, your upstream credential, settings and ownership. Set `auditHistory=true` to include uploads and superseded certificates. History types and statuses can be added; accept unknown values. Uploads show the time, sender and `newValue.reportType`, never the file or its name. An issued certificate takes its request date and sender from the latest new report reviewed. Renewals mark the previous certificate `superseded`, not `revoked`. Each names who asked, with which API key, and who decided. `filingId` leads to the filing in `/filings`. Never holds a credential.",
		request: {
			query: z.object({
				type: publicApprovalTypeSchema.optional(),
				status: publicApprovalSchema.shape.status.optional(),
				auditHistory: approvalHistoryQuery.shape.auditHistory.openapi({
					description:
						"Include audit uploads and supersessions. Off by default unless filtering for `audit_report`, `uploaded` or `superseded`.",
				}),
				from: approvalHistoryQuery.shape.from.openapi({
					description: "Requests from this time on, in UTC.",
					example: "2026-12-01T00:00:00Z",
				}),
				to: approvalHistoryQuery.shape.to.openapi({
					description: "Requests before this time, in UTC.",
				}),
				...pageQuery,
			}),
		},
		responses: {
			200: json(
				z.object({
					approvals: z.array(publicApprovalSchema),
					recordedSince: z.string().nullable().openapi({
						description:
							"When full recording started for your company. Older entries may miss names, dates or values.",
					}),
					pagination: paginationSchema,
				}),
				"A page of the history.",
			),
		},
	},
	{ query: "type=prices&status=approved" },
);

v1Airside.openapi(listApprovalHistory, async (c) => {
	const { type, ...query } = c.req.valid("query");
	const { items, nextCursor, recordedSince } = await listAirsideApprovalHistory(
		airsideActor(c).providerCompanyId,
		{ ...query, type: type && storedApprovalType(type) },
	);
	return c.json({
		approvals: items.map(publicApproval),
		recordedSince,
		pagination: {
			nextCursor,
			hasMore: nextCursor !== null,
			limit: query.limit,
		},
	});
});

// ---------------------------------------------------------------------------
// Traffic
// ---------------------------------------------------------------------------

const getStats = endpoint(
	{
		method: "get",
		path: "/stats",
		operationId: "airside_stats_retrieve",
		summary: "Get traffic",
		description:
			"Requests, errors, tokens and billed traffic in USD of your active providers: in total, per model and per UTC day. Errors are upstream and gateway errors.",
		request: {
			query: z.object({
				providerId: z.string().optional(),
				window: statsWindowSchema.default("30d").openapi({
					description: "How far back to count.",
				}),
			}),
		},
		responses: { 200: json(publicStatsSchema, "The traffic.") },
	},
	{ query: "window=7d" },
);

v1Airside.openapi(getStats, async (c) => {
	const { providerCompanyId } = airsideActor(c);
	const { providerId, window } = c.req.valid("query");
	if (providerId) {
		await requireActiveProvider(providerCompanyId, providerId);
	}
	const stats = await queryCompanyStats(providerCompanyId, {
		days: statsWindowDays(window),
		providerId,
	});
	return c.json(publicStats(window, stats));
});

const booleanQuery = z.enum(["true", "false"]).optional();

const incidentQuery = {
	providerId: z.string().optional(),
	modelId: z.string().optional().openapi({
		description: "Only this model, by its public model ID.",
	}),
	region: z.string().optional().openapi({
		description: "Only this region, for example `eu`.",
	}),
	window: publicIncidentsWindowSchema.default("24h").openapi({
		description: "How far back to look.",
	}),
	includeByok: booleanQuery.openapi({
		description: "Also count requests customers sent with their own keys.",
	}),
};

const listIncidents = endpoint(
	{
		method: "get",
		path: "/incidents",
		operationId: "airside_incidents_list",
		summary: "List incidents",
		description:
			"Failed requests per model in the window. Only upstream and gateway errors count.",
		request: { query: z.object(incidentQuery) },
		responses: { 200: json(publicIncidentsSchema, "The failing models.") },
	},
	{ query: "window=24h" },
);

v1Airside.openapi(listIncidents, async (c) => {
	const query = c.req.valid("query");
	const { providerCompanyId } = airsideActor(c);
	return c.json(
		publicIncidents(
			query.window,
			await queryCompanyIncidents(providerCompanyId, query),
		),
	);
});

const listIncidentErrors = endpoint(
	{
		method: "get",
		path: "/incidents/errors",
		operationId: "airside_incidents_errors_list",
		summary: "List incident errors",
		description:
			"The errors behind your incidents, by status and classification, with their counts, their times and the models each one hit. Without your API's error texts: they can hold customer content, and you find them in your own logs. Limited to 10 requests per minute for your company.",
		request: {
			query: z.object({
				...incidentQuery,
				includeRetried: booleanQuery.openapi({
					description: "`false` leaves out attempts we retried.",
				}),
			}),
		},
		responses: { 200: json(publicIncidentErrorsSchema, "The top errors.") },
	},
	{ query: "window=24h" },
);

v1Airside.openapi(listIncidentErrors, async (c) => {
	await limitErrorDetails(c);
	const query = c.req.valid("query");
	const { providerCompanyId } = airsideActor(c);
	return c.json(
		publicIncidentErrors(
			query.window,
			await queryCompanyIncidentErrors(providerCompanyId, query, {
				withTexts: false,
			}),
		),
	);
});

// ---------------------------------------------------------------------------
// Payouts
// ---------------------------------------------------------------------------

const listPayouts = endpoint({
	method: "get",
	path: "/payouts",
	operationId: "airside_payouts_list",
	summary: "List payout statements",
	description:
		"Your monthly statements, newest first. A `draft` can still change; amounts are USD.",
	request: { query: z.object(pageQuery) },
	responses: {
		200: json(
			z.object({
				payouts: z.array(publicPayoutSchema),
				pagination: paginationSchema,
			}),
			"A page of statements.",
		),
	},
});

v1Airside.openapi(listPayouts, async (c) => {
	const { providerCompanyId } = airsideActor(c);
	const { limit, cursor } = c.req.valid("query");
	const table = tables.airsidePayoutStatement;
	const carriers = [...(await payoutCarrierIds(providerCompanyId))];
	const { rows, pagination } = toPage(
		await keysetRows(
			table,
			{ id: table.id, at: table.periodStart },
			{
				where: and(
					eq(table.providerCompanyId, providerCompanyId),
					inArray(table.providerId, carriers),
				),
				cursor: readCursor(cursor),
				limit: limit + 1,
			},
		),
		limit,
	);
	const statements = await findPayoutStatements(
		providerCompanyId,
		rows.map(({ id }) => id),
	);
	return c.json({
		payouts: inPageOrder(rows, statements).map(publicPayout),
		pagination,
	});
});

const payoutParams = z.object({ id: z.string() });

const getPayout = endpoint(
	{
		method: "get",
		path: "/payouts/{id}",
		operationId: "airside_payouts_retrieve",
		summary: "Get a payout statement",
		request: { params: payoutParams },
		responses: {
			200: json(z.object({ payout: publicPayoutSchema }), "The statement."),
		},
	},
	{ path: { id: "$PAYOUT_ID" } },
);

v1Airside.openapi(getPayout, async (c) => {
	const [statement] = await findPayoutStatements(
		airsideActor(c).providerCompanyId,
		[c.req.valid("param").id],
	);
	if (!statement) {
		throw new HTTPException(404, { message: "Statement not found" });
	}
	return c.json({ payout: publicPayout(statement) });
});

const getPayoutReport = endpoint(
	{
		method: "get",
		path: "/payouts/{id}/report",
		operationId: "airside_payouts_report",
		summary: "Download a payout report",
		description:
			"The traffic behind a statement as CSV, one row per model. Recomputed from current data.",
		request: { params: payoutParams },
		responses: {
			200: {
				content: { "text/csv": { schema: z.string() } },
				description: "The report.",
			},
		},
	},
	{ path: { id: "$PAYOUT_ID" } },
);

v1Airside.openapi(getPayoutReport, async (c) => {
	const { csv, filename } = await buildPayoutReport(
		airsideActor(c).providerCompanyId,
		c.req.valid("param").id,
	);
	return c.body(csv, 200, {
		"Content-Type": "text/csv; charset=utf-8",
		"Content-Disposition": `attachment; filename="${filename}"`,
	});
});

// Without this, an unknown path would fall through to the console's session
// routes and answer in their shape.
v1Airside.all("*", () => {
	throw new HTTPException(404, { message: "No such endpoint." });
});
