import { OpenAPIHono } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	recordApproval,
	recordAdminChange,
	settleLinkedKeyHistory,
} from "@/lib/airside-approval-records.js";
import { finishProviderKeyApproval } from "@/lib/airside-carrier-keys.js";
import {
	listAirsideModelIds,
	validateAirsideKey,
} from "@/lib/airside-provider-key.js";
import { getContentFilterSettings } from "@/lib/content-filter-settings.js";
import {
	buildIncidentErrorScopeClause,
	type ErrorScope,
	errorScopeSchema,
} from "@/lib/error-filters.js";
import {
	type CoverageKey,
	findUncheckedRequestsRisk,
	lockCheckCoverage,
	PROVIDER_KEY_VARIANTS,
} from "@/lib/internal-check-coverage.js";
import {
	awaitsKinds,
	defaultAudience,
	listsEveryKind,
	pendingCarrierKeyIds,
	SKIPPED_REQUESTS,
	skippedRequests,
	takesAudience,
} from "@/lib/managed-key-kinds.js";
import {
	buildErrorTimeline,
	errorTimelineSchema,
	incidentErrorTypesSchema,
	notRetriedClause,
	providerKeyErrorWindowSchema,
	queryIncidentErrorTypes,
	queryIncidentMappings,
	resolveMappingErrorWindow,
} from "@/lib/mapping-error-shapes.js";
import { buildOrganizationSearchFilter } from "@/lib/organization-search.js";
import {
	allowedModelsSchema,
	normalizeAllowedModels,
	pickAllowedValidationModel,
	validateAllowedModels,
} from "@/lib/provider-key-allowed-models.js";
import {
	modelRateLimitModelIds,
	normalizeModelRateLimits,
	pickProviderKeyRateLimits,
	providerKeyRateLimitsInputShape,
	providerKeyRateLimitsOutputShape,
	providerKeyRateLimitUpdates,
} from "@/lib/provider-key-rate-limits.js";
import {
	bucketLabel,
	hourBucketStarts,
	utcDayBucketStarts,
} from "@/lib/series-buckets.js";
import {
	getBucketUnitForWindow,
	getTokenWindowStartDate,
	getWindowBucketTimestamps,
	getWindowRange,
	spendWindowSchema,
	tokenWindowSchema,
} from "@/lib/stats-window.js";
import { adminMiddleware } from "@/middleware/admin.js";
import { createNullableLimitSchema } from "@/routes/keys-api.js";
import { createRoute } from "@/utils/create-route.js";

import {
	collectProviderEnvCredentials,
	countEnvCredentialsByVariant,
	encryptProviderKey,
	getManagedCredentialConfigKeys,
	getMissingManagedCredentialKeys,
	getPinnedValidationModel,
	getUnknownManagedCredentialKeys,
	managedCredentialValidationOptions,
	MODEL_PROBE_TIMEOUT_MS,
	probeProviderKeyModel,
	providerKeyEncryptionScope,
	readProviderEnvInventory,
	readProviderKey,
	redactToken,
	validateProviderKey,
	getInvalidManagedCredentialHostnameLabels,
} from "@llmgateway/actions";
import { logPlatformAuditEvent } from "@llmgateway/audit";
import {
	and,
	asc,
	cdb,
	db,
	desc,
	drizzleCache,
	eq,
	getTableName,
	gte,
	deletedProviderKeyStatus,
	inArray,
	isRemovedProviderKeyStatus,
	lt,
	notInArray,
	REMOVED_PROVIDER_KEY_STATUSES,
	shortid,
	sql,
	tables,
	or,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	getProviderEnvExclusiveGroups,
	getProviderEnvExclusiveViolations,
	getProviderEnvKeys,
	getRegionScopedDefaultRegion,
	providers,
} from "@llmgateway/models";
import {
	createEmptyProviderModelsByKind,
	FAILING_CREDENTIAL_ERROR_RATE,
	FAILING_CREDENTIAL_MIN_REQUESTS,
	FAILING_CREDENTIAL_WINDOW_HOURS,
	deriveStabilityMetrics,
	failingCredentialWindowStart,
	getFailingCredentialRate,
	getModelIdsByProvider,
	getModelIdsByProviderAndKind,
	CLOUDFLARE_ACCOUNT_ID_MESSAGE,
	CLOUDFLARE_ACCOUNT_ID_REGEX,
	PROVIDER_HOSTNAME_LABEL_MESSAGE,
} from "@llmgateway/shared";
import { getApiKeyFingerprint } from "@llmgateway/shared/api-key-hash";
import { maskToken } from "@llmgateway/shared/mask-token";

import { assertProviderBaseUrlAllowed } from "./keys-provider.js";

import type { ServerTypes } from "@/vars.js";
import type {
	InferSelectModel,
	ProviderKeyTrafficScope,
	ProviderKeyVariant,
} from "@llmgateway/db";
import type {
	ProviderDefinition,
	ProviderId,
	ProviderValidationResult,
} from "@llmgateway/models";

const usageWindowSchema = z.enum(["all", "4h", "1d", "7d", "30d"]);
const selectionStrategySchema = z.enum(["ordered", "round_robin"]);

/** Refusal of a change that would leave the content filter without a credential. */
const uncheckedRequestsResponse = {
	content: {
		"application/json": {
			schema: z.object({
				code: z.literal("unchecked_requests"),
				message: z.string(),
			}),
		},
	},
	description:
		"The change leaves the content filter without a credential. With `code`, repeat it with `allowUncheckedRequests` to go ahead; without, only some kinds of organizations would go unchecked and it is always refused.",
};

export const adminProviderCredentials = new OpenAPIHono<ServerTypes>();

adminProviderCredentials.use("/*", adminMiddleware);

const variantSchema = z.enum(PROVIDER_KEY_VARIANTS);
/**
 * Organization kinds the credential serves, exactly. Left out or null, a new
 * credential gets `defaultAudience` and a stored one keeps its list. Not accepted for
 * a credential that is dedicated or for internal checks only.
 */
const audienceInputSchema = z.array(variantSchema).min(1).nullable().optional();
const statusSchema = z.enum(["active", "inactive"]);
const trafficScopeSchema = z.enum([
	"all",
	"customer",
	"internal",
] as const satisfies readonly ProviderKeyTrafficScope[]);

// One probe gating a write: a save must not hang, so it keeps a short budget.
const SAVE_VALIDATION_TIMEOUT_MS = 30_000;

const dedicatedOrganizationSchema = z.object({
	id: z.string(),
	/** Null when the organization no longer exists. */
	name: z.string().nullable(),
	billingEmail: z.string().nullable(),
});

type DedicatedOrganization = z.infer<typeof dedicatedOrganizationSchema>;

const dedicatedOrganizationIdsSchema = z
	.array(z.string().min(1).max(64))
	.max(100)
	.nullable()
	.optional();

const credentialSchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	provider: z.string(),
	comment: z.string().nullable(),
	/** First kind of `audience`; decides alone only while that is null. */
	variant: variantSchema,
	/**
	 * The organization kinds this credential serves, exactly: it is never used
	 * for the others, not even as a fallback. Null for a credential that is
	 * dedicated or for internal checks only, and for one that still falls back
	 * by `variant`: its provider had a credential for a single kind, or an
	 * active one with a list, when lists replaced that rule.
	 */
	audience: z.array(variantSchema).nullable(),
	/**
	 * A carrier filed this key, and nobody picked its kinds yet: they are settled
	 * when it goes into service, unless the save names them.
	 */
	kindsUnsettled: z.boolean(),
	/** Requests it is skipped for whatever the kind, besides other models. */
	skippedFor: z.array(z.enum(SKIPPED_REQUESTS)),
	selectionStrategy: selectionStrategySchema,
	region: z.string().nullable(),
	status: z
		.enum(["active", "inactive", "pending_deletion", "deleted"])
		.nullable(),
	/** Start of the teardown grace period for a "pending_deletion" credential. */
	deletionRequestedAt: z.date().nullable(),
	config: z.record(z.string(), z.string()),
	/** USD spend cap; the credential auto-deactivates when usage reaches it. */
	usageLimit: z.string().nullable(),
	/** Cumulative upstream spend (USD) attributed by the billing worker. */
	usage: z.string(),
	maskedToken: z.string(),
	/** The provider key a custom Airside carrier's claim points at. */
	carrierKey: z.boolean(),
	/**
	 * HMAC fingerprint of the token, identical to `log.usedApiKeyHash` on the
	 * requests this credential served. The token itself is never returned.
	 */
	tokenHash: z.string().nullable(),
	/**
	 * Canonical model ids this credential may serve; routing skips it for any
	 * other model. Null means the credential serves the provider's full
	 * catalogue.
	 */
	allowedModels: z.array(z.string()).nullable(),
	/** Whether the daily model sync may append newly served models. */
	modelSyncEnabled: z.boolean(),
	/** Whether requests served by this credential send the organization's safety identifier upstream. */
	forwardSafetyIdentifier: z.boolean(),
	/** Whether its requests are left out of failing-credential notices and model error-rate alerts. */
	excludeFromErrorAlerts: z.boolean(),
	/** Request and token caps; the credential leaves rotation while at one. */
	...providerKeyRateLimitsOutputShape,
	/**
	 * Organizations this credential is dedicated to. Each uses only its
	 * dedicated credentials for the provider; empty means the shared fleet.
	 */
	dedicatedOrganizations: z.array(dedicatedOrganizationSchema),
	/**
	 * Dedicated only: whether its organizations fall back to the shared fleet
	 * (shared credentials, else the env vars) when no dedicated credential can
	 * serve a request. False locks them to their dedicated credentials.
	 */
	dedicatedFallback: z.boolean(),
	/**
	 * What the credential serves: customer requests, the gateway's own internal
	 * checks (content filter, request classifier, gateway web search), or all.
	 */
	trafficScope: trafficScopeSchema,
});

/**
 * Rolling 24h request/error counts for one credential, from
 * `provider_key_hourly_stats`. Zeroes mean the credential served no attributed
 * traffic in the window, not that the counts are unknown.
 */
const credentialRecentStatsSchema = z.object({
	requestCount: z.number(),
	errorCount: z.number(),
	clientErrorCount: z.number(),
	gatewayErrorCount: z.number(),
	upstreamErrorCount: z.number(),
});

/**
 * One UTC day of a credential's traffic, for the in-table sparklines. Zero-filled
 * server-side so every credential carries the same day grid and the client can
 * draw the series without reconstructing the window.
 */
const credentialDailyPointSchema = z.object({
	/** Start of the UTC day, ISO-8601. */
	date: z.string(),
	cost: z.number(),
	requestCount: z.number(),
	errorCount: z.number(),
	clientErrorCount: z.number(),
	gatewayErrorCount: z.number(),
	upstreamErrorCount: z.number(),
});

/** Windows the credentials table can show its error rate over. */
const errorWindowSchema = usageWindowSchema;

type ErrorWindow = z.infer<typeof errorWindowSchema>;

/** One bucket of the error-rate window; `date` is the bucket start, ISO-8601. */
const credentialErrorPointSchema = credentialDailyPointSchema.omit({
	cost: true,
});

type CredentialErrorPoint = z.infer<typeof credentialErrorPointSchema>;

/** List view only — the mutation responses do not compute the rollup. */
const listedCredentialSchema = credentialSchema.extend({
	/** Spend in `usageWindow`; lifetime `usage` remains unchanged for caps. */
	windowUsage: z.string(),
	last24h: credentialRecentStatsSchema,
	/**
	 * The last 7 UTC days, oldest first, always 7 entries. The final entry is the
	 * day in progress, so its cost is partial by construction.
	 */
	last7dDaily: z.array(credentialDailyPointSchema),
	/**
	 * The requested `errorWindow`, zero-filled and oldest first: per hour for 4h
	 * and 1d, per UTC day for 7d. The final bucket is still in progress.
	 */
	errorSeries: z.array(credentialErrorPointSchema),
});

const configKeySchema = z.object({
	key: z.string(),
	envVar: z.string(),
	required: z.boolean(),
});

/**
 * One API key currently configured through the deployment's environment,
 * masked and fingerprinted exactly like a managed credential so an operator
 * can tell which keys serve traffic and correlate them with
 * `log.usedApiKeyHash`. The plaintext never leaves the process that holds it.
 */
const envCredentialSchema = z.object({
	/** Variable the key comes from, including any variant/region suffix. */
	envVar: z.string(),
	variant: variantSchema,
	/** Region the variable is scoped to via `__{REGION}`, null for the base. */
	region: z.string().nullable(),
	/** Position in the comma-separated list; matches the gateway's configIndex. */
	index: z.number(),
	maskedToken: z.string(),
	/** HMAC fingerprint, identical to `log.usedApiKeyHash` on requests it served. */
	tokenHash: z.string(),
});

const catalogEntrySchema = z.object({
	id: z.string(),
	name: z.string(),
	/** A custom Airside carrier; its credential can serve as the carrier's provider key. */
	carrier: z.boolean(),
	/** Env var carrying the API key, shown so admins can find what to migrate. */
	apiKeyEnvVar: z.string().nullable(),
	/** Whether that env var is set wherever the reported keys were read from. */
	apiKeyEnvConfigured: z.boolean(),
	/**
	 * API keys configured through env vars per audience, so the form can show
	 * what a managed credential would be replacing for each one.
	 */
	apiKeyEnvCounts: z.object({
		default: z.number(),
		enterprise: z.number(),
		plans: z.number(),
	}),
	/**
	 * Every API key the environment `envSource` names currently holds for this
	 * provider — the gateway's, or this process's own when no gateway has
	 * published — across the base variable and its variant/region overrides.
	 * These are read-only from the dashboard: they can only be changed by
	 * redeploying, and once the provider has any active managed credential all
	 * of them stop being used — managed credentials replace the environment for
	 * their provider rather than taking precedence key by key.
	 */
	envCredentials: z.array(envCredentialSchema),
	/**
	 * Regions the provider's catalogue declares. Empty for providers that are
	 * not region-scoped, in which case a credential must not carry a region at
	 * all — there is nothing for it to select against.
	 */
	regions: z.array(z.object({ id: z.string(), label: z.string() })),
	/** Region used when a credential does not pin one. Null when not region-scoped. */
	defaultRegion: z.string().nullable(),
	/**
	 * Whether a credential must pin a region: the provider has no global region,
	 * so each key belongs to exactly one (Alibaba).
	 */
	regionRequired: z.boolean(),
	configKeys: z.array(configKeySchema),
	/**
	 * Groups of settings where exactly one member must be supplied. The form
	 * uses these to explain the choice and to keep the operator from filling
	 * more than one.
	 */
	exclusiveConfigGroups: z.array(
		z.object({ keys: z.array(z.string()), description: z.string() }),
	),
	/**
	 * Canonical model ids the catalogue currently maps to this provider
	 * (deactivated mappings excluded), for the allowed-models picker.
	 */
	models: z.array(z.string()),
	/** Catalogue models grouped by the request surface used to invoke them. */
	modelsByKind: z.object({
		text: z.array(z.string()),
		image: z.array(z.string()),
		ocr: z.array(z.string()),
		embedding: z.array(z.string()),
		video: z.array(z.string()),
		decision: z.array(z.string()),
		rerank: z.array(z.string()),
	}),
});

type CredentialRow = typeof tables.providerKey.$inferSelect;

/**
 * Serializes a credential for the admin dashboard. Deliberately an explicit
 * allowlist rather than a spread: `row` is a full `provider_key` record
 * carrying `tokenCiphertext`, which must never leave this process.
 * Once stored, a token is write-only — an operator identifies a credential by
 * its mask, its note, and `tokenHash`, which matches `log.usedApiKeyHash` on
 * the requests it served.
 */
interface CredentialContext {
	carrierKeyIds: Set<string>;
	pendingCarrierKeyIds: Set<string>;
	organizations: Map<string, DedicatedOrganization>;
}

async function findDedicatedOrganizations(
	ids: string[],
): Promise<Map<string, DedicatedOrganization>> {
	if (ids.length === 0) {
		return new Map();
	}
	const rows = await db
		.select({
			id: tables.organization.id,
			name: tables.organization.name,
			billingEmail: tables.organization.billingEmail,
		})
		.from(tables.organization)
		.where(inArray(tables.organization.id, ids));
	return new Map(rows.map((row) => [row.id, row]));
}

