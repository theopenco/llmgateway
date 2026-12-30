/**
 * Cached database queries for the gateway
 *
 * IMPORTANT: This module uses the select builder pattern (db.select().from())
 * instead of the relational query API (db.query.table.findFirst()) because
 * only the select builder pattern goes through Drizzle's cache layer.
 *
 * The relational query API does NOT use the cache, meaning those queries
 * will ALWAYS hit Postgres even with a configured cache.
 *
 * See: packages/db/src/cdb-resilience.spec.ts for documentation of this behavior.
 */
import {
	isEuGatewayMode,
	isEuResidentManagedKey,
	isEuResidentProviderKey,
} from "@/lib/eu-mode.js";

import { narrowManagedKeysToRegion } from "@llmgateway/actions";
import {
	DbCircuitOpenError,
	dbCircuitAllowsRequest,
	recordDbFailure,
	recordDbSuccess,
	swrWrap,
} from "@llmgateway/cache";
import {
	and,
	asc,
	eq,
	getTableName,
	gte,
	inArray,
	ne,
	or,
	sql,
	cdb as db,
	db as uncachedDb,
	apiKey as apiKeyTable,
	apiKeyHourlyStats as apiKeyHourlyStatsTable,
	apiKeyIamRule as apiKeyIamRuleTable,
	customModel as customModelTable,
	endCustomer as endCustomerTable,
	endUserSession as endUserSessionTable,
	getEffectiveDiscount,
	getEffectiveRateLimit,
	addApiKeyPeriodDuration,
	getHourlyBudgetWindowStart,
	onlySignsInThroughOwnCompany,
	organizationCacheTag,
	organizationTeam as organizationTeamTable,
	organizationTeamIamRule as organizationTeamIamRuleTable,
	organizationTeamProject as organizationTeamProjectTable,
	providerKeyAllowsModel,
	organization as organizationTable,
	project as projectTable,
	prompt as promptTable,
	promptLabel as promptLabelTable,
	promptVersion as promptVersionTable,
	model as modelTable,
	modelProviderMapping as modelProviderMappingTable,
	providerClaim as providerClaimTable,
	providerKey as providerKeyTable,
	systemSetting as systemSettingTable,
	user as userTable,
	userIamRule as userIamRuleTable,
	userOrganization as userOrganizationTable,
	userProject as userProjectTable,
	wallet as walletTable,
	BLOOD_GATEWAY_CACHE_TAG,
	BLOOD_GATEWAY_SETTING_ID,
} from "@llmgateway/db";
import { managedKeySelectionsTotal } from "@llmgateway/instrumentation/metrics";
import { logger } from "@llmgateway/logger";
import {
	getEffectiveCredentialRegion,
	getRegionScopedDefaultRegion,
	providers,
} from "@llmgateway/models";
import {
	CONTENT_FILTER_SETTING_ID,
	EU_CONTENT_FILTER_SETTING_ID,
	isProviderBaseUrlOverrideAllowed,
	parseContentFilterSettings,
	parseEuContentFilterSettings,
	RESPONSES_ARCHIVE_SETTING_ID,
	toEuContentFilterSettings,
} from "@llmgateway/shared";
import { isProjectScopedRole } from "@llmgateway/shared/organization-roles";
import {
	parseSettingObject,
	parseUnverifiedAccountSettings,
	SIGN_IN_PROTECTION_SETTING_ID,
	type UnverifiedAccountSettings,
} from "@llmgateway/shared/unverified-accounts";

import {
	getApiKeyFingerprint,
	getApiKeyFingerprints,
} from "./api-key-fingerprint.js";
import {
	calculateUptimePenalty,
	getTrackedKeyMetrics,
	isTrackedKeyHealthy,
} from "./api-key-health.js";
import {
	selectManagedProviderKey,
	selectRotatedManagedKey,
} from "./managed-key-selection.js";
import {
	getRateLimitedProviderKeyIds,
	withModelRateLimitedProviderKeyIds,
	type ProviderKeyRateLimitExemption,
	type ProviderKeyRateLimits,
} from "./provider-key-rate-limit.js";

import type { ApiKey } from "@llmgateway/db";
import type { ApiKeyPeriodDurationUnit } from "@llmgateway/db";
import type { EffectiveRateLimit } from "@llmgateway/db";
import type { EffectiveDiscount } from "@llmgateway/db";
import type { InferSelectModel, SQL } from "@llmgateway/db";
import type {
	apiKeyIamRule,
	customModel,
	endUserSession,
	organization,
	project,
	providerKey,
	user,
	userIamRule,
	organizationTeamIamRule,
	userOrganization,
	wallet,
} from "@llmgateway/db";
import type { EnvVarVariant } from "@llmgateway/models";
import type { ContentFilterSettings } from "@llmgateway/shared";

// Type aliases for cleaner function signatures
type EndUserSession = InferSelectModel<typeof endUserSession>;
type ApiKeyIamRule = InferSelectModel<typeof apiKeyIamRule>;
type UserIamRule = InferSelectModel<typeof userIamRule>;
type OrganizationTeamIamRule = InferSelectModel<typeof organizationTeamIamRule>;
export type CustomModel = InferSelectModel<typeof customModel>;
type Organization = InferSelectModel<typeof organization>;
type Project = InferSelectModel<typeof project>;
type ProviderKey = InferSelectModel<typeof providerKey>;
export interface AirsideListedModel {
	model: InferSelectModel<typeof modelTable>;
	/** The canonical region-NULL row. */
	mapping: InferSelectModel<typeof modelProviderMappingTable>;
	/** Regional price rows of the same pair. Optional so cache entries written
	 *  before regional pricing existed stay readable. */
	regionMappings?: InferSelectModel<typeof modelProviderMappingTable>[];
}
export interface AirsidePair {
	modelId: string;
	providerId: string;
}
/** Every pair a carrier owns in a lookup's scope. */
export interface AirsideOwnedPairs {
	/** Listings in service. */
	listings: AirsideListedModel[];
	/** Pairs the carrier paused or delisted. The static catalogue mapping of
	 *  the same pair must not serve them either. */
	unlisted: AirsidePair[];
}
type User = InferSelectModel<typeof user>;
type UserOrganization = InferSelectModel<typeof userOrganization>;
type Wallet = InferSelectModel<typeof wallet>;

const apiKeyTableName = getTableName(apiKeyTable);
const apiKeyHourlyStatsTableName = getTableName(apiKeyHourlyStatsTable);
const apiKeyIamRuleTableName = getTableName(apiKeyIamRuleTable);
const endCustomerTableName = getTableName(endCustomerTable);
const endUserSessionTableName = getTableName(endUserSessionTable);
const organizationTableName = getTableName(organizationTable);
const organizationTeamTableName = getTableName(organizationTeamTable);
const organizationTeamIamRuleTableName = getTableName(
	organizationTeamIamRuleTable,
);
const organizationTeamProjectTableName = getTableName(
	organizationTeamProjectTable,
);
const projectTableName = getTableName(projectTable);
const providerKeyTableName = getTableName(providerKeyTable);
const customModelTableName = getTableName(customModelTable);
const promptTableName = getTableName(promptTable);
const promptVersionTableName = getTableName(promptVersionTable);
const promptLabelTableName = getTableName(promptLabelTable);
const modelTableName = getTableName(modelTable);
const modelProviderMappingTableName = getTableName(modelProviderMappingTable);
const providerClaimTableName = getTableName(providerClaimTable);
const userTableName = getTableName(userTable);
const userIamRuleTableName = getTableName(userIamRuleTable);
const userOrganizationTableName = getTableName(userOrganizationTable);
const userProjectTableName = getTableName(userProjectTable);
const walletTableName = getTableName(walletTable);

function selectProviderKeyWithFailover<T extends { id: string }>(
	items: T[],
	selectionScope?: string,
	excludedKeyIds: ReadonlySet<string> = new Set(),
): T | undefined {
	const availableItems = items.filter((item) => !excludedKeyIds.has(item.id));

	if (availableItems.length === 0) {
		return undefined;
	}

	if (availableItems.length === 1) {
		return availableItems[0];
	}

	const healthyItems = availableItems
		.map((item, index) => ({
			item,
			index,
			metrics: getTrackedKeyMetrics(item.id, selectionScope),
		}))
		.filter(({ item }) => isTrackedKeyHealthy(item.id, selectionScope));

	if (healthyItems.length === 0) {
		return availableItems[0];
	}

	const primaryItem = healthyItems.find(({ index }) => index === 0);
	const bestScore = Math.min(
		...healthyItems.map(({ metrics }) =>
			calculateUptimePenalty(metrics.uptime),
		),
	);
	const SCORE_EPSILON = 0.01;

	if (
		primaryItem &&
		calculateUptimePenalty(primaryItem.metrics.uptime) <=
			bestScore + SCORE_EPSILON
	) {
		return primaryItem.item;
	}

	const selectedItem = [...healthyItems].sort(
		(a, b) =>
			calculateUptimePenalty(a.metrics.uptime) -
				calculateUptimePenalty(b.metrics.uptime) || a.index - b.index,
	)[0];

	return selectedItem?.item;
}

/**
 * {@link selectProviderKeyWithFailover} over the keys that are not at one of
 * their own RPM/RPD/TPM/TPD caps. A key at a cap drops out of rotation like an
 * excluded one, unless its soft/lax mode exempts this request; when every key
 * is capped there is nothing to select.
 */
async function selectAvailableProviderKey(
	items: ProviderKey[],
	selectionScope?: string,
	excludedKeyIds: ReadonlySet<string> = new Set(),
	rateLimitExemption?: ProviderKeyRateLimitExemption,
	model?: string,
): Promise<ProviderKey | undefined> {
	const rateLimited = await getRateLimitedProviderKeyIds(
		items.filter((item) => !excludedKeyIds.has(item.id)),
		rateLimitExemption,
		model,
	);
	return selectProviderKeyWithFailover(
		items,
		selectionScope,
		rateLimited.size > 0
			? new Set([...excludedKeyIds, ...rateLimited])
			: excludedKeyIds,
	);
}

/**
 * Find an API key by token (cacheable)
 */
export type GatewayApiKey = ApiKey & {
	endUserSession?: {
		id: string;
		walletId: string;
		endCustomerId: string;
		expiresAt: Date;
		scope: EndUserSession["scope"];
		walletStatus: Wallet["status"];
		endCustomerStatus: string;
		projectStatus: Project["status"];
	};
};