/** What {@link toCredential} needs beyond the row, loaded once per response. */
async function loadCredentialContext(
	rows: CredentialRow[],
): Promise<CredentialContext> {
	const [carrierKeyIds, pendingIds, organizations] = await Promise.all([
		linkedCarrierKeyIds(),
		pendingCarrierKeyIds(db),
		findDedicatedOrganizations([
			...new Set(rows.flatMap((row) => row.dedicatedOrganizationIds ?? [])),
		]),
	]);
	return { carrierKeyIds, pendingCarrierKeyIds: pendingIds, organizations };
}

/**
 * Dedupes the submitted organization ids and rejects unknown or deleted ones
 * not already in `current`. An empty list clears the dedication (null).
 */
async function normalizeDedicatedOrganizationIds(
	ids: string[] | null | undefined,
	current: string[] | null = null,
): Promise<string[] | null> {
	const unique = [
		...new Set((ids ?? []).map((id) => id.trim()).filter(Boolean)),
	];
	if (unique.length === 0) {
		return null;
	}
	// Organizations already on the credential stay even once deleted, so an
	// unrelated edit still saves; newly added ones must exist and be live.
	const added = unique.filter((id) => !current?.includes(id));
	if (added.length === 0) {
		return unique;
	}
	const live = await db
		.select({ id: tables.organization.id })
		.from(tables.organization)
		.where(
			and(
				inArray(tables.organization.id, added),
				sql`${tables.organization.status} IS DISTINCT FROM 'deleted'`,
			),
		);
	const found = new Set(live.map((row) => row.id));
	const missing = added.filter((id) => !found.has(id));
	if (missing.length > 0) {
		throw new HTTPException(400, {
			message: `Unknown or deleted organization: ${missing.join(", ")}`,
		});
	}
	return unique;
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Change credentials in one transaction. The cached client would evict inside
 * it, before the commit, so a gateway could cache the old row again.
 */
async function writeCredential<T>(
	write: (tx: Transaction) => Promise<T>,
): Promise<T> {
	const result = await db.transaction(write);
	await drizzleCache.onMutate({
		tables: [
			getTableName(tables.providerKey),
			getTableName(tables.providerClaim),
		],
	});
	return result;
}

/** `findUncheckedRequestsRisk` with other saves held off until the write. */
async function findRiskBeforeWrite(
	tx: Transaction,
	provider: string,
	id: string,
	next: CoverageKey | null,
	replacedId?: string | null,
): Promise<string | null> {
	await lockCheckCoverage(tx, provider);
	return await findUncheckedRequestsRisk(
		tx,
		await getContentFilterSettings(tx),
		provider,
		id,
		next,
		replacedId,
	);
}

/** Records who changed the kinds a credential serves; nothing when they stay. */
async function auditAudienceChange(
	actor: { id: string; email: string },
	key: Pick<
		InferSelectModel<typeof tables.providerKey>,
		"id" | "provider" | "audience"
	>,
	previous: ProviderKeyVariant[] | null,
	executor: Parameters<typeof logPlatformAuditEvent>[1],
) {
	if (key.audience?.join() === previous?.join()) {
		return;
	}
	await logPlatformAuditEvent(
		{
			userId: actor.id,
			action: "provider_key.audience_updated",
			resourceType: "provider_key",
			resourceId: key.id,
			metadata: {
				actorEmail: actor.email,
				provider: key.provider,
				old: previous,
				new: key.audience,
			},
		},
		executor,
	);
}

/** Dedupes the submitted kinds into canonical order; null stays null. */
function normalizeAudience(
	audience: ProviderKeyVariant[] | null | undefined,
): ProviderKeyVariant[] | null {
	return audience
		? PROVIDER_KEY_VARIANTS.filter((kind) => audience.includes(kind))
		: null;
}

/**
 * A form loaded before the list was the only setting can still send a single
 * kind as `variant`, or "All organizations" as a null list. Ignoring either
 * would leave the credential serving others than the admin picked.
 */
function refuseRetiredKinds(
	body: {
		variant?: ProviderKeyVariant;
		audience?: ProviderKeyVariant[] | null;
	},
	stored: Pick<
		InferSelectModel<typeof tables.providerKey>,
		"variant" | "audience"
	> | null = null,
) {
	const asksForAll = body.audience === null || body.variant === "default";
	const storedForAll =
		!stored ||
		(stored.audience
			? listsEveryKind(stored.audience)
			: stored.variant === "default");
	if (
		!body.audience &&
		((body.variant && body.variant !== "default") ||
			(asksForAll && !storedForAll))
	) {
		throw new HTTPException(400, {
			message:
				'"Applies to" is now a list of kinds. Reload the page and try again.',
		});
	}
}

/**
 * A dedicated credential serves its organizations whatever their plan, so it
 * takes no list of kinds.
 */
function assertDedicatedAudience(
	dedicatedOrganizationIds: string[] | null,
	audience: ProviderKeyVariant[] | null,
) {
	if (dedicatedOrganizationIds && audience) {
		throw new HTTPException(400, {
			message:
				"A credential dedicated to organizations serves them whatever their plan, so it takes no kinds.",
		});
	}
}

/**
 * Internal checks run for no organization or plan, so an internal-only
 * credential scoped to either would never be selected. They never use a custom
 * carrier either, whose only key would stop serving its customers.
 */
function assertInternalOnlyScope(
	provider: string,
	trafficScope: ProviderKeyTrafficScope,
	dedicatedOrganizationIds: string[] | null,
	audience: ProviderKeyVariant[] | null,
) {
	if (trafficScope !== "internal") {
		return;
	}
	if (!providers.some((entry) => entry.id === provider)) {
		throw new HTTPException(400, {
			message: "A custom carrier's credential cannot be for internal checks.",
		});
	}
	if (dedicatedOrganizationIds || audience) {
		throw new HTTPException(400, {
			message:
				"A credential for internal checks only takes no kinds and cannot be dedicated to organizations.",
		});
	}
}

function toCredential(row: CredentialRow, context: CredentialContext) {
	return {
		id: row.id,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		provider: row.provider,
		comment: row.comment,
		variant: row.variant,
		audience: row.audience,
		kindsUnsettled: awaitsKinds(row, context.pendingCarrierKeyIds),
		skippedFor: skippedRequests(row),
		selectionStrategy: row.selectionStrategy,
		region: row.region,
		status: row.status,
		deletionRequestedAt: row.deletionRequestedAt,
		config: row.config ?? {},
		usageLimit: row.usageLimit,
		usage: row.usage,
		maskedToken: maskToken(readProviderKey(row), 6, 4),
		carrierKey: context.carrierKeyIds.has(row.id),
		tokenHash: row.tokenHash,
		allowedModels: row.allowedModels,
		modelSyncEnabled: row.modelSyncEnabled,
		forwardSafetyIdentifier: row.forwardSafetyIdentifier,
		excludeFromErrorAlerts: row.excludeFromErrorAlerts,
		...pickProviderKeyRateLimits(row),
		dedicatedOrganizations: (row.dedicatedOrganizationIds ?? []).map(
			(id) =>
				context.organizations.get(id) ?? { id, name: null, billingEmail: null },
		),
		dedicatedFallback: row.dedicatedFallback,
		trafficScope: row.trafficScope,
	};
}

/**
 * Drops blank values so an emptied form field clears the setting instead of
 * storing an empty string, which would otherwise satisfy `?? env` lookups and
 * silently route to an empty base URL or project.
 */
function normalizeConfig(
	config: Record<string, string> | undefined,
): Record<string, string> {
	const normalized: Record<string, string> = {};
	for (const [key, value] of Object.entries(config ?? {})) {
		const trimmed = value.trim();
		if (trimmed) {
			normalized[key] = trimmed;
		}
	}
	return normalized;
}

/**
 * Validates a managed credential's settings against the provider catalogue:
 * every required setting must be present (nothing falls back to the
 * environment for a managed credential) and unknown keys are rejected so a
 * typo cannot masquerade as configuration. Any URL is checked for SSRF safety.
 */
async function validateConfig(
	provider: string,
	config: Record<string, string>,
): Promise<void> {
	// "custom" is a per-organization BYOK construct (each key defines its own
	// upstream); there is no platform-wide custom deployment a managed
	// credential could describe, and the catalog route excludes it for the same
	// reason. Allowing it here would advertise `custom` as credits-routable off
	// a row that can never serve a request.
	if (provider === "custom" || !providers.some((p) => p.id === provider)) {
		const carrier =
			provider === "custom" ? null : await findActiveCustomCarrier(provider);
		if (!carrier) {
			throw new HTTPException(400, {
				message: `Unknown provider: ${provider}`,
			});
		}
		if (!carrier.customBaseUrl) {
			throw new HTTPException(400, {
				message: "Configure the carrier endpoint before adding credentials.",
			});
		}
		// A custom Airside carrier's endpoint is fixed at registration (the
		// claim's base URL); its managed credential is only the API key we
		// hold for it, so it takes no settings.
		if (Object.keys(config).length > 0) {
			throw new HTTPException(400, {
				message: `Custom carrier credentials take no settings — the endpoint comes from the carrier registration.`,
			});
		}
		return;
	}

	const unknown = getUnknownManagedCredentialKeys(provider, config);
	if (unknown.length > 0) {
		throw new HTTPException(400, {
			message: `Unsupported setting(s) for ${provider}: ${unknown.join(", ")}`,
		});
	}

	const missing = getMissingManagedCredentialKeys(provider, config);
	if (missing.length > 0) {
		throw new HTTPException(400, {
			message: `Missing required setting(s) for ${provider}: ${missing.join(", ")}`,
		});
	}

	const exclusiveViolations = getProviderEnvExclusiveViolations(
		provider,
		config,
	);
	if (exclusiveViolations.length > 0) {
		throw new HTTPException(400, {
			message: `Invalid setting(s) for ${provider}: ${exclusiveViolations.join(" ")}`,
		});
	}

	const invalidLabels = getInvalidManagedCredentialHostnameLabels(config);
	if (invalidLabels.length > 0) {
		throw new HTTPException(400, {
			message: `Invalid setting(s) for ${provider}: ${invalidLabels.join(", ")} — ${PROVIDER_HOSTNAME_LABEL_MESSAGE.toLowerCase()}`,
		});
	}

	if (
		provider === "cloudflare" &&
		config.accountId !== undefined &&
		!CLOUDFLARE_ACCOUNT_ID_REGEX.test(config.accountId)
	) {
		throw new HTTPException(400, { message: CLOUDFLARE_ACCOUNT_ID_MESSAGE });
	}

	for (const [key, value] of Object.entries(config)) {
		if (key.toLowerCase().includes("url")) {
			await assertProviderBaseUrlAllowed(value);
		}
	}
}

/**
 * A credential's region selects which region's traffic it serves, so it only
 * means anything for a provider whose catalogue declares regions, and only for
 * a region that catalogue actually lists. Anything else would produce a
 * credential that silently never matches a request. `required` (create and
 * region edits) also rejects an unpinned credential for a provider with no
 * global region.
 */
function validateRegion(
	provider: string,
	region: string | null,
	{ required = false }: { required?: boolean } = {},
): void {
	if (!region) {
		const defaultRegion = getRegionScopedDefaultRegion(provider);
		if (required && defaultRegion) {
			throw new HTTPException(400, {
				message: `${provider} has no global region, so each credential must pin the region its key belongs to (unpinned traffic runs in ${defaultRegion})`,
			});
		}
		return;
	}

	const regions =
		(providers.find((p) => p.id === provider) as ProviderDefinition | undefined)
			?.regionConfig?.regions ?? [];

	if (regions.length === 0) {
		throw new HTTPException(400, {
			message: `${provider} is not region-scoped, so its credentials cannot pin a region`,
		});
	}

	if (!regions.some((entry) => entry.id === region)) {
		throw new HTTPException(400, {
			message: `Unknown region "${region}" for ${provider}. Available: ${regions
				.map((entry) => entry.id)
				.join(", ")}`,
		});
	}
}

/**
 * Provider keys in unit tests are fixtures, not live credentials; e2e runs
 * opt back in so the real upstream path stays covered.
 */
function isCredentialTestEnv(): boolean {
	return process.env.NODE_ENV === "test" && process.env.E2E_TEST !== "true";
}

/** The active custom-carrier registration for a non-catalogue provider id,
 *  if any — these accept managed credentials like catalogue providers do. */
async function findActiveCustomCarrier(
	providerId: string,
	executor: Pick<typeof db, "query"> = db,
) {
	return await executor.query.providerClaim.findFirst({
		where: {
			providerId: { eq: providerId },
			status: { eq: "active" },
		},
	});
}

/** Credentials currently linked as a custom carrier's provider key. */
async function linkedCarrierKeyIds(): Promise<Set<string>> {
	const claims = await db.query.providerClaim.findMany({
		where: { providerKeyId: { isNotNull: true } },
		columns: { providerKeyId: true },
	});
	return new Set(
		claims.flatMap((claim) =>
			claim.providerKeyId ? [claim.providerKeyId] : [],
		),
	);
}

interface CustomCarrierTarget {
	baseUrl: string;
	models: Map<string, string>;
}

async function getCustomCarrierTarget(
	providerId: string,
): Promise<CustomCarrierTarget | null> {
	const carrier = await findActiveCustomCarrier(providerId);
	if (!carrier?.customBaseUrl) {
		return null;
	}
	const listings = await db.query.providerDraftModel.findMany({
		where: {
			providerId: { eq: providerId },
			status: { eq: "active" },
		},
		columns: { modelName: true, externalId: true },
	});
	return {
		baseUrl: carrier.customBaseUrl,
		models: new Map(
			listings.map((listing) => [listing.modelName, listing.externalId]),
		),
	};
}

async function validateManagedAllowedModels(
	provider: string,
	allowedModels: string[] | null,
	validationOptions: ReturnType<typeof managedCredentialValidationOptions>,
): Promise<void> {
	if (!allowedModels) {
		return;
	}
	if (providers.some((entry) => entry.id === provider)) {
		await validateAllowedModels(provider, allowedModels, validationOptions);
		return;
	}
	const carrier = await getCustomCarrierTarget(provider);
	const unknown = allowedModels.filter(
		(modelId) => !carrier?.models.has(modelId),
	);
	if (unknown.length > 0) {
		throw new HTTPException(400, {
			message: `Not available from ${provider} per the catalogue: ${unknown.join(", ")}`,
		});
	}
}

/**
 * The save-time probe: an Airside listing, a static catalogue model, or a
 * custom carrier's listing. Undefined when there is nothing to probe with.
 */
async function probeCredentialToken(
	provider: string,
	token: string,
	validationOptions: ReturnType<typeof managedCredentialValidationOptions>,
	allowedModels: string[] | null | undefined,
	incomingHeaders?: HeadersInit,
	providerKeyId?: string,
	region?: string | null,
): Promise<ProviderValidationResult | undefined> {
	const airsideResult = await validateAirsideKey(
		provider,
		token,
		undefined,
		allowedModels,
		{
			providerKeyOptions: validationOptions,
			skipEnvVars: true,
			useGateway: true,
			region,
			incomingHeaders,
			providerKeyId,
			abortSignal: AbortSignal.timeout(SAVE_VALIDATION_TIMEOUT_MS),
		},
	);
	if (airsideResult) {
		return airsideResult;
	}
	let validationProvider = provider as ProviderId;
	let validationBaseUrl: string | undefined;
	let pinnedModelId: string | undefined;
	if (providers.some((entry) => entry.id === provider)) {
		pinnedModelId = pickAllowedValidationModel(
			provider,
			allowedModels ?? null,
			validationOptions,
		);
		if (allowedModels?.length && !pinnedModelId) {
			return undefined;
		}
	} else {
		const carrier = await getCustomCarrierTarget(provider);
		const candidate = allowedModels?.length
			? allowedModels
					.map((modelId) => carrier?.models.get(modelId))
					.find((externalId) => externalId !== undefined)
			: carrier?.models.values().next().value;
		if (!carrier || !candidate) {
			return undefined;
		}
		validationProvider = "custom";
		validationBaseUrl = carrier.baseUrl;
		pinnedModelId = candidate;
	}

	return await validateProviderKey(
		validationProvider,
		token,
		validationBaseUrl,
		false,
		validationOptions,
		pinnedModelId,
		AbortSignal.timeout(SAVE_VALIDATION_TIMEOUT_MS),
	);
}

/**
 * Confirms the credential actually works upstream by sending one minimal
 * completion through it, using exactly the settings the gateway will send with
 * it: the row's `config` surfaced as `env_config`, plus the region the
 * credential is pinned to. A managed credential serves every credits-mode
 * request for its provider, so a typo or expired token here breaks all traffic
 * rather than a single tenant's, and it stays broken until someone notices.
 *
 * Admins can pass `skipValidation` for the cases a live check cannot cover —
 * a provider whose catalogue has no chat model to validate against, or an
 * upstream that is temporarily down.
 *
 * A credential restricted via `allowedModels` is probed with one of its own
 * (chat-capable) allowed models instead of the provider's default validation
 * model: the whole point of the restriction is that the account may not have
 * the default model, so probing it would force skipValidation on exactly the
 * credentials the restriction exists for. When no allowed model can answer a
 * chat probe (image/embedding-only lists), the live check is skipped.
 */
async function validateCredentialToken(
	provider: string,
	token: string,
	config: Record<string, string>,
	region: string | null | undefined,
	allowedModels?: string[] | null,
	incomingHeaders?: HeadersInit,
	providerKeyId?: string,
): Promise<void> {
	// Provider keys in unit tests are fixtures, not live credentials; e2e runs
	// opt back in so the real upstream path stays covered.
	if (isCredentialTestEnv()) {
		return;
	}

	const validationOptions = managedCredentialValidationOptions(
		provider,
		config,
		region,
	);
	const result = await probeCredentialToken(
		provider,
		token,
		validationOptions,
		allowedModels,
		incomingHeaders,
		providerKeyId,
		region,
	);
	if (!result || result.valid) {
		return;
	}

	// validateProviderKey already redacts, but any future path populating
	// `error` must not be allowed to echo the plaintext token back to the admin
	// client or into logs.
	const errorMessage = redactToken(
		result.error ?? "Invalid API key. Please make sure the key is correct.",
		token,
	);

	logger.warn("Managed provider credential validation failed", {
		provider,
		model: result.model ?? "unknown",
		statusCode: result.statusCode ?? "none",
		region: config.region ?? region ?? undefined,
		error: errorMessage,
	});

	const statusPart = result.statusCode ? ` (status ${result.statusCode})` : "";
	const modelPart = result.model ? ` using model ${result.model}` : "";
	// A connectivity failure says nothing about the credential — report it as
	// what it is so the admin fixes the endpoint config, not the key.
	if (result.unreachable) {
		throw new HTTPException(400, {
			message: `Could not reach ${provider} to validate the credential${modelPart}: ${errorMessage}. Pass skipValidation to store it anyway.`,
		});
	}
	throw new HTTPException(400, {
		message: `Credential rejected by ${provider}: ${errorMessage}${statusPart}${modelPart}. Pass skipValidation to store it anyway.`,
	});
}

const getCatalog = createRoute({
	method: "get",
	path: "/provider-credentials/catalog",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						providers: z.array(catalogEntrySchema),
						/**
						 * Where the reported env credentials were read from.
						 * `gateway` is the snapshot the gateway publishes for its own
						 * process — the keys that actually serve traffic. `api` is this
						 * process's own environment, used only when no gateway has
						 * published one (single-process deployments, or a gateway that
						 * cannot reach this Redis).
						 */
						envSource: z.enum(["gateway", "api"]),
						/** When the gateway published its snapshot; null for `api`. */
						envPublishedAt: z.string().nullable(),
					}),
				},
			},
			description:
				"Providers that accept managed credentials, with the settings each one takes.",
		},
	},
});

adminProviderCredentials.openapi(getCatalog, async (c) => {
	// Live catalogue models per provider, for the allowed-models picker.
	const modelsByProvider = getModelIdsByProvider();
	const modelsByProviderAndKind = getModelIdsByProviderAndKind();

	// Provider keys live on the gateway, which is a separate deployment: reading
	// this process's own environment would report nothing at all in a split
	// setup, and where both services happen to hold keys the API's copy can
	// differ from the set actually spending money. Prefer what the gateway
	// published about itself, and fall back to local env only when there is no
	// snapshot.
	// Airside listings live only in the DB catalogue; offer them too. Active
	// custom Airside carriers accept managed credentials too: no env vars, no
	// settings (their endpoint lives on the carrier registration), and their
	// model list comes from their approved listings.
	const [inventory, airsideModelsByProvider, customCarriers] =
		await Promise.all([
			readProviderEnvInventory(),
			listAirsideModelIds(providers.map((provider) => provider.id)),
			db.query.providerClaim.findMany({
				where: {
					status: { eq: "active" },
					customBaseUrl: { isNotNull: true },
				},
			}),
		]);

	const entries = providers
		.filter((provider) => provider.id !== "custom")
		.map((provider) => {
			const apiKeyEnvVar =
				getProviderEnvKeys(provider.id).find((entry) => entry.key === "apiKey")
					?.envVar ?? null;
			const regionConfig = (provider as ProviderDefinition).regionConfig;
			const regions = regionConfig?.regions ?? [];
			const envCredentials = inventory
				? (inventory.providers[provider.id] ?? [])
				: collectProviderEnvCredentials(provider.id);
			const apiKeyEnvCounts = countEnvCredentialsByVariant(envCredentials);
			const staticModels = modelsByProvider.get(provider.id) ?? [];
			const airsideModels = (
				airsideModelsByProvider.get(provider.id) ?? []
			).filter((modelId) => !staticModels.includes(modelId));
			const modelsByKind =
				modelsByProviderAndKind.get(provider.id) ??
				createEmptyProviderModelsByKind();
			return {
				id: provider.id,
				name: provider.name,
				carrier: false,
				apiKeyEnvVar,
				apiKeyEnvConfigured: apiKeyEnvCounts.default > 0,
				regions,
				defaultRegion: regionConfig?.defaultRegion ?? null,
				regionRequired: getRegionScopedDefaultRegion(provider.id) !== undefined,
				apiKeyEnvCounts,
				envCredentials,
				configKeys: getManagedCredentialConfigKeys(provider.id),
				exclusiveConfigGroups: getProviderEnvExclusiveGroups(provider.id),
				models: [...staticModels, ...airsideModels],
				modelsByKind: {
					...modelsByKind,
					text: [...modelsByKind.text, ...airsideModels],
				},
			};
		});

	const customListings = customCarriers.length
		? await db.query.providerDraftModel.findMany({
				where: {
					providerId: { in: customCarriers.map((cl) => cl.providerId) },
					status: { eq: "active" },
				},
				columns: { providerId: true, modelName: true },
			})
		: [];
	const carrierEntries = customCarriers
		.filter((claim) => !entries.some((entry) => entry.id === claim.providerId))
		.map((cl) => {
			const carrierModels = customListings
				.filter((m) => m.providerId === cl.providerId)
				.map((m) => m.modelName);
			return {
				id: cl.providerId,
				name: cl.customName ?? cl.providerId,
				carrier: true,
				apiKeyEnvVar: null,
				apiKeyEnvConfigured: false,
				regions: [],
				defaultRegion: null,
				regionRequired: false,
				apiKeyEnvCounts: countEnvCredentialsByVariant([]),
				envCredentials: [],
				configKeys: [],
				exclusiveConfigGroups: [],
				models: carrierModels,
				modelsByKind: {
					...createEmptyProviderModelsByKind(),
					text: carrierModels,
				},
			};
		});

	return c.json({
		providers: [...entries, ...carrierEntries],
		envSource: inventory ? ("gateway" as const) : ("api" as const),
		envPublishedAt: inventory?.publishedAt ?? null,
	});
});

const listCredentials = createRoute({
	method: "get",
	path: "/provider-credentials",
	request: {
		query: z.object({
			provider: z.string().optional(),
			/**
			 * Also list soft-deleted credentials. Deleting only flips the status,
			 * so their lifetime usage and rollup history are still there.
			 */
			includeDeleted: z.enum(["true", "false"]).optional(),
			/** Window `errorSeries` covers; defaults to 7d. */
			errorWindow: errorWindowSchema.optional(),
			/** Spend display window; defaults to 7d. `all` uses the lifetime counter. */
			usageWindow: usageWindowSchema.optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						credentials: z.array(listedCredentialSchema),
					}),
				},
			},
			description: "Platform-managed provider credentials.",
		},
	},
});

adminProviderCredentials.openapi(listCredentials, async (c) => {
	const { provider, includeDeleted, usageWindow = "7d" } = c.req.valid("query");
	const errorWindow = c.req.valid("query").errorWindow ?? "7d";

	const rows = await db.query.providerKey.findMany({
		where: {
			managed: { eq: true },
			...(includeDeleted === "true"
				? {}
				: { status: { notIn: [...REMOVED_PROVIDER_KEY_STATUSES] } }),
			...(provider ? { provider: { eq: provider } } : {}),
		},
		orderBy: {
			provider: "asc",
			sortOrder: "asc",
			createdAt: "asc",
			// Same full tiebreak as the gateway's selection order, so the row the
			// dashboard shows first is the row that actually serves traffic even
			// when sortOrder and createdAt tie.
			id: "asc",
		},
	});

	const credentialIds = rows.map((row) => row.id);
	const now = new Date();
	const [recent, daily, bucketed, context, windowUsage] = await Promise.all([
		getRecentCredentialStats(credentialIds),
		getDailyCredentialStats(credentialIds),
		getBucketedCredentialErrorSeries(credentialIds, errorWindow, now),
		loadCredentialContext(rows),
		usageWindow === "all"
			? null
			: getCredentialWindowUsage(credentialIds, usageWindow, now),
	]);

	return c.json({
		credentials: rows.map((row) => {
			const last7dDaily = daily.get(row.id) ?? buildEmptyDailySeries();
			return {
				...toCredential(row, context),
				windowUsage:
					windowUsage === null ? row.usage : (windowUsage.get(row.id) ?? "0"),
				last24h: recent.get(row.id) ?? NO_RECENT_STATS,
				last7dDaily,
				errorSeries: bucketed.get(row.id) ?? [],
			};
		}),
	});
});

const failingCredentialSchema = z.object({
	id: z.string(),
	provider: z.string(),
	comment: z.string().nullable(),
	maskedToken: z.string(),
	/** Requests counted toward the rate: client errors excluded. */
	requestCount: z.number(),
	/** Gateway and upstream errors. */
	errorsCount: z.number(),
	/** Percent, 0–100. */
	errorRate: z.number(),
});

const listFailingCredentials = createRoute({
	method: "get",
	path: "/provider-credentials/failing",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						windowHours: z.number(),
						thresholdPercent: z.number(),
						minRequests: z.number(),
						credentials: z.array(failingCredentialSchema),
					}),
				},
			},
			description:
				"Active managed credentials failing nearly every request in the recent window, worst first. Leaves out those excluded from error alerts.",
		},
	},
});

adminProviderCredentials.openapi(listFailingCredentials, async (c) => {
	const rows = await db.query.providerKey.findMany({
		where: {
			managed: { eq: true },
			status: { eq: "active" },
			excludeFromErrorAlerts: { eq: false },
		},
	});
	const stats = await getRecentCredentialStats(
		rows.map((row) => row.id),
		{ since: failingCredentialWindowStart(), includeInternal: false },
	);

	const credentials = rows
		.flatMap((row) => {
			const recent = stats.get(row.id);
			const failing =
				recent &&
				getFailingCredentialRate({
					logsCount: recent.requestCount,
					clientErrorsCount: recent.clientErrorCount,
					gatewayErrorsCount: recent.gatewayErrorCount,
					upstreamErrorsCount: recent.upstreamErrorCount,
				});
			if (!failing) {
				return [];
			}
			return [
				{
					id: row.id,
					provider: row.provider,
					comment: row.comment,
					maskedToken: maskToken(readProviderKey(row), 6, 4),
					...failing,
				},
			];
		})
		.sort((a, b) => b.errorRate - a.errorRate || b.errorsCount - a.errorsCount);

	return c.json({
		windowHours: FAILING_CREDENTIAL_WINDOW_HOURS,
		thresholdPercent: FAILING_CREDENTIAL_ERROR_RATE,
		minRequests: FAILING_CREDENTIAL_MIN_REQUESTS,
		credentials,
	});
});

const NO_RECENT_STATS = {
	requestCount: 0,
	errorCount: 0,
	clientErrorCount: 0,
	gatewayErrorCount: 0,
	upstreamErrorCount: 0,
};

/**
 * Everything a credential served per hour: the requests attributed to it plus
 * the calls the gateway made on it for itself, which carry no project, tokens
 * or cost.
 */
function credentialHourlyStats() {
	const requests = tables.providerKeyHourlyStats;
	const internal = tables.providerKeyInternalHourlyStats;
	return db
		.select({
			providerKeyId: requests.providerKeyId,
			hourTimestamp: requests.hourTimestamp,
			requestCount: requests.requestCount,
			errorCount: requests.errorCount,
			clientErrorCount: requests.clientErrorCount,
			gatewayErrorCount: requests.gatewayErrorCount,
			upstreamErrorCount: requests.upstreamErrorCount,
			cacheCount: requests.cacheCount,
			inputTokens: requests.inputTokens,
			outputTokens: requests.outputTokens,
			totalTokens: requests.totalTokens,
			cost: requests.cost,
		})
		.from(requests)
		.unionAll(
			db
				.select({
					providerKeyId: internal.providerKeyId,
					hourTimestamp: internal.hourTimestamp,
					requestCount: internal.requestCount,
					errorCount:
						sql<number>`${internal.clientErrorCount} + ${internal.gatewayErrorCount} + ${internal.upstreamErrorCount}`.as(
							"error_count",
						),
					clientErrorCount: internal.clientErrorCount,
					gatewayErrorCount: internal.gatewayErrorCount,
					upstreamErrorCount: internal.upstreamErrorCount,
					cacheCount: sql<number>`0`.as("cache_count"),
					inputTokens: sql<string>`0::numeric`.as("input_tokens"),
					outputTokens: sql<string>`0::numeric`.as("output_tokens"),
					totalTokens: sql<string>`0::numeric`.as("total_tokens"),
					cost: sql<number>`0::real`.as("cost"),
				})
				.from(internal),
		)
		.as("credential_hourly_stats");
}

/** Per-model counts of the calls the gateway made for itself on a credential. */
async function getInternalCallsByModel(
	key: { id: string; provider: string },
	since: Date,
	until: Date | null = null,
) {
	const stats = tables.providerKeyInternalHourlyStats;
	const rows = await db
		.select({
			model: stats.model,
			requestCount: sql<number>`SUM(${stats.requestCount})`,
			clientErrorCount: sql<number>`SUM(${stats.clientErrorCount})`,
			gatewayErrorCount: sql<number>`SUM(${stats.gatewayErrorCount})`,
			upstreamErrorCount: sql<number>`SUM(${stats.upstreamErrorCount})`,
		})
		.from(stats)
		.where(
			and(
				eq(stats.providerKeyId, key.id),
				gte(stats.hourTimestamp, since),
				until ? lt(stats.hourTimestamp, until) : undefined,
			),
		)
		.groupBy(stats.model);
	return rows.map((row) => {
		const clientErrorCount = Number(row.clientErrorCount);
		const gatewayErrorCount = Number(row.gatewayErrorCount);
		const upstreamErrorCount = Number(row.upstreamErrorCount);
		return {
			usedModel: `${key.provider}/${row.model}`,
			usedProvider: key.provider,
			internal: true,
			requestCount: Number(row.requestCount),
			errorCount: clientErrorCount + gatewayErrorCount + upstreamErrorCount,
			clientErrorCount,
			gatewayErrorCount,
			upstreamErrorCount,
		};
	});
}