export async function findApiKeyByToken(
	token: string,
): Promise<GatewayApiKey | undefined> {
	const tokenHashes = getApiKeyFingerprints(token);
	const key = await swrWrap(
		`apiKey:token:${tokenHashes.join(":")}`,
		[apiKeyTableName],
		async () => {
			const results = await db
				.select()
				.from(apiKeyTable)
				.where(
					and(
						inArray(apiKeyTable.tokenHash, tokenHashes),
						ne(apiKeyTable.keyType, "end_user_customer"),
						ne(apiKeyTable.keyType, "platform_secret"),
						ne(apiKeyTable.keyType, "platform_publishable"),
					),
				)
				.limit(1);
			return results[0];
		},
	);

	// Re-check after the cache: a stale mirror entry can predate the filter.
	if (key && key.keyType !== "platform_publishable") {
		return key;
	}

	if (!token.startsWith("es_")) {
		return undefined;
	}

	return await swrWrap(
		`endUserSession:token:${getApiKeyFingerprint(token)}`,
		[
			endUserSessionTableName,
			apiKeyTableName,
			walletTableName,
			endCustomerTableName,
			projectTableName,
		],
		async () => {
			const rows = await db
				.select({
					session: endUserSessionTable,
					aggregateKey: apiKeyTable,
					wallet: walletTable,
					endCustomer: endCustomerTable,
					project: projectTable,
				})
				.from(endUserSessionTable)
				.innerJoin(
					walletTable,
					eq(walletTable.id, endUserSessionTable.walletId),
				)
				.innerJoin(
					endCustomerTable,
					eq(endCustomerTable.id, endUserSessionTable.endCustomerId),
				)
				.innerJoin(
					projectTable,
					eq(projectTable.id, endUserSessionTable.projectId),
				)
				.innerJoin(
					apiKeyTable,
					and(
						eq(apiKeyTable.projectId, endUserSessionTable.projectId),
						eq(apiKeyTable.keyType, "end_user_customer"),
						eq(apiKeyTable.endCustomerWalletId, endUserSessionTable.walletId),
						eq(apiKeyTable.status, "active"),
					),
				)
				.where(inArray(endUserSessionTable.tokenHash, tokenHashes))
				.limit(1);
			const row = rows[0];
			// Disabling end-user sessions on the project revokes existing tokens.
			if (
				!row ||
				row.session.status !== "active" ||
				!row.project.endUserEnabled
			) {
				return undefined;
			}

			return {
				...row.aggregateKey,
				endCustomerWalletId: row.session.walletId,
				expiresAt: row.session.expiresAt,
				usageLimit: row.session.usageLimit,
				usage: row.session.usage,
				periodUsageLimit: row.session.periodUsageLimit,
				periodUsageDurationValue: row.session.periodUsageDurationValue,
				periodUsageDurationUnit: row.session.periodUsageDurationUnit,
				currentPeriodUsage: row.session.currentPeriodUsage,
				currentPeriodStartedAt: row.session.currentPeriodStartedAt,
				endUserSession: {
					id: row.session.id,
					walletId: row.session.walletId,
					endCustomerId: row.session.endCustomerId,
					expiresAt: row.session.expiresAt,
					scope: row.session.scope,
					walletStatus: row.wallet.status,
					endCustomerStatus: row.endCustomer.status,
					projectStatus: row.project.status,
				},
			};
		},
	);
}

/**
 * Find a project by ID (cacheable)
 */
export async function findProjectById(
	id: string,
): Promise<Project | undefined> {
	return await swrWrap(`project:${id}`, [projectTableName], async () => {
		const results = await db
			.select()
			.from(projectTable)
			.where(eq(projectTable.id, id))
			.limit(1);
		return results[0];
	});
}

// TTL for the "fresh" credit/balance refetch below. A zero-credit org or
// zero-balance wallet otherwise refetches on EVERY request; under high
// throughput that is one Postgres SELECT per request (and the DB pool, max 8,
// saturates). A short TTL still reflects topups/debits within FRESH_TTL_SECONDS
// while collapsing per-request DB load to at most one query per window per row.
const FRESH_TTL_SECONDS = 2;

/**
 * Find an organization by ID with a short-TTL fresh read (for near-fresh credit
 * checks when the org shows <= 0 credits). Uses a distinct Drizzle cache tag AND
 * a distinct SWR mirror key (`org:fresh:${id}`) so it does not collide with the
 * longer-lived `findOrganizationById` entry. The distinct mirror key matters:
 * sharing it would let the (possibly stale-zero) regular read claim the mirror
 * write-throttle slot and suppress this fresh value's mirror write, so a DB
 * outage right after a topup could keep serving the stale-zero fallback.
 */
export async function findOrganizationByIdFresh(
	id: string,
): Promise<Organization | undefined> {
	return await swrWrap(`org:fresh:${id}`, [organizationTableName], async () => {
		const results = await db
			.select()
			.from(organizationTable)
			.where(eq(organizationTable.id, id))
			.limit(1)
			.$withCache({
				tag: `org-fresh:${id}`,
				autoInvalidate: false,
				config: { ex: FRESH_TTL_SECONDS },
			});
		return results[0];
	});
}

/**
 * Find an organization by ID using only the cached path (no 0-credit bypass).
 *
 * Use this when a slightly stale view is acceptable and a guaranteed cache hit
 * matters more than fresh credits (e.g. checking the org `plan` for rate
 * limiting). For credit/billing decisions use {@link findOrganizationById},
 * which refetches via a short-TTL fresh read when credits are exhausted.
 */
export async function findOrganizationCachedById(
	id: string,
): Promise<Organization | undefined> {
	return await swrWrap(`org:${id}`, [organizationTableName], async () => {
		// Tagged per org so the worker can evict exactly this entry right after
		// debiting credits (it writes via the uncached client, so table-level
		// auto-invalidation never fires for those debits). This is what keeps
		// the credit gates near-fresh without shortening the cache TTL.
		const results = await db
			.select()
			.from(organizationTable)
			.where(eq(organizationTable.id, id))
			.limit(1)
			.$withCache({ tag: organizationCacheTag(id), autoInvalidate: true });
		return results[0];
	});
}

/**
 * Find an organization by ID (cacheable)
 * When the organization has 0 credits, refetch via a short-TTL fresh read so
 * topups and usage updates are reflected within FRESH_TTL_SECONDS without
 * hitting Postgres on every request.
 */
export async function findOrganizationById(
	id: string,
): Promise<Organization | undefined> {
	const org = await findOrganizationCachedById(id);

	// If org has 0 or negative credits, refetch via the short-TTL fresh read
	// so topups are reflected promptly without a per-request Postgres hit
	if (org) {
		const regularCredits = parseFloat(org.credits || "0");
		const devPlanCreditsUsed = parseFloat(org.devPlanCreditsUsed || "0");
		const devPlanCreditsLimit = parseFloat(org.devPlanCreditsLimit || "0");
		const devPlanCreditsRemaining =
			org.devPlan !== "none" ? devPlanCreditsLimit - devPlanCreditsUsed : 0;
		const chatPlanCreditsUsed = parseFloat(org.chatPlanCreditsUsed || "0");
		const chatPlanCreditsLimit = parseFloat(org.chatPlanCreditsLimit || "0");
		const chatPlanCreditsRemaining =
			org.chatPlan !== "none" ? chatPlanCreditsLimit - chatPlanCreditsUsed : 0;
		const totalCredits =
			regularCredits + devPlanCreditsRemaining + chatPlanCreditsRemaining;

		if (totalCredits <= 0) {
			return await findOrganizationByIdFresh(id);
		}
	}

	return org;
}

const systemSettingTableName = getTableName(systemSettingTable);
const CONTENT_FILTER_SETTINGS_TTL_SECONDS = 60;

/**
 * Admin-managed tiered content filter settings. Pinned to a fixed TTL: the
 * admin API writes the row through the uncached client, so table-level
 * auto-invalidation would never fire, and a minute of staleness is fine.
 * The EU gateway reads its own row, normalized to the internal classifier.
 */
export async function getContentFilterSettings(): Promise<ContentFilterSettings> {
	const eu = isEuGatewayMode();
	const id = eu ? EU_CONTENT_FILTER_SETTING_ID : CONTENT_FILTER_SETTING_ID;
	const settings = await swrWrap(
		`systemSetting:${id}`,
		[systemSettingTableName],
		async () => {
			const rows = await db
				.select({ value: systemSettingTable.value })
				.from(systemSettingTable)
				.where(eq(systemSettingTable.id, id))
				.limit(1)
				.$withCache({
					tag: `system-setting:${id}`,
					autoInvalidate: false,
					config: { ex: CONTENT_FILTER_SETTINGS_TTL_SECONDS },
				});
			return eu
				? parseEuContentFilterSettings(rows[0]?.value)
				: parseContentFilterSettings(rows[0]?.value);
		},
	);
	// Normalized on every read, whatever the cache holds.
	return eu ? toEuContentFilterSettings(settings) : settings;
}

const BLOOD_GATEWAY_ORGANIZATIONS_TTL_SECONDS = 10;

/**
 * Ids of the organizations whose requests go to the Blood gateway; none while
 * the master switch is off. The admin API evicts the tag on every change.
 */
export async function getBloodGatewayOrganizationIds(): Promise<string[]> {
	// Without the stale copy others fall back to: the master switch has to win.
	const rows = await db
		.select({ id: organizationTable.id })
		.from(organizationTable)
		.where(
			and(
				eq(organizationTable.bloodGatewayEnabled, true),
				sql`${organizationTable.status} is distinct from 'deleted'`,
				sql`not exists (select 1 from ${systemSettingTable} where ${systemSettingTable.id} = ${BLOOD_GATEWAY_SETTING_ID} and not ${systemSettingTable.enabled})`,
			),
		)
		.$withCache({
			tag: BLOOD_GATEWAY_CACHE_TAG,
			autoInvalidate: false,
			config: { ex: BLOOD_GATEWAY_ORGANIZATIONS_TTL_SECONDS },
		});
	return rows.map((row) => row.id);
}

const RESPONSES_ARCHIVE_SETTING_TTL_SECONDS = 60;

/** "never": the switch has not been used, so nothing was ever archived. */
export type ResponsesArchiveSetting = "never" | "off" | "on";

/**
 * Whether stored responses move to object storage. Pinned to a fixed TTL like
 * the content filter settings above, but without their stale fallback: a value
 * hours old could hide archived responses or upload after a switch-off, so
 * without the database this throws and the caller picks the safe side.
 */
export async function getResponsesArchiveSetting(): Promise<ResponsesArchiveSetting> {
	const rows = await db
		.select({ enabled: systemSettingTable.enabled })
		.from(systemSettingTable)
		.where(eq(systemSettingTable.id, RESPONSES_ARCHIVE_SETTING_ID))
		.limit(1)
		.$withCache({
			tag: `system-setting:${RESPONSES_ARCHIVE_SETTING_ID}`,
			autoInvalidate: false,
			config: { ex: RESPONSES_ARCHIVE_SETTING_TTL_SECONDS },
		});
	if (!rows[0]) {
		return "never";
	}
	return rows[0].enabled ? "on" : "off";
}

const UNVERIFIED_ACCOUNT_SETTINGS_TTL_SECONDS = 60;

/**
 * What the admin lets unverified accounts do. Pinned to a fixed TTL like the
 * content filter settings above.
 */
export async function getUnverifiedAccountSettings(): Promise<UnverifiedAccountSettings> {
	return await swrWrap(
		`systemSetting:${SIGN_IN_PROTECTION_SETTING_ID}:unverified`,
		[systemSettingTableName],
		async () => {
			const rows = await db
				.select({ value: systemSettingTable.value })
				.from(systemSettingTable)
				.where(eq(systemSettingTable.id, SIGN_IN_PROTECTION_SETTING_ID))
				.limit(1)
				.$withCache({
					tag: `system-setting:${SIGN_IN_PROTECTION_SETTING_ID}`,
					autoInvalidate: false,
					config: { ex: UNVERIFIED_ACCOUNT_SETTINGS_TTL_SECONDS },
				});
			return parseUnverifiedAccountSettings(parseSettingObject(rows[0]?.value));
		},
	);
}

/** Who created an API key, as far as email verification goes (cacheable). */
export async function findKeyCreatorVerification(
	userId: string,
): Promise<Pick<User, "emailVerified" | "createdAt"> | undefined> {
	const columns = {
		emailVerified: userTable.emailVerified,
		createdAt: userTable.createdAt,
	};
	const cached = await swrWrap(
		`userVerification:${userId}`,
		[userTableName],
		async () => {
			const rows = await db
				.select(columns)
				.from(userTable)
				.where(eq(userTable.id, userId))
				.limit(1);
			return rows[0];
		},
	);
	if (!cached || cached.emailVerified) {
		return cached;
	}
	// The API verifies emails through the uncached client: read again with a
	// short TTL, so a key works right after its owner opens the link. No SWR
	// mirror: in an outage it would serve an old "unverified", while a failed
	// read lets the request pass.
	const [fresh] = await readFromPostgres(
		async () =>
			await db
				.select(columns)
				.from(userTable)
				.where(eq(userTable.id, userId))
				.limit(1)
				.$withCache({
					tag: `user-verification-fresh:${userId}`,
					autoInvalidate: false,
					config: { ex: FRESH_TTL_SECONDS },
				}),
	);
	return fresh;
}

/**
 * Whether an account only signs in through its own company, read as fresh as
 * the unverified state above.
 */
export async function isCompanyAccountCached(userId: string): Promise<boolean> {
	const rows = await readFromPostgres(
		async () =>
			await db
				.select({ id: userTable.id })
				.from(userTable)
				.where(and(eq(userTable.id, userId), onlySignsInThroughOwnCompany()))
				.limit(1)
				.$withCache({
					tag: `company-account:${userId}`,
					autoInvalidate: false,
					config: { ex: FRESH_TTL_SECONDS },
				}),
	);
	return rows.length > 0;
}

/** Whether one of an organization's owners has verified their email (cacheable). */
export async function hasVerifiedOwner(
	organizationId: string,
): Promise<boolean> {
	const rows = await readFromPostgres(
		async () =>
			await db
				.select({ id: userOrganizationTable.id })
				.from(userOrganizationTable)
				.innerJoin(userTable, eq(userTable.id, userOrganizationTable.userId))
				.where(
					and(
						eq(userOrganizationTable.organizationId, organizationId),
						eq(userOrganizationTable.role, "owner"),
						eq(userTable.emailVerified, true),
					),
				)
				.limit(1)
				.$withCache({
					tag: `verified-owner:${organizationId}`,
					autoInvalidate: false,
					config: { ex: FRESH_TTL_SECONDS },
				}),
	);
	return rows.length > 0;
}

/**
 * Find an end-user wallet by ID with a short-TTL fresh read (for near-fresh
 * balance checks when the wallet shows <= 0 balance). Uses a distinct Drizzle
 * cache tag AND a distinct SWR mirror key (`wallet:fresh:${id}`) so it does not
 * collide with the longer-lived `findWalletById` entry — see
 * `findOrganizationByIdFresh` for why the distinct mirror key matters.
 */
export async function findWalletByIdFresh(
	id: string,
): Promise<Wallet | undefined> {
	return await swrWrap(`wallet:fresh:${id}`, [walletTableName], async () => {
		const results = await db
			.select()
			.from(walletTable)
			.where(eq(walletTable.id, id))
			.limit(1)
			.$withCache({
				tag: `wallet-fresh:${id}`,
				autoInvalidate: false,
				config: { ex: FRESH_TTL_SECONDS },
			});
		return results[0];
	});
}

/**
 * Find an end-user wallet by ID (cacheable). Mirrors findOrganizationById: when
 * the wallet balance is 0 or negative, refetch via a short-TTL fresh read so
 * top-ups and usage debits are reflected promptly without a per-request DB hit.
 */
export async function findWalletById(id: string): Promise<Wallet | undefined> {
	const w = await swrWrap(`wallet:${id}`, [walletTableName], async () => {
		const results = await db
			.select()
			.from(walletTable)
			.where(eq(walletTable.id, id))
			.limit(1);
		return results[0];
	});

	if (w && parseFloat(w.balance || "0") <= 0) {
		return await findWalletByIdFresh(id);
	}

	return w;
}

/**
 * Find a custom provider key by organization, provider, and name (cacheable)
 */
export async function findCustomProviderKey(
	organizationId: string,
	customProviderName: string,
	selectionScope?: string,
	excludedKeyIds?: ReadonlySet<string>,
	rateLimitExemption?: ProviderKeyRateLimitExemption,
): Promise<ProviderKey | undefined> {
	return await selectAvailableProviderKey(
		await listCustomProviderKeys(organizationId, customProviderName),
		selectionScope,
		excludedKeyIds,
		rateLimitExemption,
	);
}

/**
 * Every active key of an organization's custom provider, in selection order
 * (cacheable).
 */
export async function listCustomProviderKeys(
	organizationId: string,
	customProviderName: string,
): Promise<ProviderKey[]> {
	// Custom providers are never EU-resident, so EU mode lists none.
	if (isEuGatewayMode()) {
		return [];
	}
	return await swrWrap(
		`providerKey:custom:${organizationId}:${customProviderName}`,
		[providerKeyTableName],
		async () =>
			await db
				.select()
				.from(providerKeyTable)
				.where(
					and(
						eq(providerKeyTable.status, "active"),
						eq(providerKeyTable.organizationId, organizationId),
						eq(providerKeyTable.provider, "custom"),
						eq(providerKeyTable.name, customProviderName),
					),
				)
				.orderBy(
					// Explicit position first (Postgres sorts ASC as NULLS LAST, so
					// unpositioned keys keep the age order they always had), then the
					// original createdAt/id tiebreak. Index 0 of this array is what
					// selectProviderKeyWithFailover treats as the primary key.
					asc(providerKeyTable.sortOrder),
					asc(providerKeyTable.createdAt),
					asc(providerKeyTable.id),
				),
	);
}

/**
 * A project's prompt by id or name, with the requested version (or the
 * production version when none is pinned). Undefined when either is missing.
 */
export async function findPromptVersion(
	projectId: string,
	ref: string,
	selector: { version?: number; label?: string },
) {
	const label = selector.label ?? "production";
	const cacheKey =
		selector.version !== undefined
			? `prompt:${projectId}:${ref}:v${selector.version}`
			: `prompt:${projectId}:${ref}:label:${label}`;
	return await swrWrap(
		cacheKey,
		[promptTableName, promptVersionTableName, promptLabelTableName],
		async () => {
			const [prompt] = await db
				.select()
				.from(promptTable)
				.where(
					and(
						eq(promptTable.projectId, projectId),
						or(eq(promptTable.id, ref), eq(promptTable.name, ref)),
					),
				)
				.limit(1);
			if (!prompt) {
				return undefined;
			}
			let resolved = selector.version;
			if (resolved === undefined) {
				if (label === "latest") {
					resolved = prompt.latestVersion || undefined;
				} else {
					const [pointer] = await db
						.select({ version: promptLabelTable.version })
						.from(promptLabelTable)
						.where(
							and(
								eq(promptLabelTable.promptId, prompt.id),
								eq(promptLabelTable.label, label),
							),
						)
						.limit(1);
					resolved = pointer?.version;
				}
			}
			if (resolved === undefined) {
				return undefined;
			}
			const [row] = await db
				.select()
				.from(promptVersionTable)
				.where(
					and(
						eq(promptVersionTable.promptId, prompt.id),
						eq(promptVersionTable.version, resolved),
					),
				)
				.limit(1);
			return row
				? {
						prompt,
						version: row,
						label: selector.version === undefined ? label : undefined,
					}
				: undefined;
		},
	);
}

/**
 * Find a single active custom model catalog entry for a provider key (cacheable).
 *
 * Custom models are matched by exact `modelName` (the id used after the provider
 * prefix). Returns undefined when no catalog entry exists for that model.
 */
export async function findCustomModel(
	providerKeyId: string,
	modelName: string,
): Promise<CustomModel | undefined> {
	const results = await swrWrap(
		`customModel:${providerKeyId}:${modelName}`,
		[customModelTableName],
		async () =>
			await db
				.select()
				.from(customModelTable)
				.where(
					and(
						eq(customModelTable.status, "active"),
						eq(customModelTable.providerKeyId, providerKeyId),
						eq(customModelTable.modelName, modelName),
					),
				)
				.limit(1),
	);
	return results[0];
}

/** Split airside mapping rows into the listings in service, keyed by their
 *  canonical region-NULL row with regional price rows on `regionMappings`,
 *  and the pairs taken out of service. */
function groupAirsideRows(
	rows: {
		model: InferSelectModel<typeof modelTable>;
		mapping: InferSelectModel<typeof modelProviderMappingTable>;
		carrier: {
			status: string;
			kind: string;
			customBaseUrl: string | null;
		} | null;
	}[],
): AirsideOwnedPairs {
	const listings: AirsideListedModel[] = [];
	const unlisted: AirsidePair[] = [];
	const byPair = new Map<string, AirsideListedModel>();
	for (const row of rows) {
		if (row.mapping.region !== null) {
			continue;
		}
		if (
			row.mapping.status !== "active" ||
			(!providers.some((provider) => provider.id === row.mapping.providerId) &&
				!(row.carrier?.status === "active" && row.carrier.customBaseUrl))
		) {
			unlisted.push({
				modelId: row.mapping.modelId,
				providerId: row.mapping.providerId,
			});
			continue;
		}
		const listing: AirsideListedModel = {
			model: row.model,
			mapping: row.mapping,
			regionMappings: [],
		};
		byPair.set(`${row.mapping.modelId}:${row.mapping.providerId}`, listing);
		listings.push(listing);
	}
	for (const row of rows) {
		if (row.mapping.region === null || row.mapping.status !== "active") {
			continue;
		}
		byPair
			.get(`${row.mapping.modelId}:${row.mapping.providerId}`)
			?.regionMappings?.push(row.mapping);
	}
	return { listings, unlisted };
}