/** Error split by unified finish reason, for `deriveStabilityMetrics`. */
function hourlyErrorSplitFields(
	stats:
		| typeof tables.providerKeyHourlyStats
		| ReturnType<typeof credentialHourlyStats>,
) {
	return {
		clientErrorCount:
			sql<number>`COALESCE(SUM(${stats.clientErrorCount}), 0)`.as(
				"client_error_count",
			),
		gatewayErrorCount:
			sql<number>`COALESCE(SUM(${stats.gatewayErrorCount}), 0)`.as(
				"gateway_error_count",
			),
		upstreamErrorCount:
			sql<number>`COALESCE(SUM(${stats.upstreamErrorCount}), 0)`.as(
				"upstream_error_count",
			),
	};
}

/**
 * Rolling 24h request/error counts per credential, so the table can show how
 * healthy each one has been lately next to its lifetime spend. Read from the
 * hourly rollup rather than `log`, which retention prunes per organization and
 * which is far too large to scan for this.
 *
 * `includeInternal: false` leaves out the calls the gateway made for itself, so
 * the failing-credentials list matches the worker's alert.
 *
 * Buckets are hourly, so the window edge is coarse: the oldest bucket is
 * included whole. That matches the "24h" window the spend charts use.
 */
async function getRecentCredentialStats(
	providerKeyIds: string[],
	options: { since?: Date; includeInternal?: boolean } = {},
) {
	const { since = getTokenWindowStartDate("1d"), includeInternal = true } =
		options;
	const hourly = includeInternal
		? credentialHourlyStats()
		: tables.providerKeyHourlyStats;
	const stats = new Map<string, z.infer<typeof credentialRecentStatsSchema>>();
	if (providerKeyIds.length === 0) {
		return stats;
	}

	const rows = await db
		.select({
			providerKeyId: hourly.providerKeyId,
			requestCount: sql<number>`COALESCE(SUM(${hourly.requestCount}), 0)`.as(
				"request_count",
			),
			errorCount: sql<number>`COALESCE(SUM(${hourly.errorCount}), 0)`.as(
				"error_count",
			),
			...hourlyErrorSplitFields(hourly),
		})
		.from(hourly)
		.where(
			and(
				inArray(hourly.providerKeyId, providerKeyIds),
				gte(hourly.hourTimestamp, since),
			),
		)
		.groupBy(hourly.providerKeyId);

	for (const row of rows) {
		stats.set(row.providerKeyId, {
			requestCount: Number(row.requestCount),
			errorCount: Number(row.errorCount),
			clientErrorCount: Number(row.clientErrorCount),
			gatewayErrorCount: Number(row.gatewayErrorCount),
			upstreamErrorCount: Number(row.upstreamErrorCount),
		});
	}
	return stats;
}

/** Days in the sparkline window, counting the day in progress as one. */
const DAILY_SERIES_DAYS = 7;

function buildEmptyDailySeries(now?: Date) {
	return utcDayBucketStarts(DAILY_SERIES_DAYS, now).map((day) => ({
		date: day.toISOString(),
		cost: 0,
		requestCount: 0,
		errorCount: 0,
		clientErrorCount: 0,
		gatewayErrorCount: 0,
		upstreamErrorCount: 0,
	}));
}

/**
 * Per-day cost and request/error counts per credential, for the spend and error
 * sparklines in the credentials table. One grouped query for every credential —
 * the list must not fan out per row — and the same hourly rollup the headline
 * 24h rate reads, so the sparkline's right edge agrees with the cell beside it.
 */
async function getDailyCredentialStats(providerKeyIds: string[]) {
	const series = new Map<
		string,
		z.infer<typeof credentialDailyPointSchema>[]
	>();
	if (providerKeyIds.length === 0) {
		return series;
	}

	const hourly = credentialHourlyStats();
	const dayStarts = utcDayBucketStarts(DAILY_SERIES_DAYS);
	const dayExpr = sql<Date>`date_trunc('day', ${hourly.hourTimestamp})`;
	const rows = await db
		.select({
			providerKeyId: hourly.providerKeyId,
			day: bucketLabel(dayExpr).as("day"),
			cost: sql<number>`COALESCE(SUM(cast(${hourly.cost} as double precision)), 0)`.as(
				"cost",
			),
			requestCount: sql<number>`COALESCE(SUM(${hourly.requestCount}), 0)`.as(
				"request_count",
			),
			errorCount: sql<number>`COALESCE(SUM(${hourly.errorCount}), 0)`.as(
				"error_count",
			),
			...hourlyErrorSplitFields(hourly),
		})
		.from(hourly)
		.where(
			and(
				inArray(hourly.providerKeyId, providerKeyIds),
				gte(hourly.hourTimestamp, dayStarts[0]),
			),
		)
		.groupBy(hourly.providerKeyId, dayExpr);

	const byKeyAndDay = new Map<string, (typeof rows)[number]>();
	for (const row of rows) {
		byKeyAndDay.set(`${row.providerKeyId}:${row.day}`, row);
	}

	for (const providerKeyId of providerKeyIds) {
		series.set(
			providerKeyId,
			dayStarts.map((day) => {
				const date = day.toISOString();
				const row = byKeyAndDay.get(`${providerKeyId}:${date}`);
				return {
					date,
					cost: Number(row?.cost ?? 0),
					requestCount: Number(row?.requestCount ?? 0),
					errorCount: Number(row?.errorCount ?? 0),
					clientErrorCount: Number(row?.clientErrorCount ?? 0),
					gatewayErrorCount: Number(row?.gatewayErrorCount ?? 0),
					upstreamErrorCount: Number(row?.upstreamErrorCount ?? 0),
				};
			}),
		);
	}
	return series;
}

const HOUR_MS = 60 * 60 * 1000;

/** Group the same rolling window as spend; lifetime history uses monthly points. */
async function getBucketedCredentialErrorSeries(
	providerKeyIds: string[],
	window: ErrorWindow,
	now: Date = new Date(),
) {
	const series = new Map<string, CredentialErrorPoint[]>();
	if (providerKeyIds.length === 0) {
		return series;
	}
	const stats = credentialHourlyStats();
	const unit = window === "all" ? "month" : getBucketUnitForWindow(window);
	const bucketExpr =
		unit === "hour"
			? sql<Date>`${stats.hourTimestamp}`
			: unit === "day"
				? sql<Date>`date_trunc('day', ${stats.hourTimestamp})`
				: sql<Date>`date_trunc('month', ${stats.hourTimestamp})`;
	const rows = await db
		.select({
			providerKeyId: stats.providerKeyId,
			bucket: bucketLabel(bucketExpr).as("bucket"),
			requestCount: sql<number>`COALESCE(SUM(${stats.requestCount}), 0)`.as(
				"request_count",
			),
			errorCount: sql<number>`COALESCE(SUM(${stats.errorCount}), 0)`.as(
				"error_count",
			),
			...hourlyErrorSplitFields(stats),
		})
		.from(stats)
		.where(
			and(
				inArray(stats.providerKeyId, providerKeyIds),
				window === "all"
					? undefined
					: gte(stats.hourTimestamp, getTokenWindowStartDate(window, now)),
				lt(stats.hourTimestamp, now),
			),
		)
		.groupBy(stats.providerKeyId, bucketExpr);
	let buckets: string[];
	if (window === "all") {
		const first = rows.reduce(
			(earliest, row) => (row.bucket < earliest ? row.bucket : earliest),
			now.toISOString(),
		);
		const month = new Date(first);
		month.setUTCDate(1);
		month.setUTCHours(0, 0, 0, 0);
		buckets = [];
		while (month <= now) {
			buckets.push(month.toISOString());
			month.setUTCMonth(month.getUTCMonth() + 1);
		}
	} else if (unit === "hour") {
		buckets = hourBucketStarts(window === "4h" ? 4 : 24, now).map((bucket) =>
			bucket.toISOString(),
		);
	} else {
		buckets = getWindowBucketTimestamps(window, now);
	}
	const byKeyAndBucket = new Map(
		rows.map((row) => [`${row.providerKeyId}:${row.bucket}`, row]),
	);
	for (const providerKeyId of providerKeyIds) {
		series.set(
			providerKeyId,
			buckets.map((date) => {
				const row = byKeyAndBucket.get(`${providerKeyId}:${date}`);
				return {
					date,
					requestCount: Number(row?.requestCount ?? 0),
					errorCount: Number(row?.errorCount ?? 0),
					clientErrorCount: Number(row?.clientErrorCount ?? 0),
					gatewayErrorCount: Number(row?.gatewayErrorCount ?? 0),
					upstreamErrorCount: Number(row?.upstreamErrorCount ?? 0),
				};
			}),
		);
	}
	return series;
}

/** Error split by unified finish reason; `errorCount` covers all three. */
const errorSplitSchema = z.object({
	errorCount: z.number(),
	clientErrorCount: z.number(),
	gatewayErrorCount: z.number(),
	upstreamErrorCount: z.number(),
});

const spendPointSchema = errorSplitSchema.extend({
	timestamp: z.string(),
	cost: z.number(),
	requestCount: z.number(),
	cacheCount: z.number(),
	inputTokens: z.string(),
	outputTokens: z.string(),
	totalTokens: z.string(),
});

const spendByOrganizationSchema = errorSplitSchema.extend({
	organizationId: z.string(),
	organizationName: z.string().nullable(),
	cost: z.number(),
	requestCount: z.number(),
});

const spendByModelSchema = errorSplitSchema.extend({
	/** Display id as stored in the rollup: `provider/model[:region]`. */
	usedModel: z.string(),
	usedProvider: z.string(),
	/** Calls the gateway made for itself, such as the content filter's. */
	internal: z.boolean(),
	cost: z.number(),
	requestCount: z.number(),
	cacheCount: z.number(),
	/** Non-error finish reasons worth watching next to the error split. */
	lengthLimitCount: z.number(),
	contentFilterCount: z.number(),
	canceledCount: z.number(),
	totalTokens: z.string(),
});

/** Windows longer than this stay day-grained: hourly would be 2000+ points. */
const HOURLY_BUCKET_WINDOWS: readonly string[] = [
	"1h",
	"4h",
	"12h",
	"1d",
	"7d",
	"30d",
	"month",
	"last_month",
];

/** Rows returned in the per-model split; the long tail is dropped. */
const SPEND_MODEL_ROW_LIMIT = 50;
const SPEND_ORGANIZATION_ROW_LIMIT = 50;

const providerKeySpendSchema = z.object({
	window: spendWindowSchema,
	bucket: z.enum(["hour", "day"]),
	key: z.object({
		id: z.string(),
		provider: z.string(),
		name: z.string().nullable(),
		/** Operator note (managed) or customer description (BYOK). */
		comment: z.string().nullable(),
		maskedToken: z.string(),
		variant: variantSchema,
		region: z.string().nullable(),
		managed: z.boolean(),
		status: z.string().nullable(),
		organizationId: z.string().nullable(),
		/** Lifetime counter the spend limit is enforced against. */
		usage: z.string(),
		usageLimit: z.string().nullable(),
	}),
	/** Window totals, from the rollup — not the lifetime `key.usage` counter. */
	totalCost: z.number(),
	totalRequests: z.number(),
	totalErrors: z.number(),
	/**
	 * Every bucket boundary in the window, including the quiet ones `data` skips,
	 * so a chart can zero-fill and span the whole selected duration.
	 */
	buckets: z.array(z.string()),
	data: z.array(spendPointSchema),
	/**
	 * Spend split by consuming organization, highest first. Always a single
	 * entry for a BYOK key; the interesting case is a managed credential shared
	 * across tenants. Leaves out the gateway's own calls, which no organization
	 * is charged for.
	 */
	organizations: z.array(spendByOrganizationSchema),
	/**
	 * Spend split by model, highest first. Read from the day-grained
	 * `global_provider_key_model_stats` (the only per-credential rollup with a
	 * model dimension), so it covers whole UTC days from `modelsSince` and lags
	 * the hourly totals above. The gateway's own calls follow, from their hourly
	 * table over the same days.
	 */
	modelsSince: z.string(),
	models: z.array(spendByModelSchema),
});

const getProviderKeySpend = createRoute({
	method: "get",
	path: "/provider-keys/{providerKeyId}/spend",
	request: {
		params: z.object({ providerKeyId: z.string() }),
		query: z.object({
			window: spendWindowSchema.default("7d").optional(),
			/**
			 * Overrides the window's default grain. `hour` is ignored past a
			 * month, where the rollup would return thousands of points.
			 */
			bucket: z.enum(["hour", "day"]).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: providerKeySpendSchema,
				},
			},
			description:
				"Upstream spend attributed to a provider key over time, split by consuming organization.",
		},
		404: {
			description: "Provider key not found.",
		},
	},
});