async function selectAirsideRows(...conditions: SQL[]) {
	return await db
		.select({
			model: modelTable,
			mapping: modelProviderMappingTable,
			carrier: {
				status: providerClaimTable.status,
				kind: providerClaimTable.kind,
				customBaseUrl: providerClaimTable.customBaseUrl,
			},
		})
		.from(modelProviderMappingTable)
		.innerJoin(modelTable, eq(modelTable.id, modelProviderMappingTable.modelId))
		.leftJoin(
			providerClaimTable,
			and(
				eq(providerClaimTable.providerId, modelProviderMappingTable.providerId),
				eq(providerClaimTable.status, "active"),
			),
		)
		.where(and(eq(modelProviderMappingTable.source, "airside"), ...conditions));
}

/** Find an active Airside-owned canonical mapping. */
export async function findAirsideModel(
	providerId: string,
	modelName: string,
): Promise<AirsideListedModel | undefined> {
	const owned = await swrWrap(
		`airsidePair:raw-v3:${providerId}:${modelName}`,
		[modelTableName, modelProviderMappingTableName, providerClaimTableName],
		async () =>
			await selectAirsideRows(
				eq(modelProviderMappingTable.status, "active"),
				eq(modelProviderMappingTable.providerId, providerId),
				eq(modelProviderMappingTable.modelId, modelName),
			),
	);
	return groupAirsideRows(owned).listings[0];
}

export interface AirsideCustomCarrier {
	providerId: string;
	name: string;
	baseUrl: string;
}

/**
 * The active custom-carrier registration behind a non-catalogue provider
 * prefix, if any. Custom carriers exist only in the DB: their listings route
 * to the OpenAI-compatible endpoint registered on the approved claim.
 */
export async function findAirsideCustomProvider(
	providerId: string,
): Promise<AirsideCustomCarrier | undefined> {
	const rows = await swrWrap(
		`airsideProvider:v2:${providerId}`,
		[providerClaimTableName],
		async () =>
			await db
				.select({
					providerId: providerClaimTable.providerId,
					customName: providerClaimTable.customName,
					customBaseUrl: providerClaimTable.customBaseUrl,
				})
				.from(providerClaimTable)
				.where(
					and(
						eq(providerClaimTable.providerId, providerId),
						eq(providerClaimTable.status, "active"),
					),
				)
				.limit(1),
	);
	const row = rows[0];
	if (!row?.customBaseUrl) {
		return undefined;
	}
	return {
		providerId: row.providerId,
		name: row.customName ?? row.providerId,
		baseUrl: row.customBaseUrl,
	};
}

/** Airside-owned mappings for a bare model name across all carriers. */
export async function findAirsidePairsByBareName(
	modelName: string,
): Promise<AirsideOwnedPairs> {
	return groupAirsideRows(
		await swrWrap(
			`airsidePairsByName:raw-v3:${modelName}`,
			[modelTableName, modelProviderMappingTableName, providerClaimTableName],
			async () =>
				await selectAirsideRows(
					eq(modelProviderMappingTable.modelId, modelName),
				),
		),
	);
}

/** Every Airside-owned mapping, for the /v1/models catalogue and auto routing. */
export async function listAirsidePairs(): Promise<AirsideOwnedPairs> {
	return groupAirsideRows(
		await swrWrap(
			"airsidePairs:raw-v3:all",
			[modelTableName, modelProviderMappingTableName, providerClaimTableName],
			async () => await selectAirsideRows(),
		),
	);
}

/** Find every active custom model catalog entry for an organization. */
export async function findActiveCustomModels(
	organizationId: string,
): Promise<CustomModel[]> {
	return await swrWrap(
		`customModel:active:${organizationId}`,
		[customModelTableName],
		async () =>
			await db
				.select()
				.from(customModelTable)
				.where(
					and(
						eq(customModelTable.status, "active"),
						eq(customModelTable.organizationId, organizationId),
					),
				),
	);
}

/**
 * Whether an organization-owned key may still be used where base URL overrides
 * are disallowed (the hosted service). A key written before that restriction
 * landed can carry a base URL for a catalogue provider, and the write-time
 * check never sees it again — so routing drops it here instead.
 *
 * Dropping it rather than ignoring the base URL is deliberate: the key's token
 * may only be valid for that private endpoint, and sending it to the provider's
 * published host would hand the credential to a third party. Skipping the key
 * lets a sibling key, another provider, or (in hybrid mode) credits serve the
 * request. Platform-managed credentials are not affected: they are operator-
 * authored and never organization-owned.
 */
function providerKeyBaseUrlAllowed(key: ProviderKey): boolean {
	if (!key.baseUrl || key.provider === "custom") {
		return true;
	}
	if (isProviderBaseUrlOverrideAllowed()) {
		return true;
	}
	logger.warn("Skipping provider key with a disallowed base URL", {
		providerKeyId: key.id,
		organizationId: key.organizationId,
		provider: key.provider,
	});
	return false;
}

/** Base URL policy, plus EU residency of organization keys in EU mode. */
function providerKeyUsable(key: ProviderKey): boolean {
	return providerKeyBaseUrlAllowed(key) && isEuResidentProviderKey(key);
}

/**
 * Every active own key of an organization for a provider, in selection order,
 * including those policy keeps out of use. To pick a key for a request, use
 * {@link listEligibleProviderKeys}.
 */
export async function listOrganizationProviderKeys(
	organizationId: string,
	provider: string,
): Promise<ProviderKey[]> {
	return await swrWrap(
		`providerKey:${organizationId}:${provider}`,
		[providerKeyTableName],
		async () =>
			await db
				.select()
				.from(providerKeyTable)
				.where(
					and(
						eq(providerKeyTable.status, "active"),
						eq(providerKeyTable.organizationId, organizationId),
						eq(providerKeyTable.provider, provider),
					),
				)
				.orderBy(
					// Explicit position first (Postgres sorts ASC as NULLS LAST, so
					// unpositioned keys keep the age order they always had), then the
					// original createdAt/id tiebreak. Index 0 of this array is what
					// selectProviderKeyWithFailover treats as the primary key.
					asc(providerKeyTable.sortOrder),
					asc(providerKeyTable.createdAt),
					asc(providerKeyTable.id),
				),
	);
}

/**
 * The organization's own keys for a provider that can serve this request, in
 * selection order (index 0 is the primary). This is exactly the candidate set
 * findProviderKey picks from, before health failover and per-attempt
 * exclusions narrow it — the "which of my keys could have been used" answer
 * surfaced in routing metadata.
 */
export async function listEligibleProviderKeys(
	organizationId: string,
	provider: string,
	filter?: (key: ProviderKey) => boolean,
): Promise<ProviderKey[]> {
	const results = await listOrganizationProviderKeys(organizationId, provider);
	const usable = results.filter(providerKeyUsable);
	return filter ? usable.filter(filter) : usable;
}

/**
 * Find a provider key by organization and provider (cacheable). `model` is
 * the canonical model id served, whose per-model key caps then apply.
 */
export async function findProviderKey(
	organizationId: string,
	provider: string,
	selectionScope?: string,
	excludedKeyIds?: ReadonlySet<string>,
	filter?: (key: ProviderKey) => boolean,
	rateLimitExemption?: ProviderKeyRateLimitExemption,
	model?: string,
): Promise<ProviderKey | undefined> {
	const eligible = await listEligibleProviderKeys(
		organizationId,
		provider,
		filter,
	);
	return await selectAvailableProviderKey(
		eligible,
		selectionScope,
		excludedKeyIds,
		rateLimitExemption,
		model,
	);
}

/**
 * Find all active provider keys for an organization (cacheable)
 */
export async function findActiveProviderKeys(
	organizationId: string,
): Promise<ProviderKey[]> {
	const results = await swrWrap(
		`providerKey:active:${organizationId}`,
		[providerKeyTableName],
		async () =>
			await db
				.select()
				.from(providerKeyTable)
				.where(
					and(
						eq(providerKeyTable.status, "active"),
						eq(providerKeyTable.organizationId, organizationId),
					),
				)
				.orderBy(
					// Explicit position first (Postgres sorts ASC as NULLS LAST, so
					// unpositioned keys keep the age order they always had), then the
					// original createdAt/id tiebreak. Index 0 of this array is what
					// selectProviderKeyWithFailover treats as the primary key.
					asc(providerKeyTable.sortOrder),
					asc(providerKeyTable.createdAt),
					asc(providerKeyTable.id),
				),
	);
	return results.filter(providerKeyUsable);
}

/**
 * Find active provider keys for specific providers in an organization (cacheable)
 */
export async function findProviderKeysByProviders(
	organizationId: string,
	providers: string[],
): Promise<ProviderKey[]> {
	if (providers.length === 0) {
		return [];
	}
	const providersKey = providers.slice().sort().join(",");
	const results = await swrWrap(
		`providerKey:byProviders:${organizationId}:${providersKey}`,
		[providerKeyTableName],
		async () =>
			await db
				.select()
				.from(providerKeyTable)
				.where(
					and(
						eq(providerKeyTable.status, "active"),
						eq(providerKeyTable.organizationId, organizationId),
						inArray(providerKeyTable.provider, providers),
					),
				)
				.orderBy(
					// Explicit position first (Postgres sorts ASC as NULLS LAST, so
					// unpositioned keys keep the age order they always had), then the
					// original createdAt/id tiebreak. Index 0 of this array is what
					// selectProviderKeyWithFailover treats as the primary key.
					asc(providerKeyTable.sortOrder),
					asc(providerKeyTable.createdAt),
					asc(providerKeyTable.id),
				),
	);
	return results.filter(providerKeyUsable);
}

/**
 * A provider key (BYOK or managed) that a reasoning-credential pin may still
 * use: active, or deleted but inside its teardown grace period (cacheable).
 * Callers check ownership and provider themselves.
 */
export async function findPinnableProviderKey(
	id: string,
): Promise<ProviderKey | undefined> {
	const rows = await swrWrap(
		`providerKey:pinnable:${id}`,
		[providerKeyTableName],
		async () =>
			await db
				.select()
				.from(providerKeyTable)
				.where(
					and(
						eq(providerKeyTable.id, id),
						inArray(providerKeyTable.status, ["active", "pending_deletion"]),
					),
				)
				.limit(1),
	);
	const key = rows[0];
	return key && isEuResidentProviderKey(key) ? key : undefined;
}

export interface FindManagedProviderKeyOptions {
	/**
	 * Env-var variant the organization maps to. A credential configured for the
	 * variant wins; when none exists the shared `default` credentials serve the
	 * request, mirroring how `{ENV}__ENTERPRISE` falls back to `{ENV}`.
	 */
	variant?: EnvVarVariant;
	/**
	 * Kind of the organization a gateway-internal call is made for. Those calls
	 * select base credentials whatever the plan (`variant` unset), but must still
	 * respect a credential's `audience`. Defaults to `variant`.
	 */
	onBehalfOf?: EnvVarVariant;
	/**
	 * Region the request routes to. Region-scoped credentials win for their own
	 * region; region-agnostic ones (region IS NULL) serve everything else,
	 * mirroring `{ENV}__{REGION}` falling back to `{ENV}`.
	 */
	region?: string;
	/**
	 * Offer unpinned credentials after those pinned to `region`, not only without
	 * any. Round-robin credentials of both kinds share one rotation.
	 */
	includeUnpinned?: boolean;
	selectionScope?: string;
	excludedKeyIds?: ReadonlySet<string>;
	/** A new billable task bound to an existing credential must recheck the live fleet. */
	pinnedKeyId?: string;
	filter?: (key: ProviderKey) => boolean;
	rateLimitExemption?: ProviderKeyRateLimitExemption;
	/** Canonical model id served; the credentials' caps for it apply too. */
	model?: string;
	/** Availability checks never reserve a round-robin turn. */
	advanceRoundRobin?: boolean;
	/**
	 * Rotate over every eligible credential on each call, whatever its
	 * selection strategy. Gateway-internal calls and, while
	 * `spreadModerationKeys` is on, `/v1/moderations`; other customer traffic
	 * keeps the configured strategy.
	 */
	rotateEveryCall?: boolean;
	/** With `rotateEveryCall`: equal shares for the keys left after exclusions. */
	spreadEvenly?: boolean;
	/**
	 * Organization the request serves. Selection is scoped to its dedicated
	 * credentials when it has any (followed by the shared fleet when they all
	 * have `dedicatedFallback`); omitted means the shared fleet only.
	 */
	organizationId?: string;
	/** Defaults to "customer", which never sees an internal-only credential. */
	traffic?: ManagedKeyTraffic;
}

/**
 * Who a managed-credential lookup is for: customer requests, or the calls the
 * gateway makes itself.
 */
export type ManagedKeyTraffic = "customer" | "internal";

/** Whether a credential serves only the gateway's own calls. */
export function isInternalOnlyManagedKey(
	key: Pick<ProviderKey, "trafficScope">,
): boolean {
	return key.trafficScope === "internal";
}

function managedKeyServesTraffic(
	key: Pick<ProviderKey, "trafficScope">,
	traffic: ManagedKeyTraffic,
): boolean {
	return traffic === "internal"
		? key.trafficScope !== "customer"
		: !isInternalOnlyManagedKey(key);
}

interface DedicatedScope {
	provider: string;
	dedicatedOrganizationIds: string[] | null;
	dedicatedFallback: boolean;
}

function isDedicatedTo(
	key: Pick<DedicatedScope, "dedicatedOrganizationIds">,
	organizationId: string | undefined,
): boolean {
	return (
		organizationId !== undefined &&
		(key.dedicatedOrganizationIds?.includes(organizationId) ?? false)
	);
}

/**
 * Whether a credential from {@link scopeManagedKeysToOrganization}'s result is
 * one of the organization's dedicated ones rather than a shared one.
 */
export function isDedicatedManagedKey(
	key: Pick<DedicatedScope, "dedicatedOrganizationIds">,
): boolean {
	return Boolean(key.dedicatedOrganizationIds?.length);
}

/**
 * Whether a credential from {@link scopeManagedKeysToOrganization}'s result
 * supersedes the provider's `LLM_*` env vars for the organization: a shared
 * credential, or a dedicated one that locks the organization to the dedicated
 * credentials. Dedicated credentials that fall back leave the env vars as the
 * fallback when the provider has no shared credential.
 */
export function managedKeySupersedesEnvironment(
	key: Pick<DedicatedScope, "dedicatedOrganizationIds" | "dedicatedFallback">,
): boolean {
	return !isDedicatedManagedKey(key) || !key.dedicatedFallback;
}

/**
 * The managed credentials an organization may use, per provider: those
 * dedicated to it when it has any, otherwise the shared ones. A dedicated
 * credential never serves another organization. An organization with one is
 * locked to its dedicated credentials (no shared credentials, no env vars)
 * unless every one of them has `dedicatedFallback`, in which case the shared
 * credentials follow the dedicated ones as a fallback.
 */
export function scopeManagedKeysToOrganization<T extends DedicatedScope>(
	keys: T[],
	organizationId: string | undefined,
): T[] {
	const lockedProviders = new Set<string>();
	const dedicated: T[] = [];
	for (const key of keys) {
		if (isDedicatedTo(key, organizationId)) {
			dedicated.push(key);
			if (!key.dedicatedFallback) {
				lockedProviders.add(key.provider);
			}
		}
	}
	return [
		...dedicated,
		...keys.filter(
			(key) =>
				!isDedicatedManagedKey(key) && !lockedProviders.has(key.provider),
		),
	];
}

/** Undefined is the kind of an organization without a plan. */
const MANAGED_KEY_KINDS = [
	undefined,
	"enterprise",
	"plans",
] as const satisfies readonly (EnvVarVariant | undefined)[];

/** Whether a credential names the organization kinds it serves. */
export function hasManagedKeyAudience(
	key: Pick<ProviderKey, "audience">,
): boolean {
	// Optional: rows cached by the previous release lack the field.
	return Boolean(key.audience?.length);
}

/** Whether a credential's `audience` leaves a kind out. */
export function managedKeyExcludesKind(
	key: Pick<ProviderKey, "audience">,
): boolean {
	return MANAGED_KEY_KINDS.some((kind) => !managedKeyAdmitsKind(key, kind));
}

/**
 * Whether a credential's `audience` admits an organization of this kind. One
 * without an audience excludes nobody; its `variant` decides instead.
 */
export function managedKeyAdmitsKind(
	key: Pick<ProviderKey, "audience">,
	kind: EnvVarVariant | undefined,
): boolean {
	return (
		!hasManagedKeyAudience(key) ||
		(key.audience?.includes(kind ?? "default") ?? false)
	);
}

/**
 * Narrows managed credentials to the request's env-var variant, per tier: the
 * organization's dedicated credentials and the shared fleet each fall back
 * from the variant to `default` on their own, dedicated ones first. A
 * credential with an `audience` is a match for the kinds it lists and is
 * dropped for the others, fallback included. `onBehalfOf` is the kind checked
 * against it, see {@link FindManagedProviderKeyOptions.onBehalfOf}.
 */
export function narrowManagedKeysToVariant<
	T extends Pick<
		ProviderKey,
		"variant" | "audience" | "dedicatedOrganizationIds"
	>,
>(
	keys: T[],
	variant: EnvVarVariant | undefined,
	onBehalfOf: EnvVarVariant | undefined = variant,
): T[] {
	const effectiveVariant = variant ?? "default";
	const admitted = keys.filter((key) => managedKeyAdmitsKind(key, onBehalfOf));
	const narrow = (tier: T[]) => {
		const variantMatches = tier.filter(
			(key) => hasManagedKeyAudience(key) || key.variant === effectiveVariant,
		);
		return variantMatches.length > 0
			? variantMatches
			: tier.filter((key) => key.variant === "default");
	};
	return [
		...narrow(admitted.filter(isDedicatedManagedKey)),
		...narrow(admitted.filter((key) => !isDedicatedManagedKey(key))),
	];
}

/**
 * Whether a managed credential may serve the organization, including one that
 * is no longer active (a reasoning pin to a key pending deletion). `variant` is
 * the organization's kind, checked against the credential's `audience`.
 */
export async function managedKeyServesOrganization(
	key: Pick<
		ProviderKey,
		"provider" | "dedicatedOrganizationIds" | "trafficScope" | "audience"
	>,
	organizationId: string,
	variant: EnvVarVariant | undefined,
): Promise<boolean> {
	if (isInternalOnlyManagedKey(key) || !managedKeyAdmitsKind(key, variant)) {
		return false;
	}
	if (isDedicatedManagedKey(key)) {
		return isDedicatedTo(key, organizationId);
	}
	const keys = await listManagedProviderKeys(key.provider, organizationId);
	return !keys.some(
		(candidate) =>
			isDedicatedManagedKey(candidate) && !candidate.dedicatedFallback,
	);
}

/**
 * Every active platform-managed credential for a provider the organization may
 * use (cacheable; see {@link scopeManagedKeysToOrganization}). These rows are
 * the database-backed replacement for the `LLM_*` environment variables: they
 * are not owned by any organization and carry their own base URL, project,
 * region and other provider settings. Internal-only credentials are left out
 * unless `traffic` asks for them.
 */
export async function listManagedProviderKeys(
	provider: string,
	organizationId: string | undefined,
	fresh = false,
	traffic: ManagedKeyTraffic = "customer",
): Promise<ProviderKey[]> {
	const load = async () =>
		await (fresh ? uncachedDb : db)
			.select()
			.from(providerKeyTable)
			.where(
				and(
					eq(providerKeyTable.status, "active"),
					eq(providerKeyTable.managed, true),
					eq(providerKeyTable.provider, provider),
				),
			)
			.orderBy(
				// Explicit position first (Postgres sorts ASC as NULLS LAST, so
				// unpositioned keys keep the age order they always had), then the
				// original createdAt/id tiebreak. Index 0 of this array is what
				// selectProviderKeyWithFailover treats as the primary key.
				asc(providerKeyTable.sortOrder),
				asc(providerKeyTable.createdAt),
				asc(providerKeyTable.id),
			);
	const keys = fresh
		? await load()
		: await swrWrap(
				`providerKey:managed:${provider}`,
				[providerKeyTableName],
				load,
			);
	return scopeManagedKeysToOrganization(
		keys.filter((key) => managedKeyServesTraffic(key, traffic)),
		organizationId,
	);
}

/**
 * Whether the provider has any active managed credential for customers at all —
 * regardless of variant, region or model restrictions. An internal-only
 * credential does not count.
 *
 * Managed credentials do not sit alongside the provider's `LLM_*` environment
 * variables, they replace them: once a single one exists, the environment is
 * ignored for that provider everywhere — routing, credential selection and
 * every fallback. A request no managed credential can serve therefore fails
 * instead of quietly spending an env key the operator has already superseded.
 *
 * The exception is an organization whose only credentials for the provider are
 * dedicated ones with `dedicatedFallback`: its fallback is the shared fleet,
 * which for a provider without shared credentials is the env vars.
 */
export async function hasManagedProviderCredential(
	provider: string,
	organizationId: string | undefined,
): Promise<boolean> {
	return (await listManagedProviderKeys(provider, organizationId)).some(
		managedKeySupersedesEnvironment,
	);
}

/**
 * Find a platform-managed provider credential for credits-mode traffic
 * (cacheable).
 *
 * Returns undefined when no managed credential can serve the request. Callers
 * must not read the environment in that case unless
 * `hasManagedProviderCredential` is false — see its comment.
 */