adminProviderCredentials.openapi(getProviderKeySpend, async (c) => {
	const { providerKeyId } = c.req.valid("param");
	const window = c.req.valid("query").window ?? "7d";
	const requestedBucket = c.req.valid("query").bucket;
	const { start: startDate, end: endDate } = getWindowRange(window);
	const bucketUnit =
		requestedBucket === "hour" && !HOURLY_BUCKET_WINDOWS.includes(window)
			? "day"
			: (requestedBucket ?? getBucketUnitForWindow(window));

	const key = await db.query.providerKey.findFirst({
		where: { id: { eq: providerKeyId } },
	});

	// Soft-deleted keys are deliberately still readable here: the admin
	// organization view lists them, and their attributed spend stays in the
	// rollup after the key is retired — which is exactly when someone asks what
	// it cost.
	if (!key) {
		throw new HTTPException(404, { message: "Provider key not found" });
	}

	const hourly = credentialHourlyStats();
	const bucketExpr = sql<Date>`date_trunc(${sql.raw(`'${bucketUnit}'`)}, ${hourly.hourTimestamp})`;
	// `hourTimestamp` is a zone-less `timestamp` holding UTC, so label the bucket
	// in SQL rather than letting the driver reinterpret it in the process
	// timezone — that is what makes these strings line up with the zero-filled
	// `buckets` grid below.
	const bucketLabelExpr = bucketLabel(bucketExpr);

	const windowFilter = (
		stats: typeof hourly | typeof tables.providerKeyHourlyStats,
	) =>
		and(
			eq(stats.providerKeyId, providerKeyId),
			gte(stats.hourTimestamp, startDate),
			endDate ? lt(stats.hourTimestamp, endDate) : undefined,
		);

	const modelsSince = new Date(startDate);
	modelsSince.setUTCHours(0, 0, 0, 0);
	const modelStats = tables.globalProviderKeyModelStats;
	const modelCost = sql<number>`COALESCE(SUM(cast(${modelStats.cost} as double precision)), 0)`;

	const [points, organizations, models, internalModels] = await Promise.all([
		db
			.select({
				timestamp: bucketLabelExpr.as("bucket"),
				cost: sql<number>`COALESCE(SUM(cast(${hourly.cost} as double precision)), 0)`.as(
					"cost",
				),
				requestCount: sql<number>`COALESCE(SUM(${hourly.requestCount}), 0)`.as(
					"request_count",
				),
				errorCount: sql<number>`COALESCE(SUM(${hourly.errorCount}), 0)`.as(
					"error_count",
				),
				...hourlyErrorSplitFields(hourly),
				cacheCount: sql<number>`COALESCE(SUM(${hourly.cacheCount}), 0)`.as(
					"cache_count",
				),
				inputTokens:
					sql<string>`COALESCE(SUM(CAST(${hourly.inputTokens} AS NUMERIC)), 0)`.as(
						"input_tokens",
					),
				outputTokens:
					sql<string>`COALESCE(SUM(CAST(${hourly.outputTokens} AS NUMERIC)), 0)`.as(
						"output_tokens",
					),
				totalTokens:
					sql<string>`COALESCE(SUM(CAST(${hourly.totalTokens} AS NUMERIC)), 0)`.as(
						"total_tokens",
					),
			})
			.from(hourly)
			.where(windowFilter(hourly))
			.groupBy(bucketExpr)
			.orderBy(bucketExpr),
		// Attribution runs through the denormalized projectId, so the consuming
		// organization comes from the project rather than the key: a managed
		// credential has no organizationId of its own.
		db
			.select({
				organizationId: tables.project.organizationId,
				organizationName: tables.organization.name,
				cost: sql<number>`COALESCE(SUM(cast(${tables.providerKeyHourlyStats.cost} as double precision)), 0)`.as(
					"cost",
				),
				requestCount:
					sql<number>`COALESCE(SUM(${tables.providerKeyHourlyStats.requestCount}), 0)`.as(
						"request_count",
					),
				errorCount:
					sql<number>`COALESCE(SUM(${tables.providerKeyHourlyStats.errorCount}), 0)`.as(
						"error_count",
					),
				...hourlyErrorSplitFields(tables.providerKeyHourlyStats),
			})
			.from(tables.providerKeyHourlyStats)
			.innerJoin(
				tables.project,
				eq(tables.project.id, tables.providerKeyHourlyStats.projectId),
			)
			.leftJoin(
				tables.organization,
				eq(tables.organization.id, tables.project.organizationId),
			)
			.where(windowFilter(tables.providerKeyHourlyStats))
			.groupBy(tables.project.organizationId, tables.organization.name)
			.orderBy(
				desc(
					sql`SUM(cast(${tables.providerKeyHourlyStats.cost} as double precision))`,
				),
				desc(sql`SUM(${tables.providerKeyHourlyStats.requestCount})`),
			)
			.limit(SPEND_ORGANIZATION_ROW_LIMIT),
		db
			.select({
				usedModel: modelStats.usedModel,
				usedProvider: modelStats.usedProvider,
				cost: modelCost.as("cost"),
				requestCount:
					sql<number>`COALESCE(SUM(${modelStats.requestCount}), 0)`.as(
						"request_count",
					),
				errorCount: sql<number>`COALESCE(SUM(${modelStats.errorCount}), 0)`.as(
					"error_count",
				),
				clientErrorCount:
					sql<number>`COALESCE(SUM(${modelStats.clientErrorCount}), 0)`.as(
						"client_error_count",
					),
				gatewayErrorCount:
					sql<number>`COALESCE(SUM(${modelStats.gatewayErrorCount}), 0)`.as(
						"gateway_error_count",
					),
				upstreamErrorCount:
					sql<number>`COALESCE(SUM(${modelStats.upstreamErrorCount}), 0)`.as(
						"upstream_error_count",
					),
				cacheCount: sql<number>`COALESCE(SUM(${modelStats.cacheCount}), 0)`.as(
					"cache_count",
				),
				lengthLimitCount:
					sql<number>`COALESCE(SUM(${modelStats.lengthLimitCount}), 0)`.as(
						"length_limit_count",
					),
				contentFilterCount:
					sql<number>`COALESCE(SUM(${modelStats.contentFilterCount}), 0)`.as(
						"content_filter_count",
					),
				canceledCount:
					sql<number>`COALESCE(SUM(${modelStats.canceledCount}), 0)`.as(
						"canceled_count",
					),
				totalTokens:
					sql<string>`COALESCE(SUM(CAST(${modelStats.totalTokens} AS NUMERIC)), 0)`.as(
						"total_tokens",
					),
			})
			.from(modelStats)
			.where(
				and(
					eq(modelStats.providerKeyId, providerKeyId),
					gte(modelStats.dayTimestamp, modelsSince),
					endDate ? lt(modelStats.dayTimestamp, endDate) : undefined,
				),
			)
			.groupBy(modelStats.usedModel, modelStats.usedProvider)
			.having(sql`SUM(${modelStats.requestCount}) > 0`)
			.orderBy(desc(modelCost), desc(sql`SUM(${modelStats.requestCount})`))
			.limit(SPEND_MODEL_ROW_LIMIT),
		getInternalCallsByModel(key, modelsSince, endDate),
	]);

	const data = points.map((point) => ({
		timestamp: point.timestamp,
		cost: Number(point.cost),
		requestCount: Number(point.requestCount),
		...toErrorSplit(point),
		cacheCount: Number(point.cacheCount),
		inputTokens: String(point.inputTokens),
		outputTokens: String(point.outputTokens),
		totalTokens: String(point.totalTokens),
	}));

	return c.json({
		window,
		bucket: bucketUnit,
		key: {
			id: key.id,
			provider: key.provider,
			name: key.name,
			comment: key.managed ? key.comment : key.description,
			maskedToken: key.managed
				? maskToken(readProviderKey(key), 6, 4)
				: key.tokenMasked,
			variant: key.variant,
			region: key.region,
			managed: key.managed,
			status: key.status,
			organizationId: key.organizationId,
			usage: key.usage,
			usageLimit: key.usageLimit,
		},
		totalCost: data.reduce((sum, point) => sum + point.cost, 0),
		totalRequests: data.reduce((sum, point) => sum + point.requestCount, 0),
		totalErrors: data.reduce((sum, point) => sum + point.errorCount, 0),
		buckets: getWindowBucketTimestamps(window, new Date(), bucketUnit),
		data,
		organizations: organizations.map((row) => ({
			organizationId: row.organizationId,
			organizationName: row.organizationName,
			cost: Number(row.cost),
			requestCount: Number(row.requestCount),
			...toErrorSplit(row),
		})),
		modelsSince: modelsSince.toISOString(),
		models: [
			...models.map((row) => ({
				usedModel: row.usedModel,
				usedProvider: row.usedProvider,
				internal: false,
				cost: Number(row.cost),
				requestCount: Number(row.requestCount),
				...toErrorSplit(row),
				cacheCount: Number(row.cacheCount),
				lengthLimitCount: Number(row.lengthLimitCount),
				contentFilterCount: Number(row.contentFilterCount),
				canceledCount: Number(row.canceledCount),
				totalTokens: String(row.totalTokens),
			})),
			...internalModels.map((row) => ({
				...row,
				cost: 0,
				cacheCount: 0,
				lengthLimitCount: 0,
				contentFilterCount: 0,
				canceledCount: 0,
				totalTokens: "0",
			})),
		],
	});
});

function toErrorSplit(row: z.infer<typeof errorSplitSchema>) {
	return {
		errorCount: Number(row.errorCount),
		clientErrorCount: Number(row.clientErrorCount),
		gatewayErrorCount: Number(row.gatewayErrorCount),
		upstreamErrorCount: Number(row.upstreamErrorCount),
	};
}

const providerKeyErrorTypesSchema = incidentErrorTypesSchema.extend({
	timeline: errorTimelineSchema,
	/** The error classes these errors cover. */
	errorScope: errorScopeSchema,
});

const getProviderKeyErrorTypes = createRoute({
	method: "get",
	path: "/provider-keys/{providerKeyId}/error-types",
	request: {
		params: z.object({ providerKeyId: z.string() }),
		query: z.object({
			window: providerKeyErrorWindowSchema.default("24h").optional(),
			includeRetried: z.enum(["true", "false"]).default("true").optional(),
			/** Mask ids, hashes and long numbers so near-identical errors group (default). */
			groupSimilar: z.enum(["true", "false"]).optional(),
			/** Upstream + gateway errors (default), plus client errors, or client only. */
			errorScope: errorScopeSchema.optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: providerKeyErrorTypesSchema,
				},
			},
			description:
				"Top error shapes served by one provider key, each with its per-model counts and timeline.",
		},
		404: {
			description: "Provider key not found.",
		},
	},
});

/**
 * Mappings to sample for one key's errors: those the key's own daily rollup
 * recorded errors in `errorScope` on, plus the provider's hourly failing
 * mappings, which cover the hours the slower key rollup has not reached yet.
 * The provider-wide list alone would drop a key's failing mapping that is
 * quiet provider-wide or outside its top 200.
 */
async function listKeyErrorMappings(
	providerKeyId: string,
	provider: string,
	windowHours: number,
	errorScope: ErrorScope,
) {
	const windowMs = windowHours * HOUR_MS;
	const since = new Date(Date.now() - windowMs);
	since.setUTCHours(0, 0, 0, 0);
	const stats = tables.globalProviderKeyModelStats;
	const serverErrors = sql`SUM(${stats.gatewayErrorCount}) + SUM(${stats.upstreamErrorCount})`;
	const clientErrors = sql`SUM(${stats.clientErrorCount})`;
	const scopedErrors = {
		non_client: serverErrors,
		all: sql`${serverErrors} + ${clientErrors}`,
		client: clientErrors,
	}[errorScope];
	const [keyRows, providerRows] = await Promise.all([
		db
			.select({ providerId: stats.usedProvider, usedModel: stats.usedModel })
			.from(stats)
			.where(
				and(
					eq(stats.providerKeyId, providerKeyId),
					gte(stats.dayTimestamp, since),
				),
			)
			.groupBy(stats.usedProvider, stats.usedModel)
			.having(sql`${scopedErrors} > 0`),
		queryIncidentMappings({
			providerIds: [provider],
			windowHours,
			mapping: null,
			// The key itself may be a customer's own.
			includeByok: true,
			errorScope,
		}),
	]);
	const mappings = new Map<string, { providerId: string; usedModel: string }>();
	for (const row of [...keyRows, ...providerRows]) {
		mappings.set(`${row.providerId}/${row.usedModel}`, {
			providerId: row.providerId,
			usedModel: row.usedModel,
		});
	}
	return [...mappings.values()];
}

/**
 * What actually failed on one credential. Reads `log`: the rollups carry error
 * counts but no status codes or response bodies. Each failing mapping is read
 * separately on the partial error index, narrowed to this key.
 */
adminProviderCredentials.openapi(getProviderKeyErrorTypes, async (c) => {
	const { providerKeyId } = c.req.valid("param");
	const query = c.req.valid("query");

	const key = await db.query.providerKey.findFirst({
		where: { id: { eq: providerKeyId } },
		columns: { provider: true },
	});
	if (!key) {
		throw new HTTPException(404, { message: "Provider key not found" });
	}

	const {
		hours: windowHours,
		interval: windowInterval,
		bucketSeconds,
	} = resolveMappingErrorWindow(query.window, "24h");
	const errorScope = query.errorScope ?? "non_client";

	const errorTypes = await queryIncidentErrorTypes({
		mappings: await listKeyErrorMappings(
			providerKeyId,
			key.provider,
			windowHours,
			errorScope,
		),
		windowInterval,
		bucketSeconds,
		groupSimilar: query.groupSimilar !== "false",
		extraClauses: [
			sql`AND ${tables.log.providerKeyId} = ${providerKeyId}`,
			buildIncidentErrorScopeClause(errorScope),
			query.includeRetried === "false" ? notRetriedClause : sql``,
		],
	});

	return c.json({
		...errorTypes,
		errorScope,
		timeline: buildErrorTimeline(windowHours, bucketSeconds),
	});
});

/**
 * Per-model error counts for one credential. Unlike the rolling 24h rate in the
 * list, this reads `global_provider_key_model_stats` — the only rollup carrying
 * both `providerKeyId` and `usedModel`. That table is day-grained and written by
 * the slower global aggregator, so its totals will not match the list cell
 * exactly; `since` reports the window it actually covers.
 */
const credentialModelErrorRowSchema = z.object({
	/** Display id as stored in the rollup: `provider/model[:region]`. */
	usedModel: z.string(),
	usedProvider: z.string(),
	/** Calls the gateway made for itself, such as the content filter's. */
	internal: z.boolean(),
	requestCount: z.number(),
	errorCount: z.number(),
	clientErrorCount: z.number(),
	gatewayErrorCount: z.number(),
	upstreamErrorCount: z.number(),
});

const credentialModelErrorBreakdownSchema = z.object({
	/** Start of the UTC day window, so the caller can label the real span. */
	since: z.string(),
	/** Highest error rate first, capped — the tail is folded into `rest`. */
	models: z.array(credentialModelErrorRowSchema),
	rest: z
		.object({
			modelCount: z.number(),
			requestCount: z.number(),
			errorCount: z.number(),
			clientErrorCount: z.number(),
			gatewayErrorCount: z.number(),
			upstreamErrorCount: z.number(),
		})
		.nullable(),
});

/** Days of the day-grained rollup to include, counting today as one. */
const MODEL_ERROR_WINDOW_DAYS = 2;
/** Rows shown before the tail collapses into `rest`. */
const MODEL_ERROR_ROW_LIMIT = 10;

const getProviderKeyModelErrors = createRoute({
	method: "get",
	path: "/provider-keys/{providerKeyId}/model-errors",
	request: {
		params: z.object({ providerKeyId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: credentialModelErrorBreakdownSchema,
				},
			},
			description:
				"Per-model request and error counts for one provider credential, worst error rate first.",
		},
		404: {
			description: "Provider key not found.",
		},
	},
});

adminProviderCredentials.openapi(getProviderKeyModelErrors, async (c) => {
	const { providerKeyId } = c.req.valid("param");

	const key = await db.query.providerKey.findFirst({
		where: { id: { eq: providerKeyId } },
	});
	if (!key) {
		throw new HTTPException(404, { message: "Provider key not found" });
	}

	const since = new Date();
	since.setUTCHours(0, 0, 0, 0);
	since.setUTCDate(since.getUTCDate() - (MODEL_ERROR_WINDOW_DAYS - 1));

	const stats = tables.globalProviderKeyModelStats;
	const requestCount = sql<number>`COALESCE(SUM(${stats.requestCount}), 0)`;
	const errorCount = sql<number>`COALESCE(SUM(${stats.errorCount}), 0)`;

	const [rows, internalRows] = await Promise.all([
		db
			.select({
				usedModel: stats.usedModel,
				usedProvider: stats.usedProvider,
				requestCount: requestCount.as("request_count"),
				errorCount: errorCount.as("error_count"),
				clientErrorCount:
					sql<number>`COALESCE(SUM(${stats.clientErrorCount}), 0)`.as(
						"client_error_count",
					),
				gatewayErrorCount:
					sql<number>`COALESCE(SUM(${stats.gatewayErrorCount}), 0)`.as(
						"gateway_error_count",
					),
				upstreamErrorCount:
					sql<number>`COALESCE(SUM(${stats.upstreamErrorCount}), 0)`.as(
						"upstream_error_count",
					),
			})
			.from(stats)
			.where(
				and(
					eq(stats.providerKeyId, providerKeyId),
					gte(stats.dayTimestamp, since),
				),
			)
			.groupBy(stats.usedModel, stats.usedProvider)
			.having(sql`SUM(${stats.requestCount}) > 0`),
		getInternalCallsByModel(key, since),
	]);

	// Sorted by the rate itself, not the raw error count, so a model that fails
	// every call still surfaces above a high-volume model with a few failures.
	// Ties break on volume, which keeps the noisy one-request models below their
	// busier neighbours.
	const errorRate = (row: z.infer<typeof credentialModelErrorRowSchema>) =>
		deriveStabilityMetrics({
			logsCount: row.requestCount,
			clientErrorsCount: row.clientErrorCount,
			gatewayErrorsCount: row.gatewayErrorCount,
			upstreamErrorsCount: row.upstreamErrorCount,
		}).errorRate ?? 0;
	const models = [
		...rows.map((row) => ({
			usedModel: row.usedModel,
			usedProvider: row.usedProvider,
			internal: false,
			requestCount: Number(row.requestCount),
			errorCount: Number(row.errorCount),
			clientErrorCount: Number(row.clientErrorCount),
			gatewayErrorCount: Number(row.gatewayErrorCount),
			upstreamErrorCount: Number(row.upstreamErrorCount),
		})),
		...internalRows,
	].sort(
		(a, b) => errorRate(b) - errorRate(a) || b.requestCount - a.requestCount,
	);

	const shown = models.slice(0, MODEL_ERROR_ROW_LIMIT);
	const tail = models.slice(MODEL_ERROR_ROW_LIMIT);

	return c.json({
		since: since.toISOString(),
		models: shown,
		rest: tail.length
			? {
					modelCount: tail.length,
					requestCount: tail.reduce((sum, row) => sum + row.requestCount, 0),
					errorCount: tail.reduce((sum, row) => sum + row.errorCount, 0),
					clientErrorCount: tail.reduce(
						(sum, row) => sum + row.clientErrorCount,
						0,
					),
					gatewayErrorCount: tail.reduce(
						(sum, row) => sum + row.gatewayErrorCount,
						0,
					),
					upstreamErrorCount: tail.reduce(
						(sum, row) => sum + row.upstreamErrorCount,
						0,
					),
				}
			: null,
	});
});