export async function findManagedProviderKey(
	provider: string,
	options: FindManagedProviderKeyOptions = {},
): Promise<ProviderKey | undefined> {
	const candidates = await listManagedProviderKeyCandidates(provider, options);
	const dedicated = candidates.filter(isDedicatedManagedKey);
	if (dedicated.length === 0 || dedicated.length === candidates.length) {
		return recordManagedKeySelection(
			await selectManagedCandidate(provider, candidates, options),
			options,
		);
	}
	// Dedicated credentials that fall back to the shared fleet: a healthy
	// dedicated credential first, then the shared fleet, and an unhealthy
	// dedicated credential only as the last resort.
	const unhealthyDedicated = dedicated
		.filter((key) => !isTrackedKeyHealthy(key.id, options.selectionScope))
		.map((key) => key.id);
	const selected =
		(await selectManagedCandidate(provider, dedicated, {
			...options,
			excludedKeyIds: new Set([
				...(options.excludedKeyIds ?? []),
				...unhealthyDedicated,
			]),
		})) ??
		(await selectManagedCandidate(
			provider,
			candidates.filter((key) => !isDedicatedManagedKey(key)),
			options,
		)) ??
		(await selectManagedCandidate(provider, dedicated, options));
	return recordManagedKeySelection(selected, options);
}

async function selectManagedCandidate(
	provider: string,
	candidates: ProviderKey[],
	options: FindManagedProviderKeyOptions,
): Promise<ProviderKey | undefined> {
	const rotateEveryCall = options.rotateEveryCall === true;
	if (
		!rotateEveryCall &&
		!candidates.some((key) => key.selectionStrategy === "round_robin")
	) {
		return await selectAvailableProviderKey(
			candidates,
			options.selectionScope,
			options.excludedKeyIds,
			options.rateLimitExemption,
			options.model,
		);
	}
	const rateLimited = await getRateLimitedProviderKeyIds(
		candidates.filter((key) => !options.excludedKeyIds?.has(key.id)),
		options.rateLimitExemption,
		options.model,
	);
	const selectionOptions = {
		provider,
		variant: candidates[0]?.variant ?? "default",
		region: candidates[0]?.region ?? null,
		selectionScope: options.selectionScope,
		excludedKeyIds: new Set([
			...(options.excludedKeyIds ?? []),
			...rateLimited,
		]),
		advanceRoundRobin: options.advanceRoundRobin,
		spreadEvenly: options.spreadEvenly,
		// The content filter shares its request with chat, whose order it must
		// not change.
		degradeRequest: options.spreadEvenly && options.traffic !== "internal",
	};
	const selectOrdered = (items: ProviderKey[]) =>
		selectProviderKeyWithFailover(items, options.selectionScope);
	return rotateEveryCall
		? await selectRotatedManagedKey(candidates, selectionOptions, selectOrdered)
		: await selectManagedProviderKey(
				candidates,
				selectionOptions,
				selectOrdered,
			);
}

/**
 * The managed credentials {@link findManagedProviderKey} selects from: the
 * provider's credentials narrowed by filter, variant and region, before
 * exclusions, rate limits and health are applied.
 */
export async function listManagedProviderKeyCandidates(
	provider: string,
	options: Pick<
		FindManagedProviderKeyOptions,
		| "variant"
		| "onBehalfOf"
		| "region"
		| "includeUnpinned"
		| "filter"
		| "organizationId"
		| "pinnedKeyId"
		| "traffic"
	> = {},
): Promise<ProviderKey[]> {
	const results = await listManagedProviderKeys(
		provider,
		options.organizationId,
		options.pinnedKeyId !== undefined,
		options.traffic,
	);

	const candidates = results.filter(
		(key) =>
			(options.pinnedKeyId === undefined || key.id === options.pinnedKeyId) &&
			(options.filter?.(key) ?? true) &&
			isEuResidentManagedKey(key),
	);
	if (candidates.length === 0) {
		return [];
	}

	// Each tier is narrowed on its own, so the dedicated credentials stay
	// ahead of the shared fleet they fall back to.
	const byVariant = narrowManagedKeysToVariant(
		candidates,
		options.variant,
		options.onBehalfOf,
	);
	const narrow = (tier: ProviderKey[]) => {
		const matches = narrowManagedKeysToRegion(tier, provider, options.region);
		return options.includeUnpinned
			? [
					...new Set([
						...matches,
						...narrowManagedKeysToRegion(tier, provider, undefined),
					]),
				]
			: matches;
	};
	return [
		...narrow(byVariant.filter(isDedicatedManagedKey)),
		...narrow(byVariant.filter((key) => !isDedicatedManagedKey(key))),
	];
}

/**
 * What the platform-managed credential fleet can serve, as routing needs it
 * (cacheable).
 *
 * `configured` is the authority on whether a provider still reads its `LLM_*`
 * environment variables at all: any active managed credential supersedes them
 * entirely, so routing must decide that provider purely from `usable` /
 * `pinnedRegions` and never consult the environment for it.
 *
 * `usable` mirrors how `findManagedProviderKey` selects, on both axes, because
 * a provider advertised there that then has no selectable credential fails the
 * request outright: `resolvePlatformCredential` has no environment to fall back
 * to for a configured provider, and credential resolution happens outside the
 * provider-fallback loop so nothing recovers.
 *
 * - Variant: an `enterprise`/`plans` request may fall back to a `default`
 *   credential, but a `default` request can never use a variant-scoped one,
 *   and a variant that has its own credentials never falls back. A credential
 *   whose `audience` leaves the organization's kind out serves it nowhere.
 * - Region: routing picks a provider before a region is known, so a request
 *   that resolves no region is served from the provider's default region. Both
 *   a region-agnostic credential (`usable`) and one pinned to that default
 *   region (`defaultRegionUsable`) can therefore serve it; a credential pinned
 *   to any other region cannot, exactly like `{ENV}__{REGION}`, which
 *   `hasProviderEnvironmentToken` ignores in favour of the base variable. Which
 *   regions those credentials do cover is reported separately in
 *   `pinnedRegions`, for the region filter that runs before a provider is
 *   chosen.
 * - Model: a credential restricted via `allowedModels` cannot serve any other
 *   model, so when the caller knows the model it is routing, credentials that
 *   exclude it are ignored — a provider whose every credential excludes the
 *   model is not advertised for it.
 */
export interface ManagedProviderAvailability {
	/**
	 * Providers with at least one active managed credential, whatever its
	 * variant, region or model restriction. Their `LLM_*` variables are ignored.
	 */
	configured: ReadonlySet<string>;
	/** Providers a region-agnostic managed credential can serve for this request. */
	usable: ReadonlySet<string>;
	/**
	 * Providers whose credential for this request is pinned to their own default
	 * region. They serve every request that resolves no region — which is what a
	 * provider with no global region, such as Alibaba, can only ever offer — but,
	 * unlike `usable`, they cover no other region.
	 */
	defaultRegionUsable: ReadonlySet<string>;
	/**
	 * Regions each provider has a region-pinned managed credential for that
	 * admits the organization's kind, by
	 * `getEffectiveCredentialRegion` (Alibaba's unpinned ones count as its
	 * default region). Variant-
	 * and model-agnostic, matching how `hasRegionSpecificEnvKey` reads the
	 * environment: the region filter runs before either is known.
	 */
	pinnedRegions: ReadonlyMap<string, ReadonlySet<string>>;
}

/** Customer routing only, so internal-only credentials are left out. */
function listManagedProviderScopes() {
	// Fetched whole and narrowed in memory so the request's variant stays out
	// of the cache key, the same way findManagedProviderKey keeps variant,
	// region and exclusions out of its own.
	return swrWrap(
		`providerKey:managedProviderScopes`,
		[providerKeyTableName],
		async () =>
			await db
				.select({
					id: providerKeyTable.id,
					provider: providerKeyTable.provider,
					variant: providerKeyTable.variant,
					audience: providerKeyTable.audience,
					dedicatedOrganizationIds: providerKeyTable.dedicatedOrganizationIds,
					dedicatedFallback: providerKeyTable.dedicatedFallback,
					region: providerKeyTable.region,
					baseUrl: providerKeyTable.baseUrl,
					config: providerKeyTable.config,
					allowedModels: providerKeyTable.allowedModels,
					maxRpm: providerKeyTable.maxRpm,
					maxRpd: providerKeyTable.maxRpd,
					maxTpm: providerKeyTable.maxTpm,
					maxTpd: providerKeyTable.maxTpd,
					rateLimitMode: providerKeyTable.rateLimitMode,
					modelRateLimits: providerKeyTable.modelRateLimits,
				})
				.from(providerKeyTable)
				.where(
					and(
						eq(providerKeyTable.status, "active"),
						eq(providerKeyTable.managed, true),
						ne(providerKeyTable.trafficScope, "internal"),
					),
				),
	);
}

/**
 * Ids of every managed credential currently at one of its own caps, including
 * its caps for `modelId` when given. Without a model, lets a caller that checks
 * availability for several models read the key-wide caps once and add each
 * model's with {@link withModelRateLimitedManagedKeyIds}.
 */
export async function findRateLimitedManagedKeyIds(
	rateLimitExemption?: ProviderKeyRateLimitExemption,
	modelId?: string,
): Promise<Set<string>> {
	return await getRateLimitedProviderKeyIds(
		await listManagedProviderScopes(),
		rateLimitExemption,
		modelId,
	);
}

/**
 * Key-wide capped managed credential ids (from a model-less
 * {@link findRateLimitedManagedKeyIds}) plus those capped for `modelId`.
 */
export async function withModelRateLimitedManagedKeyIds(
	keyWideLimited: ReadonlySet<string>,
	modelId: string,
	rateLimitExemption?: ProviderKeyRateLimitExemption,
): Promise<ReadonlySet<string>> {
	return await withModelRateLimitedProviderKeyIds(
		keyWideLimited,
		await listManagedProviderScopes(),
		modelId,
		rateLimitExemption,
	);
}

/**
 * `rateLimitedKeyIds`, when given, replaces the cap check and must already
 * include the credentials capped for `modelId`. `organizationId` scopes the
 * fleet to that organization's dedicated credentials; omitted means shared only.
 * `onBehalfOf` is the organization's kind for a caller that leaves `variant`
 * unset; credentials whose `audience` leaves it out are not advertised.
 */
export async function findManagedProviderAvailability(
	variant?: EnvVarVariant,
	modelId?: string,
	rateLimitedKeyIds?: ReadonlySet<string>,
	rateLimitExemption?: ProviderKeyRateLimitExemption,
	organizationId?: string,
	onBehalfOf: EnvVarVariant | undefined = variant,
): Promise<ManagedProviderAvailability> {
	const rows = scopeManagedKeysToOrganization(
		await listManagedProviderScopes(),
		organizationId,
	);

	// A credential at one of its own caps cannot serve this request, so a
	// provider whose every credential is capped is not advertised as usable.
	const rateLimited =
		rateLimitedKeyIds ??
		(await getRateLimitedProviderKeyIds(
			modelId
				? rows.filter((row) =>
						providerKeyAllowsModel(row.allowedModels, modelId),
					)
				: rows,
			rateLimitExemption,
			modelId,
		));

	const configured = new Set<string>();
	const pinnedRegions = new Map<string, Set<string>>();
	const byProvider = new Map<string, typeof rows>();
	for (const row of rows) {
		if (managedKeySupersedesEnvironment(row)) {
			configured.add(row.provider);
		}
		if (!managedKeyAdmitsKind(row, onBehalfOf)) {
			continue;
		}
		// Still supersedes the env vars, but cannot serve EU traffic.
		if (!isEuResidentManagedKey(row)) {
			continue;
		}
		const rowRegion = getEffectiveCredentialRegion(row.provider, row.region);
		if (rowRegion) {
			const regions = pinnedRegions.get(row.provider);
			if (regions) {
				regions.add(rowRegion);
			} else {
				pinnedRegions.set(row.provider, new Set([rowRegion]));
			}
		}
		if (modelId && !providerKeyAllowsModel(row.allowedModels, modelId)) {
			continue;
		}
		const existing = byProvider.get(row.provider);
		if (existing) {
			existing.push(row);
		} else {
			byProvider.set(row.provider, [row]);
		}
	}

	const usable = new Set<string>();
	const defaultRegionUsable = new Set<string>();
	for (const [provider, candidates] of byProvider) {
		// Pick the variant before dropping capped credentials, as selection
		// does, so a capped variant is not reported as served by another.
		const byVariant = narrowManagedKeysToVariant(
			candidates,
			variant,
			onBehalfOf,
		).filter((key) => !rateLimited.has(key.id));

		const regions = byVariant.map((key) =>
			getEffectiveCredentialRegion(provider, key.region),
		);
		if (regions.includes(null)) {
			usable.add(provider);
		}
		const defaultRegion = getRegionScopedDefaultRegion(provider);
		if (defaultRegion && regions.includes(defaultRegion)) {
			defaultRegionUsable.add(provider);
		}
	}
	return { configured, usable, defaultRegionUsable, pinnedRegions };
}

/**
 * A provider key's own RPM/RPD/TPM/TPD caps by id (cacheable), for counting a
 * logged request against them. Undefined when the key no longer exists.
 */
export async function findProviderKeyRateLimits(
	id: string,
): Promise<ProviderKeyRateLimits | undefined> {
	const rows = await swrWrap(
		`providerKey:rateLimits:${id}`,
		[providerKeyTableName],
		async () =>
			await db
				.select({
					id: providerKeyTable.id,
					provider: providerKeyTable.provider,
					rateLimitMode: providerKeyTable.rateLimitMode,
					maxRpm: providerKeyTable.maxRpm,
					maxRpd: providerKeyTable.maxRpd,
					maxTpm: providerKeyTable.maxTpm,
					maxTpd: providerKeyTable.maxTpd,
					modelRateLimits: providerKeyTable.modelRateLimits,
				})
				.from(providerKeyTable)
				.where(eq(providerKeyTable.id, id))
				.limit(1),
	);
	return rows[0];
}

/**
 * Find all active IAM rules for an API key (cacheable)
 */
export async function findActiveIamRules(
	apiKeyId: string,
): Promise<ApiKeyIamRule[]> {
	return await swrWrap(
		`iamRules:${apiKeyId}`,
		[apiKeyIamRuleTableName],
		async () =>
			await db
				.select()
				.from(apiKeyIamRuleTable)
				.where(
					and(
						eq(apiKeyIamRuleTable.apiKeyId, apiKeyId),
						eq(apiKeyIamRuleTable.status, "active"),
					),
				),
	);
}

/**
 * Find all active member-level IAM rules for a user in an organization
 * (cacheable). These are the ceiling set by org owners/admins; API-key rules
 * can only further restrict within them.
 */
export async function findActiveUserIamRules(
	userId: string,
	organizationId: string,
): Promise<UserIamRule[]> {
	return await swrWrap(
		`userIamRules:${organizationId}:${userId}`,
		// Depend on user_organization too so membership changes (which cascade
		// rule deletion in Postgres without touching the rule table via cdb)
		// still invalidate this entry.
		[userIamRuleTableName, userOrganizationTableName],
		async () => {
			const rows = await db
				.select({ rule: userIamRuleTable })
				.from(userIamRuleTable)
				.innerJoin(
					userOrganizationTable,
					eq(userOrganizationTable.id, userIamRuleTable.userOrganizationId),
				)
				.where(
					and(
						eq(userOrganizationTable.userId, userId),
						eq(userOrganizationTable.organizationId, organizationId),
						eq(userIamRuleTable.status, "active"),
					),
				);
			return rows.map((row) => row.rule);
		},
	);
}

/** Active IAM rules inherited from the developer's assigned organization team. */
export async function findActiveTeamIamRules(
	userId: string,
	organizationId: string,
): Promise<OrganizationTeamIamRule[]> {
	return await swrWrap(
		`teamIamRules:${organizationId}:${userId}`,
		[
			organizationTeamIamRuleTableName,
			organizationTeamTableName,
			userOrganizationTableName,
		],
		async () => {
			const rows = await db
				.select({ rule: organizationTeamIamRuleTable })
				.from(userOrganizationTable)
				.innerJoin(
					organizationTeamIamRuleTable,
					eq(organizationTeamIamRuleTable.teamId, userOrganizationTable.teamId),
				)
				.where(
					and(
						eq(userOrganizationTable.userId, userId),
						eq(userOrganizationTable.organizationId, organizationId),
						eq(userOrganizationTable.role, "developer"),
						eq(organizationTeamIamRuleTable.status, "active"),
					),
				);
			return rows.map((row) => row.rule);
		},
	);
}

/**
 * Project authorization for normal user keys. Developers must retain both
 * their personal project grant and, when assigned, the team's project grant.
 */
export async function memberHasEffectiveProjectAccess(
	userId: string,
	organizationId: string,
	projectId: string,
): Promise<boolean> {
	return await swrWrap(
		`memberProjectAccess:${organizationId}:${userId}:${projectId}`,
		[
			userOrganizationTableName,
			userProjectTableName,
			organizationTeamTableName,
			organizationTeamProjectTableName,
		],
		async () => {
			const memberships = await db
				.select({
					id: userOrganizationTable.id,
					role: userOrganizationTable.role,
					teamId: userOrganizationTable.teamId,
				})
				.from(userOrganizationTable)
				.where(
					and(
						eq(userOrganizationTable.userId, userId),
						eq(userOrganizationTable.organizationId, organizationId),
					),
				)
				.limit(1);
			const membership = memberships[0];
			if (!membership) {
				return false;
			}
			if (!isProjectScopedRole(membership.role)) {
				return true;
			}

			const personal = await db
				.select({ id: userProjectTable.id })
				.from(userProjectTable)
				.where(
					and(
						eq(userProjectTable.userOrganizationId, membership.id),
						eq(userProjectTable.projectId, projectId),
					),
				)
				.limit(1);
			if (!personal[0]) {
				return false;
			}
			if (!membership.teamId) {
				return true;
			}

			const team = await db
				.select({ id: organizationTeamProjectTable.id })
				.from(organizationTeamProjectTable)
				.where(
					and(
						eq(organizationTeamProjectTable.teamId, membership.teamId),
						eq(organizationTeamProjectTable.projectId, projectId),
					),
				)
				.limit(1);
			return !!team[0];
		},
	);
}

/** A Postgres read under the circuit breaker, with nothing to fall back on. */
async function readFromPostgres<T>(read: () => Promise<T>): Promise<T> {
	if (!dbCircuitAllowsRequest()) {
		throw new DbCircuitOpenError();
	}
	try {
		const value = await read();
		recordDbSuccess();
		return value;
	} catch (error) {
		recordDbFailure(error);
		throw error;
	}
}

/**
 * The same authorization answered by Postgres alone, past the query cache
 * and in one statement, so every grant is read from the same snapshot. Where
 * {@link memberHasEffectiveProjectAccess} serves its last answer while
 * Postgres is unavailable, this throws: for reads that must not rest on a
 * grant that may since have been removed.
 */
export async function confirmMemberProjectAccess(
	userId: string,
	organizationId: string,
	projectId: string,
): Promise<boolean> {
	const [membership] = await readFromPostgres(
		async () =>
			await uncachedDb
				.select({
					role: userOrganizationTable.role,
					teamId: userOrganizationTable.teamId,
					personalGrant: userProjectTable.id,
					teamGrant: organizationTeamProjectTable.id,
				})
				.from(userOrganizationTable)
				.leftJoin(
					userProjectTable,
					and(
						eq(userProjectTable.userOrganizationId, userOrganizationTable.id),
						eq(userProjectTable.projectId, projectId),
					),
				)
				.leftJoin(
					organizationTeamProjectTable,
					and(
						eq(
							organizationTeamProjectTable.teamId,
							userOrganizationTable.teamId,
						),
						eq(organizationTeamProjectTable.projectId, projectId),
					),
				)
				.where(
					and(
						eq(userOrganizationTable.userId, userId),
						eq(userOrganizationTable.organizationId, organizationId),
					),
				)
				.limit(1),
	);
	if (!membership) {
		return false;
	}
	if (!isProjectScopedRole(membership.role)) {
		return true;
	}
	return (
		membership.personalGrant !== null &&
		(membership.teamId === null || membership.teamGrant !== null)
	);
}
/**
 * Get the effective rate limits for an org/provider/model combination.
 *
 * Thin alias for {@link getEffectiveRateLimit}, which carries both cache
 * layers itself (cdb + an internal swrWrap on the same `rateLimit:*` key) so
 * every caller shares one cached implementation. Do NOT re-wrap this in
 * swrWrap: nesting the same key would deadlock the in-flight coalescer.
 */
export async function findEffectiveRateLimit(
	organizationId: string | null,
	provider: string,
	model: string,
): Promise<EffectiveRateLimit> {
	// An active listing now serves its pair even when the static catalogue
	// still maps it (see resolveAirsideModel), so the carrier's own caps apply
	// wherever a listing exists. getEffectiveRateLimit only reads them from
	// active listings, and admin rate_limit rows still outrank them.
	return await getEffectiveRateLimit(organizationId, provider, model);
}

/**
 * Get the effective discount for an org/provider/model combination.
 *
 * Thin alias for {@link getEffectiveDiscount}, which carries both cache layers
 * itself (cdb + an internal swrWrap on the same `discount:*` key) so every
 * caller — routing, billing, realtime — shares one cached implementation. Do
 * NOT re-wrap this in swrWrap: nesting the same key would deadlock the
 * in-flight coalescer.
 */
export async function findEffectiveDiscount(
	organizationId: string | null,
	provider: string,
	model: string,
): Promise<EffectiveDiscount> {
	return await getEffectiveDiscount(organizationId, provider, model);
}