const spendOverviewKeySchema = z.object({
	id: z.string(),
	provider: z.string(),
	variant: variantSchema,
	region: z.string().nullable(),
	comment: z.string().nullable(),
	maskedToken: z.string(),
	status: z
		.enum(["active", "inactive", "pending_deletion", "deleted"])
		.nullable(),
	/** Lifetime counter the spend limit is enforced against. */
	usage: z.string(),
	usageLimit: z.string().nullable(),
	/** Window totals, from the rollup — not the lifetime `usage` counter. */
	totalCost: z.number(),
	totalRequests: z.number(),
	totalTokens: z.string(),
});

const spendOverviewPointSchema = z.object({
	timestamp: z.string(),
	providerKeyId: z.string(),
	cost: z.number(),
	requestCount: z.number(),
	totalTokens: z.string(),
});

const spendOverviewSchema = z.object({
	window: tokenWindowSchema,
	bucket: z.enum(["hour", "day"]),
	/**
	 * Every managed credential, in the gateway's selection order. Soft-deleted
	 * ones appear only while they still have attributed spend in the window —
	 * their history should not vanish before the money stops being interesting.
	 */
	keys: z.array(spendOverviewKeySchema),
	/**
	 * Every bucket boundary in the window, quiet ones included. `data` only
	 * carries buckets that saw traffic, so the chart zero-fills against this grid
	 * instead of collapsing to the busy days.
	 */
	buckets: z.array(z.string()),
	/** One row per (bucket, credential); pivot client-side for stacking. */
	data: z.array(spendOverviewPointSchema),
});

const getSpendOverview = createRoute({
	method: "get",
	path: "/provider-credentials/spend",
	request: {
		query: z.object({
			window: tokenWindowSchema.default("7d").optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: spendOverviewSchema,
				},
			},
			description:
				"Upstream spend over time for every managed credential, one series per key.",
		},
	},
});

/**
 * The whole-fleet counterpart of the per-key spend route above: one query
 * grouped by credential so the dashboard can stack every key of a provider in
 * a single chart. Env-var credentials cannot appear here — requests they serve
 * are logged with a NULL `providerKeyId`, so there is nothing to attribute.
 */
adminProviderCredentials.openapi(getSpendOverview, async (c) => {
	const window = c.req.valid("query").window ?? "7d";
	const startDate = getTokenWindowStartDate(window);
	const bucketUnit = getBucketUnitForWindow(window);

	const bucketExpr = sql<Date>`date_trunc(${sql.raw(`'${bucketUnit}'`)}, ${tables.providerKeyHourlyStats.hourTimestamp})`;
	const bucketLabelExpr = bucketLabel(bucketExpr);

	const [keys, points] = await Promise.all([
		// Any status: a soft-deleted key is kept when the window still holds its
		// spend, and dropped below once it has aged out.
		db.query.providerKey.findMany({
			where: { managed: { eq: true } },
			orderBy: {
				provider: "asc",
				sortOrder: "asc",
				createdAt: "asc",
				id: "asc",
			},
		}),
		db
			.select({
				timestamp: bucketLabelExpr.as("bucket"),
				providerKeyId: tables.providerKeyHourlyStats.providerKeyId,
				cost: sql<number>`COALESCE(SUM(cast(${tables.providerKeyHourlyStats.cost} as double precision)), 0)`.as(
					"cost",
				),
				requestCount:
					sql<number>`COALESCE(SUM(${tables.providerKeyHourlyStats.requestCount}), 0)`.as(
						"request_count",
					),
				totalTokens:
					sql<string>`COALESCE(SUM(CAST(${tables.providerKeyHourlyStats.totalTokens} AS NUMERIC)), 0)`.as(
						"total_tokens",
					),
			})
			.from(tables.providerKeyHourlyStats)
			.innerJoin(
				tables.providerKey,
				eq(tables.providerKey.id, tables.providerKeyHourlyStats.providerKeyId),
			)
			.where(
				and(
					eq(tables.providerKey.managed, true),
					gte(tables.providerKeyHourlyStats.hourTimestamp, startDate),
				),
			)
			.groupBy(bucketExpr, tables.providerKeyHourlyStats.providerKeyId)
			.orderBy(bucketExpr),
	]);

	const data = points.map((point) => ({
		timestamp: point.timestamp,
		providerKeyId: point.providerKeyId,
		cost: Number(point.cost),
		requestCount: Number(point.requestCount),
		totalTokens: String(point.totalTokens),
	}));

	const totalsByKey = new Map<
		string,
		{ cost: number; requests: number; tokens: Decimal }
	>();
	for (const point of data) {
		const totals = totalsByKey.get(point.providerKeyId) ?? {
			cost: 0,
			requests: 0,
			tokens: new Decimal(0),
		};
		totals.cost += point.cost;
		totals.requests += point.requestCount;
		totals.tokens = totals.tokens.plus(point.totalTokens);
		totalsByKey.set(point.providerKeyId, totals);
	}

	return c.json({
		window,
		bucket: bucketUnit,
		buckets: getWindowBucketTimestamps(window),
		keys: keys
			.filter(
				(key) =>
					!isRemovedProviderKeyStatus(key.status) || totalsByKey.has(key.id),
			)
			.map((key) => {
				const totals = totalsByKey.get(key.id);
				return {
					id: key.id,
					provider: key.provider,
					variant: key.variant,
					region: key.region,
					comment: key.comment,
					maskedToken: maskToken(readProviderKey(key), 6, 4),
					status: key.status,
					usage: key.usage,
					usageLimit: key.usageLimit,
					totalCost: totals?.cost ?? 0,
					totalRequests: totals?.requests ?? 0,
					totalTokens: totals?.tokens.toString() ?? "0",
				};
			}),
		data,
	});
});

const searchCredentialOrganizations = createRoute({
	method: "get",
	path: "/provider-credentials/organizations",
	request: {
		query: z.object({
			/** Organization name, billing or member email, or id. */
			search: z.string().max(200),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						organizations: z.array(dedicatedOrganizationSchema),
					}),
				},
			},
			description: "Organizations a credential can be dedicated to.",
		},
	},
});

const ORGANIZATION_SEARCH_LIMIT = 20;

adminProviderCredentials.openapi(searchCredentialOrganizations, async (c) => {
	const { search } = c.req.valid("query");
	const filter = buildOrganizationSearchFilter(search);
	if (!filter) {
		return c.json({ organizations: [] });
	}
	const organizations = await db
		.select({
			id: tables.organization.id,
			name: tables.organization.name,
			billingEmail: tables.organization.billingEmail,
		})
		.from(tables.organization)
		.where(
			and(
				filter,
				sql`${tables.organization.status} IS DISTINCT FROM 'deleted'`,
			),
		)
		.orderBy(asc(tables.organization.name), asc(tables.organization.id))
		.limit(ORGANIZATION_SEARCH_LIMIT);
	return c.json({ organizations });
});

const createCredential = createRoute({
	method: "post",
	path: "/provider-credentials",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						provider: z.string(),
						token: z.string().min(1),
						comment: z.string().max(500).optional(),
						/** Retired, see `refuseRetiredKinds`. */
						variant: variantSchema.optional(),
						audience: audienceInputSchema,
						selectionStrategy: selectionStrategySchema.optional(),
						region: z.string().max(64).optional(),
						config: z.record(z.string(), z.string()).optional(),
						usageLimit: createNullableLimitSchema("Usage limit").optional(),
						allowedModels: allowedModelsSchema,
						modelSyncEnabled: z.boolean().optional(),
						forwardSafetyIdentifier: z.boolean().optional(),
						excludeFromErrorAlerts: z.boolean().optional(),
						...providerKeyRateLimitsInputShape,
						skipValidation: z.boolean().optional(),
						/** Organizations this credential is dedicated to; empty or null = shared. */
						dedicatedOrganizationIds: dedicatedOrganizationIdsSchema,
						/**
						 * Let the dedicated organizations fall back to the shared fleet
						 * when this credential cannot serve a request. Default false.
						 */
						dedicatedFallback: z.boolean().optional(),
						/** What the credential may serve. Default "all". */
						trafficScope: trafficScopeSchema.optional(),
						/** Go ahead even if no credential is left for the content filter. */
						allowUncheckedRequests: z.boolean().optional(),
						/**
						 * Custom carriers only: serve the carrier with this key,
						 * retiring its current provider key. A carrier without one
						 * always gets the new credential linked.
						 */
						carrierKey: z.boolean().optional(),
					}),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({ credential: credentialSchema }),
				},
			},
			description: "Created credential.",
		},
		409: uncheckedRequestsResponse,
	},
});

adminProviderCredentials.openapi(createCredential, async (c) => {
	const user = c.get("user")!;
	const body = c.req.valid("json");
	refuseRetiredKinds(body);
	const config = normalizeConfig(body.config);
	const allowedModels = normalizeAllowedModels(body.allowedModels);
	const region = body.region?.trim() || null;
	const dedicatedOrganizationIds = await normalizeDedicatedOrganizationIds(
		body.dedicatedOrganizationIds,
	);
	const trafficScope = body.trafficScope ?? "all";
	const submittedAudience = normalizeAudience(body.audience);
	assertDedicatedAudience(dedicatedOrganizationIds, submittedAudience);
	assertInternalOnlyScope(
		body.provider,
		trafficScope,
		dedicatedOrganizationIds,
		submittedAudience,
	);

	await validateConfig(body.provider, config);
	validateRegion(body.provider, region, { required: true });
	await validateManagedAllowedModels(
		body.provider,
		allowedModels,
		managedCredentialValidationOptions(body.provider, config, region),
	);
	await validateManagedAllowedModels(
		body.provider,
		modelRateLimitModelIds(normalizeModelRateLimits(body.modelRateLimits)),
		managedCredentialValidationOptions(body.provider, config, region),
	);

	// Generate the id up front so the AAD — which binds the ciphertext to the
	// row id and the managed scope — can be computed before the INSERT.
	const id = shortid();
	// A first managed credential retires the env vars, so even adding one can
	// leave the filter without a credential.
	const credentialToAdd = async (
		executor: Pick<typeof db, "select">,
		...replacedIds: string[]
	): Promise<CoverageKey> => {
		const audience = takesAudience({ dedicatedOrganizationIds, trafficScope })
			? (submittedAudience ??
				(await defaultAudience(executor, body.provider, id, ...replacedIds)))
			: null;
		return {
			id,
			provider: body.provider,
			status: "active",
			variant: audience?.[0] ?? "default",
			audience,
			trafficScope,
			dedicatedOrganizationIds,
		};
	};
	const earlyRisk = await findUncheckedRequestsRisk(
		db,
		await getContentFilterSettings(),
		body.provider,
		id,
		await credentialToAdd(db),
	);
	if (earlyRisk && !body.allowUncheckedRequests) {
		return c.json(
			{ code: "unchecked_requests" as const, message: earlyRisk },
			409,
		);
	}

	if (!body.skipValidation) {
		await validateCredentialToken(
			body.provider,
			body.token,
			config,
			region,
			allowedModels,
			c.req.raw.headers,
		);
	}

	const result = await writeCredential(async (tx) => {
		await lockCheckCoverage(tx, body.provider);
		// Read under the lock, and the kinds again: another save may have linked
		// or changed a credential since.
		const [carrier] =
			body.provider === "custom"
				? []
				: await tx
						.select()
						.from(tables.providerClaim)
						.where(
							and(
								eq(tables.providerClaim.providerId, body.provider),
								eq(tables.providerClaim.status, "active"),
							),
						)
						.limit(1)
						.for("update");
		const replacedId = body.carrierKey ? carrier?.providerKeyId : null;
		const next = await credentialToAdd(tx, ...(replacedId ? [replacedId] : []));
		const risk = await findRiskBeforeWrite(
			tx,
			body.provider,
			id,
			next,
			replacedId,
		);
		if (risk && !body.allowUncheckedRequests) {
			return { refused: risk };
		}
		const [row] = await tx
			.insert(tables.providerKey)
			.values({
				id,
				managed: true,
				organizationId: null,
				provider: body.provider,
				tokenCiphertext: encryptProviderKey(
					body.token,
					id,
					providerKeyEncryptionScope(null),
				),
				tokenMasked: maskToken(body.token),
				tokenHash: getApiKeyFingerprint(body.token),
				comment: body.comment?.trim() || null,
				variant: next.variant,
				audience: next.audience,
				dedicatedOrganizationIds,
				dedicatedFallback: body.dedicatedFallback ?? false,
				trafficScope,
				selectionStrategy: body.selectionStrategy ?? "ordered",
				region,
				config,
				usageLimit: body.usageLimit ?? null,
				allowedModels,
				modelSyncEnabled: body.modelSyncEnabled ?? true,
				forwardSafetyIdentifier: body.forwardSafetyIdentifier ?? true,
				excludeFromErrorAlerts: body.excludeFromErrorAlerts ?? false,
				...providerKeyRateLimitUpdates(body),
			})
			.returning();
		// A custom carrier is served by the key its claim points at: an admin
		// can set that key here, or override the one the carrier filed.
		if (carrier && (body.carrierKey || !carrier.providerKeyId)) {
			await settleLinkedKeyHistory(tx, carrier);
			await tx
				.update(tables.providerClaim)
				.set({ providerKeyId: id })
				.where(eq(tables.providerClaim.id, carrier.id));
			await recordApproval(tx, {
				providerCompanyId: carrier.providerCompanyId,
				providerId: carrier.providerId,
				type: "provider_key",
				subjectId: carrier.id,
				status: "approved",
				requestedByPlatform: true,
				decidedAt: new Date(),
				decisionMode: "manual",
				oldValue: {
					key: carrier.providerKeyId ? "Configured" : "Not configured",
				},
				newValue: { key: "New credential" },
			});
			if (carrier.providerKeyId) {
				await tx
					.update(tables.providerKey)
					.set({ status: "deleted" })
					.where(eq(tables.providerKey.id, carrier.providerKeyId));
			}
		}
		await auditAudienceChange(user, row, null, tx);
		return { created: row, risk };
	});
	if (result.refused !== undefined) {
		return c.json(
			{ code: "unchecked_requests" as const, message: result.refused },
			409,
		);
	}
	const { created, risk } = result;

	logger.info("Managed provider credential created", {
		credentialId: created.id,
		provider: created.provider,
		variant: created.variant,
		audience: created.audience ?? undefined,
		dedicatedOrganizationIds: created.dedicatedOrganizationIds ?? undefined,
		dedicatedFallback: created.dedicatedOrganizationIds
			? created.dedicatedFallback
			: undefined,
		trafficScope: created.trafficScope,
		leavesRequestsUnchecked: risk ? true : undefined,
		region: created.region ?? undefined,
		userId: user.id,
	});

	return c.json(
		{
			credential: toCredential(created, await loadCredentialContext([created])),
		},
		201,
	);
});

const updateCredential = createRoute({
	method: "patch",
	path: "/provider-credentials/{id}",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						token: z.string().min(1).optional(),
						comment: z.string().max(500).nullable().optional(),
						/** Retired, see `refuseRetiredKinds`. */
						variant: variantSchema.optional(),
						audience: audienceInputSchema,
						selectionStrategy: selectionStrategySchema.optional(),
						region: z.string().max(64).nullable().optional(),
						status: statusSchema.optional(),
						config: z.record(z.string(), z.string()).optional(),
						usageLimit: createNullableLimitSchema("Usage limit").optional(),
						allowedModels: allowedModelsSchema,
						/**
						 * The `allowedModels` the editor loaded. Models the daily sync
						 * enabled since then are kept instead of read as removals.
						 */
						allowedModelsBase: allowedModelsSchema,
						modelSyncEnabled: z.boolean().optional(),
						forwardSafetyIdentifier: z.boolean().optional(),
						excludeFromErrorAlerts: z.boolean().optional(),
						...providerKeyRateLimitsInputShape,
						skipValidation: z.boolean().optional(),
						/** Organizations this credential is dedicated to; empty or null = shared. */
						dedicatedOrganizationIds: dedicatedOrganizationIdsSchema,
						/**
						 * Let the dedicated organizations fall back to the shared fleet
						 * when this credential cannot serve a request. Default false.
						 */
						dedicatedFallback: z.boolean().optional(),
						/** What the credential may serve. */
						trafficScope: trafficScopeSchema.optional(),
						/** Go ahead even if no credential is left for the content filter. */
						allowUncheckedRequests: z.boolean().optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ credential: credentialSchema }),
				},
			},
			description: "Updated credential.",
		},
		409: uncheckedRequestsResponse,
	},
});

adminProviderCredentials.openapi(updateCredential, async (c) => {
	const user = c.get("user")!;
	const { id } = c.req.valid("param");
	const body = c.req.valid("json");

	const existing = await db.query.providerKey.findFirst({
		where: {
			id: { eq: id },
			managed: { eq: true },
		},
	});

	if (!existing) {
		throw new HTTPException(404, { message: "Credential not found" });
	}
	refuseRetiredKinds(
		body,
		takesAudience({
			trafficScope: body.trafficScope ?? existing.trafficScope,
			dedicatedOrganizationIds:
				body.dedicatedOrganizationIds ?? existing.dedicatedOrganizationIds,
		})
			? existing
			: null,
	);
	const region =
		body.region !== undefined ? body.region?.trim() || null : existing.region;

	// Soft-deleted credentials stay editable (e.g. renamed for the history they
	// are kept for), but never move back into rotation.
	const wasDeleted = isRemovedProviderKeyStatus(existing.status);
	if (wasDeleted && body.status !== undefined) {
		throw new HTTPException(400, {
			message: "A deleted credential cannot change status.",
		});
	}
	// A credential pending deletion still serves conversations pinned to it by
	// replayed reasoning, which only verifies on the exact account that
	// produced it — so what it sends upstream must not change until teardown.
	if (
		existing.status === "pending_deletion" &&
		(body.token !== undefined ||
			body.config !== undefined ||
			body.region !== undefined ||
			body.audience !== undefined ||
			body.dedicatedOrganizationIds !== undefined ||
			body.trafficScope !== undefined ||
			body.allowedModels !== undefined)
	) {
		throw new HTTPException(400, {
			message:
				"A credential pending deletion cannot change its token, config, region, audience, dedicated organizations, use or allowed models.",
		});
	}

	const updates: Partial<typeof tables.providerKey.$inferInsert> =
		providerKeyRateLimitUpdates(body);

	if (body.config !== undefined) {
		const config = normalizeConfig(body.config);
		await validateConfig(existing.provider, config);
		updates.config = config;
	}

	if (body.region !== undefined) {
		validateRegion(existing.provider, region, { required: true });
	}

	if (body.allowedModels !== undefined) {
		const submitted = normalizeAllowedModels(body.allowedModels);
		const current = existing.allowedModels ?? [];
		// A stale editor never saw the models the daily sync enabled after it
		// loaded, so its list omitting them is not a removal.
		const base =
			body.allowedModelsBase === undefined
				? current
				: (normalizeAllowedModels(body.allowedModelsBase) ?? []);
		const syncedSince =
			base.length > 0 ? current.filter((id) => !base.includes(id)) : [];
		const allowedModels = submitted
			? [...new Set([...submitted, ...syncedSince])]
			: null;
		// Checked against the config/region this PATCH leaves in effect, so an
		// edit that also moves the region validates against the right mapping.
		await validateManagedAllowedModels(
			existing.provider,
			allowedModels,
			managedCredentialValidationOptions(
				existing.provider,
				updates.config ?? existing.config ?? {},
				region,
			),
		);
		updates.allowedModels = allowedModels;
		// Remember removed models so the daily sync does not re-enable them;
		// re-adding one, or clearing the restriction, forgets the exclusion.
		const removed = base.filter((modelId) => !allowedModels?.includes(modelId));
		const excluded = allowedModels
			? [
					...new Set([...(existing.modelSyncExcluded ?? []), ...removed]),
				].filter((modelId) => !allowedModels.includes(modelId))
			: [];
		updates.modelSyncExcluded = excluded.length > 0 ? excluded : null;
	}

	if (updates.modelRateLimits !== undefined) {
		await validateManagedAllowedModels(
			existing.provider,
			modelRateLimitModelIds(updates.modelRateLimits, existing.modelRateLimits),
			managedCredentialValidationOptions(
				existing.provider,
				updates.config ?? existing.config ?? {},
				region,
			),
		);
	}

	// A new token, a changed config and a changed region all alter what the
	// gateway will send upstream or which endpoint it reaches, so revalidate on
	// any of them — a key enabled in one region is not necessarily enabled in
	// another. A changed allowedModels list revalidates too, because it changes
	// which model the probe uses (the account may not have the default one).
	// Edits that leave the token alone are checked against the stored one,
	// which is the pair that will actually serve traffic.
	if (
		!body.skipValidation &&
		(body.token !== undefined ||
			body.config !== undefined ||
			body.region !== undefined ||
			body.allowedModels !== undefined)
	) {
		await validateCredentialToken(
			existing.provider,
			body.token ?? readProviderKey(existing),
			updates.config ?? existing.config ?? {},
			region,
			body.allowedModels !== undefined
				? (updates.allowedModels ?? null)
				: existing.allowedModels,
			c.req.raw.headers,
			body.token === undefined ? existing.id : undefined,
		);
	}

	if (body.token !== undefined) {
		updates.tokenCiphertext = encryptProviderKey(
			body.token,
			existing.id,
			providerKeyEncryptionScope(existing.organizationId),
		);
		updates.tokenMasked = maskToken(body.token);
		updates.tokenHash = getApiKeyFingerprint(body.token);
	}

	if (body.comment !== undefined) {
		updates.comment = body.comment?.trim() || null;
	}
	if (body.dedicatedOrganizationIds !== undefined) {
		updates.dedicatedOrganizationIds = await normalizeDedicatedOrganizationIds(
			body.dedicatedOrganizationIds,
			existing.dedicatedOrganizationIds,
		);
	}
	if (body.dedicatedFallback !== undefined) {
		updates.dedicatedFallback = body.dedicatedFallback;
	}
	if (body.trafficScope !== undefined) {
		updates.trafficScope = body.trafficScope;
	}
	const submittedAudience = normalizeAudience(body.audience);
	if (
		submittedAudience ||
		body.trafficScope !== undefined ||
		body.dedicatedOrganizationIds !== undefined
	) {
		const scope = {
			trafficScope: updates.trafficScope ?? existing.trafficScope,
			dedicatedOrganizationIds:
				updates.dedicatedOrganizationIds !== undefined
					? updates.dedicatedOrganizationIds
					: existing.dedicatedOrganizationIds,
		};
		assertDedicatedAudience(scope.dedicatedOrganizationIds, submittedAudience);
		assertInternalOnlyScope(
			existing.provider,
			scope.trafficScope,
			scope.dedicatedOrganizationIds,
			submittedAudience,
		);
	}
	if (body.selectionStrategy !== undefined) {
		updates.selectionStrategy = body.selectionStrategy;
	}
	if (body.region !== undefined) {
		updates.region = region;
	}
	if (body.status !== undefined) {
		updates.status = body.status;
	}
	if (body.usageLimit !== undefined) {
		updates.usageLimit = body.usageLimit;
	}
	if (body.modelSyncEnabled !== undefined) {
		updates.modelSyncEnabled = body.modelSyncEnabled;
	}
	if (body.forwardSafetyIdentifier !== undefined) {
		updates.forwardSafetyIdentifier = body.forwardSafetyIdentifier;
	}
	if (body.excludeFromErrorAlerts !== undefined) {
		updates.excludeFromErrorAlerts = body.excludeFromErrorAlerts;
	}

	// Reactivating an over-limit credential without raising or clearing the
	// limit would just get it re-deactivated by the worker on its next
	// attributed batch — reject it so the operator sees why instead of watching
	// the status silently flip back.
	if (body.status === "active") {
		const effectiveLimit =
			body.usageLimit !== undefined ? body.usageLimit : existing.usageLimit;
		if (
			effectiveLimit !== null &&
			new Decimal(existing.usage).greaterThanOrEqualTo(effectiveLimit)
		) {
			throw new HTTPException(400, {
				message:
					"This credential has reached its spend limit. Raise or clear the limit to reactivate it.",
			});
		}
	}

	if (Object.keys(updates).length === 0 && !submittedAudience) {
		return c.json(
			{
				credential: toCredential(
					existing,
					await loadCredentialContext([existing]),
				),
			},
			200,
		);
	}

	// The status predicate pins the deleted-or-not state the read saw, so a
	// concurrent delete cannot have this write resurrect (or rotate the token
	// of) a row soft-deleted between the read above and this statement.
	const result = await writeCredential(async (tx) => {
		await lockCheckCoverage(tx, existing.provider);
		const linkedClaims =
			body.token !== undefined || body.status !== undefined
				? await tx
						.select()
						.from(tables.providerClaim)
						.where(
							or(
								eq(tables.providerClaim.providerKeyId, id),
								eq(tables.providerClaim.pendingProviderKeyId, id),
							),
						)
						.for("update")
				: [];
		const [current = existing] = await tx
			.select()
			.from(tables.providerKey)
			.where(eq(tables.providerKey.id, id))
			.for("update");
		// Kinds, dedicated organizations and internal checks only exclude each
		// other: judge them on the locked row, another save may have changed it.
		const next = { ...current, ...updates };
		const takesKinds = takesAudience(next);
		refuseRetiredKinds(body, takesKinds ? current : null);
		if (
			(submittedAudience && !takesKinds) ||
			(next.dedicatedOrganizationIds && next.trafficScope === "internal")
		) {
			throw new HTTPException(409, {
				message:
					"The credential's dedicated organizations or use changed while saving. Reload and try again.",
			});
		}
		if (!takesKinds) {
			updates.audience = null;
			updates.variant = "default";
		} else if (
			submittedAudience ||
			!takesAudience(current) ||
			(next.status === "active" &&
				awaitsKinds(current, await pendingCarrierKeyIds(tx)))
		) {
			// One that joins the shared fleet serves what a new one does, and so
			// does a carrier's key put into service here, not by its approval.
			updates.audience =
				submittedAudience ?? (await defaultAudience(tx, existing.provider, id));
			updates.variant = updates.audience?.[0] ?? "default";
		}
		const risk = await findRiskBeforeWrite(tx, existing.provider, id, {
			...current,
			...updates,
		});
		if (risk && !body.allowUncheckedRequests) {
			return { refused: risk };
		}
		const [row] = await tx
			.update(tables.providerKey)
			.set(updates)
			.where(
				and(
					eq(tables.providerKey.id, id),
					eq(tables.providerKey.managed, true),
					wasDeleted
						? inArray(tables.providerKey.status, [
								...REMOVED_PROVIDER_KEY_STATUSES,
							])
						: notInArray(tables.providerKey.status, [
								...REMOVED_PROVIDER_KEY_STATUSES,
							]),
				),
			)
			.returning();
		if (row) {
			await auditAudienceChange(user, row, current.audience, tx);
			const rotated =
				body.token !== undefined && current.tokenHash !== row.tokenHash;
			const statusChanged = current.status !== row.status;
			for (const claim of linkedClaims) {
				await recordAdminChange(
					tx,
					{
						providerCompanyId: claim.providerCompanyId,
						providerId: claim.providerId,
						type: "provider_key",
						subjectId: claim.id,
					},
					{
						...(rotated ? { key: "Configured" } : {}),
						...(statusChanged
							? { status: current.status === "active" ? "Active" : "Inactive" }
							: {}),
					},
					{
						...(rotated ? { key: "New credential" } : {}),
						...(statusChanged
							? { status: row.status === "active" ? "Active" : "Inactive" }
							: {}),
					},
				);
			}
		}
		return { updated: row, previousAudience: current.audience, risk };
	});
	if (result.refused !== undefined) {
		return c.json(
			{ code: "unchecked_requests" as const, message: result.refused },
			409,
		);
	}
	const { updated, previousAudience, risk } = result;

	if (!updated) {
		throw new HTTPException(404, { message: "Credential not found" });
	}

	logger.info("Managed provider credential updated", {
		credentialId: updated.id,
		provider: updated.provider,
		fields: Object.keys(updates),
		trafficScope: updates.trafficScope,
		...(updated.audience?.join() !== previousAudience?.join() && {
			audience: updated.audience,
			previousAudience,
		}),
		leavesRequestsUnchecked: risk ? true : undefined,
		userId: user.id,
	});

	return c.json(
		{
			credential: toCredential(updated, await loadCredentialContext([updated])),
		},
		200,
	);
});

/**
 * Fields both test endpoints below accept: either a stored credential (by id)
 * or the raw values from a not-yet-saved dialog. Explicit fields win over the
 * stored ones so an admin can test edits before saving them.
 */
const credentialUnderTestSchema = z.object({
	/** Stored managed credential to test. Its token is read server-side. */
	credentialId: z.string().optional(),
	/** Required when no credentialId is given. */
	provider: z.string().optional(),
	/** Overrides the stored token; required when no credentialId is given. */
	token: z.string().optional(),
	config: z.record(z.string(), z.string()).optional(),
	region: z.string().max(64).nullable().optional(),
});

interface CredentialUnderTest {
	provider: string;
	providerKeyId?: string;
	token: string;
	config: Record<string, string>;
	region: string | null;
	customCarrier: CustomCarrierTarget | null;
}

async function resolveCredentialUnderTest(
	body: z.infer<typeof credentialUnderTestSchema>,
): Promise<CredentialUnderTest> {
	let credential: CredentialRow | undefined;
	if (body.credentialId) {
		credential = await db.query.providerKey.findFirst({
			where: {
				id: { eq: body.credentialId },
				managed: { eq: true },
				status: { notIn: [...REMOVED_PROVIDER_KEY_STATUSES] },
			},
		});
		if (!credential) {
			throw new HTTPException(404, { message: "Credential not found" });
		}
	}

	const provider = body.provider ?? credential?.provider;
	const isCatalogueProvider = providers.some((entry) => entry.id === provider);
	const customCarrier =
		provider && !isCatalogueProvider
			? await getCustomCarrierTarget(provider)
			: null;
	if (!provider || (!isCatalogueProvider && !customCarrier)) {
		throw new HTTPException(400, {
			message: provider
				? `Unknown provider: ${provider}`
				: "Provide a provider or a credentialId",
		});
	}
	if (credential && body.provider && body.provider !== credential.provider) {
		throw new HTTPException(400, {
			message: "provider does not match the stored credential",
		});
	}

	// Trimmed both for the presence check and for use, so the probe and the
	// error redaction see the same value the check accepted.
	const explicitToken = body.token?.trim();
	const token = explicitToken
		? explicitToken
		: credential
			? readProviderKey(credential)
			: undefined;
	if (!token) {
		throw new HTTPException(400, {
			message: "Provide a token or a credentialId with a stored token",
		});
	}
	const config =
		body.config !== undefined
			? normalizeConfig(body.config)
			: (credential?.config ?? {});
	const region =
		body.region !== undefined
			? body.region?.trim() || null
			: (credential?.region ?? null);
	await validateConfig(provider, config);
	validateRegion(provider, region);

	return {
		provider,
		providerKeyId: explicitToken ? undefined : credential?.id,
		token,
		config,
		region,
		customCarrier,
	};
}

const selfTestResultSchema = z.object({
	valid: z.boolean(),
	/** Model the probe ran against, when one was resolved. */
	model: z.string().optional(),
	statusCode: z.number().optional(),
	error: z.string().optional(),
});

const selfTestCredential = createRoute({
	method: "post",
	path: "/provider-credentials/self-test",
	request: {
		body: {
			content: {
				"application/json": {
					schema: credentialUnderTestSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: selfTestResultSchema,
				},
			},
			description:
				"Result of sending one minimal completion through the credential, without storing anything.",
		},
	},
});

/**
 * The save-time validation as a standalone probe: sends one minimal completion
 * through the credential (default validation model) and reports the outcome
 * instead of gating a write on it. Lets an admin check a key — stored or
 * still in the dialog — before deciding what to save.
 */