export {
	getAirsideRoutingAdjustment as findAirsideRoutingAdjustment,
	getAirsideRoutingSettings as findAirsideRoutingSettings,
	getEffectiveRoutingScoreMultiplier as findEffectiveRoutingScoreMultiplier,
	getRoutingScoreAdjustment as findRoutingScoreAdjustment,
	type EffectiveRoutingScoreMultiplier,
} from "@llmgateway/db";

/**
 * Find a member's budget config on their user_organization row (cacheable).
 * Returns just the budget-limit columns; spend is read separately from the
 * durable per-key sources (never stored on this row).
 */
export type MemberBudget = Pick<
	UserOrganization,
	| "role"
	| "maxApiKeys"
	| "usageLimit"
	| "periodUsageLimit"
	| "periodUsageDurationValue"
	| "periodUsageDurationUnit"
>;

export type MemberBudgetWithTeam = MemberBudget & {
	teamBudget: {
		maxApiKeys: number | null;
		usageLimit: string | null;
		periodUsageLimit: string | null;
		periodUsageDurationValue: number | null;
		periodUsageDurationUnit: ApiKeyPeriodDurationUnit | null;
	} | null;
};

export async function findUserOrganizationBudget(
	userId: string,
	organizationId: string,
): Promise<MemberBudgetWithTeam | undefined> {
	return await swrWrap(
		`uoBudget:${organizationId}:${userId}`,
		[userOrganizationTableName, organizationTeamTableName],
		async () => {
			const results = await db
				.select({
					role: userOrganizationTable.role,
					maxApiKeys: userOrganizationTable.maxApiKeys,
					usageLimit: userOrganizationTable.usageLimit,
					periodUsageLimit: userOrganizationTable.periodUsageLimit,
					periodUsageDurationValue:
						userOrganizationTable.periodUsageDurationValue,
					periodUsageDurationUnit:
						userOrganizationTable.periodUsageDurationUnit,
					teamId: userOrganizationTable.teamId,
					teamMaxApiKeys: organizationTeamTable.maxApiKeys,
					teamUsageLimit: organizationTeamTable.usageLimit,
					teamPeriodUsageLimit: organizationTeamTable.periodUsageLimit,
					teamPeriodUsageDurationValue:
						organizationTeamTable.periodUsageDurationValue,
					teamPeriodUsageDurationUnit:
						organizationTeamTable.periodUsageDurationUnit,
				})
				.from(userOrganizationTable)
				.leftJoin(
					organizationTeamTable,
					eq(organizationTeamTable.id, userOrganizationTable.teamId),
				)
				.where(
					and(
						eq(userOrganizationTable.userId, userId),
						eq(userOrganizationTable.organizationId, organizationId),
					),
				)
				.limit(1);
			const result = results[0];
			if (!result) {
				return undefined;
			}
			return {
				role: result.role,
				maxApiKeys: result.maxApiKeys,
				usageLimit: result.usageLimit,
				periodUsageLimit: result.periodUsageLimit,
				periodUsageDurationValue: result.periodUsageDurationValue,
				periodUsageDurationUnit: result.periodUsageDurationUnit,
				teamBudget: result.teamId
					? {
							maxApiKeys: result.teamMaxApiKeys,
							usageLimit: result.teamUsageLimit,
							periodUsageLimit: result.teamPeriodUsageLimit,
							periodUsageDurationValue: result.teamPeriodUsageDurationValue,
							periodUsageDurationUnit: result.teamPeriodUsageDurationUnit,
						}
					: null,
			};
		},
	);
}

/**
 * Get the member's API keys and lifetime spend within an org (cacheable).
 * Lifetime spend is SUM(apiKey.usage) over ALL statuses so deleting a key can't
 * reset a member's cumulative spend.
 */
export async function getMemberKeyUsage(
	userId: string,
	organizationId: string,
): Promise<{ keyIds: string[]; lifetimeUsage: number }> {
	const rows = await swrWrap(
		`memberKeys:${organizationId}:${userId}`,
		[apiKeyTableName, projectTableName],
		async () =>
			await db
				.select({
					id: apiKeyTable.id,
					usage: apiKeyTable.usage,
				})
				.from(apiKeyTable)
				.innerJoin(projectTable, eq(projectTable.id, apiKeyTable.projectId))
				.where(
					and(
						eq(apiKeyTable.createdBy, userId),
						eq(projectTable.organizationId, organizationId),
					),
				),
	);

	return {
		keyIds: rows.map((row) => row.id),
		lifetimeUsage: rows.reduce((acc, row) => acc + Number(row.usage ?? 0), 0),
	};
}

/**
 * Get a member's period spend (cacheable). SUMs apiKeyHourlyStats.cost across the
 * member's keys over the current period.
 *
 * apiKeyHourlyStats is bucketed by hour, so the window is aligned to whole hourly
 * buckets. The current hour is floored (setMinutes(0,0,0)) for two reasons:
 *  - it rotates the SQL bind and swrWrap key at most once per hour — a live
 *    millisecond `now` would give a 0% cache hit rate (see findEffectiveDiscount);
 *  - it makes the window span exactly `value` units' worth of buckets. Subtracting
 *    the duration from the floored hour and then advancing one bucket yields
 *    [floor(now) - value + 1h, now]: the current partial bucket plus the preceding
 *    full ones. Without the +1h a 1h window at 10:59 would start at 09:00 and keep
 *    counting the whole 09:00 bucket (e.g. 09:05 spend) until 11:00 — an almost-2h
 *    effective window. This matches the fixed-window reset semantics of the per-key
 *    period limits rather than a sub-hour rolling window (unavailable at this
 *    granularity).
 */
export async function getMemberPeriodSpend(
	organizationId: string,
	userId: string,
	keyIds: string[],
	unit: ApiKeyPeriodDurationUnit,
	value: number,
	now: Date = new Date(),
): Promise<number> {
	if (keyIds.length === 0) {
		return 0;
	}

	const flooredHour = new Date(now);
	flooredHour.setMinutes(0, 0, 0);
	const windowStart = addApiKeyPeriodDuration(flooredHour, -value, unit);
	windowStart.setHours(windowStart.getHours() + 1);
	const flooredHourEpoch = flooredHour.getTime();

	// Fold the member's key set into the cache key: the SUM depends on which keys
	// belong to the member, so if that set changes the swr mirror must not serve a
	// stale value keyed only on org/user/hour. Compact djb2 hash keeps the key
	// bounded regardless of key count.
	let keyHash = 5381;
	for (const id of [...keyIds].sort()) {
		for (let i = 0; i < id.length; i++) {
			keyHash = (Math.imul(keyHash, 33) + id.charCodeAt(i)) | 0;
		}
	}

	const results = await swrWrap(
		`memberPeriod:${organizationId}:${userId}:${unit}:${value}:${flooredHourEpoch}:${keyHash}`,
		[apiKeyHourlyStatsTableName, apiKeyTableName, projectTableName],
		async () =>
			await db
				// cost is float4; SUM(real) accumulates in float4 too, so cast first.
				.select({
					total: sql<string>`coalesce(sum(cast(${apiKeyHourlyStatsTable.cost} as double precision)), 0)`,
				})
				.from(apiKeyHourlyStatsTable)
				.where(
					and(
						inArray(apiKeyHourlyStatsTable.apiKeyId, keyIds),
						gte(apiKeyHourlyStatsTable.hourTimestamp, windowStart),
					),
				),
	);

	return Number(results[0]?.total ?? 0);
}

/**
 * Lifetime spend of a project's developer keys (cacheable): SUM(apiKey.usage)
 * over every status, so deleting a key cannot reset the project's spend.
 * End-user aggregate keys are excluded; that traffic is wallet-funded and
 * capped per session instead.
 */
export async function getProjectLifetimeSpend(
	projectId: string,
): Promise<number> {
	const results = await swrWrap(
		`projectSpend:${projectId}`,
		[apiKeyTableName],
		async () =>
			await db
				.select({
					total: sql<string>`coalesce(sum(${apiKeyTable.usage}), 0)`,
				})
				.from(apiKeyTable)
				.where(
					and(
						eq(apiKeyTable.projectId, projectId),
						ne(apiKeyTable.keyType, "end_user_customer"),
					),
				),
	);

	return Number(results[0]?.total ?? 0);
}

/**
 * A project's spend over its current budget period (cacheable), summed from
 * apiKeyHourlyStats with the same hour-aligned window as
 * {@link getMemberPeriodSpend}. End-user aggregate keys are excluded, matching
 * {@link getProjectLifetimeSpend}.
 */
export async function getProjectPeriodSpend(
	projectId: string,
	unit: ApiKeyPeriodDurationUnit,
	value: number,
	now: Date = new Date(),
): Promise<number> {
	const windowStart = getHourlyBudgetWindowStart(value, unit, now);

	const results = await swrWrap(
		`projectPeriod:${projectId}:${unit}:${value}:${windowStart.getTime()}`,
		[apiKeyHourlyStatsTableName, apiKeyTableName],
		async () =>
			await db
				// cost is float4; SUM(real) accumulates in float4 too, so cast first.
				.select({
					total: sql<string>`coalesce(sum(cast(${apiKeyHourlyStatsTable.cost} as double precision)), 0)`,
				})
				.from(apiKeyHourlyStatsTable)
				.innerJoin(
					apiKeyTable,
					eq(apiKeyTable.id, apiKeyHourlyStatsTable.apiKeyId),
				)
				.where(
					and(
						eq(apiKeyHourlyStatsTable.projectId, projectId),
						gte(apiKeyHourlyStatsTable.hourTimestamp, windowStart),
						ne(apiKeyTable.keyType, "end_user_customer"),
					),
				),
	);

	return Number(results[0]?.total ?? 0);
}

/**
 * Find the first user organization entry for an organization (cacheable)
 * Returns user organization with user data via a join
 */
export async function findUserFromOrganization(
	organizationId: string,
): Promise<{ userOrganization: UserOrganization; user: User } | undefined> {
	return await swrWrap(
		`userFromOrg:${organizationId}`,
		[userOrganizationTableName, userTableName],
		async () => {
			const results = await db
				.select({
					userOrganization: userOrganizationTable,
					user: userTable,
				})
				.from(userOrganizationTable)
				.innerJoin(userTable, eq(userOrganizationTable.userId, userTable.id))
				.where(eq(userOrganizationTable.organizationId, organizationId))
				.limit(1);

			return results[0];
		},
	);
}
function recordManagedKeySelection(
	key: ProviderKey | undefined,
	options: FindManagedProviderKeyOptions,
): ProviderKey | undefined {
	if (key && options.advanceRoundRobin !== false) {
		managedKeySelectionsTotal.inc({
			strategy: options.rotateEveryCall
				? "rotated"
				: (key.selectionStrategy ?? "ordered"),
			attempt: options.excludedKeyIds?.size ? "retry" : "initial",
		});
	}
	return key;
}