adminProviderCredentials.openapi(selfTestCredential, async (c) => {
	const body = c.req.valid("json");
	const target = await resolveCredentialUnderTest(body);

	if (isCredentialTestEnv()) {
		return c.json({ valid: true });
	}
	const customCarrierModel = target.customCarrier
		? target.customCarrier.models.entries().next().value
		: undefined;
	if (target.customCarrier && !customCarrierModel) {
		return c.json({
			valid: false,
			error: `No active models are available from ${target.provider}`,
		});
	}

	const validationOptions = managedCredentialValidationOptions(
		target.provider,
		target.config,
		target.region,
	);
	// A provider served only through Airside listings has no static
	// validation model, so probe one of its listings instead.
	const result =
		(await validateAirsideKey(
			target.provider,
			target.token,
			undefined,
			customCarrierModel ? [customCarrierModel[0]] : null,
			{
				providerKeyOptions: validationOptions,
				skipEnvVars: true,
				useGateway: true,
				providerKeyId: target.providerKeyId,
				region: target.region,
				incomingHeaders: c.req.raw.headers,
				abortSignal: AbortSignal.timeout(MODEL_PROBE_TIMEOUT_MS),
			},
		)) ??
		(await validateProviderKey(
			target.customCarrier ? "custom" : (target.provider as ProviderId),
			target.token,
			target.customCarrier?.baseUrl,
			false,
			validationOptions,
			customCarrierModel?.[1],
			AbortSignal.timeout(MODEL_PROBE_TIMEOUT_MS),
		));

	return c.json({
		valid: result.valid,
		model: customCarrierModel?.[0] ?? result.model,
		statusCode: result.statusCode,
		// validateProviderKey already redacts; re-redact defensively so no path
		// can echo the plaintext token back to the admin client.
		error: result.error ? redactToken(result.error, target.token) : undefined,
	});
});

const verifyModelsResultSchema = z.object({
	model: z.string(),
	/** Whether the catalogue maps this model to the provider at all. */
	inCatalog: z.boolean(),
	/**
	 * Live probe outcome: true/false, or null when the model was not probed —
	 * either it is missing from the catalogue or its request surface is not
	 * enabled for live verification.
	 */
	valid: z.boolean().nullable(),
	statusCode: z.number().optional(),
	error: z.string().optional(),
});

const verifyCredentialModels = createRoute({
	method: "post",
	path: "/provider-credentials/verify-models",
	request: {
		body: {
			content: {
				"application/json": {
					schema: credentialUnderTestSchema.extend({
						models: z.array(z.string().min(1).max(200)).min(1).max(200),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						results: z.array(verifyModelsResultSchema),
						/** True when no listed model failed a check it could run. */
						allValid: z.boolean(),
					}),
				},
			},
			description:
				"Per-model report of whether the credential can serve each listed model.",
		},
	},
});

/**
 * Probes every listed model through the credential and reports each outcome,
 * so an admin filling in allowedModels can confirm the account actually has
 * the models before saving. Purely informational — nothing is stored.
 */
adminProviderCredentials.openapi(verifyCredentialModels, async (c) => {
	const body = c.req.valid("json");
	const target = await resolveCredentialUnderTest(body);
	const modelIds = normalizeAllowedModels(body.models) ?? [];
	// Whitespace-only entries survive the zod min-length check but normalize
	// away; an empty run would report allValid: true for a verification that
	// never happened.
	if (modelIds.length === 0) {
		throw new HTTPException(400, {
			message: "models must contain at least one non-blank model id",
		});
	}

	const validationOptions = managedCredentialValidationOptions(
		target.provider,
		target.config,
		target.region,
	);

	const airsideModelIds = new Set(
		target.customCarrier
			? []
			: ((
					await listAirsideModelIds(
						[target.provider],
						new Date(),
						target.region,
					)
				).get(target.provider) ?? []),
	);

	type VerifyResult = z.infer<typeof verifyModelsResultSchema>;

	const verifyOne = async (modelId: string): Promise<VerifyResult> => {
		if (target.customCarrier) {
			const externalId = target.customCarrier.models.get(modelId);
			if (!externalId) {
				return {
					model: modelId,
					inCatalog: false,
					valid: null,
					error: `Not available from ${target.provider} per the catalogue`,
				};
			}
			if (isCredentialTestEnv()) {
				return { model: modelId, inCatalog: true, valid: true };
			}
			const result = await validateAirsideKey(
				target.provider,
				target.token,
				undefined,
				[modelId],
				{
					providerKeyOptions: validationOptions,
					skipEnvVars: true,
					useGateway: true,
					providerKeyId: target.providerKeyId,
					region: target.region,
					incomingHeaders: c.req.raw.headers,
					abortSignal: AbortSignal.timeout(MODEL_PROBE_TIMEOUT_MS),
				},
			);
			if (!result) {
				throw new HTTPException(503, {
					message: "The carrier deployment is unavailable for verification.",
				});
			}
			return {
				model: modelId,
				inCatalog: true,
				valid: result.valid,
				statusCode: result.statusCode,
				error: result.error
					? redactToken(result.error, target.token)
					: undefined,
			};
		}
		if (airsideModelIds.has(modelId)) {
			if (isCredentialTestEnv()) {
				return { model: modelId, inCatalog: true, valid: true };
			}
			const result = await validateAirsideKey(
				target.provider,
				target.token,
				undefined,
				[modelId],
				{
					providerKeyOptions: validationOptions,
					skipEnvVars: true,
					useGateway: true,
					providerKeyId: target.providerKeyId,
					region: target.region,
					incomingHeaders: c.req.raw.headers,
					abortSignal: AbortSignal.timeout(MODEL_PROBE_TIMEOUT_MS),
				},
			);
			if (result) {
				return {
					model: modelId,
					inCatalog: true,
					valid: result.valid,
					error: result.error
						? redactToken(result.error, target.token)
						: undefined,
				};
			}
		}
		// The Airside validator below only sends chat and decision requests.
		const isRerank =
			getPinnedValidationModel(
				target.provider as ProviderId,
				modelId,
				validationOptions,
			)?.kind === "rerank";
		return await probeProviderKeyModel({
			provider: target.provider,
			token: target.token,
			modelId,
			validationOptions,
			skipLiveProbe: isCredentialTestEnv(),
			validate: isRerank
				? validateProviderKey
				: async (...args: Parameters<typeof validateProviderKey>) =>
						(await validateAirsideKey(
							target.provider,
							target.token,
							args[2],
							[modelId],
							{
								providerKeyOptions: validationOptions,
								skipEnvVars: true,
								useGateway: true,
								providerKeyId: target.providerKeyId,
								region: target.region,
								incomingHeaders: c.req.raw.headers,
								abortSignal:
									args[6] ?? AbortSignal.timeout(MODEL_PROBE_TIMEOUT_MS),
							},
						)) ?? (await validateProviderKey(...args)),
		});
	};

	// Small batches: enough parallelism that a long list stays responsive,
	// bounded so the probe traffic cannot hammer the upstream into rate limits
	// that would then read as failures.
	const results: VerifyResult[] = [];
	const batchSize = 5;
	for (let i = 0; i < modelIds.length; i += batchSize) {
		results.push(
			...(await Promise.all(modelIds.slice(i, i + batchSize).map(verifyOne))),
		);
	}

	return c.json({
		results,
		allValid: results.every(
			(result) => result.inCatalog && result.valid !== false,
		),
	});
});

const modelSyncHistory = createRoute({
	method: "get",
	path: "/provider-credentials/{id}/model-sync-history",
	request: {
		params: z.object({ id: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						entries: z.array(
							z.object({
								id: z.string(),
								createdAt: z.date(),
								probed: z.number(),
								skipped: z.number(),
								added: z.array(z.string()),
								failed: z.array(
									z.object({
										model: z.string(),
										statusCode: z.number().optional(),
										error: z.string().optional(),
									}),
								),
							}),
						),
					}),
				},
			},
			description:
				"Most recent daily model sync runs for a managed credential.",
		},
	},
});

adminProviderCredentials.openapi(modelSyncHistory, async (c) => {
	const { id } = c.req.valid("param");
	const rows = await db
		.select()
		.from(tables.platformAuditLog)
		.where(
			and(
				eq(tables.platformAuditLog.action, "provider_key.models_synced"),
				eq(tables.platformAuditLog.resourceType, "provider_key"),
				eq(tables.platformAuditLog.resourceId, id),
			),
		)
		.orderBy(desc(tables.platformAuditLog.createdAt))
		.limit(60);

	return c.json({
		entries: rows.map((row) => {
			const metadata =
				row.metadata && "probed" in row.metadata ? row.metadata : null;
			return {
				id: row.id,
				createdAt: row.createdAt,
				probed: metadata?.probed ?? 0,
				skipped: metadata?.skipped ?? 0,
				added: metadata?.added ?? [],
				failed: metadata?.failed ?? [],
			};
		}),
	});
});

const deleteCredential = createRoute({
	method: "delete",
	path: "/provider-credentials/{id}",
	request: {
		params: z.object({ id: z.string() }),
		query: z.object({
			allowUncheckedRequests: z.enum(["true", "false"]).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }),
				},
			},
			description: "Credential deleted.",
		},
		409: uncheckedRequestsResponse,
	},
});

adminProviderCredentials.openapi(deleteCredential, async (c) => {
	const user = c.get("user")!;
	const { id } = c.req.valid("param");

	// Soft delete: request logs reference provider-key ids for health tracking
	// and attribution, so the row must survive. The status predicate makes a
	// repeat delete report 404 instead of succeeding against an already-deleted
	// row. The credential first enters its teardown grace period, where it
	// only serves conversations pinned to it by replayed reasoning.
	const existing = await db.query.providerKey.findFirst({
		where: {
			id: { eq: id },
			managed: { eq: true },
			status: { notIn: [...REMOVED_PROVIDER_KEY_STATUSES] },
		},
		columns: { provider: true, status: true },
	});
	if (!existing) {
		throw new HTTPException(404, { message: "Credential not found" });
	}
	const confirmed = c.req.valid("query").allowUncheckedRequests === "true";
	const status = deletedProviderKeyStatus(existing);
	const result = await writeCredential(async (tx) => {
		await lockCheckCoverage(tx, existing.provider);
		const linkedClaims = await tx
			.select({
				providerCompanyId: tables.providerClaim.providerCompanyId,
				providerKeyId: tables.providerClaim.providerKeyId,
			})
			.from(tables.providerClaim)
			.where(
				or(
					eq(tables.providerClaim.providerKeyId, id),
					eq(tables.providerClaim.pendingProviderKeyId, id),
				),
			)
			.for("update");
		const risk = await findRiskBeforeWrite(tx, existing.provider, id, null);
		if (risk && !confirmed) {
			return { refused: risk };
		}
		for (const claim of linkedClaims) {
			await settleLinkedKeyHistory(tx, claim);
		}
		const [row] = await tx
			.update(tables.providerKey)
			.set({
				status,
				deletionRequestedAt: status === "pending_deletion" ? new Date() : null,
			})
			.where(
				and(
					eq(tables.providerKey.id, id),
					eq(tables.providerKey.managed, true),
					notInArray(tables.providerKey.status, [
						...REMOVED_PROVIDER_KEY_STATUSES,
					]),
				),
			)
			.returning({ id: tables.providerKey.id });
		if (row) {
			const cleared = await tx
				.update(tables.providerClaim)
				.set({ providerKeyId: null })
				.where(eq(tables.providerClaim.providerKeyId, id))
				.returning();
			for (const claim of cleared) {
				await recordApproval(tx, {
					providerCompanyId: claim.providerCompanyId,
					providerId: claim.providerId,
					type: "provider_key",
					subjectId: claim.id,
					status: "approved",
					requestedByPlatform: true,
					decidedAt: new Date(),
					decisionMode: "manual",
					oldValue: { key: "Configured" },
					newValue: { key: "Not configured" },
				});
			}
			const discarded = await tx
				.update(tables.providerClaim)
				.set({ pendingProviderKeyId: null })
				.where(eq(tables.providerClaim.pendingProviderKeyId, id))
				.returning();
			for (const claim of discarded) {
				await finishProviderKeyApproval(tx, claim, id, "rejected");
			}
		}
		return { deleted: row, risk };
	});
	if (result.refused !== undefined) {
		return c.json(
			{ code: "unchecked_requests" as const, message: result.refused },
			409,
		);
	}
	const { deleted, risk } = result;

	if (!deleted) {
		throw new HTTPException(404, { message: "Credential not found" });
	}

	logger.info("Managed provider credential deleted", {
		credentialId: deleted.id,
		leavesRequestsUnchecked: risk ? true : undefined,
		userId: user.id,
	});

	return c.json({ success: true }, 200);
});

const reorderCredentials = createRoute({
	method: "put",
	path: "/provider-credentials/order",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						provider: z.string(),
						/**
						 * Complete ordered list of the provider's non-deleted managed
						 * credential ids, primary first.
						 */
						credentialIds: z.array(z.string()).min(1).max(100),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ credentials: z.array(credentialSchema) }),
				},
			},
			description: "Credentials reordered.",
		},
	},
});

async function getCredentialWindowUsage(
	providerKeyIds: string[],
	window: Exclude<z.infer<typeof usageWindowSchema>, "all">,
	now: Date = new Date(),
) {
	if (providerKeyIds.length === 0) {
		return new Map<string, string>();
	}
	const stats = tables.providerKeyHourlyStats;
	const rows = await db
		.select({
			providerKeyId: stats.providerKeyId,
			usage:
				sql<string>`COALESCE(SUM(CAST(CAST(${stats.cost} AS DOUBLE PRECISION) AS NUMERIC)), 0)::text`.as(
					"usage",
				),
		})
		.from(stats)
		.where(
			and(
				inArray(stats.providerKeyId, providerKeyIds),
				gte(stats.hourTimestamp, getTokenWindowStartDate(window, now)),
				lt(stats.hourTimestamp, now),
			),
		)
		.groupBy(stats.providerKeyId);
	return new Map(rows.map((row) => [row.providerKeyId, row.usage]));
}

/**
 * Sets the order the gateway tries a provider's managed credentials.
 *
 * One flat order per provider, not per (provider, variant, region). Selection
 * narrows by variant then region with order-preserving filters, so a single
 * ranking already induces the right order inside every bucket — and an
 * `enterprise` request that falls back to `default` credentials inherits the
 * order an admin actually set rather than a separate one they never saw.
 */
adminProviderCredentials.openapi(reorderCredentials, async (c) => {
	const user = c.get("user")!;
	const { provider, credentialIds } = c.req.valid("json");

	if (new Set(credentialIds).size !== credentialIds.length) {
		throw new HTTPException(400, {
			message: "credentialIds contains duplicate ids",
		});
	}

	// Same predicates as the list route, so what an admin sees is exactly what
	// they may reorder.
	const scopeRows = await db.query.providerKey.findMany({
		where: {
			managed: { eq: true },
			provider: { eq: provider },
			status: { notIn: [...REMOVED_PROVIDER_KEY_STATUSES] },
		},
		columns: { id: true },
	});

	const scopeIds = new Set(scopeRows.map((row) => row.id));
	if (credentialIds.some((id) => !scopeIds.has(id))) {
		throw new HTTPException(404, { message: "Credential not found" });
	}
	if (credentialIds.length !== scopeRows.length) {
		throw new HTTPException(409, {
			message: "Credential order is out of date",
		});
	}

	// Single statement: atomic, and exactly one cache invalidation. See the
	// matching note on the BYOK reorder route.
	const updated = await cdb
		.update(tables.providerKey)
		.set({
			sortOrder: sql`CASE ${tables.providerKey.id} ${sql.join(
				credentialIds.map(
					(id, index) => sql`WHEN ${id} THEN ${sql.raw(String(index))}`,
				),
				sql` `,
			)} END`,
		})
		.where(
			and(
				inArray(tables.providerKey.id, credentialIds),
				eq(tables.providerKey.managed, true),
				eq(tables.providerKey.provider, provider),
				notInArray(tables.providerKey.status, [
					...REMOVED_PROVIDER_KEY_STATUSES,
				]),
			),
		)
		.returning();

	logger.info("Managed provider credentials reordered", {
		provider,
		credentialIds,
		userId: user.id,
	});

	const byId = new Map(updated.map((row) => [row.id, row]));
	const context = await loadCredentialContext(updated);
	return c.json({
		credentials: credentialIds
			.map((id) => byId.get(id))
			.filter((row): row is (typeof updated)[number] => row !== undefined)
			.map((row) => toCredential(row, context)),
	});
});

export default adminProviderCredentials;
