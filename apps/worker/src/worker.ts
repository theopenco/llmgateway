import { createHmac } from "node:crypto";

import { Decimal } from "decimal.js";
import Stripe from "stripe";
import { z } from "zod";

import {
	checkAndReserveTopUp,
	completeMarginPayout,
	flushInternalCredentialCalls,
	flushLimitHits,
	isPayableOrganization,
	listActiveDataStreams,
	loadActiveDataStream,
	logRefusedUrl,
	type MarginPayout,
	releaseTopUpReservation,
	reserveMarginPayout,
	returnMarginPayout,
	runDataStream,
	sendMarginPayout,
	settleWalletSpend,
} from "@llmgateway/actions";
import {
	ackClaimed,
	chunkByBytes,
	claimFromQueue,
	closeRedisClient,
	closeStorageRedisClient,
	LOG_QUEUE,
	QUEUE_HEARTBEAT_TTL_MS,
	queueConsumerId,
	recoverAbandonedClaims,
	refreshConsumerHeartbeat,
	redisClient,
	QUEUE_ITEM_MAX_BYTES,
	replaceClaimed,
	requeueClaimed,
	requeueClaimedLast,
	publishCreditChanges,
} from "@llmgateway/cache";
import {
	addApiKeyPeriodDuration,
	and,
	apiKey,
	cdb,
	closeDatabase,
	db,
	enqueueWebhookDeliveries,
	eq,
	inArray,
	invalidateOrganizationsCache,
	isNotNull,
	isApiKeyPeriodLimitConfigured,
	isPremiumModelAfterDiscounts,
	fitLogColumns,
	log,
	stripRetentionSensitiveLogFields,
	withoutLogPayload,
	type LogInsertData,
	type QueuedLogData,
	lt,
	lte,
	ne,
	or,
	organization,
	organizationNotOnLegalHold,
	resolveVerifiedOrgRecipient,
	shortLogColumns,
	sql,
	tables,
	shortid,
} from "@llmgateway/db";
import { recordLogPersistLag } from "@llmgateway/instrumentation";
import { logger } from "@llmgateway/logger";
import { hasErrorCode, isGatewayWebSearch } from "@llmgateway/models";
import {
	calculateFees,
	getRemainingDailyAllowance,
	getRemainingPremiumWeeklyAllowance,
	isCappedOrg,
	isCreditTopUpAmountInRange,
	isDailyWindowExpired,
	isLoungeSource,
	isPremiumWeekExpired,
	usedModelBaseId,
	VIDEO_WALLET_DEBIT_PENDING_KEY,
} from "@llmgateway/shared";
import { botQueue } from "@llmgateway/shared/channel-bots";
import {
	getLogRetentionCutoff,
	LOG_RETENTION_DAYS,
} from "@llmgateway/shared/log-retention";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

import { posthog } from "./posthog.js";
import { refreshAirsidePayoutStatements } from "./services/airside-payouts.js";
import { syncAirsideCarrierPrices } from "./services/airside-price-sync.js";
import { deliverAirsideVerificationEmails } from "./services/airside-verification-emails.js";
import { backfillPauseMs } from "./services/backfill-pacing.js";
import {
	BATCH_REQUEST_CONCURRENCY,
	createBatchLoopState,
	drainBatchRequests,
	logBatchError,
	runBatchLoopIteration,
} from "./services/batches.js";
import { processNextBenchmarkRun } from "./services/benchmark-runs.js";
import { deliverBotAlerts } from "./services/channel-bot-alerts.js";
import { consumeBotCommand, deliverBotVideo } from "./services/channel-bots.js";
import { processChildSafetyReviewEmails } from "./services/child-safety-review-emails.js";
import {
	paysOutsideStripe,
	processCreditThresholdAlerts,
} from "./services/credit-balance-alerts.js";
import {
	scheduleDailyModelVerifications,
	scheduleImageLimitReverifications,
	modelVerificationConcurrency,
} from "./services/daily-model-verifications.js";
import { checkFailingCredentialAlerts } from "./services/failing-credential-alerts.js";
import { cleanupExpiredFlaggedPayloads } from "./services/flagged-payload-retention.js";
import {
	runFollowUpEmailsLoop,
	canSendFollowUp,
	sendLowBalanceEmail,
} from "./services/follow-up-emails.js";
import {
	GLOBAL_STATS_INTERVAL_SECONDS,
	processClosedHours,
} from "./services/global-stats-aggregator.js";
import { startHistoryAfterRecovery } from "./services/history-startup.js";
import {
	runModelStatsByokErrorsBackfillStep,
	runSourceModelStatsBackfillStep,
	runTenantStatsByokSplitBackfillStep,
} from "./services/hourly-stats-backfill.js";
import { cleanupExpiredImageHashRecords } from "./services/image-hash-record-retention.js";
import { scheduleInferencePilot } from "./services/inference-pilot.js";
import {
	excludeLegalHoldOrganizations,
	getLegalHoldOrganizationIds,
} from "./services/legal-hold.js";
import {
	isNonBillableLog,
	logProcessEvent,
} from "./services/log-process-event.js";
import {
	getRowDataErrorCode,
	isRowSizeErrorCode,
	getRowsToRetry,
	isSerializationError,
	parseQueuedLog,
	SERIALIZATION_ERROR_CODE,
	type RefusedLogRow,
} from "./services/log-rows.js";
import { checkModelErrorRateAlerts } from "./services/model-error-rate-alerts.js";
import { deliverModelVerificationRegressions } from "./services/model-verification-regressions.js";
import { processNextModelVerification } from "./services/model-verifications.js";
import { runNewModelsDigestLoop } from "./services/new-models-digest.js";
import { processNotifications } from "./services/notifications.js";
import {
	PROJECT_STATS_REFRESH_INTERVAL_SECONDS,
	refreshProjectHourlyStats,
} from "./services/project-stats-aggregator.js";
import { checkProviderCostAlerts } from "./services/provider-cost-alerts.js";
import { syncProviderKeyModels } from "./services/provider-key-model-sync.js";
import { tearDownPendingProviderKeys } from "./services/provider-key-teardown.js";
import { purgeDeletedProjectResponses } from "./services/responses-archive-purge.js";
import { runRoutingBaselineBackfillStep } from "./services/routing-baseline-backfill.js";
import {
	cleanupExpiredSignInRecords,
	copyNewSessionsToSignInRecords,
} from "./services/sign-in-record-retention.js";
import {
	backfillHistoryIfNeeded,
	backfillHourlyHistoryIfNeeded,
	calculateAggregatedStatistics,
	calculateCurrentMinuteHistory,
	calculateHourlyHistory,
	calculateMinutelyHistory,
	getModelHistoryRetentionCutoff,
	MODEL_HISTORY_RETENTION_DAYS,
} from "./services/stats-calculator.js";
import {
	MODEL_SYNC_LOCK_KEY,
	syncProvidersAndModels,
} from "./services/sync-models.js";
import {
	processPendingVideoJobs,
	processPendingWebhookDeliveries,
} from "./services/video-jobs.js";
import {
	getStopSignal,
	interruptibleSleep,
	isStopRequested,
	requestStop,
	resetShutdown,
} from "./shutdown.js";

import type { DevPlanTier } from "@llmgateway/shared";

// Configuration for current minute history calculation interval (defaults to 5 seconds)
const CURRENT_MINUTE_HISTORY_INTERVAL_SECONDS =
	Number(process.env.CURRENT_MINUTE_HISTORY_INTERVAL_SECONDS) || 5;

let _stripe: Stripe | null = null;

function getStripe(): Stripe {
	if (!_stripe) {
		if (!process.env.STRIPE_SECRET_KEY) {
			throw new Error(
				"STRIPE_SECRET_KEY environment variable is required for Stripe operations",
			);
		}
		_stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
			apiVersion: "2025-04-30.basil",
		});
	}
	return _stripe;
}

const AUTO_TOPUP_LOCK_KEY = "auto_topup_check";
// A pending auto top-up younger than this blocks another one for the org.
const PENDING_TOP_UP_WINDOW_MS = 60 * 60 * 1000;
const CREDIT_PROCESSING_LOCK_KEY = "credit_processing";
const alertTable = tables.creditBalanceAlert;
// Provider-key statuses that can still spend, so the spend fuse covers them.
const SPEND_FUSE_STATUSES = ["active", "pending_deletion"] as const;
const DATA_RETENTION_LOCK_KEY = "data_retention_cleanup";
const RESPONSES_PURGE_LOCK_KEY = "responses_archive_purge";
const RESPONSES_PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MODEL_HISTORY_RETENTION_LOCK_KEY = "model_history_retention_cleanup";
const END_USER_SESSION_CLEANUP_LOCK_KEY = "end_user_session_cleanup";
const API_KEY_EXPIRATION_LOCK_KEY = "api_key_expiration";
const LIMIT_HIT_FLUSH_LOCK_KEY = "limit_hit_flush";
const INTERNAL_CREDENTIAL_CALLS_FLUSH_LOCK_KEY =
	"internal_credential_calls_flush";
const INTERNAL_CREDENTIAL_CALLS_FLUSH_INTERVAL_MS = 60_000;
const STALE_TOPUP_PI_LOCK_KEY = "stale_topup_pi_cancel";
const WEBHOOK_DELIVERY_LOCK_KEY = "platform_webhook_delivery";
const MARGIN_PAYOUT_LOCK_KEY = "margin_payout";
const MODEL_ERROR_RATE_ALERTS_LOCK_KEY = "model_error_rate_alerts";
const AIRSIDE_PAYOUTS_LOCK_KEY = "airside_payout_statements";
const AIRSIDE_PAYOUTS_INTERVAL_SECONDS =
	Number(process.env.AIRSIDE_PAYOUTS_INTERVAL_SECONDS) || 3600;
const AIRSIDE_PRICE_SYNC_LOCK_KEY = "airside_price_sync";
const AIRSIDE_PRICE_SYNC_INTERVAL_SECONDS =
	Number(process.env.AIRSIDE_PRICE_SYNC_INTERVAL_SECONDS) || 3600;
const ROUTING_BASELINE_BACKFILL_LOCK_KEY = "routing_baseline_backfill";
const SOURCE_MODEL_STATS_BACKFILL_LOCK_KEY = "source_model_stats_backfill";
const MODEL_STATS_BYOK_ERRORS_BACKFILL_LOCK_KEY =
	"model_stats_byok_errors_backfill";
const TENANT_STATS_BYOK_SPLIT_BACKFILL_LOCK_KEY =
	"tenant_stats_byok_split_backfill";
const PROJECT_STATS_LOCK_KEY = "project_stats_refresh";
const HOURLY_HISTORY_LOCK_KEY = "hourly_history";
const HOURLY_HISTORY_LEASE_RENEW_MS = 60 * 1000;
const HOURLY_HISTORY_LEASE_RETRY_MS = 5 * 1000;
const HOURLY_HISTORY_LEASE_WAIT_MS = 5 * 60 * 1000;
const LOCK_DURATION_MINUTES = 5;
const MODEL_SYNC_LOCK_WAIT_MS = LOCK_DURATION_MINUTES * 60 * 1000;
// LLM SDK: emit a wallet.low_balance webhook when a wallet's balance
// crosses below this (USD) on a usage debit.
const WALLET_LOW_BALANCE_THRESHOLD = 1;
const AUTO_TOPUP_DISABLE_AFTER_DAYS = 7;
const AUTO_TOPUP_DISABLE_AFTER_MS =
	AUTO_TOPUP_DISABLE_AFTER_DAYS * 24 * 60 * 60 * 1000;

// Configuration for batch processing
export const LOG_QUEUE_BATCH_SIZE =
	Number(process.env.LOG_QUEUE_BATCH_SIZE) || 100;
// Number of log-drain loops to run concurrently in-process. Each loop pulls an
// independent batch into its own processing list (claims are atomic) and
// inserts on its own pool connection, multiplying drain throughput without
// adding worker replicas. Bounded by the DB pool size and Postgres write
// capacity.
const LOG_QUEUE_CONCURRENCY = Math.max(
	1,
	Number(process.env.LOG_QUEUE_CONCURRENCY) || 4,
);
const CREDIT_BATCH_SIZE = Number(process.env.CREDIT_BATCH_SIZE) || 100;
// 1s: this interval is the floor of the spend-to-balance settlement gap the
// credit gates operate on, so it directly bounds how far a burst can
// overshoot a balance. Idle cost is one lock round-trip per tick.
const BATCH_PROCESSING_INTERVAL_SECONDS =
	Number(process.env.CREDIT_BATCH_INTERVAL) || 1;
const VIDEO_JOB_POLL_INTERVAL_SECONDS =
	Number(process.env.VIDEO_JOB_POLL_INTERVAL_SECONDS) || 5;
const VIDEO_WEBHOOK_POLL_INTERVAL_SECONDS =
	Number(process.env.VIDEO_WEBHOOK_POLL_INTERVAL_SECONDS) || 5;
const configuredModelVerificationPollIntervalSeconds = Number(
	process.env.MODEL_VERIFICATION_POLL_INTERVAL_SECONDS,
);
const MODEL_VERIFICATION_POLL_INTERVAL_SECONDS =
	Number.isFinite(configuredModelVerificationPollIntervalSeconds) &&
	configuredModelVerificationPollIntervalSeconds > 0
		? configuredModelVerificationPollIntervalSeconds
		: 2;
const BENCHMARK_RUN_POLL_INTERVAL_SECONDS =
	Number(process.env.BENCHMARK_RUN_POLL_INTERVAL_SECONDS) || 10;

interface ApiKeyUsageEvent {
	cost: Decimal;
	createdAt: Date;
}

type ApiKeyPeriodState = Pick<
	typeof apiKey.$inferSelect,
	| "currentPeriodStartedAt"
	| "currentPeriodUsage"
	| "periodUsageLimit"
	| "periodUsageDurationValue"
	| "periodUsageDurationUnit"
>;

interface ApiKeyUsageUpdate {
	hasPeriodUsageUpdate: boolean;
	currentPeriodStartedAt: Date | null;
	currentPeriodUsage: string;
	totalUsageCost: Decimal;
}

function buildApiKeyUsageUpdate(
	apiKeyState: ApiKeyPeriodState,
	events: ApiKeyUsageEvent[],
): ApiKeyUsageUpdate {
	const totalUsageCost = events.reduce(
		(total, event) => total.plus(event.cost),
		new Decimal(0),
	);

	if (!isApiKeyPeriodLimitConfigured(apiKeyState)) {
		return {
			hasPeriodUsageUpdate: false,
			currentPeriodStartedAt: apiKeyState.currentPeriodStartedAt,
			currentPeriodUsage: String(apiKeyState.currentPeriodUsage ?? "0"),
			totalUsageCost,
		};
	}

	let currentPeriodStartedAt = apiKeyState.currentPeriodStartedAt;
	let currentPeriodUsage = new Decimal(apiKeyState.currentPeriodUsage ?? "0");

	for (const event of events) {
		if (
			currentPeriodStartedAt === null ||
			addApiKeyPeriodDuration(
				currentPeriodStartedAt,
				apiKeyState.periodUsageDurationValue,
				apiKeyState.periodUsageDurationUnit,
			) <= event.createdAt
		) {
			currentPeriodStartedAt = event.createdAt;
			currentPeriodUsage = event.cost;
			continue;
		}

		currentPeriodUsage = currentPeriodUsage.plus(event.cost);
	}

	return {
		hasPeriodUsageUpdate: true,
		currentPeriodStartedAt,
		currentPeriodUsage: currentPeriodUsage.toString(),
		totalUsageCost,
	};
}

const schema = z.object({
	id: z.string(),
	created_at: z.date(),
	request_id: z.string(),
	organization_id: z.string(),
	project_id: z.string(),
	cost: z.number().nullable(),
	billing_cost: z.string().nullable(),
	cached: z.boolean(),
	api_key_id: z.string(),
	provider_key_id: z.string().nullable(),
	end_user_session_id: z.string().nullable(),
	end_customer_wallet_id: z.string().nullable(),
	project_mode: z.enum(["api-keys", "credits", "hybrid"]),
	used_mode: z.enum(["api-keys", "credits"]),
	duration: z.number(),
	requested_model: z.string(),
	requested_provider: z.string().nullable(),
	used_model: z.string(),
	used_model_mapping: z.string().nullable(),
	used_provider: z.string(),
	response_size: z.number(),
	hasError: z.boolean().nullable(),
	data_storage_cost: z.string().nullable(),
	web_search_cost: z.number().nullable(),
	web_search_type: z.string().nullable(),
	prompt_tokens: z.string().nullable(),
	completion_tokens: z.string().nullable(),
	total_tokens: z.string().nullable(),
	reasoning_tokens: z.string().nullable(),
	cached_tokens: z.string().nullable(),
	cache_write_tokens: z.string().nullable(),
	input_cost: z.number().nullable(),
	output_cost: z.number().nullable(),
	cached_input_cost: z.number().nullable(),
	cache_write_input_cost: z.number().nullable(),
	estimated_cost: z.boolean().nullable(),
	error_details: z
		.object({
			statusCode: z.number(),
			statusText: z.string(),
			responseText: z.string(),
			cause: z.string().optional(),
		})
		.nullable(),
	trace_id: z.string().nullable(),
	unified_finish_reason: z.string().nullable(),
	source: z.string().nullable(),
});

export async function acquireLock(key: string): Promise<boolean> {
	return (await acquireLease(key)) !== null;
}

/** Takes the lock and returns its row id, the owner token; null when held. */
export async function acquireLease(key: string): Promise<string | null> {
	// eslint-disable-next-line no-mixed-operators
	const lockExpiry = new Date(Date.now() - LOCK_DURATION_MINUTES * 60 * 1000);

	try {
		return await db.transaction(async (tx) => {
			// First, delete any expired locks with the same key
			await tx
				.delete(tables.lock)
				.where(
					and(eq(tables.lock.key, key), lt(tables.lock.updatedAt, lockExpiry)),
				);

			// Then try to insert the new lock
			try {
				const [lease] = await tx
					.insert(tables.lock)
					.values({ key })
					.returning({ id: tables.lock.id });
				return lease.id;
			} catch (insertError) {
				// If the insert failed due to a unique constraint violation within the transaction,
				// another process holds the lock - throw a special error to be caught outside
				const actualError = (insertError as any)?.cause ?? insertError;
				if (hasErrorCode(actualError) && actualError.code === "23505") {
					throw new Error("LOCK_EXISTS");
				}
				throw insertError;
			}
		});
	} catch (error) {
		// If we threw our special error, the lock is held
		if (error instanceof Error && error.message === "LOCK_EXISTS") {
			return null;
		}
		// Re-throw unexpected errors so they can be handled upstream
		throw error;
	}
}

async function releaseLock(key: string): Promise<void> {
	await db.delete(tables.lock).where(eq(tables.lock.key, key));
}

/** A pass outlived the lock TTL and another worker took its lease over. */
export class LeaseLostError extends Error {}

/** Refreshes the lease; throws `LeaseLostError` once another worker holds it. */
async function assertLeaseHeld(id: string, job: string): Promise<void> {
	if (!(await touchLease(id))) {
		throw new LeaseLostError(`${job} lease lost to another worker`);
	}
}

async function recordAutoTopUpFailure(org: {
	id: string;
	paymentFailureCount: number | null;
	paymentFailureStartedAt: Date | null;
}): Promise<void> {
	await db
		.update(tables.organization)
		.set({
			paymentFailureCount: (org.paymentFailureCount ?? 0) + 1,
			lastPaymentFailureAt: new Date(),
			paymentFailureStartedAt: org.paymentFailureStartedAt ?? new Date(),
		})
		.where(eq(tables.organization.id, org.id));
}

// DevPass orgs have no payment_method table rows; their card lives on the
// Stripe subscription (or the customer default). Like /dev-plans/topup, a
// subscription card is charged under the customer the subscription renews
// against, which can be an older duplicate customer of the org.
async function resolveDevPassStripePaymentMethod(org: {
	id: string;
	devPlanStripeSubscriptionId: string | null;
	stripeCustomerId: string | null;
}): Promise<{ paymentMethodId: string; customerId: string | null } | null> {
	if (org.devPlanStripeSubscriptionId) {
		try {
			const subscription = await getStripe().subscriptions.retrieve(
				org.devPlanStripeSubscriptionId,
			);
			const pm = subscription.default_payment_method;
			const id = typeof pm === "string" ? pm : (pm?.id ?? null);
			const customer = subscription.customer;
			const customerId =
				typeof customer === "string" ? customer : (customer?.id ?? null);
			if (id) {
				return { paymentMethodId: id, customerId };
			}
		} catch (err) {
			logger.warn(
				`Could not read DevPass subscription payment method for organization ${org.id}`,
				{ error: err instanceof Error ? err.message : String(err) },
			);
		}
	}
	if (org.stripeCustomerId) {
		try {
			const customer = await getStripe().customers.retrieve(
				org.stripeCustomerId,
			);
			if (!customer.deleted) {
				const pm = customer.invoice_settings?.default_payment_method;
				const id = typeof pm === "string" ? pm : (pm?.id ?? null);
				return id
					? { paymentMethodId: id, customerId: org.stripeCustomerId }
					: null;
			}
		} catch (err) {
			logger.warn(
				`Could not read DevPass customer payment method for organization ${org.id}`,
				{ error: err instanceof Error ? err.message : String(err) },
			);
		}
	}
	return null;
}

/**
 * Whether auto top-up will actually refill this org. Enabled alone is not
 * enough: risk-flagged and DevPass-without-PAYG orgs are skipped by
 * `processAutoTopUp`, and an org in payment-failure backoff may never get
 * charged before it runs dry.
 */
export function isAutoTopUpEffective(org: {
	autoTopUpEnabled: boolean;
	riskFlagged?: boolean | null;
	kind?: string | null;
	devPlanPaygEnabled?: boolean | null;
	paymentFailureStartedAt?: Date | null;
}): boolean {
	if (!org.autoTopUpEnabled) {
		return false;
	}
	if (org.riskFlagged) {
		return false;
	}
	if (org.kind === "devpass" && !org.devPlanPaygEnabled) {
		return false;
	}
	return !org.paymentFailureStartedAt;
}

export async function processAutoTopUp(): Promise<void> {
	// A lease, not a plain lock: a pass makes several Stripe calls per org and
	// can outlast the lock TTL, and a second replica taking over must never
	// charge an org this pass is still charging.
	const leaseId = await acquireLease(AUTO_TOPUP_LOCK_KEY);
	if (!leaseId) {
		return;
	}

	try {
		const filteredOrgs = await db
			.select()
			.from(organization)
			.where(
				and(
					eq(organization.autoTopUpEnabled, true),
					// Deleted and inactive orgs keep their settings but must never be
					// charged.
					eq(organization.status, "active"),
					// An organization flagged as high risk cannot buy credits manually, so
					// it must not keep charging a card automatically either.
					eq(organization.riskFlagged, false),
					// DevPass orgs can only spend credits with the pay-as-you-go
					// overflow opt-in; without it auto-reload would buy credits the
					// org cannot use.
					or(
						ne(organization.kind, "devpass"),
						eq(organization.devPlanPaygEnabled, true),
					),
					sql`${organization.credits} < coalesce(${organization.autoTopUpThreshold}, 10)`,
				),
			);

		for (const org of filteredOrgs) {
			if (isStopRequested()) {
				break;
			}
			await assertLeaseHeld(leaseId, "Auto top-up");
			try {
				// Check if there's a recent pending transaction
				const recentTransaction = await db.query.transaction.findFirst({
					where: {
						organizationId: {
							eq: org.id,
						},
						type: {
							eq: "credit_topup",
						},
					},
					orderBy: {
						createdAt: "desc",
					},
				});

				// Check for pending transaction within 1 hour
				if (recentTransaction) {
					// eslint-disable-next-line no-mixed-operators
					const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
					if (
						recentTransaction.createdAt > oneHourAgo &&
						recentTransaction.status === "pending"
					) {
						logger.info(
							`Skipping auto top-up for organization ${org.id}: pending transaction exists`,
						);
						continue;
					}
				}

				if (
					org.paymentFailureStartedAt &&
					Date.now() - org.paymentFailureStartedAt.getTime() >=
						AUTO_TOPUP_DISABLE_AFTER_MS
				) {
					const auditActor =
						(await db.query.userOrganization.findFirst({
							where: {
								organizationId: {
									eq: org.id,
								},
								role: {
									eq: "owner",
								},
							},
						})) ??
						(await db.query.userOrganization.findFirst({
							where: {
								organizationId: {
									eq: org.id,
								},
							},
						}));

					const previousFailureStartedAt = org.paymentFailureStartedAt;
					const previousLastPaymentFailureAt = org.lastPaymentFailureAt;
					const previousFailureCount = org.paymentFailureCount ?? 0;

					await db
						.update(tables.organization)
						.set({
							autoTopUpEnabled: false,
							paymentFailureCount: 0,
							lastPaymentFailureAt: null,
							paymentFailureStartedAt: null,
						})
						.where(eq(tables.organization.id, org.id));

					if (auditActor) {
						await db.insert(tables.auditLog).values({
							organizationId: org.id,
							userId: auditActor.userId,
							action: "payment.auto_topup.disable",
							resourceType: "organization",
							resourceId: org.id,
							metadata: {
								automatic: true,
								reason: "payment_failures_exceeded_7_days",
								changes: {
									autoTopUpEnabled: {
										old: true,
										new: false,
									},
								},
								paymentFailureCount: previousFailureCount,
								paymentFailureStartedAt: previousFailureStartedAt.toISOString(),
								lastPaymentFailureAt:
									previousLastPaymentFailureAt?.toISOString() ?? null,
							},
						});
					}

					logger.warn(
						`Disabled auto top-up for organization ${org.id} after ${AUTO_TOPUP_DISABLE_AFTER_DAYS} days of payment failures`,
					);
					continue;
				}

				// Check for exponential backoff based on payment failure count
				// Backoff intervals: 1h, 2h, 4h, 8h, 16h, 24h (capped)
				if (org.lastPaymentFailureAt && (org.paymentFailureCount ?? 0) > 0) {
					const failureCount = org.paymentFailureCount ?? 0;
					const baseBackoffHours = 1;
					const maxBackoffHours = 24;
					const backoffHours = Math.min(
						baseBackoffHours * Math.pow(2, failureCount - 1),
						maxBackoffHours,
					);
					const backoffMs = backoffHours * 60 * 60 * 1000;
					const nextRetryTime = new Date(
						org.lastPaymentFailureAt.getTime() + backoffMs,
					);

					if (new Date() < nextRetryTime) {
						logger.info(
							`Skipping auto top-up for organization ${org.id}: in backoff period (${failureCount} failures, next retry at ${nextRetryTime.toISOString()})`,
						);
						continue;
					}
				}

				const defaultPaymentMethod = await db.query.paymentMethod.findFirst({
					where: {
						organizationId: {
							eq: org.id,
						},
						isDefault: {
							eq: true,
						},
					},
				});

				// DevPass orgs keep their card as the Stripe subscription/customer
				// default rather than in the payment_method table, so fall back to
				// it — the same card the manual /dev-plans/topup route charges.
				let stripePaymentMethodId =
					defaultPaymentMethod?.stripePaymentMethodId ?? null;
				let chargeCustomerId = org.stripeCustomerId;
				if (!stripePaymentMethodId && org.kind === "devpass") {
					const devPassPaymentMethod =
						await resolveDevPassStripePaymentMethod(org);
					stripePaymentMethodId = devPassPaymentMethod?.paymentMethodId ?? null;
					chargeCustomerId =
						devPassPaymentMethod?.customerId ?? org.stripeCustomerId;
				}

				if (!stripePaymentMethodId) {
					logger.info(
						`No default payment method for organization ${org.id}, skipping auto top-up`,
					);
					continue;
				}

				const topUpAmount = Number(org.autoTopUpAmount ?? "10");

				if (!isCreditTopUpAmountInRange(topUpAmount)) {
					logger.error(
						`Skipping auto top-up for organization ${org.id}: invalid amount ${org.autoTopUpAmount}`,
					);
					continue;
				}

				// Get the first user associated with this organization for email metadata
				const orgUser = await db.query.userOrganization.findFirst({
					where: {
						organizationId: {
							eq: org.id,
						},
					},
					with: {
						user: true,
					},
				});

				let isInternational = false;
				try {
					const stripePaymentMethod = await getStripe().paymentMethods.retrieve(
						stripePaymentMethodId,
					);

					const paymentMethodCustomer =
						typeof stripePaymentMethod.customer === "string"
							? stripePaymentMethod.customer
							: (stripePaymentMethod.customer?.id ?? null);

					// A payment method can only be charged against the customer it
					// is attached to; a mismatch (e.g. from a historical duplicate
					// Stripe customer) would be rejected on every attempt, so track
					// the failure for backoff/auto-disable instead of charging.
					if (!chargeCustomerId || paymentMethodCustomer !== chargeCustomerId) {
						logger.error(
							`Default payment method ${stripePaymentMethodId} for organization ${org.id} is attached to Stripe customer ${paymentMethodCustomer}, but the expected Stripe customer is ${chargeCustomerId}; skipping auto top-up`,
						);
						await recordAutoTopUpFailure(org);
						continue;
					}

					const country = stripePaymentMethod.card?.country;
					isInternational = Boolean(country) && country !== "US";
				} catch (err) {
					logger.error(
						`Failed to retrieve payment method ${stripePaymentMethodId} for organization ${org.id}; skipping auto top-up cycle to avoid undercharging international cards`,
						err as Error,
					);
					continue;
				}

				const feeBreakdown = calculateFees({
					amount: topUpAmount,
					isInternational,
				});

				// The org row was read once at the start of the pass, and the
				// payment-method resolution above makes network calls — the user
				// may have switched auto-reload (or DevPass PAYG overflow) off in
				// the meantime. Re-read and re-authorize immediately before money
				// moves: a charge that loses this check stops before the pending
				// transaction and PaymentIntent are ever created. The residual
				// window is the Stripe call itself, which a settings write cannot
				// revoke.
				const freshOrg = await db.query.organization.findFirst({
					where: {
						id: {
							eq: org.id,
						},
					},
				});
				if (
					!freshOrg ||
					!freshOrg.autoTopUpEnabled ||
					freshOrg.riskFlagged ||
					freshOrg.status !== "active" ||
					(freshOrg.kind === "devpass" && !freshOrg.devPlanPaygEnabled) ||
					Number(freshOrg.credits || 0) >=
						Number(freshOrg.autoTopUpThreshold ?? 10)
				) {
					logger.info(
						`Skipping auto top-up for organization ${org.id}: settings changed mid-pass`,
					);
					continue;
				}

				// The Stripe lookups above can be slow; confirm no other replica
				// took the pass over before this one creates a charge.
				await assertLeaseHeld(leaseId, "Auto top-up");

				// Tier-based top-up velocity cap. Reserving covers the gap between
				// this check and the pending insert below: a concurrent manual
				// top-up in that window would otherwise see neither a reservation
				// nor the pending row and both could pass. On a cap hit just skip
				// (the blocked attempt released its own reservation) — the next
				// cycle re-checks once the window rolls, so auto-reload resumes by
				// itself.
				const velocity = await checkAndReserveTopUp({
					org: freshOrg,
					amountUsd: feeBreakdown.totalAmount,
				});
				if (!velocity.allowed) {
					logger.info(
						`Skipping auto top-up for organization ${org.id}: top-up velocity cap reached`,
						{
							capUsd: velocity.capUsd,
							usedUsd: velocity.usedUsd,
							attemptedUsd: feeBreakdown.totalAmount,
						},
					);
					continue;
				}

				// Claim the top-up by inserting its pending transaction before
				// creating the payment intent. The claim is serialized per org and
				// re-checks the pending row and balance, so a pass that stalled past
				// the lease TTL loses to the replica that took over instead of
				// charging the org a second time.
				let pendingTransaction;
				try {
					pendingTransaction = await db.transaction(async (tx) => {
						await tx.execute(
							sql`SELECT pg_advisory_xact_lock(hashtext(${`auto-topup-claim:${org.id}`}))`,
						);
						const latestTopUp = await tx.query.transaction.findFirst({
							where: {
								organizationId: { eq: org.id },
								type: { eq: "credit_topup" },
							},
							orderBy: { createdAt: "desc" },
						});
						const current = await tx.query.organization.findFirst({
							where: { id: { eq: org.id } },
						});
						if (
							(latestTopUp?.status === "pending" &&
								latestTopUp.createdAt.getTime() >
									Date.now() - PENDING_TOP_UP_WINDOW_MS) ||
							!current ||
							Number(current.credits || 0) >=
								Number(current.autoTopUpThreshold ?? 10)
						) {
							return undefined;
						}
						const [inserted] = await tx
							.insert(tables.transaction)
							.values({
								organizationId: org.id,
								type: "credit_topup",
								creditAmount: feeBreakdown.baseAmount.toString(),
								amount: feeBreakdown.totalAmount.toString(),
								currency: "USD",
								status: "pending",
								description: `Auto top-up for ${topUpAmount} USD (total: ${feeBreakdown.totalAmount} including fees)`,
							})
							.returning();
						return inserted;
					});
				} finally {
					// The pending row now counts in the gate's DB window sum, so the
					// bridging reservation must go either way (kept on success it
					// would double-count; kept on failure it would leak headroom).
					await releaseTopUpReservation(org.id, feeBreakdown.totalAmount);
				}
				if (!pendingTransaction) {
					logger.info(
						`Skipping auto top-up for organization ${org.id}: another pass already topped it up`,
					);
					continue;
				}

				logger.info(
					`Created pending transaction ${pendingTransaction.id} for organization ${org.id}`,
				);

				try {
					const paymentIntent = await getStripe().paymentIntents.create({
						amount: Math.round(feeBreakdown.totalAmount * 100),
						currency: "usd",
						description: `Auto top-up for ${topUpAmount} USD (total: ${feeBreakdown.totalAmount} including fees)`,
						payment_method: stripePaymentMethodId,
						customer: chargeCustomerId,
						confirm: true,
						off_session: true,
						metadata: {
							organizationId: org.id,
							type: "credit_topup",
							autoTopUp: "true",
							transactionId: pendingTransaction.id,
							baseAmount: feeBreakdown.baseAmount.toString(),
							platformFee: feeBreakdown.platformFee.toString(),
							internationalFee: feeBreakdown.internationalFee.toString(),
							totalAmount: feeBreakdown.totalAmount.toString(),
							isInternational: isInternational.toString(),
							...(orgUser?.user?.email && { userEmail: orgUser.user.email }),
						},
					});

					// Update transaction with Stripe payment intent ID
					await db
						.update(tables.transaction)
						.set({
							stripePaymentIntentId: paymentIntent.id,
							description: `Auto top-up for ${topUpAmount} USD (total: ${feeBreakdown.totalAmount} including fees)`,
						})
						.where(eq(tables.transaction.id, pendingTransaction.id));

					if (paymentIntent.status === "succeeded") {
						logger.info(
							`Auto top-up payment intent succeeded immediately for organization ${org.id}: $${topUpAmount}`,
						);
						// Note: The webhook will handle updating the transaction status and adding credits
					} else if (paymentIntent.status === "requires_action") {
						logger.info(
							`Auto top-up requires action for organization ${org.id}: ${paymentIntent.status}`,
						);
					} else {
						logger.error(
							`Auto top-up payment intent failed for organization ${org.id}: ${paymentIntent.status}`,
						);
						// Mark transaction as failed
						await db
							.update(tables.transaction)
							.set({
								status: "failed",
								description: `Auto top-up failed: ${paymentIntent.status}`,
							})
							.where(eq(tables.transaction.id, pendingTransaction.id));
					}
				} catch (stripeError) {
					const errObj =
						stripeError instanceof Error
							? stripeError
							: new Error(String(stripeError));
					// Card declines (insufficient funds, generic_decline, expired
					// cards, etc.) are an expected outcome of an off-session auto
					// top-up, not a server error, so log them at warn level to avoid
					// noisy error alerts.
					if (stripeError instanceof Stripe.errors.StripeCardError) {
						logger.warn(
							`Auto top-up card declined for organization ${org.id}`,
							errObj,
						);
					} else {
						logger.error(`Stripe error for organization ${org.id}`, errObj);
					}
					// A rejected paymentIntents.create never produces a
					// payment_intent.payment_failed webhook (unlike card declines),
					// so record the failure here or backoff/auto-disable never
					// engage and the same doomed charge retries every cycle.
					if (stripeError instanceof Stripe.errors.StripeInvalidRequestError) {
						await recordAutoTopUpFailure(org);
					}
					// Mark transaction as failed
					await db
						.update(tables.transaction)
						.set({
							status: "failed",
							description: `Auto top-up failed: ${stripeError instanceof Error ? stripeError.message : "Unknown error"}`,
						})
						.where(eq(tables.transaction.id, pendingTransaction.id));
				}
			} catch (error) {
				if (error instanceof LeaseLostError) {
					throw error;
				}
				logger.error(
					`Error processing auto top-up for organization ${org.id}`,
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		}
	} finally {
		await releaseLease(leaseId);
	}
}

// Held organizations' expired rows stay pending at the old end of
// log_data_retention_pending_idx. Every pending row older than this cursor
// belongs to one of `held`, so batches start from it instead of rescanning
// them. Reset whenever the held set changes and hourly, so a row SKIP LOCKED
// passed over is retried within the hour.
let logRetentionCursor: {
	held: string;
	createdAt: string;
	since: number;
} | null = null;
let errorDetailsBackfillCursor: {
	held: string;
	createdAt: string;
	since: number;
} | null = null;
const LOG_RETENTION_CURSOR_MAX_AGE_MS = 60 * 60 * 1000;
const ERROR_DETAILS_BACKFILL_MAX_BATCHES_PER_RUN = 100;

export function resetLogRetentionCursor(): void {
	logRetentionCursor = null;
	errorDetailsBackfillCursor = null;
}

export async function cleanupExpiredLogData(): Promise<void> {
	// Check if data retention cleanup is enabled
	if (process.env.ENABLE_DATA_RETENTION_CLEANUP !== "true") {
		logger.info(
			"Data retention cleanup is disabled. Set ENABLE_DATA_RETENTION_CLEANUP=true to enable.",
		);
		return;
	}

	const lockAcquired = await acquireLock(DATA_RETENTION_LOCK_KEY);
	if (!lockAcquired) {
		return;
	}

	try {
		logger.info("Starting data retention cleanup...");

		const CLEANUP_BATCH_SIZE = 10000;
		const cutoffDate = getLogRetentionCutoff();
		const heldOrganizationIds = await getLegalHoldOrganizationIds();
		const held = [...heldOrganizationIds].sort().join(",");
		const cursorAgeMs = logRetentionCursor
			? Date.now() - logRetentionCursor.since
			: 0;
		if (
			!held ||
			logRetentionCursor?.held !== held ||
			cursorAgeMs > LOG_RETENTION_CURSOR_MAX_AGE_MS
		) {
			logRetentionCursor = null;
		}

		let totalCleaned = 0;

		// Process all organizations in batches (no plan distinction)
		let hasMoreRecords = true;
		while (hasMoreRecords && !isStopRequested()) {
			const batch = await db.transaction(async (tx) => {
				// Hint the planner to prefer index scans for this transaction.
				// Without this, PostgreSQL's default random_page_cost=4 causes it to
				// choose a sequential scan over the partial index, even though the index
				// is far more efficient (scanning ~500 rows vs ~11.5M rows).
				// SET LOCAL resets automatically when the transaction commits.
				await tx.execute(sql`SET LOCAL random_page_cost = 1.1`);

				// Find IDs of records to clean up (with LIMIT for batching)
				// IMPORTANT: Use raw SQL for the boolean condition to match the partial index exactly
				// (parameterized values like $20 prevent PostgreSQL from using partial indexes)
				// ORDER BY created_at forces the partial index. Without it the planner
				// assumes the two predicates are independent, expects many matches, and
				// picks a seq scan that "stops early" — but pending rows are all recent
				// (apart from held ones, which the cursor skips), so it reads the whole
				// heap and finds almost nothing.
				const cursor = logRetentionCursor?.createdAt;
				const recordsToClean = await tx
					.select({
						id: log.id,
						// Text keeps microseconds; a JS Date would truncate them.
						createdAt: sql<string>`${log.createdAt}::text`,
					})
					.from(log)
					.where(
						and(
							lt(log.createdAt, cutoffDate),
							cursor
								? sql`${log.createdAt} >= ${cursor}::timestamp`
								: undefined,
							sql`${log.dataRetentionCleanedUp} = false`,
							excludeLegalHoldOrganizations(
								log.organizationId,
								heldOrganizationIds,
							),
							// Skips holds placed after the snapshot, so their rows cannot
							// fill every batch and keep the loop from progressing.
							organizationNotOnLegalHold(log.organizationId),
						),
					)
					.orderBy(log.createdAt)
					.limit(CLEANUP_BATCH_SIZE)
					.for("update", { skipLocked: true });

				if (recordsToClean.length === 0) {
					return { count: 0, last: undefined };
				}

				const idsToClean = recordsToClean.map((r) => r.id);

				// Clean up the batch
				await tx
					.update(log)
					.set({
						messages: null,
						content: null,
						reasoningContent: null,
						tools: null,
						toolChoice: null,
						toolResults: null,
						customHeaders: null,
						rawRequest: null,
						rawResponse: null,
						upstreamRequest: null,
						upstreamResponse: null,
						userAgent: null,
						gatewayContentFilterResponse: null,
						responsesApiData: null,
						routingMetadata: null,
						errorDetails: null,
						internalErrorDetails: null,
						dataRetentionCleanedUp: true,
					})
					// Use `= ANY($1)` with a single array parameter instead of
					// `inArray()`, which expands to `IN ($1, $2, ...)` with a
					// variable number of binds per batch. A varying placeholder
					// count makes pg_stat_statements fingerprint every batch size
					// as a distinct query, so one logical operation shows up as
					// thousands of individual queries. The array form keeps the
					// query text constant.
					.where(
						and(
							sql`${log.id} = ANY(${sql.param(idsToClean)}::text[])`,
							// A hold placed after the snapshot above still applies.
							organizationNotOnLegalHold(log.organizationId),
						),
					);

				return {
					count: recordsToClean.length,
					last: recordsToClean[recordsToClean.length - 1].createdAt,
				};
			});
			const batchResult = batch.count;
			if (held && batch.last) {
				logRetentionCursor = {
					held,
					createdAt: batch.last,
					since: logRetentionCursor?.since ?? Date.now(),
				};
			}

			totalCleaned += batchResult;

			if (batchResult < CLEANUP_BATCH_SIZE) {
				hasMoreRecords = false;
			}

			if (batchResult > 0) {
				logger.info(`Cleaned up ${batchResult} logs in batch`);
			}
		}

		if (totalCleaned > 0) {
			logger.info(
				`Total cleaned up verbose data from ${totalCleaned} logs (older than ${LOG_RETENTION_DAYS} days)`,
			);
		}

		// Backfill: rows already cleaned before error details were included.
		const backfillCursorAgeMs = errorDetailsBackfillCursor
			? Date.now() - errorDetailsBackfillCursor.since
			: 0;
		if (
			!held ||
			errorDetailsBackfillCursor?.held !== held ||
			backfillCursorAgeMs > LOG_RETENTION_CURSOR_MAX_AGE_MS
		) {
			errorDetailsBackfillCursor = null;
		}

		let hasMoreErrorDetails = true;
		let totalErrorDetailsCleaned = 0;
		let backfillBatches = 0;
		while (
			hasMoreErrorDetails &&
			!isStopRequested() &&
			backfillBatches < ERROR_DETAILS_BACKFILL_MAX_BATCHES_PER_RUN
		) {
			const batch = await db.transaction(async (tx) => {
				await tx.execute(sql`SET LOCAL random_page_cost = 1.1`);

				const cursor = errorDetailsBackfillCursor?.createdAt;
				const recordsToClean = await tx
					.select({
						id: log.id,
						createdAt: sql<string>`${log.createdAt}::text`,
					})
					.from(log)
					.where(
						and(
							lt(log.createdAt, cutoffDate),
							cursor
								? sql`${log.createdAt} >= ${cursor}::timestamp`
								: undefined,
							sql`${log.dataRetentionCleanedUp} = true`,
							or(
								isNotNull(log.errorDetails),
								isNotNull(log.internalErrorDetails),
							),
							excludeLegalHoldOrganizations(
								log.organizationId,
								heldOrganizationIds,
							),
							organizationNotOnLegalHold(log.organizationId),
						),
					)
					.orderBy(log.createdAt)
					.limit(CLEANUP_BATCH_SIZE)
					.for("update", { skipLocked: true });

				if (recordsToClean.length === 0) {
					return { count: 0, last: undefined };
				}

				const idsToClean = recordsToClean.map((r) => r.id);
				await tx
					.update(log)
					.set({
						errorDetails: null,
						internalErrorDetails: null,
					})
					.where(
						and(
							sql`${log.id} = ANY(${sql.param(idsToClean)}::text[])`,
							organizationNotOnLegalHold(log.organizationId),
						),
					);

				return {
					count: recordsToClean.length,
					last: recordsToClean[recordsToClean.length - 1].createdAt,
				};
			});

			totalErrorDetailsCleaned += batch.count;
			backfillBatches++;
			if (held && batch.last) {
				errorDetailsBackfillCursor = {
					held,
					createdAt: batch.last,
					since: errorDetailsBackfillCursor?.since ?? Date.now(),
				};
			}
			if (batch.count < CLEANUP_BATCH_SIZE) {
				hasMoreErrorDetails = false;
			}
			if (batch.count > 0) {
				logger.info(
					`Cleaned up error details from ${batch.count} logs in batch`,
				);
			}
		}

		if (totalErrorDetailsCleaned > 0) {
			logger.info(
				`Total cleaned up error details from ${totalErrorDetailsCleaned} logs (older than ${LOG_RETENTION_DAYS} days)`,
			);
		}

		logger.info("Data retention cleanup completed successfully");
	} catch (error) {
		logger.error(
			"Error during data retention cleanup",
			error instanceof Error ? error : new Error(String(error)),
		);
	} finally {
		await releaseLock(DATA_RETENTION_LOCK_KEY);
	}
}

// Delete minute-level model/mapping history rows older than the retention
// window. These tables gain one row per active model (and per mapping) every
// minute and otherwise grow unbounded. The hourly rollups
// (model_history_hourly, model_provider_mapping_history_hourly) are kept
// forever and now serve every window beyond 24h (7d/30d/90d public stats), so
// the only readers of the minute tables are short windows (<=24h). 30 days
// leaves a comfortable buffer over the largest minute-level reader.
const MODEL_HISTORY_CLEANUP_BATCH_SIZE = 10000;
// Cap the work per run (per table) so a single cleanup reliably finishes well
// within the lock TTL (LOCK_DURATION_MINUTES), even on a large initial backlog.
// The loop runs hourly, so any remaining rows are drained over subsequent runs.
// At steady state (~640 rows/min across both tables, i.e. a handful of batches
// per hour) this cap is never approached; it only bounds the initial backlog
// drain. Each table gets its own budget so neither starves the other.
const MODEL_HISTORY_MAX_BATCHES_PER_RUN = 50;

async function cleanupModelHistoryTable(
	table: typeof tables.modelHistory | typeof tables.modelProviderMappingHistory,
	cutoffDate: Date,
	maxBatches: number,
): Promise<{ deleted: number; batches: number }> {
	let totalDeleted = 0;
	let batches = 0;
	let hasMoreRecords = true;

	while (hasMoreRecords && batches < maxBatches && !isStopRequested()) {
		const batchDeleted = await db.transaction(async (tx) => {
			// Prefer the minuteTimestamp index over a sequential scan; SET LOCAL
			// resets automatically when the transaction commits.
			await tx.execute(sql`SET LOCAL random_page_cost = 1.1`);

			const recordsToDelete = await tx
				.select({ id: table.id })
				.from(table)
				.where(lt(table.minuteTimestamp, cutoffDate))
				.limit(MODEL_HISTORY_CLEANUP_BATCH_SIZE)
				.for("update", { skipLocked: true });

			if (recordsToDelete.length === 0) {
				return 0;
			}

			const idsToDelete = recordsToDelete.map((r) => r.id);

			// Use `= ANY($1)` with a single array param instead of inArray()'s
			// variable-length `IN (...)`, so pg_stat_statements fingerprints
			// every batch identically.
			await tx
				.delete(table)
				.where(sql`${table.id} = ANY(${sql.param(idsToDelete)}::text[])`);

			return recordsToDelete.length;
		});

		totalDeleted += batchDeleted;
		batches++;

		if (batchDeleted < MODEL_HISTORY_CLEANUP_BATCH_SIZE) {
			hasMoreRecords = false;
		}
	}

	return { deleted: totalDeleted, batches };
}

export async function cleanupExpiredModelHistory(): Promise<void> {
	if (process.env.ENABLE_DATA_RETENTION_CLEANUP !== "true") {
		return;
	}

	const lockAcquired = await acquireLock(MODEL_HISTORY_RETENTION_LOCK_KEY);
	if (!lockAcquired) {
		return;
	}

	try {
		logger.info("Starting model history retention cleanup...");

		const cutoffDate = getModelHistoryRetentionCutoff();

		const mapping = await cleanupModelHistoryTable(
			tables.modelProviderMappingHistory,
			cutoffDate,
			MODEL_HISTORY_MAX_BATCHES_PER_RUN,
		);
		const model = await cleanupModelHistoryTable(
			tables.modelHistory,
			cutoffDate,
			MODEL_HISTORY_MAX_BATCHES_PER_RUN,
		);

		const mappingDeleted = mapping.deleted;
		const modelDeleted = model.deleted;

		if (mappingDeleted > 0 || modelDeleted > 0) {
			logger.info(
				`Model history retention cleanup deleted ${mappingDeleted} model_provider_mapping_history and ${modelDeleted} model_history rows (older than ${MODEL_HISTORY_RETENTION_DAYS} days)`,
			);
		}

		await db
			.delete(tables.aggregationProgress)
			.where(
				and(
					eq(tables.aggregationProgress.job, "minute-usage"),
					lt(tables.aggregationProgress.bucketTimestamp, cutoffDate),
				),
			);
		await db
			.delete(tables.aggregationProgress)
			.where(
				and(
					inArray(tables.aggregationProgress.job, [
						"routing",
						"content-filter",
					]),
					lt(
						tables.aggregationProgress.bucketTimestamp,
						getLogRetentionCutoff(),
					),
				),
			);

		logger.info("Model history retention cleanup completed successfully");
	} catch (error) {
		logger.error(
			"Error during model history retention cleanup",
			error instanceof Error ? error : new Error(String(error)),
		);
	} finally {
		await releaseLock(MODEL_HISTORY_RETENTION_LOCK_KEY);
	}
}

export async function batchProcessLogs(): Promise<number> {
	const lockAcquired = await acquireLock(CREDIT_PROCESSING_LOCK_KEY);
	if (!lockAcquired) {
		return 0;
	}

	let processedCount = 0;
	const deductedOrgIds: string[] = [];
	const changedOrgIds = new Set<string>();
	// Provider keys (BYOK or managed) whose accumulated usage crossed their
	// spend limit this batch — deactivated after the transaction commits.
	let overLimitProviderKeyIds: string[] = [];
	// LLM SDK: wallets that crossed below the low-balance threshold this
	// batch — webhooks are enqueued after the transaction commits.
	const walletLowBalanceEvents: Array<{
		projectId: string;
		walletId: string;
		endCustomerId: string;
		balance: string;
	}> = [];
	// Settled in Redis after the transaction commits.
	const walletSettlements: Array<Parameters<typeof settleWalletSpend>> = [];

	try {
		// Only batches that actually commit count toward processedCount, so a
		// rolled-back transaction leaves it at 0 and the loop backs off instead
		// of hot-looping on a failing batch.
		processedCount = await db.transaction(async (tx) => {
			// Get unprocessed logs with row-level locking to prevent concurrent processing
			const rows = await tx
				.select({
					id: log.id,
					created_at: log.createdAt,
					request_id: log.requestId,
					organization_id: log.organizationId,
					project_id: log.projectId,
					cost: log.cost,
					billing_cost: log.billingCost,
					cached: log.cached,
					api_key_id: log.apiKeyId,
					provider_key_id: log.providerKeyId,
					end_user_session_id: log.endUserSessionId,
					end_customer_wallet_id: log.endCustomerWalletId,
					project_mode: tables.project.mode,
					used_mode: log.usedMode,
					duration: log.duration,
					requested_model: shortLogColumns.requestedModel,
					requested_provider: log.requestedProvider,
					used_model: log.usedModel,
					used_model_mapping: shortLogColumns.usedModelMapping,
					used_provider: log.usedProvider,
					response_size: log.responseSize,
					hasError: log.hasError,
					data_storage_cost: log.dataStorageCost,
					web_search_cost: log.webSearchCost,
					web_search_type: log.webSearchType,
					prompt_tokens: log.promptTokens,
					completion_tokens: log.completionTokens,
					total_tokens: log.totalTokens,
					reasoning_tokens: log.reasoningTokens,
					cached_tokens: log.cachedTokens,
					cache_write_tokens: log.cacheWriteTokens,
					input_cost: log.inputCost,
					output_cost: log.outputCost,
					cached_input_cost: log.cachedInputCost,
					cache_write_input_cost: log.cacheWriteInputCost,
					estimated_cost: log.estimatedCost,
					error_details: shortLogColumns.errorDetails,
					trace_id: log.traceId,
					unified_finish_reason: log.unifiedFinishReason,
					source: log.source,
				})
				.from(log)
				.leftJoin(tables.project, eq(tables.project.id, log.projectId))
				.where(sql`${log.processedAt} IS NULL`)
				.orderBy(sql`${log.createdAt} ASC`)
				.limit(CREDIT_BATCH_SIZE)
				.for("update", { of: [log], skipLocked: true });
			const unprocessedLogs = { rows };

			if (unprocessedLogs.rows.length === 0) {
				return 0;
			}

			logger.info(
				`Processing ${unprocessedLogs.rows.length} logs for credit deduction and API key usage`,
			);

			// Group logs by organization and api key to calculate total costs.
			// We split per-org costs into a chat bucket and a default bucket so
			// the deduction step below can prefer chat-plan credits for requests
			// originating from Lounge (matching how users mentally account for
			// their plans), and dev-plan credits everywhere else.
			// Use Decimal.js to avoid floating point rounding errors.
			interface OrgCostBuckets {
				chat: Decimal;
				other: Decimal;
				chatPremium: Decimal;
				otherPremium: Decimal;
			}
			const orgCosts = new Map<string, OrgCostBuckets>();
			const apiKeyEvents = new Map<string, ApiKeyUsageEvent[]>();
			const endUserSessionEvents = new Map<string, ApiKeyUsageEvent[]>();
			const logIds: string[] = [];
			// LLM SDK: end-user wallet costs are accumulated separately and
			// debited from wallet.balance (not organization.credits). Keyed by
			// walletId; the first logId per wallet links the usage_debit
			// ledger row back to a gateway log.
			const walletCosts = new Map<string, Decimal>();
			const walletPremiumCosts = new Map<string, Decimal>();
			const walletLogIds = new Map<string, string[]>();
			const addOrgCost = (
				orgId: string,
				bucket: "chat" | "other",
				amount: Decimal,
				premium: boolean,
			) => {
				const existing = orgCosts.get(orgId) ?? {
					chat: new Decimal(0),
					other: new Decimal(0),
					chatPremium: new Decimal(0),
					otherPremium: new Decimal(0),
				};
				existing[bucket] = existing[bucket].plus(amount);
				if (premium) {
					const premiumBucket =
						bucket === "chat" ? "chatPremium" : "otherPremium";
					existing[premiumBucket] = existing[premiumBucket].plus(amount);
				}
				orgCosts.set(orgId, existing);
			};
			// Upstream provider spend attributed per provider_key row (BYOK and
			// managed alike). Uses the raw `cost` column — what the credential
			// spends at the provider — not billingCost, which carries plan/margin
			// adjustments on what the org pays us.
			const providerKeyCosts = new Map<string, Decimal>();

			// Accepts both the current and the pre-move Lounge host: logs written
			// before the domain move are still queued here, and rewriting them is
			// not an option.
			const isChatSource = isLoungeSource;

			// Classify each distinct model once per batch at public prices, the
			// same classification the gateway's premium gate uses.
			const batchModelIds = new Set(
				rows.flatMap((r) =>
					r.used_model ? [usedModelBaseId(r.used_model)] : [],
				),
			);
			const premiumModelIds = new Set(
				(
					await Promise.all(
						[...batchModelIds].map(async (modelId) =>
							(await isPremiumModelAfterDiscounts(modelId)) ? modelId : null,
						),
					)
				).filter((modelId) => modelId !== null),
			);

			for (const raw of unprocessedLogs.rows) {
				const row = schema.parse(raw);

				logProcessEvent({
					logId: row.id,
					createdAt: row.created_at,
					requestId: row.request_id,
					organizationId: row.organization_id,
					projectId: row.project_id,
					cost: row.cost,
					inputCost: row.input_cost,
					outputCost: row.output_cost,
					cachedInputCost: row.cached_input_cost,
					cacheWriteInputCost: row.cache_write_input_cost,
					estimatedCost: row.estimated_cost,
					hasError: row.hasError,
					cached: row.cached,
					apiKeyId: row.api_key_id,
					endUserSessionId: row.end_user_session_id,
					projectMode: row.project_mode,
					usedMode: row.used_mode,
					duration: row.duration,
					requestedModel: row.requested_model,
					requestedProvider: row.requested_provider,
					usedModel: row.used_model,
					usedModelMapping: row.used_model_mapping,
					usedProvider: row.used_provider,
					responseSize: row.response_size,
					promptTokens: row.prompt_tokens,
					completionTokens: row.completion_tokens,
					totalTokens: row.total_tokens,
					reasoningTokens: row.reasoning_tokens,
					cachedTokens: row.cached_tokens,
					cacheWriteTokens: row.cache_write_tokens,
					errorDetails: row.error_details,
					traceId: row.trace_id,
					unifiedFinishReason: row.unified_finish_reason,
				});

				// Cached responses never hit the upstream, so they don't spend
				// against the credential. Runs before the wallet `continue` below so
				// end-user-wallet traffic still attributes provider spend.
				if (
					row.provider_key_id &&
					row.cost !== null &&
					row.cost > 0 &&
					!row.cached
				) {
					// A gateway-run search is paid to the search engine, not spent on
					// the provider key.
					const keySpend = isGatewayWebSearch(row.web_search_type)
						? Decimal.max(
								0,
								new Decimal(row.cost).minus(row.web_search_cost ?? 0),
							)
						: new Decimal(row.cost);
					providerKeyCosts.set(
						row.provider_key_id,
						(providerKeyCosts.get(row.provider_key_id) ?? new Decimal(0)).plus(
							keySpend,
						),
					);
				}

				const sourceBucket = isChatSource(row.source) ? "chat" : "other";

				const addToBucket = (amount: Decimal, premium: boolean) =>
					addOrgCost(row.organization_id, sourceBucket, amount, premium);

				// Data retention storage is billed separately from inference (log.cost
				// never includes it), so it is deducted from org credits for every
				// mode: credits, api-keys (BYOK) and wallet-backed end-user traffic
				// alike — and also when inference itself was free or zeroed (e.g.
				// unbilled refusals keep their storage cost).
				if (row.data_storage_cost) {
					const storageCost = new Decimal(row.data_storage_cost);
					if (storageCost.greaterThan(0)) {
						addToBucket(storageCost, false);
					}
				}

				// A gateway-run web search runs on the platform's search account,
				// so BYOK (api-keys) rows still pay for it from credits, like
				// storage. Credits-mode rows already carry it in their cost.
				if (
					row.used_mode === "api-keys" &&
					!row.cached &&
					row.web_search_cost &&
					isGatewayWebSearch(row.web_search_type)
				) {
					const searchCost = new Decimal(row.web_search_cost);
					if (searchCost.greaterThan(0)) {
						addToBucket(searchCost, false);
					}
				}

				// Prefer the exact decimal billingCost (realtime and other
				// decimal-billed rows) over the legacy float cost column.
				const effectiveCost =
					row.billing_cost !== null
						? new Decimal(row.billing_cost)
						: row.cost !== null
							? new Decimal(row.cost)
							: null;

				if (effectiveCost && effectiveCost.greaterThan(0) && !row.cached) {
					const apiKeyCost = effectiveCost;
					const premium = Boolean(
						row.used_model &&
						premiumModelIds.has(usedModelBaseId(row.used_model)),
					);
					const usageEvent = {
						cost: apiKeyCost,
						createdAt: row.created_at,
					};
					if (row.end_user_session_id) {
						const existingEvents =
							endUserSessionEvents.get(row.end_user_session_id) ?? [];
						existingEvents.push(usageEvent);
						endUserSessionEvents.set(row.end_user_session_id, existingEvents);
					} else {
						const existingEvents = apiKeyEvents.get(row.api_key_id) ?? [];
						existingEvents.push(usageEvent);
						apiKeyEvents.set(row.api_key_id, existingEvents);
					}

					// LLM SDK: end-user session traffic debits the wallet, not
					// the developer's org credits. Always full-cost (credits mode).
					if (row.end_customer_wallet_id) {
						const currentWalletCost =
							walletCosts.get(row.end_customer_wallet_id) ?? new Decimal(0);
						walletCosts.set(
							row.end_customer_wallet_id,
							currentWalletCost.plus(apiKeyCost),
						);
						if (premium) {
							walletPremiumCosts.set(
								row.end_customer_wallet_id,
								(
									walletPremiumCosts.get(row.end_customer_wallet_id) ??
									new Decimal(0)
								).plus(apiKeyCost),
							);
						}
						walletLogIds.set(row.end_customer_wallet_id, [
							...(walletLogIds.get(row.end_customer_wallet_id) ?? []),
							row.id,
						]);
						logIds.push(row.id);
						continue;
					}

					// Inference cost: credits mode deducts the full cost from org
					// credits; api-keys mode pays the provider directly (BYOK), so
					// only the storage cost above is billed.
					if (row.used_mode === "credits") {
						addToBucket(apiKeyCost, premium);
					}
				}

				logIds.push(row.id);
			}

			// LLM SDK: debit end-user wallets and append usage_debit ledger rows.
			// A wallet never goes below zero: what it cannot cover joins its
			// organization's costs, so this runs before those are deducted.
			// Every path locks the organization before the wallet. NO KEY UPDATE
			// lets other transactions insert rows that reference the organization.
			const debitedWalletIds = Array.from(walletCosts.keys());
			const cappedOrgIds = new Set<string>();
			const walletVideoIds = new Map<string | null, string[]>();
			if (debitedWalletIds.length > 0) {
				const owners = await tx
					.select({
						id: organization.id,
						kind: organization.kind,
						plan: organization.plan,
					})
					.from(organization)
					.where(
						inArray(
							organization.id,
							tx
								.select({ id: tables.wallet.organizationId })
								.from(tables.wallet)
								.where(inArray(tables.wallet.id, debitedWalletIds)),
						),
					)
					.orderBy(organization.id)
					.for("no key update");
				for (const owner of owners.filter(isCappedOrg)) {
					cappedOrgIds.add(owner.id);
				}
				// The debit below replaces what finished videos still held.
				const videos = await tx
					.update(tables.videoJob)
					.set({
						upstreamCreateResponse: sql`${tables.videoJob.upstreamCreateResponse} - ${VIDEO_WALLET_DEBIT_PENDING_KEY}::text`,
					})
					.where(
						inArray(tables.videoJob.logId, [...walletLogIds.values()].flat()),
					)
					.returning({
						id: tables.videoJob.id,
						walletId: tables.videoJob.endCustomerWalletId,
					});
				for (const { id, walletId } of videos) {
					walletVideoIds.set(walletId, [
						...(walletVideoIds.get(walletId) ?? []),
						id,
					]);
				}
			}
			for (const [walletId, totalCost] of walletCosts.entries()) {
				if (!totalCost.greaterThan(0)) {
					continue;
				}
				const [lockedWallet] = await tx
					.select()
					.from(tables.wallet)
					.where(eq(tables.wallet.id, walletId))
					.for("no key update");

				if (!lockedWallet) {
					logger.warn(
						`Wallet ${walletId} not found while debiting end-user usage`,
					);
					continue;
				}

				const prevBalance = new Decimal(lockedWallet.balance);
				const walletCost = Decimal.min(totalCost, Decimal.max(0, prevBalance));
				const shortfall = totalCost.minus(walletCost);
				if (shortfall.greaterThan(0)) {
					// Like a plan pool, the wallet pays for premium usage first.
					const premiumShortfall = Decimal.max(
						0,
						(walletPremiumCosts.get(walletId) ?? new Decimal(0)).minus(
							walletCost,
						),
					);
					const regularShortfall = shortfall.minus(premiumShortfall);
					const orgId = lockedWallet.organizationId;
					addOrgCost(orgId, "other", premiumShortfall, true);
					addOrgCost(orgId, "other", regularShortfall, false);
					logger.info("Charged a wallet shortfall to the organization", {
						walletId,
						organizationId: lockedWallet.organizationId,
						shortfall: shortfall.toString(),
					});
				}
				const settlement: Parameters<typeof settleWalletSpend> = [
					{ walletId, organizationId: lockedWallet.organizationId },
					{
						logIds: walletLogIds.get(walletId) ?? [],
						videoIds: walletVideoIds.get(walletId),
					},
					shortfall,
					lockedWallet,
				];
				if (cappedOrgIds.has(lockedWallet.organizationId)) {
					walletSettlements.push(settlement);
				}
				if (!walletCost.greaterThan(0)) {
					continue;
				}

				const newBalance = prevBalance.minus(walletCost);
				[settlement[3]] = await tx
					.update(tables.wallet)
					.set({ balance: newBalance.toString() })
					.where(eq(tables.wallet.id, walletId))
					.returning({
						balance: tables.wallet.balance,
						updatedAt: tables.wallet.updatedAt,
					});

				// Emit a single low-balance event on the downward crossing.
				if (
					prevBalance.greaterThanOrEqualTo(WALLET_LOW_BALANCE_THRESHOLD) &&
					newBalance.lessThan(WALLET_LOW_BALANCE_THRESHOLD)
				) {
					walletLowBalanceEvents.push({
						projectId: lockedWallet.projectId,
						walletId,
						endCustomerId: lockedWallet.endCustomerId,
						balance: newBalance.toString(),
					});
				}

				await tx.insert(tables.walletLedger).values({
					walletId,
					endCustomerId: lockedWallet.endCustomerId,
					organizationId: lockedWallet.organizationId,
					type: "usage_debit",
					amount: walletCost.negated().toString(),
					balanceAfter: newBalance.toString(),
					gatewayLogId: walletLogIds.get(walletId)?.[0] ?? null,
					description: "AI usage",
				});

				logger.debug(
					`Debited ${walletCost.toString()} from end-user wallet ${walletId}`,
				);
			}

			// Batch update organization credits within the same transaction.
			// Also calculate referral earnings (1% of spent credits).
			//
			// Deduction order is source-aware:
			//   • Lounge requests → chat plan → dev plan → regular
			//   • everything else → dev plan → chat plan → regular
			// The non-preferred plan acts as a fallback if the preferred plan's
			// cycle credits are exhausted, so a single org with both plans gets
			// the same total spend ceiling regardless of source.
			const referralEarnings = new Map<string, Decimal>();

			interface PlanPool {
				kind: "chat" | "dev";
				remaining: Decimal;
				premiumCreditsUsed?: Decimal;
				premiumWeekStart?: Date | null;
				dailyCreditsUsed?: Decimal;
				dayStart?: Date | null;
			}

			const deductFromPlanPool = async (
				orgId: string,
				pool: PlanPool,
				amount: Decimal,
				premiumAmount: Decimal,
			) => {
				const amountStr = amount.toString();
				if (pool.kind === "chat") {
					await tx
						.update(organization)
						.set({
							chatPlanCreditsUsed: sql`${organization.chatPlanCreditsUsed} + ${amountStr}`,
						})
						.where(eq(organization.id, orgId));
					logger.debug(
						`Deducted ${amountStr} chat plan credits from organization ${orgId}`,
					);
				} else {
					const weekExpired = isPremiumWeekExpired(pool.premiumWeekStart);
					const now = new Date();
					const premiumAmountStr = premiumAmount.toString();
					// Daily pacing window: every pool debit counts, all models. An
					// expired window restarts from this debit.
					const dayExpired = isDailyWindowExpired(pool.dayStart);
					const dailySet = dayExpired
						? { devPlanDailyCreditsUsed: amountStr, devPlanDayStart: now }
						: {
								devPlanDailyCreditsUsed: sql`${organization.devPlanDailyCreditsUsed} + ${amountStr}`,
							};
					pool.dailyCreditsUsed = dayExpired
						? amount
						: (pool.dailyCreditsUsed ?? new Decimal(0)).plus(amount);
					if (dayExpired) {
						pool.dayStart = now;
					}

					if (premiumAmount.greaterThan(0)) {
						if (weekExpired) {
							await tx
								.update(organization)
								.set({
									devPlanCreditsUsed: sql`${organization.devPlanCreditsUsed} + ${amountStr}`,
									...dailySet,
									devPlanPremiumCreditsUsed: premiumAmountStr,
									devPlanPremiumWeekStart: now,
								})
								.where(eq(organization.id, orgId));
							pool.premiumCreditsUsed = premiumAmount;
							pool.premiumWeekStart = now;
						} else {
							await tx
								.update(organization)
								.set({
									devPlanCreditsUsed: sql`${organization.devPlanCreditsUsed} + ${amountStr}`,
									...dailySet,
									devPlanPremiumCreditsUsed: sql`${organization.devPlanPremiumCreditsUsed} + ${premiumAmountStr}`,
								})
								.where(eq(organization.id, orgId));
							pool.premiumCreditsUsed = (
								pool.premiumCreditsUsed ?? new Decimal(0)
							).plus(premiumAmount);
						}
					} else if (weekExpired && pool.premiumWeekStart) {
						await tx
							.update(organization)
							.set({
								devPlanCreditsUsed: sql`${organization.devPlanCreditsUsed} + ${amountStr}`,
								...dailySet,
								devPlanPremiumCreditsUsed: "0",
								devPlanPremiumWeekStart: now,
							})
							.where(eq(organization.id, orgId));
						pool.premiumCreditsUsed = new Decimal(0);
						pool.premiumWeekStart = now;
					} else {
						await tx
							.update(organization)
							.set({
								devPlanCreditsUsed: sql`${organization.devPlanCreditsUsed} + ${amountStr}`,
								...dailySet,
							})
							.where(eq(organization.id, orgId));
					}
					logger.debug(
						`Deducted ${amountStr} dev plan credits from organization ${orgId}`,
					);
				}
				pool.remaining = pool.remaining.minus(amount);
			};

			// Whether a referred organization has real money behind its usage: a
			// plan, or net (refunds subtracted) paid credit purchases.
			const hasPaidForUsage = async (
				referredOrg: typeof organization.$inferSelect,
			): Promise<boolean> => {
				if (referredOrg.devPlan !== "none" || referredOrg.chatPlan !== "none") {
					return true;
				}
				const [paid] = await tx
					.select({
						total: sql<string>`coalesce(sum(${tables.transaction.creditAmount}), 0)`,
					})
					.from(tables.transaction)
					.where(
						and(
							eq(tables.transaction.organizationId, referredOrg.id),
							eq(tables.transaction.status, "completed"),
							inArray(tables.transaction.type, [
								"credit_topup",
								"credit_manual_payment",
								"credit_refund",
							]),
						),
					);
				return new Decimal(paid?.total ?? "0").greaterThan(0);
			};

			for (const [orgId, buckets] of orgCosts.entries()) {
				const totalCost = buckets.chat.plus(buckets.other);
				if (totalCost.lessThanOrEqualTo(0)) {
					continue;
				}

				changedOrgIds.add(orgId);

				const org = await tx.query.organization.findFirst({
					where: { id: { eq: orgId } },
				});

				const chatPool: PlanPool | null =
					org && org.chatPlan !== "none"
						? {
								kind: "chat",
								remaining: new Decimal(org.chatPlanCreditsLimit || "0").minus(
									new Decimal(org.chatPlanCreditsUsed || "0"),
								),
							}
						: null;

				const devPool: PlanPool | null =
					org && org.devPlan !== "none"
						? {
								kind: "dev",
								remaining: new Decimal(org.devPlanCreditsLimit || "0").minus(
									new Decimal(org.devPlanCreditsUsed || "0"),
								),
								premiumCreditsUsed: new Decimal(
									org.devPlanPremiumCreditsUsed || "0",
								),
								premiumWeekStart: org.devPlanPremiumWeekStart,
								dailyCreditsUsed: new Decimal(
									org.devPlanDailyCreditsUsed || "0",
								),
								dayStart: org.devPlanDayStart,
							}
						: null;

				const drainBucket = async (
					bucketCost: Decimal,
					premiumCost: Decimal,
					preferred: PlanPool | null,
					fallback: PlanPool | null,
				): Promise<{ remaining: Decimal; remainingPremium: Decimal }> => {
					let remaining = bucketCost;
					let remainingPremium = premiumCost;
					// With PAYG overflow enabled, premium spend past the weekly
					// fair-use allowance must not consume the plan pools: the gateway
					// admits those requests on the strength of the credits balance, so
					// the excess is held out of the pool drain here and falls through
					// to the regular-credits remainder below. Without this the cap
					// would stop limiting anything — over-cap premium would just keep
					// draining the monthly pool.
					// Scoped to buckets whose spend is the dev pool's to pay (its own
					// bucket, or any bucket when there is no chat pool) — a dual-plan
					// org's chat-sourced premium keeps draining the chat pool as before.
					let premiumOverflow = new Decimal(0);
					if (
						org?.devPlanPaygEnabled &&
						devPool &&
						(preferred === devPool || !chatPool) &&
						remainingPremium.greaterThan(0)
					) {
						const allowanceLeft = new Decimal(
							getRemainingPremiumWeeklyAllowance(
								org.devPlan as DevPlanTier,
								org.devPlanCreditsLimit,
								devPool.premiumCreditsUsed?.toNumber() ?? 0,
								devPool.premiumWeekStart,
							),
						);
						premiumOverflow = Decimal.max(
							0,
							remainingPremium.minus(allowanceLeft),
						);
						remaining = remaining.minus(premiumOverflow);
						remainingPremium = remainingPremium.minus(premiumOverflow);
					}
					// The daily pacing allowance limits the plan pool the same way:
					// with overflow opted in, pool spend past today's allowance is
					// held out of the drain and billed to the credits balance. It
					// applies to whatever can reach the dev pool: the whole bucket
					// when the dev pool is preferred, otherwise only what the
					// preferred chat pool cannot cover.
					let dailyOverflow = new Decimal(0);
					if (org?.devPlanPaygEnabled && devPool) {
						const devPoolBound =
							preferred === devPool || !chatPool
								? remaining
								: Decimal.max(
										0,
										remaining.minus(Decimal.max(0, chatPool.remaining)),
									);
						const dailyLeft = new Decimal(
							getRemainingDailyAllowance(
								org.devPlan as DevPlanTier,
								org.devPlanCreditsLimit,
								devPool.dailyCreditsUsed?.toNumber() ?? 0,
								devPool.dayStart,
							),
						);
						dailyOverflow = Decimal.max(0, devPoolBound.minus(dailyLeft));
						remaining = remaining.minus(dailyOverflow);
						remainingPremium = Decimal.min(remainingPremium, remaining);
					}
					for (const pool of [preferred, fallback]) {
						if (!pool || remaining.lessThanOrEqualTo(0)) {
							continue;
						}
						if (pool.remaining.lessThanOrEqualTo(0)) {
							continue;
						}
						const take = Decimal.min(remaining, pool.remaining);
						const premiumTake =
							pool.kind === "dev"
								? Decimal.min(remainingPremium, take)
								: new Decimal(0);
						await deductFromPlanPool(orgId, pool, take, premiumTake);
						remaining = remaining.minus(take);
						// The chat pool pays for other usage first, then for premium.
						remainingPremium = Decimal.min(
							remainingPremium.minus(premiumTake),
							remaining,
						);
					}
					return {
						remaining: remaining.plus(premiumOverflow).plus(dailyOverflow),
						remainingPremium,
					};
				};

				const fromChat = buckets.chat.greaterThan(0)
					? await drainBucket(
							buckets.chat,
							buckets.chatPremium,
							chatPool,
							devPool,
						)
					: { remaining: new Decimal(0), remainingPremium: new Decimal(0) };

				const fromOther = buckets.other.greaterThan(0)
					? await drainBucket(
							buckets.other,
							buckets.otherPremium,
							devPool,
							chatPool,
						)
					: { remaining: new Decimal(0), remainingPremium: new Decimal(0) };

				const remainingCost = fromChat.remaining.plus(fromOther.remaining);

				// A dev-plan org that has not opted into pay-as-you-go overflow
				// cannot spend its `credits` balance: getAvailableCredits zeroes
				// that pool, so the gateway rejects the request rather than
				// billing it. Draining `credits` here would therefore charge a
				// balance the org was never allowed to use — silently eating an
				// admin gift, or pushing an empty balance negative so a later
				// top-up first pays off phantom debt. The overshoot exists
				// because requests admitted while the pool still had room can
				// collectively cost more than was left, so keep it on the plan
				// pool: usage stays accounted for and the allowance stays the
				// hard cap the plan promises.
				const plannedOverflowOnly =
					org && org.devPlan !== "none" && !org.devPlanPaygEnabled;

				// Regular credits that a positive balance covered; only the debit
				// below sets it (a plan-pool overshoot is never paid for).
				let creditsCovered = new Decimal(0);

				if (remainingCost.greaterThan(0) && plannedOverflowOnly && devPool) {
					await deductFromPlanPool(
						orgId,
						devPool,
						remainingCost,
						fromChat.remainingPremium.plus(fromOther.remainingPremium),
					);
					logger.debug(
						`Kept ${remainingCost.toString()} on the dev plan pool for organization ${orgId} (pay-as-you-go overflow disabled)`,
					);
				} else if (remainingCost.greaterThan(0)) {
					const costStr = remainingCost.toString();
					const [debited] = await tx
						.update(organization)
						.set({
							credits: sql`${organization.credits} - ${costStr}`,
						})
						.where(eq(organization.id, orgId))
						.returning({
							credits: organization.credits,
							// A credit alert to re-arm: fired or pending (claimed), at or below
							// the balance this debit started from. Same statement, so
							// orgs without thresholds pay no extra round trip.
							rearmCreditAlerts: sql<boolean>`exists (select 1 from ${alertTable} where ${alertTable.organizationId} = ${organization.id} and ${alertTable.threshold} <= ${organization.credits} + ${costStr}::numeric and (${alertTable.firedAt} is not null or ${alertTable.pendingBalance} is not null))`,
						});

					// Re-armed inside the debit's transaction, so it is ordered with
					// every other debit of this organization by the row lock.
					if (debited?.rearmCreditAlerts) {
						await tx
							.update(alertTable)
							.set({
								firedAt: null,
								pendingBalance: null,
								epoch: sql`${alertTable.epoch} + 1`,
							})
							.where(
								and(
									eq(alertTable.organizationId, orgId),
									lte(
										alertTable.threshold,
										new Decimal(debited.credits || "0")
											.plus(remainingCost)
											.toString(),
									),
									or(
										isNotNull(alertTable.firedAt),
										// A claim always sets pendingBalance; a dead worker's
										// leftover claimedAt must not re-arm on every debit.
										isNotNull(alertTable.pendingBalance),
									),
								),
							);
					}

					// The part of this debit a positive balance actually covered,
					// derived from the row the debit left rather than the earlier
					// unlocked read, so a concurrent write cannot inflate it.
					if (debited) {
						creditsCovered = Decimal.min(
							remainingCost,
							Decimal.max(
								0,
								new Decimal(debited.credits || "0").plus(remainingCost),
							),
						);
					}

					deductedOrgIds.push(orgId);

					logger.debug(
						`Deducted ${costStr} regular credits from organization ${orgId}`,
					);
				}

				// 1% referral earnings, but only on spend the referred org actually
				// paid for: what its plan pools covered plus regular credits up to
				// the positive balance it held. Usage that pushes a balance negative
				// or overshoots a plan cap was never paid, and an org without any
				// paid top-up or plan earns its referrer nothing — otherwise a
				// referrer farms credits off free or unpaid traffic.
				const referral = await tx.query.referral.findFirst({
					where: {
						referredOrganizationId: { eq: orgId },
					},
				});

				const planCovered = Decimal.max(0, totalCost.minus(remainingCost));
				const paidCost = planCovered.plus(creditsCovered);

				if (
					referral &&
					org &&
					org.status === "active" &&
					paidCost.greaterThan(0) &&
					(await hasPaidForUsage(org))
				) {
					const earnings = paidCost.times(0.01);
					const currentEarnings =
						referralEarnings.get(referral.referrerOrganizationId) ??
						new Decimal(0);
					referralEarnings.set(
						referral.referrerOrganizationId,
						currentEarnings.plus(earnings),
					);
				}
			}

			// deductedOrgIds is populated inside the loop above — only orgs
			// with actual regular-credit deductions are included.

			// Apply referral earnings to referrer organizations
			for (const [referrerOrgId, earnings] of referralEarnings.entries()) {
				if (earnings.greaterThan(0)) {
					// A blocked or high-risk referrer keeps nothing: credits it
					// earned would otherwise stop the admin block (positive balance).
					const referrer = await tx.query.organization.findFirst({
						where: { id: { eq: referrerOrgId } },
						columns: { status: true, riskFlagged: true },
					});
					if (
						!referrer ||
						referrer.status !== "active" ||
						referrer.riskFlagged
					) {
						logger.info(
							`Skipped referral earnings for inactive or flagged organization ${referrerOrgId}`,
						);
						continue;
					}
					const earningsStr = earnings.toString();
					await tx
						.update(organization)
						.set({
							credits: sql`${organization.credits} + ${earningsStr}`,
							referralEarnings: sql`${organization.referralEarnings} + ${earningsStr}`,
						})
						.where(eq(organization.id, referrerOrgId));
					changedOrgIds.add(referrerOrgId);

					logger.info(
						`Added ${earningsStr} referral credits to organization ${referrerOrgId}`,
					);
				}
			}

			// Batch update API key usage within the same transaction.
			// Period windows are replayed from each log's event time so delayed
			// processing does not shift usage across recurring-limit boundaries.
			const apiKeyIds = Array.from(apiKeyEvents.keys());
			if (apiKeyIds.length > 0) {
				const apiKeyRecords = await tx.query.apiKey.findMany({
					columns: {
						id: true,
						currentPeriodStartedAt: true,
						currentPeriodUsage: true,
						periodUsageLimit: true,
						periodUsageDurationValue: true,
						periodUsageDurationUnit: true,
					},
					where: {
						id: {
							in: apiKeyIds,
						},
					},
				});
				const apiKeyRecordsById = new Map(
					apiKeyRecords.map((record) => [record.id, record]),
				);

				for (const [apiKeyId, events] of apiKeyEvents.entries()) {
					const apiKeyRecord = apiKeyRecordsById.get(apiKeyId);
					if (!apiKeyRecord) {
						logger.warn(
							`Skipping usage update for missing API key ${apiKeyId}`,
						);
						continue;
					}

					const usageUpdate = buildApiKeyUsageUpdate(apiKeyRecord, events);
					const costStr = usageUpdate.totalUsageCost.toString();

					await tx
						.update(apiKey)
						.set({
							usage: sql`${apiKey.usage} + ${costStr}`,
							...(usageUpdate.hasPeriodUsageUpdate && {
								currentPeriodUsage: usageUpdate.currentPeriodUsage,
								currentPeriodStartedAt: usageUpdate.currentPeriodStartedAt,
							}),
						})
						.where(eq(apiKey.id, apiKeyId));

					logger.debug(`Added ${costStr} usage to API key ${apiKeyId}`);
				}
			}

			// Batch update end-user session usage separately from the hidden
			// aggregate API key. This keeps API-key stats low-cardinality while
			// preserving session max-spend and period-limit enforcement.
			const endUserSessionIds = Array.from(endUserSessionEvents.keys());
			if (endUserSessionIds.length > 0) {
				const sessionRecords = await tx.query.endUserSession.findMany({
					columns: {
						id: true,
						currentPeriodStartedAt: true,
						currentPeriodUsage: true,
						periodUsageLimit: true,
						periodUsageDurationValue: true,
						periodUsageDurationUnit: true,
					},
					where: {
						id: {
							in: endUserSessionIds,
						},
					},
				});
				const sessionRecordsById = new Map(
					sessionRecords.map((record) => [record.id, record]),
				);

				for (const [sessionId, events] of endUserSessionEvents.entries()) {
					const sessionRecord = sessionRecordsById.get(sessionId);
					if (!sessionRecord) {
						logger.warn(
							`Skipping usage update for missing end-user session ${sessionId}`,
						);
						continue;
					}

					const usageUpdate = buildApiKeyUsageUpdate(sessionRecord, events);
					const costStr = usageUpdate.totalUsageCost.toString();

					await tx
						.update(tables.endUserSession)
						.set({
							usage: sql`${tables.endUserSession.usage} + ${costStr}`,
							...(usageUpdate.hasPeriodUsageUpdate && {
								currentPeriodUsage: usageUpdate.currentPeriodUsage,
								currentPeriodStartedAt: usageUpdate.currentPeriodStartedAt,
							}),
						})
						.where(eq(tables.endUserSession.id, sessionId));

					logger.debug(
						`Added ${costStr} usage to end-user session ${sessionId}`,
					);
				}
			}

			// Accumulate upstream spend per provider key. Plain (uncached) writes
			// on purpose: nothing hot-path reads `usage`, and invalidating the
			// provider_key read cache every batch would hammer the database.
			if (providerKeyCosts.size > 0) {
				for (const [providerKeyId, keyCost] of providerKeyCosts.entries()) {
					const costStr = keyCost.toString();
					await tx
						.update(tables.providerKey)
						.set({
							usage: sql`${tables.providerKey.usage} + ${costStr}`,
						})
						.where(eq(tables.providerKey.id, providerKeyId));
				}

				// Detect keys that crossed their spend limit; the status flip
				// happens after commit so it can go through the cache-invalidating
				// client without holding the batch transaction open.
				const overLimitKeys = await tx
					.select({ id: tables.providerKey.id })
					.from(tables.providerKey)
					.where(
						and(
							inArray(tables.providerKey.id, [...providerKeyCosts.keys()]),
							inArray(tables.providerKey.status, [...SPEND_FUSE_STATUSES]),
							isNotNull(tables.providerKey.usageLimit),
							sql`${tables.providerKey.usage} >= ${tables.providerKey.usageLimit}`,
						),
					);
				overLimitProviderKeyIds = overLimitKeys.map((key) => key.id);
			}

			// Mark all logs as processed within the same transaction.
			// `= ANY($1)` keeps the query text constant across batch sizes; see
			// the data-retention cleanup above for why this matters.
			await tx
				.update(log)
				.set({
					processedAt: new Date(),
				})
				.where(sql`${log.id} = ANY(${sql.param(logIds)}::text[])`);

			logger.debug(`Marked ${logIds.length} logs as processed`);

			return unprocessedLogs.rows.length;
		});

		const settledOrgIds = Array.from(changedOrgIds);
		void publishCreditChanges(settledOrgIds);
		await Promise.all(
			walletSettlements.map(async (args) => await settleWalletSpend(...args)),
		);
		await invalidateOrganizationsCache(settledOrgIds);

		// Auto-deactivate provider keys that hit their spend limit. Goes through
		// cdb so the gateway's provider_key read cache and SWR mirrors are
		// invalidated and the key drops out of rotation promptly — and only runs
		// when a key actually crossed, so the 5s batch loop never busts the
		// cache on quiet batches. The predicate is repeated to stay idempotent
		// and to respect a limit raised between commit and flip. If the process
		// dies in between, the key's next attributed batch re-detects it.
		if (overLimitProviderKeyIds.length > 0) {
			const deactivated = await cdb
				.update(tables.providerKey)
				// A key pending deletion only serves pinned conversations; past its
				// cap it is torn down at once rather than parked as inactive.
				.set({
					status: sql`CASE WHEN ${tables.providerKey.status} = 'pending_deletion' THEN 'deleted' ELSE 'inactive' END`,
				})
				.where(
					and(
						inArray(tables.providerKey.id, overLimitProviderKeyIds),
						inArray(tables.providerKey.status, [...SPEND_FUSE_STATUSES]),
						isNotNull(tables.providerKey.usageLimit),
						sql`${tables.providerKey.usage} >= ${tables.providerKey.usageLimit}`,
					),
				)
				.returning({
					id: tables.providerKey.id,
					provider: tables.providerKey.provider,
					managed: tables.providerKey.managed,
					organizationId: tables.providerKey.organizationId,
					usage: tables.providerKey.usage,
					usageLimit: tables.providerKey.usageLimit,
				});
			for (const key of deactivated) {
				logger.info("Provider key auto-deactivated: spend limit reached", {
					providerKeyId: key.id,
					provider: key.provider,
					managed: key.managed,
					organizationId: key.organizationId,
					usage: key.usage,
					usageLimit: key.usageLimit,
				});
			}
		}

		// Async low-balance alert check (outside transaction, non-blocking)
		if (deductedOrgIds.length > 0) {
			trackBalanceAlertCheck(checkLowBalanceAlerts(deductedOrgIds));
		}

		// LLM SDK: enqueue end-user wallet low-balance webhooks (best-effort).
		for (const ev of walletLowBalanceEvents) {
			try {
				await enqueueWebhookDeliveries({
					projectId: ev.projectId,
					eventType: "wallet.low_balance",
					data: {
						walletId: ev.walletId,
						endCustomerId: ev.endCustomerId,
						balance: ev.balance,
						threshold: WALLET_LOW_BALANCE_THRESHOLD,
					},
				});
			} catch (err) {
				logger.warn("Failed to enqueue wallet.low_balance webhook", {
					walletId: ev.walletId,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
	} catch (error) {
		logger.error(
			"Error processing batch credit deductions",
			error instanceof Error ? error : new Error(String(error)),
		);
	} finally {
		await releaseLock(CREDIT_PROCESSING_LOCK_KEY);
	}

	return processedCount;
}

const pendingBalanceAlertChecks = new Set<Promise<void>>();

function trackBalanceAlertCheck(check: Promise<void>): void {
	pendingBalanceAlertChecks.add(check);
	void check.finally(() => pendingBalanceAlertChecks.delete(check));
}

/** Resolves once every balance alert check started so far has settled. */
export async function flushBalanceAlertChecks(): Promise<void> {
	await Promise.all(pendingBalanceAlertChecks);
}

/**
 * Runs after credits are deducted. Dollar thresholds load with the
 * organization row (one query); a due one is sent from its stored state, so a
 * check that fails or never runs is caught up by the next debit's. An
 * organization with thresholds gets those instead of the percentage alerts.
 */
export async function checkLowBalanceAlerts(orgIds: string[]): Promise<void> {
	try {
		const orgs = await db.query.organization.findMany({
			where: { id: { in: orgIds } },
			with: { creditBalanceAlerts: true },
		});

		for (const org of orgs) {
			try {
				if (org.creditBalanceAlerts.length > 0) {
					await processCreditThresholdAlerts(org, org.creditBalanceAlerts);
					continue;
				}

				// The whole point of these emails is "top up / enable auto-reload";
				// an org whose auto top-up will refill it does not need either.
				if (isAutoTopUpEffective(org)) {
					continue;
				}

				const lastTopUp = Number(org.lastTopUpAmount ?? 0);
				if (lastTopUp <= 0) {
					continue;
				}

				const currentBalance = Number(org.credits ?? 0);
				const ratio = currentBalance / lastTopUp;

				if (ratio < 0.2) {
					await enqueueLowBalanceEmail(org, "low_balance_20", currentBalance);
				}

				if (ratio < 0.05) {
					await enqueueLowBalanceEmail(org, "low_balance_5", currentBalance);
				}
			} catch (error) {
				logger.error(
					`Error checking low balance alerts for org ${org.id}`,
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		}
	} catch (error) {
		logger.error(
			"Error checking low balance alerts",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

async function enqueueLowBalanceEmail(
	org: { id: string; plan: string },
	emailType: "low_balance_20" | "low_balance_5",
	currentBalance: number,
): Promise<void> {
	const organizationId = org.id;
	const email = await resolveVerifiedOrgRecipient(organizationId);
	if (!email) {
		return;
	}

	// Check if already sent for this cycle (without inserting yet)
	const existing = await db.query.followUpEmail.findFirst({
		where: {
			organizationId: { eq: organizationId },
			emailType: { eq: emailType },
		},
	});

	if (existing) {
		return;
	}

	// Checked before the dry-run log and the dedup insert so a suppressed
	// recipient never burns this cycle's slot or emits a "sent" event.
	if (!(await canSendFollowUp(email, "credit_alerts"))) {
		logger.info("Low balance alert skipped for ineligible recipient", {
			emailType,
			organizationId,
		});
		return;
	}

	const threshold = emailType === "low_balance_20" ? "20" : "5";

	if (process.env.EMAIL_FOLLOW_UPS !== "true") {
		logger.info("Low balance alert (dry run)", {
			kind: "low_balance_alert",
			emailType,
			organizationId,
			to: email,
			currentBalance,
			threshold,
		});
		return;
	}

	// Send first, then persist dedup record on success
	await sendLowBalanceEmail({
		to: email,
		currentBalance,
		threshold,
		organizationId,
		invoiced: await paysOutsideStripe(org),
	});

	posthog.capture({
		distinctId: "organization",
		event: "low_balance_alert_sent",
		groups: { organization: organizationId },
		properties: { threshold, currentBalance, organization: organizationId },
	});

	// Persist dedup record after successful send
	await db
		.insert(tables.followUpEmail)
		.values({
			organizationId,
			emailType,
			sentTo: email,
		})
		.onConflictDoNothing();

	logger.info("Low balance alert sent", {
		emailType,
		organizationId,
		currentBalance,
		threshold,
	});
}

// Circuit breaker: skip queue consumption while postgres is known-down.
export const logInsertCircuit = {
	consecutiveFailures: 0,
	nextAttemptAt: 0,
};

// The latest log rows set aside on a day, without their payloads.
export const LOG_REFUSED_MAX_ROWS = 2_000;
// Set again on every push of that day, so no row outlives the log retention.
const LOG_REFUSED_TTL_SECONDS = (LOG_RETENTION_DAYS - 1) * 24 * 60 * 60;

export function logRefusedQueue(now = new Date()): string {
	return `${LOG_QUEUE}:refused:${now.toISOString().slice(0, 10)}`;
}

const LOG_INSERT_BACKOFF_BASE_MS = 1000;
const LOG_INSERT_BACKOFF_MAX_MS = 5 * 60 * 1000;

function recordLogInsertFailure(): void {
	logInsertCircuit.consecutiveFailures += 1;
	const backoff = Math.min(
		LOG_INSERT_BACKOFF_BASE_MS *
			Math.pow(2, logInsertCircuit.consecutiveFailures - 1),
		LOG_INSERT_BACKOFF_MAX_MS,
	);
	logInsertCircuit.nextAttemptAt = Date.now() + backoff;
	logger.warn(
		`Postgres log insertion failing; backing off for ${backoff}ms (consecutive failures: ${logInsertCircuit.consecutiveFailures})`,
	);
}

function recordLogInsertSuccess(): void {
	if (logInsertCircuit.consecutiveFailures > 0) {
		logger.info(
			`Postgres log insertion recovered after ${logInsertCircuit.consecutiveFailures} consecutive failures`,
		);
	}
	logInsertCircuit.consecutiveFailures = 0;
	logInsertCircuit.nextAttemptAt = 0;
}

// Records each row's queue-to-commit lag and returns a log-line suffix with
// the batch average and max.
function recordPersistLag(enqueuedAts: number[], persistedAt: number): string {
	if (enqueuedAts.length === 0) {
		return "";
	}
	let total = 0;
	let max = 0;
	for (const enqueuedAt of enqueuedAts) {
		const lagMs = Math.max(0, persistedAt - enqueuedAt);
		recordLogPersistLag(lagMs / 1000);
		total += lagMs;
		max = Math.max(max, lagMs);
	}
	return `, lag avg ${Math.round(total / enqueuedAts.length)}ms max ${max}ms`;
}

// An ack that fails leaves the batch in the processing list; the next claim
// redelivers it and ON CONFLICT (id) DO NOTHING skips the persisted rows.
async function ackLogBatch(consumerId: string): Promise<void> {
	try {
		await ackClaimed(LOG_QUEUE, consumerId);
	} catch (error) {
		logger.error(
			"Failed to ack log batch; it will be redelivered",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

async function setRefusedLogsAside(refused: RefusedLogRow[]): Promise<void> {
	if (refused.length === 0) {
		return;
	}
	for (const { row, code } of refused) {
		logger.error("Postgres refused a log row; setting it aside", {
			code,
			logId: row.id,
			organizationId: row.organizationId,
			cost: row.cost,
		});
	}
	const queue = logRefusedQueue();
	await redisClient
		.multi()
		.lpush(
			queue,
			...refused.map(({ row }) =>
				// JSON columns are not needed to bill the row, and may be its fault.
				JSON.stringify(stripRetentionSensitiveLogFields(row), (key, value) =>
					key !== "" && typeof value === "object" ? undefined : value,
				),
			),
		)
		.ltrim(queue, 0, LOG_REFUSED_MAX_ROWS - 1)
		.expire(queue, LOG_REFUSED_TTL_SECONDS)
		.exec();
}

const LOG_QUEUE_RECOVERY_INTERVAL_MS = 30_000;
let nextLogQueueRecoveryAt = 0;

// Requeues batches claimed by consumers that died without acking (SIGKILL,
// OOM). Shared by every loop in the process, so it runs at most once per
// interval per process.
export async function recoverAbandonedLogBatches(
	now = Date.now(),
): Promise<number> {
	if (now < nextLogQueueRecoveryAt) {
		return 0;
	}
	nextLogQueueRecoveryAt = now + LOG_QUEUE_RECOVERY_INTERVAL_MS;
	const recovered = await recoverAbandonedClaims(LOG_QUEUE);
	if (recovered > 0) {
		logger.warn(
			`Recovered ${recovered} log queue messages from abandoned consumers`,
		);
	}
	return recovered;
}

// Returns the number of messages successfully inserted, so the drain loop can
// decide whether to sleep (partial batch) or immediately fetch the next batch
// (full batch, queue likely still backed up). `loopIndex` selects the drain
// loop's own processing list.
export async function processLogQueue(loopIndex = 0): Promise<number> {
	if (Date.now() < logInsertCircuit.nextAttemptAt) {
		return 0;
	}

	const consumerId = queueConsumerId(loopIndex);
	const message = await claimFromQueue(
		LOG_QUEUE,
		consumerId,
		LOG_QUEUE_BATCH_SIZE,
	);

	if (message.length === 0) {
		return 0;
	}

	// The batch stays in this consumer's processing list until it is acked, so
	// keep the heartbeat alive while a slow insert or retry backoff runs.
	const heartbeat = setInterval(() => {
		refreshConsumerHeartbeat(LOG_QUEUE, consumerId).catch((error: unknown) => {
			logger.warn(
				"Failed to refresh log queue consumer heartbeat",
				error instanceof Error ? error : new Error(String(error)),
			);
		});
	}, QUEUE_HEARTBEAT_TTL_MS / 3);
	heartbeat.unref();

	const MAX_RETRIES = 5;
	try {
		// Every row needs a stable id before the first insert attempt: an insert
		// that commits but reports an error is retried or redelivered, and
		// ON CONFLICT (id) DO NOTHING then skips it instead of billing it twice.
		// The gateway assigns ids; older queued messages may lack one.
		// An unparseable message would otherwise be redelivered forever and stall
		// this loop, so it is dropped.
		const queued: QueuedLogData[] = [];
		// Size of each message, which is no less than the row's size in SQL.
		const messageBytes: number[] = [];
		let rewriteClaim = false;
		for (const item of message) {
			try {
				queued.push(parseQueuedLog(item));
				messageBytes.push(Buffer.byteLength(item));
			} catch (parseError) {
				rewriteClaim = true;
				logger.error(
					"Dropping unparseable log queue message",
					parseError instanceof Error
						? parseError
						: new Error(String(parseError)),
				);
			}
		}
		for (const row of queued) {
			if (!row.id) {
				row.id = shortid();
				rewriteClaim = true;
			}
		}
		if (rewriteClaim) {
			const [first, ...rest] = queued.map((row) => JSON.stringify(row));
			if (first === undefined) {
				await ackLogBatch(consumerId);
				return 0;
			}
			// The sweeper already requeued the raw batch, which another consumer
			// will insert under its own ids; inserting ours too would duplicate it.
			if (!(await replaceClaimed(LOG_QUEUE, consumerId, [first, ...rest]))) {
				logger.warn(
					"Log batch was recovered by another consumer before ids were assigned; skipping it",
				);
				return 0;
			}
		}

		// The gateway decides what to persist: it strips request/response payload
		// fields before publishing for orgs that don't retain data, so the worker
		// inserts the queued rows with no per-batch org retention lookup.
		const enqueuedAts: number[] = [];
		const preProcessedIds = new Set<string>();
		const bytesByRow = new Map<LogInsertData, number>();
		const logData = queued.map((row, index): LogInsertData => {
			const { enqueuedAt, ...queuedData } = row;
			if (typeof enqueuedAt === "number") {
				enqueuedAts.push(enqueuedAt);
			}
			const isTooLarge = messageBytes[index] > QUEUE_ITEM_MAX_BYTES;
			const data = fitLogColumns(
				isTooLarge ? withoutLogPayload(queuedData) : queuedData,
			);
			bytesByRow.set(data, messageBytes[index]);
			// Nothing to bill: skip the billing pass, whose processed_at update
			// is the most expensive write on `log`.
			if (data.id && isNonBillableLog(data)) {
				data.processedAt = new Date();
				preProcessedIds.add(data.id);
			}
			return data;
		});

		const chunks = chunkByBytes(logData, (row) => bytesByRow.get(row) ?? 0);
		const dataById = new Map(
			logData.flatMap((data) => (data.id ? [[data.id, data] as const] : [])),
		);
		const indexesOf = (rows: Set<LogInsertData>) =>
			logData.flatMap((row, index) => (rows.has(row) ? [index] : []));
		const withoutPayload = new Set<LogInsertData>();
		// Rows that fail on their own.
		let refused: RefusedLogRow[] = [];
		// Returns the number of new rows. One refused row fails the whole
		// statement, so the batch is halved until that row stands alone. An id
		// that is already stored is skipped, so no row is billed twice.
		const insertRows = async (
			rows: LogInsertData[],
			isLastAttempt: boolean,
		): Promise<number> => {
			let inserted: Array<{ id: string; createdAt: Date }>;
			try {
				inserted = await db
					.insert(log)
					.values(rows)
					.onConflictDoNothing({ target: log.id })
					.returning({ id: log.id, createdAt: log.createdAt });
			} catch (insertError) {
				let code = getRowDataErrorCode(insertError);
				// Building the statement can succeed on a later attempt.
				if (!code && isLastAttempt && isSerializationError(insertError)) {
					code = SERIALIZATION_ERROR_CODE;
				}
				if (!code) {
					throw insertError;
				}
				if (rows.length > 1) {
					const half = Math.ceil(rows.length / 2);
					const first = await insertRows(rows.slice(0, half), isLastAttempt);
					return first + (await insertRows(rows.slice(half), isLastAttempt));
				}
				const [row] = rows;
				if (isRowSizeErrorCode(code) && !withoutPayload.has(row)) {
					logger.warn("Storing a log row that is too large without payload", {
						id: row.id,
						code,
					});
					withoutPayload.add(row);
					Object.assign(row, withoutLogPayload(row));
					return await insertRows(rows, isLastAttempt);
				}
				refused.push({ row, code });
				return 0;
			}
			// The billing pass never sees pre-processed rows, so they emit
			// their log-process line here.
			// Duplicate ids in one batch persist once, so emit per inserted row.
			for (const row of inserted) {
				const data = dataById.get(row.id);
				if (data && preProcessedIds.has(row.id)) {
					logProcessEvent({
						logId: row.id,
						createdAt: row.createdAt,
						requestId: data.requestId,
						organizationId: data.organizationId,
						projectId: data.projectId,
						cost: data.cost,
						inputCost: data.inputCost,
						outputCost: data.outputCost,
						cachedInputCost: data.cachedInputCost,
						cacheWriteInputCost: data.cacheWriteInputCost,
						estimatedCost: data.estimatedCost,
						hasError: data.hasError,
						cached: data.cached,
						apiKeyId: data.apiKeyId,
						endUserSessionId: data.endUserSessionId,
						usedMode: data.usedMode,
						duration: data.duration,
						requestedModel: data.requestedModel,
						requestedProvider: data.requestedProvider,
						usedModel: data.usedModel,
						usedModelMapping: data.usedModelMapping,
						usedProvider: data.usedProvider,
						responseSize: data.responseSize,
						promptTokens: data.promptTokens,
						completionTokens: data.completionTokens,
						totalTokens: data.totalTokens,
						reasoningTokens: data.reasoningTokens,
						cachedTokens: data.cachedTokens,
						cacheWriteTokens: data.cacheWriteTokens,
						errorDetails: data.errorDetails,
						traceId: data.traceId,
						unifiedFinishReason: data.unifiedFinishReason,
					});
				}
			}
			return inserted.length;
		};

		// Insert logs with retry logic
		let lastError: Error | undefined;
		for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
			refused = [];
			try {
				const insertStart = Date.now();
				// A retry or redelivery after a failed chunk skips the rows of the
				// chunks before it, whose ids are stored.
				let insertedCount = 0;
				for (const chunk of chunks) {
					insertedCount += await insertRows(chunk, attempt === MAX_RETRIES);
				}
				const retryRows = getRowsToRetry(refused, logData.length);
				if (retryRows.size === logData.length) {
					throw new Error(
						`Postgres refused every row of a log batch (${refused[0].code})`,
					);
				}
				const setAside = refused.filter(({ row }) => !retryRows.has(row));
				const persistedAt = Date.now();
				const insertMs = persistedAt - insertStart;
				recordLogInsertSuccess();
				const skipped = logData.length - refused.length - insertedCount;
				logger.info(
					`Processed log batch: ${logData.length} rows (insert ${insertMs}ms${skipped > 0 ? `, ${skipped} already persisted` : ""}${setAside.length > 0 ? `, ${setAside.length} set aside` : ""}${retryRows.size > 0 ? `, ${retryRows.size} to retry` : ""}${recordPersistLag(enqueuedAts, persistedAt)})`,
				);
				await setRefusedLogsAside(setAside);
				if (retryRows.size > 0) {
					logger.error("Postgres refused unrelated log rows; retrying them", {
						codes: [...new Set(refused.map(({ code }) => code))],
						count: retryRows.size,
					});
					await requeueClaimedLast(LOG_QUEUE, consumerId, indexesOf(retryRows));
				} else {
					await ackLogBatch(consumerId);
				}
				return logData.length; // Success, exit function
			} catch (insertError) {
				lastError =
					insertError instanceof Error
						? insertError
						: new Error(String(insertError));

				if (attempt < MAX_RETRIES && !isStopRequested()) {
					const delay = Math.pow(2, attempt) * 1000; // 1s, 2s, 4s, 8s, 16s, ...
					logger.warn(
						`Failed to insert logs (attempt ${attempt + 1}/${MAX_RETRIES + 1}), retrying in ${delay}ms...`,
						lastError,
					);
					await interruptibleSleep(delay);
					if (isStopRequested()) {
						break;
					}
				} else {
					break;
				}
			}
		}

		// All retries exhausted, push messages back to queue for later processing
		recordLogInsertFailure();
		logger.error(
			`Failed to insert logs after ${MAX_RETRIES + 1} attempts, pushing back to queue`,
			lastError,
		);

		// A batch refused as a whole goes behind the others, so that it cannot be
		// claimed over and over in their place.
		if (refused.length === logData.length) {
			await requeueClaimedLast(
				LOG_QUEUE,
				consumerId,
				indexesOf(new Set(logData)),
			);
		} else {
			await requeueClaimed(LOG_QUEUE, consumerId);
		}

		return 0;
	} catch (error) {
		// Opens the circuit on unexpected errors (a failed claim rewrite or
		// requeue) so we stop draining the queue while storage is failing.
		recordLogInsertFailure();
		logger.error(
			"Error processing log message",
			error instanceof Error ? error : new Error(String(error)),
		);

		// Re-add messages to queue on unexpected errors. If this fails too, the
		// batch stays in the processing list and is redelivered on the next claim.
		try {
			await requeueClaimed(LOG_QUEUE, consumerId);
		} catch (requeueError) {
			logger.error(
				"Failed to re-queue log messages",
				requeueError instanceof Error
					? requeueError
					: new Error(String(requeueError)),
			);
		}

		return 0;
	} finally {
		clearInterval(heartbeat);
	}
}

let isWorkerRunning = false;
let activeLoops = 0;
let stopFailed = false;
// Gate minute-history retention on the hourly backfill having completed this
// process. The hourly rollups are reconstructed from minute rows on startup
// (backfillHourlyHistoryIfNeeded walks oldest->newest); pruning minute rows
// older than 30d before that finishes would permanently truncate the
// kept-forever hourly history. Defaults false so a failed/never-run backfill
// leaves cleanup disabled rather than risking data loss.
let hourlyBackfillComplete = false;

// Independent worker loops
async function runLogQueueLoop(loopIndex = 0) {
	activeLoops++;
	logger.info(`Starting log queue processing loop ${loopIndex}...`);
	try {
		while (!isStopRequested()) {
			try {
				await recoverAbandonedLogBatches();
				const drained = await processLogQueue(loopIndex);
				// Only idle-poll when the queue came back empty. As long as any
				// messages were drained the queue is still backed up, so loop
				// straight into the next batch instead of sleeping. Tying this to
				// LOG_QUEUE_BATCH_SIZE was wrong: when the batch size is raised
				// above the steady-state queue depth the sleep fired every cycle.
				// 250ms keeps queue latency out of the billing settlement gap at
				// the cost of four cheap claims per idle second.
				if (drained === 0) {
					await interruptibleSleep(250);
				}
			} catch (error) {
				logger.error(
					`Error in log queue loop ${loopIndex}`,
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info(`Log queue loop ${loopIndex} stopped`);
	}
}

function startLogQueueLoops(): void {
	for (let i = 0; i < LOG_QUEUE_CONCURRENCY; i++) {
		void runLogQueueLoop(i);
	}
}

/** Loops started by `startWorker` that have not exited yet. */
export function getActiveLoopCount(): number {
	return activeLoops;
}

export type WorkerRole = "all" | "log-queue";

/**
 * `WORKER_ROLE`: unset or "all" runs every loop; "log-queue" runs only the
 * log-queue drain loops. Any other value fails startup.
 */
export function getWorkerRole(value = process.env.WORKER_ROLE): WorkerRole {
	const role = value?.trim() || "all";
	if (role === "all" || role === "log-queue") {
		return role;
	}
	throw new Error(
		`Invalid WORKER_ROLE "${value}": expected "all" or "log-queue"`,
	);
}

async function runAutoTopUpLoop() {
	activeLoops++;
	const interval = (process.env.NODE_ENV === "production" ? 120 : 5) * 1000; // 2 minutes in prod, 5 seconds in dev
	logger.info(
		`Starting auto top-up loop (interval: ${interval / 1000} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				await processAutoTopUp();

				await interruptibleSleep(interval);
			} catch (error) {
				logger.error(
					"Error in auto top-up loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Auto top-up loop stopped");
	}
}

async function runBatchProcessLoop() {
	activeLoops++;
	const interval = BATCH_PROCESSING_INTERVAL_SECONDS * 1000;
	logger.info(
		`Starting batch process loop (interval: ${BATCH_PROCESSING_INTERVAL_SECONDS} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				const processed = await batchProcessLogs();

				// A full batch means more unprocessed logs remain, so loop straight
				// into the next batch instead of sleeping. Without this the loop is
				// hard-capped at CREDIT_BATCH_SIZE / interval logs per second (e.g.
				// 100 / 5s = 20/s) regardless of how far behind credit processing is.
				if (processed < CREDIT_BATCH_SIZE) {
					await interruptibleSleep(interval);
				}
			} catch (error) {
				logger.error(
					"Error in batch process loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Batch process loop stopped");
	}
}

// The hourly rollups rescan `log` for their diagnostics. During a rollout the
// old replica finishes its pass while the new one starts, and recovery runs
// alongside, so both take this lease to keep from scanning an hour at once. A
// skipped minutely pass runs next minute; recovery waits for the lease.
async function withHourlyHistoryLease(
	work: () => Promise<unknown>,
): Promise<boolean> {
	const leaseId = await acquireLease(HOURLY_HISTORY_LOCK_KEY);
	if (!leaseId) {
		return false;
	}
	// A pass over a busy hour can outlive the lock duration. Each hour's rollup
	// replaces its rows, so a pass that loses the lease only duplicates work.
	const renew = setInterval(() => {
		touchLease(leaseId).then(
			(held) => {
				if (!held) {
					logger.error(
						"Lost the hourly history lease mid-pass",
						new Error("hourly history lease lost"),
					);
				}
			},
			(error: unknown) => {
				logger.error(
					"Failed to renew the hourly history lease",
					error instanceof Error ? error : new Error(String(error)),
				);
			},
		);
	}, HOURLY_HISTORY_LEASE_RENEW_MS);
	try {
		await work();
		return true;
	} finally {
		clearInterval(renew);
		await releaseLease(leaseId);
	}
}

// Recovery waits for the minutely pass to release the lease between passes.
async function waitForHourlyHistoryLease(
	work: () => Promise<unknown>,
): Promise<boolean> {
	const deadline = Date.now() + HOURLY_HISTORY_LEASE_WAIT_MS;
	while (!isStopRequested()) {
		if (await withHourlyHistoryLease(work)) {
			return true;
		}
		if (Date.now() >= deadline) {
			return false;
		}
		await interruptibleSleep(HOURLY_HISTORY_LEASE_RETRY_MS);
	}
	return false;
}

async function runMinutelyHistoryLoop() {
	activeLoops++;
	logger.info(
		"Starting minutely history loop (every 60s, aligned to minute boundary)...",
	);

	try {
		// Initial run immediately
		try {
			await calculateMinutelyHistory();
		} catch (error) {
			logger.error(
				"Error in initial minutely history calculation",
				error instanceof Error ? error : new Error(String(error)),
			);
		}

		try {
			await withHourlyHistoryLease(calculateHourlyHistory);
		} catch (error) {
			logger.error(
				"Error in initial hourly history calculation",
				error instanceof Error ? error : new Error(String(error)),
			);
		}

		while (!isStopRequested()) {
			// Calculate delay to next minute boundary
			const now = new Date();
			const nextMinute = new Date(
				now.getFullYear(),
				now.getMonth(),
				now.getDate(),
				now.getHours(),
				now.getMinutes() + 1,
				0,
				50, // 50ms buffer
			);
			const delay = nextMinute.getTime() - now.getTime();

			await interruptibleSleep(delay);

			if (isStopRequested()) {
				break;
			}

			try {
				await calculateMinutelyHistory();
			} catch (error) {
				logger.error(
					"Error in minutely history calculation",
					error instanceof Error ? error : new Error(String(error)),
				);
			}

			try {
				await withHourlyHistoryLease(calculateHourlyHistory);
			} catch (error) {
				logger.error(
					"Error in hourly history calculation",
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Minutely history loop stopped");
	}
}

async function runCurrentMinuteHistoryLoop() {
	activeLoops++;
	const interval = CURRENT_MINUTE_HISTORY_INTERVAL_SECONDS * 1000;
	logger.info(
		`Starting current minute history loop (interval: ${CURRENT_MINUTE_HISTORY_INTERVAL_SECONDS} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				await calculateCurrentMinuteHistory();

				await interruptibleSleep(interval);
			} catch (error) {
				logger.error(
					"Error in current minute history loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Current minute history loop stopped");
	}
}

async function runVideoJobsLoop() {
	activeLoops++;
	const interval = VIDEO_JOB_POLL_INTERVAL_SECONDS * 1000;
	logger.info(
		`Starting video jobs loop (interval: ${VIDEO_JOB_POLL_INTERVAL_SECONDS} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				await processPendingVideoJobs();

				await interruptibleSleep(interval);
			} catch (error) {
				logger.error(
					"Error in video jobs loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Video jobs loop stopped");
	}
}

// How long a stopping worker lets running batch requests finish before failing
// them as interrupted. Requests can run up to 10 minutes, so a deployment that
// wants no interrupted requests raises this together with its termination
// grace period. stopWorker waits at least this long plus a margin.
const BATCH_SHUTDOWN_DRAIN_MS =
	(Number(process.env.BATCH_SHUTDOWN_DRAIN_SECONDS) || 10) * 1000;
const STOP_MARGIN_MS = 5000;
const BATCH_POLL_INTERVAL_MS =
	(Number(process.env.BATCH_POLL_INTERVAL_SECONDS) || 2) * 1000;

async function runBatchApiLoop() {
	if (
		process.env.HOSTED === "true" &&
		!process.env.GATEWAY_BACKEND_URL?.trim()
	) {
		// Through the public load balancer the client IP header is overwritten,
		// so batch requests would lose the creator's IP and fail IP rules.
		logger.error(
			"Batch API loop not started: GATEWAY_BACKEND_URL must point at the in-cluster gateway",
		);
		return;
	}
	activeLoops++;
	logger.info(
		`Starting batch API loop (concurrency: ${BATCH_REQUEST_CONCURRENCY})...`,
	);
	const state = createBatchLoopState();
	try {
		while (!isStopRequested()) {
			try {
				await runBatchLoopIteration(state);
			} catch (error) {
				logBatchError("loop", error);
			}
			await interruptibleSleep(BATCH_POLL_INTERVAL_MS);
		}
	} finally {
		const interrupted = await drainBatchRequests(
			state,
			BATCH_SHUTDOWN_DRAIN_MS,
		);
		if (interrupted > 0) {
			logger.warn(
				`Batch API loop failed ${interrupted} interrupted request(s)`,
			);
		}
		activeLoops--;
		logger.info("Batch API loop stopped");
	}
}

async function runModelVerificationLoop() {
	activeLoops++;
	const interval = MODEL_VERIFICATION_POLL_INTERVAL_SECONDS * 1000;
	logger.info(
		`Starting model verification loop (interval: ${MODEL_VERIFICATION_POLL_INTERVAL_SECONDS} seconds)...`,
	);
	try {
		while (!isStopRequested()) {
			try {
				const processed = await processNextModelVerification();
				if (!processed) {
					await interruptibleSleep(interval);
				}
			} catch (error) {
				logger.error(
					"Error in model verification loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Model verification loop stopped");
	}
}

async function runBenchmarkRunLoop() {
	activeLoops++;
	const interval = BENCHMARK_RUN_POLL_INTERVAL_SECONDS * 1000;
	logger.info(
		`Starting benchmark run loop (interval: ${BENCHMARK_RUN_POLL_INTERVAL_SECONDS} seconds)...`,
	);
	try {
		while (!isStopRequested()) {
			try {
				const processed = await processNextBenchmarkRun();
				if (!processed) {
					await interruptibleSleep(interval);
				}
			} catch (error) {
				logger.error(
					"Error in benchmark run loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Benchmark run loop stopped");
	}
}

async function runVideoWebhookLoop() {
	activeLoops++;
	const interval = VIDEO_WEBHOOK_POLL_INTERVAL_SECONDS * 1000;
	logger.info(
		`Starting video webhook loop (interval: ${VIDEO_WEBHOOK_POLL_INTERVAL_SECONDS} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				await processPendingWebhookDeliveries();

				await interruptibleSleep(interval);
			} catch (error) {
				logger.error(
					"Error in video webhook loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Video webhook loop stopped");
	}
}

async function runAggregatedStatsLoop() {
	activeLoops++;
	logger.info(
		"Starting aggregated stats loop (every 1min, aligned to minute boundary)...",
	);

	try {
		// Initial run immediately
		try {
			await calculateAggregatedStatistics();
		} catch (error) {
			logger.error(
				"Error in initial aggregated statistics calculation",
				error instanceof Error ? error : new Error(String(error)),
			);
		}

		while (!isStopRequested()) {
			const now = new Date();
			const nextRun = new Date(
				now.getFullYear(),
				now.getMonth(),
				now.getDate(),
				now.getHours(),
				now.getMinutes() + 1,
				0,
				100, // 100ms buffer
			);

			const delay = nextRun.getTime() - now.getTime();

			await interruptibleSleep(delay);

			if (isStopRequested()) {
				break;
			}

			try {
				await calculateAggregatedStatistics();
			} catch (error) {
				logger.error(
					"Error in aggregated statistics calculation",
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Aggregated stats loop stopped");
	}
}

async function runProjectStatsLoop() {
	activeLoops++;
	const interval = PROJECT_STATS_REFRESH_INTERVAL_SECONDS * 1000;
	logger.info(
		`Starting project stats loop (interval: ${PROJECT_STATS_REFRESH_INTERVAL_SECONDS} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				// The live refresh accumulates onto shared buckets, so only one
				// replica may run a pass at a time. A lease, so a pass that outlived
				// the lock never releases another replica's lock.
				const leaseId = await acquireLease(PROJECT_STATS_LOCK_KEY);
				if (leaseId) {
					try {
						await refreshProjectHourlyStats();
					} finally {
						await releaseLease(leaseId);
					}
				}

				await interruptibleSleep(interval);
			} catch (error) {
				logger.error(
					"Error in project stats loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Project stats loop stopped");
	}
}

/**
 * Drives a one-off, resumable backfill: runs `step` under `lockKey` until it
 * reports no hours remain, pausing between steps (see backfill-pacing.ts).
 */
async function runBackfillLoop(
	name: string,
	lockKey: string,
	step: () => Promise<boolean>,
) {
	activeLoops++;
	try {
		while (!isStopRequested()) {
			try {
				if (!(await acquireLock(lockKey))) {
					await interruptibleSleep(60_000);
					continue;
				}
				let pending: boolean;
				const startedAt = Date.now();
				try {
					pending = await step();
				} finally {
					await releaseLock(lockKey);
				}
				if (!pending) {
					break;
				}
				await interruptibleSleep(backfillPauseMs(Date.now() - startedAt));
			} catch (error) {
				logger.error(
					`Error in ${name} backfill loop`,
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
	}
}

async function runGlobalStatsLoop() {
	activeLoops++;
	const interval = GLOBAL_STATS_INTERVAL_SECONDS * 1000;
	logger.info(
		`Starting global stats loop (interval: ${GLOBAL_STATS_INTERVAL_SECONDS} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				const pending = await processClosedHours();

				await interruptibleSleep(pending ? Math.min(interval, 5000) : interval);
			} catch (error) {
				logger.error(
					"Error in global daily stats loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Global stats loop stopped");
	}
}

async function runDataRetentionLoop() {
	activeLoops++;
	const interval = (process.env.NODE_ENV === "production" ? 300 : 60) * 1000; // 5 minutes in prod, 1 minute in dev
	let nextResponsesPurgeAt = 0;
	logger.info(
		`Starting data retention loop (interval: ${interval / 1000} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				try {
					await cleanupExpiredFlaggedPayloads(new Date(), isStopRequested);
				} catch (error) {
					logger.error(
						"Error deleting expired flagged content filter payloads",
						error instanceof Error ? error : new Error(String(error)),
					);
				}
				try {
					await cleanupExpiredImageHashRecords(new Date(), isStopRequested);
				} catch (error) {
					logger.error(
						"Error deleting expired image hash records",
						error instanceof Error ? error : new Error(String(error)),
					);
				}
				try {
					await copyNewSessionsToSignInRecords(isStopRequested);
				} catch (error) {
					logger.error(
						"Error copying sessions to sign-in records",
						error instanceof Error ? error : new Error(String(error)),
					);
				}
				try {
					await cleanupExpiredSignInRecords(new Date(), isStopRequested);
				} catch (error) {
					logger.error(
						"Error deleting expired sign-in records",
						error instanceof Error ? error : new Error(String(error)),
					);
				}
				try {
					// Lists the bucket once per deleted project, so once a day is enough.
					if (
						Date.now() >= nextResponsesPurgeAt &&
						(await acquireLock(RESPONSES_PURGE_LOCK_KEY))
					) {
						await purgeDeletedProjectResponses(new Date(), isStopRequested);
						nextResponsesPurgeAt = Date.now() + RESPONSES_PURGE_INTERVAL_MS;
					}
				} catch (error) {
					logger.error(
						"Error purging stored responses of deleted projects",
						error instanceof Error ? error : new Error(String(error)),
					);
				}
				await enforceRetentionPlanGating();
				await cleanupExpiredLogData();

				await interruptibleSleep(interval);
			} catch (error) {
				logger.error(
					"Error in data retention loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Data retention loop stopped");
	}
}

async function runModelHistoryRetentionLoop() {
	activeLoops++;
	const interval = (process.env.NODE_ENV === "production" ? 3600 : 60) * 1000; // hourly in prod, 1 minute in dev
	logger.info(
		`Starting model history retention loop (interval: ${interval / 1000} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				// Retry capped recovery and diagnostics before allowing minute pruning.
				hourlyBackfillComplete =
					(await backfillHistoryIfNeeded()) &&
					(await backfillHourlyHistoryIfNeeded(
						undefined,
						waitForHourlyHistoryLease,
					));

				if (hourlyBackfillComplete) {
					await cleanupExpiredModelHistory();
				} else {
					logger.info(
						"Skipping model history cleanup until hourly backfill completes",
					);
				}

				await interruptibleSleep(interval);
			} catch (error) {
				logger.error(
					"Error in model history retention loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Model history retention loop stopped");
	}
}

/**
 * LLM SDK: deactivate expired end-user session tokens so they stop
 * authenticating and don't accumulate.
 */
async function cleanupExpiredEndUserSessions(): Promise<void> {
	const lockAcquired = await acquireLock(END_USER_SESSION_CLEANUP_LOCK_KEY);
	if (!lockAcquired) {
		return;
	}

	try {
		const expired = await db
			.update(tables.endUserSession)
			.set({ status: "deleted" })
			.where(
				and(
					eq(tables.endUserSession.status, "active"),
					lt(tables.endUserSession.expiresAt, new Date()),
				),
			)
			.returning({ id: tables.endUserSession.id });

		if (expired.length > 0) {
			logger.info(`Deactivated ${expired.length} expired end-user session(s)`);
		}
	} finally {
		await releaseLock(END_USER_SESSION_CLEANUP_LOCK_KEY);
	}
}

async function runEndUserSessionCleanupLoop() {
	activeLoops++;
	const interval = (process.env.NODE_ENV === "production" ? 300 : 60) * 1000; // 5 minutes in prod, 1 minute in dev
	logger.info(
		`Starting end-user session cleanup loop (interval: ${interval / 1000} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				await cleanupExpiredEndUserSessions();

				await interruptibleSleep(interval);
			} catch (error) {
				logger.error(
					"Error in end-user session cleanup loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Ephemeral session cleanup loop stopped");
	}
}

/**
 * Disable developer API keys whose TTL has passed. The gateway already rejects
 * expired keys in real time; this persists the "inactive" status so the
 * dashboard reflects it and the key can be reactivated with a fresh TTL.
 */
async function disableExpiredApiKeys(): Promise<void> {
	const lockAcquired = await acquireLock(API_KEY_EXPIRATION_LOCK_KEY);
	if (!lockAcquired) {
		return;
	}

	try {
		// `lt(expiresAt, now)` naturally skips keys with a NULL expiry (never
		// expire). Scoped to developer keys; platform/end-user keys have their
		// own lifecycle.
		const expired = await db
			.update(tables.apiKey)
			.set({ status: "inactive" })
			.where(
				and(
					eq(tables.apiKey.keyType, "user"),
					eq(tables.apiKey.status, "active"),
					lt(tables.apiKey.expiresAt, new Date()),
				),
			)
			.returning({ id: tables.apiKey.id });

		await db.delete(tables.channelBotLink).where(
			inArray(
				tables.channelBotLink.apiKeyId,
				db
					.select({ id: tables.apiKey.id })
					.from(tables.apiKey)
					.innerJoin(
						tables.channelBotLink,
						eq(tables.apiKey.id, tables.channelBotLink.apiKeyId),
					)
					.where(
						or(
							ne(tables.apiKey.status, "active"),
							lte(tables.apiKey.expiresAt, new Date()),
						),
					),
			),
		);
		if (expired.length > 0) {
			logger.info(`Disabled ${expired.length} expired API key(s)`);
		}
	} finally {
		await releaseLock(API_KEY_EXPIRATION_LOCK_KEY);
	}
}

async function runApiKeyExpirationLoop() {
	activeLoops++;
	const interval = (process.env.NODE_ENV === "production" ? 300 : 60) * 1000; // 5 minutes in prod, 1 minute in dev
	logger.info(
		`Starting API key expiration loop (interval: ${interval / 1000} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			// Separate so a failing API-key pass can never stall provider-key
			// teardown: a pinned conversation keeps refreshing its pin.
			let failed = false;
			try {
				await disableExpiredApiKeys();
			} catch (error) {
				failed = true;
				logger.error(
					"Error in API key expiration loop",
					error instanceof Error ? error : new Error(String(error)),
				);
			}
			try {
				await tearDownPendingProviderKeys();
			} catch (error) {
				failed = true;
				logger.error(
					"Error tearing down pending-deletion provider keys",
					error instanceof Error ? error : new Error(String(error)),
				);
			}
			await interruptibleSleep(failed ? 5000 : interval);
		}
	} finally {
		activeLoops--;
		logger.info("API key expiration loop stopped");
	}
}

async function flushLimitHitCounters(): Promise<void> {
	const lockAcquired = await acquireLock(LIMIT_HIT_FLUSH_LOCK_KEY);
	if (!lockAcquired) {
		return;
	}

	try {
		// Single flusher (the lock) is what makes the RENAME-based drain in
		// flushLimitHits safe.
		const flushed = await flushLimitHits();
		if (flushed > 0) {
			logger.info(`Flushed ${flushed} limit-hit bucket(s) to Postgres`);
		}
	} finally {
		await releaseLock(LIMIT_HIT_FLUSH_LOCK_KEY);
	}
}

async function runLimitHitFlushLoop() {
	activeLoops++;
	const interval =
		parseInt(process.env.LIMIT_HIT_FLUSH_INTERVAL_SECONDS || "60", 10) * 1000;
	logger.info(
		`Starting limit-hit flush loop (interval: ${interval / 1000} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				await flushLimitHitCounters();

				await interruptibleSleep(interval);
			} catch (error) {
				logger.error(
					"Error in limit-hit flush loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Limit-hit flush loop stopped");
	}
}

async function runInternalCredentialCallsFlushLoop() {
	activeLoops++;
	logger.info("Starting internal credential calls flush loop...");
	try {
		while (!isStopRequested()) {
			try {
				if (await acquireLock(INTERNAL_CREDENTIAL_CALLS_FLUSH_LOCK_KEY)) {
					try {
						await flushInternalCredentialCalls();
					} finally {
						await releaseLock(INTERNAL_CREDENTIAL_CALLS_FLUSH_LOCK_KEY);
					}
				}
				await interruptibleSleep(INTERNAL_CREDENTIAL_CALLS_FLUSH_INTERVAL_MS);
			} catch (error) {
				logger.error(
					"Error in internal credential calls flush loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Internal credential calls flush loop stopped");
	}
}

// Client-confirmation credit top-ups (create-payment-intent hands the browser
// a client secret to confirm later) can be abandoned. Their velocity
// reservation self-expires with its TTL, but the client secret stays
// confirmable — so stockpiled secrets could later all be confirmed at once,
// blowing through the top-up cap with no reservation counting them. Cancel
// PIs still unconfirmed well past the reservation TTL; a genuinely active
// checkout finishes in minutes, and a canceled PI just means starting over.
const STALE_TOPUP_PI_MAX_AGE_SECONDS = 35 * 60;
const STALE_TOPUP_PI_CANCELABLE_STATUSES = [
	"requires_payment_method",
	"requires_confirmation",
	"requires_action",
] as const;

async function cancelStaleTopUpPaymentIntents(): Promise<number> {
	const nowSeconds = Math.floor(Date.now() / 1000);
	const cutoff = nowSeconds - STALE_TOPUP_PI_MAX_AGE_SECONDS;
	let canceled = 0;
	for (const status of STALE_TOPUP_PI_CANCELABLE_STATUSES) {
		// Search is eventually consistent (~1 min lag) — irrelevant at a
		// 35-minute horizon. One page per status per run bounds Stripe traffic;
		// leftovers are picked up next run.
		const page = await getStripe().paymentIntents.search({
			query: `status:"${status}" AND metadata["flow"]:"client_confirmation" AND created<${cutoff}`,
			limit: 100,
		});
		for (const pi of page.data) {
			try {
				await getStripe().paymentIntents.cancel(pi.id, {
					cancellation_reason: "abandoned",
				});
				canceled++;
			} catch (error) {
				// Lost a race with a just-started confirmation (or another
				// canceller) — the PI is no longer cancelable; skip it.
				logger.warn("Could not cancel stale top-up PaymentIntent", {
					paymentIntentId: pi.id,
					status,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}
	return canceled;
}

async function runStaleTopUpPiCancelLoop() {
	if (!process.env.STRIPE_SECRET_KEY) {
		logger.info(
			"Stale top-up PaymentIntent cancel loop disabled (no STRIPE_SECRET_KEY)",
		);
		return;
	}
	activeLoops++;
	const interval =
		parseInt(process.env.STALE_TOPUP_PI_CANCEL_INTERVAL_SECONDS || "600", 10) *
		1000;
	logger.info(
		`Starting stale top-up PaymentIntent cancel loop (interval: ${interval / 1000} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				const lockAcquired = await acquireLock(STALE_TOPUP_PI_LOCK_KEY);
				if (lockAcquired) {
					try {
						const canceled = await cancelStaleTopUpPaymentIntents();
						if (canceled > 0) {
							logger.info(`Canceled ${canceled} stale top-up PaymentIntent(s)`);
						}
					} finally {
						await releaseLock(STALE_TOPUP_PI_LOCK_KEY);
					}
				}

				await interruptibleSleep(interval);
			} catch (error) {
				logger.error(
					"Error in stale top-up PaymentIntent cancel loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Stale top-up PaymentIntent cancel loop stopped");
	}
}

const MAX_WEBHOOK_ATTEMPTS = 5;
const WEBHOOK_DELIVERY_BATCH_SIZE = 50;

/**
 * LLM SDK: deliver queued platform webhook events with an HMAC signature,
 * retrying with exponential backoff. The signature header is
 * `X-LLMGateway-Signature: t=<unix>,v1=<hex hmac of "t.body">`, which
 * `@llmgateway/server`'s `webhooks.constructEvent` verifies.
 */
export async function processWebhookDeliveries(): Promise<void> {
	// A lease, not a plain lock: a batch against slow endpoints can outlast
	// the lock TTL, and a replica taking over must not re-send its deliveries.
	const leaseId = await acquireLease(WEBHOOK_DELIVERY_LOCK_KEY);
	if (!leaseId) {
		return;
	}

	try {
		const pending = await db.query.platformWebhookDelivery.findMany({
			where: {
				status: { eq: "pending" },
				nextAttemptAt: { lte: new Date() },
			},
			with: { endpoint: true },
			orderBy: { nextAttemptAt: "asc" },
			limit: WEBHOOK_DELIVERY_BATCH_SIZE,
		});

		for (const delivery of pending) {
			if (isStopRequested()) {
				break;
			}
			await assertLeaseHeld(leaseId, "Webhook delivery");
			if (!delivery.endpoint || delivery.endpoint.status !== "active") {
				await db
					.update(tables.platformWebhookDelivery)
					.set({ status: "failed", lastError: "Endpoint inactive or deleted" })
					.where(eq(tables.platformWebhookDelivery.id, delivery.id));
				continue;
			}

			const body = JSON.stringify(delivery.payload);
			const timestamp = Math.floor(Date.now() / 1000);
			const signature = createHmac("sha256", delivery.endpoint.secret)
				.update(`${timestamp}.${body}`)
				.digest("hex");

			const attempts = delivery.attempts + 1;
			try {
				// Checks the URL now and its address when the socket connects.
				const res = await fetchSafeUserUrl(delivery.endpoint.url, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-LLMGateway-Signature": `t=${timestamp},v1=${signature}`,
						"X-LLMGateway-Event": delivery.eventType,
						"X-LLMGateway-Event-Id": delivery.eventId,
					},
					body,
					signal: AbortSignal.timeout(10000),
				});

				if (res.ok) {
					await db
						.update(tables.platformWebhookDelivery)
						.set({
							status: "delivered",
							attempts,
							lastAttemptAt: new Date(),
							responseStatus: res.status,
						})
						.where(eq(tables.platformWebhookDelivery.id, delivery.id));
				} else {
					await scheduleWebhookRetry(
						delivery.id,
						attempts,
						res.status,
						`HTTP ${res.status}`,
					);
				}
			} catch (err) {
				logRefusedUrl(err, {
					organizationId: delivery.endpoint.organizationId,
					route: "webhook delivery",
				});
				await scheduleWebhookRetry(
					delivery.id,
					attempts,
					null,
					err instanceof Error ? err.message : String(err),
				);
			}
		}
	} finally {
		await releaseLease(leaseId);
	}
}

async function scheduleWebhookRetry(
	deliveryId: string,
	attempts: number,
	responseStatus: number | null,
	error: string,
): Promise<void> {
	const exhausted = attempts >= MAX_WEBHOOK_ATTEMPTS;
	// Exponential backoff: 2^attempts minutes (2, 4, 8, 16…).
	const backoffMs = Math.pow(2, attempts) * 60 * 1000;
	await db
		.update(tables.platformWebhookDelivery)
		.set({
			status: exhausted ? "failed" : "pending",
			attempts,
			lastAttemptAt: new Date(),
			nextAttemptAt: new Date(Date.now() + backoffMs),
			responseStatus,
			lastError: error,
		})
		.where(eq(tables.platformWebhookDelivery.id, deliveryId));
}

async function runWebhookDeliveryLoop() {
	activeLoops++;
	const interval = (process.env.NODE_ENV === "production" ? 15 : 5) * 1000;
	logger.info(
		`Starting webhook delivery loop (interval: ${interval / 1000} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				await processWebhookDeliveries();
				await interruptibleSleep(interval);
			} catch (error) {
				logger.error(
					"Error in webhook delivery loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Webhook delivery loop stopped");
	}
}

/** Minimum accrued margin (USD) before the auto-payout loop transfers it. */
const AUTO_PAYOUT_MIN_AMOUNT = 25;

/** Stripe forgets idempotency keys after 24 hours, so retries stop before that. */
const MARGIN_PAYOUT_RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

/**
 * Age at which a pending payout is looked up at Stripe. An hour after the last
 * possible retry, so none is still in progress.
 */
const MARGIN_PAYOUT_LOOKUP_AFTER_MS = 24 * 60 * 60 * 1000;

/** Transfers looked at: from an hour before the payout to 25 hours after it. */
const MARGIN_PAYOUT_LOOKUP_MARGIN_S = 60 * 60;
const MARGIN_PAYOUT_LOOKUP_RANGE_S = 25 * 60 * 60;

interface PendingMarginPayout extends MarginPayout {
	createdAt: Date;
}

/** Retries a pending payout if it is still pending and payable right now. */
async function retryMarginPayout(payout: PendingMarginPayout): Promise<void> {
	const [current] = await db
		.select({ destination: organization.stripeConnectAccountId })
		.from(tables.transaction)
		.innerJoin(
			organization,
			eq(organization.id, tables.transaction.organizationId),
		)
		.where(
			and(
				eq(tables.transaction.id, payout.id),
				eq(tables.transaction.status, "pending"),
				isPayableOrganization(),
			),
		);
	const age = Date.now() - payout.createdAt.getTime();
	if (!current?.destination || age >= MARGIN_PAYOUT_RETRY_WINDOW_MS) {
		return;
	}
	await sendAndLogMarginPayout(payout, current.destination);
}

async function sendAndLogMarginPayout(
	payout: MarginPayout,
	destination: string,
): Promise<void> {
	const result = await sendMarginPayout(getStripe(), payout, destination);
	if (result.status === "failed") {
		logger.error(
			`Failed to pay out margin for organization ${payout.organizationId}`,
			result.error instanceof Error
				? result.error
				: new Error(String(result.error)),
		);
	} else if (result.status === "completed") {
		logger.info(
			`Paid out ${payout.amount.toFixed(2)} end-user margin for organization ${payout.organizationId}`,
		);
	}
}

/**
 * Settles a payout that is too old to retry: completed when Stripe has its
 * transfer, returned to the balance when it does not. Anything else changes
 * nothing. The lookup is by payout, not by the organization's account, which
 * can be another one by now.
 */
async function settleMarginPayout(payout: PendingMarginPayout): Promise<void> {
	try {
		let transfer: Stripe.Transfer | undefined;
		const createdAt = Math.floor(payout.createdAt.getTime() / 1000);
		for await (const candidate of getStripe().transfers.list({
			created: {
				gte: createdAt - MARGIN_PAYOUT_LOOKUP_MARGIN_S,
				lte: createdAt + MARGIN_PAYOUT_LOOKUP_RANGE_S,
			},
			limit: 100,
		})) {
			if (candidate.metadata.payoutRef === payout.id) {
				transfer = candidate;
				break;
			}
		}
		if (transfer && transfer.amount_reversed > 0) {
			throw new Error(`Transfer ${transfer.id} was reversed`);
		}
		if (transfer) {
			await completeMarginPayout(payout.id, transfer.id);
		} else {
			await returnMarginPayout(payout, "no transfer was made");
		}
		logger.warn(
			`Settled margin payout ${payout.id} for organization ${payout.organizationId}: ${transfer ? `transfer ${transfer.id}` : "no transfer, returned to the balance"}`,
		);
	} catch (error) {
		logger.error(
			`Could not settle margin payout ${payout.id} for organization ${payout.organizationId}; it stays pending and is checked again next run`,
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

/**
 * LLM SDK: automatically pay out accrued developer margin to onboarded
 * connected accounts above a threshold, via Stripe Connect transfers.
 */
export async function processMarginPayouts(): Promise<void> {
	const lockAcquired = await acquireLock(MARGIN_PAYOUT_LOCK_KEY);
	if (!lockAcquired) {
		return;
	}

	try {
		const orgs = await db.query.organization.findMany({
			where: {
				stripeConnectOnboarded: { eq: true },
				OR: [{ status: { isNull: true } }, { status: { eq: "active" } }],
				riskFlagged: { eq: false },
			},
		});

		const pendingPayouts = await db.query.transaction.findMany({
			where: {
				type: { eq: "end_user_margin_payout" },
				status: { eq: "pending" },
			},
		});
		const pendingByOrg = new Map<string, PendingMarginPayout[]>();
		for (const row of pendingPayouts) {
			const payout = { ...row, amount: new Decimal(row.amount ?? "0") };
			const age = Date.now() - payout.createdAt.getTime();
			// Settled for every organization, also those not paid out right now. One
			// that stays unclear does not hold back later payouts.
			if (age >= MARGIN_PAYOUT_LOOKUP_AFTER_MS) {
				await settleMarginPayout(payout);
				continue;
			}
			const pending = pendingByOrg.get(payout.organizationId) ?? [];
			pendingByOrg.set(payout.organizationId, [...pending, payout]);
		}

		for (const org of orgs) {
			if (!org.stripeConnectAccountId) {
				continue;
			}

			const pending = pendingByOrg.get(org.id);
			if (pending) {
				for (const payout of pending) {
					await retryMarginPayout(payout);
				}
				continue;
			}

			const balance = new Decimal(org.endUserMarginBalance ?? "0");
			if (balance.lt(AUTO_PAYOUT_MIN_AMOUNT)) {
				continue;
			}

			const payout = await reserveMarginPayout(
				org.id,
				balance.mul(100).floor().div(100),
				"Automatic end-user margin payout",
			);
			if (payout) {
				await sendAndLogMarginPayout(payout, org.stripeConnectAccountId);
			}
		}
	} finally {
		await releaseLock(MARGIN_PAYOUT_LOCK_KEY);
	}
}

async function runMarginPayoutLoop() {
	activeLoops++;
	const interval = (process.env.NODE_ENV === "production" ? 3600 : 120) * 1000; // hourly in prod
	logger.info(
		`Starting margin payout loop (interval: ${interval / 1000} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				await processMarginPayouts();
				await interruptibleSleep(interval);
			} catch (error) {
				logger.error(
					"Error in margin payout loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Margin payout loop stopped");
	}
}

async function runNotificationsLoop() {
	activeLoops++;
	const interval = 60 * 1000;
	logger.info(
		`Starting notifications loop (interval: ${interval / 1000} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				if (await acquireLock("notifications")) {
					try {
						// Priority alerts must not wait on a failing notifications pass.
						await processChildSafetyReviewEmails().catch((error: unknown) => {
							logger.error(
								"Error sending child-safety review emails",
								error instanceof Error ? error : new Error(String(error)),
							);
						});
						await processNotifications();
					} finally {
						await releaseLock("notifications");
					}
				}
				await interruptibleSleep(interval);
			} catch (error) {
				logger.error(
					"Error in notifications loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Notifications loop stopped");
	}
}

async function runChannelBotLoop(index: number) {
	activeLoops++;
	const consumer = queueConsumerId(index);
	let nextRecovery = 0;
	try {
		while (!isStopRequested()) {
			try {
				if (index === 0 && Date.now() >= nextRecovery) {
					await recoverAbandonedClaims(botQueue);
					nextRecovery = Date.now() + 30_000;
				}
				if (!(await consumeBotCommand(consumer))) {
					await interruptibleSleep(1000);
				}
			} catch {
				logger.warn("Channel bot processing failed");
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
	}
}

async function runChannelBotVideoLoop() {
	activeLoops++;
	try {
		while (!isStopRequested()) {
			try {
				if (!(await deliverBotVideo())) {
					await interruptibleSleep(1000);
				}
			} catch {
				logger.warn("Channel bot video delivery failed");
				await interruptibleSleep(1000);
			}
		}
	} finally {
		activeLoops--;
	}
}

async function runModelErrorRateAlertsLoop() {
	activeLoops++;
	const interval = 60 * 1000;
	logger.info(
		`Starting model error-rate alerts loop (interval: ${interval / 1000} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				if (await acquireLock(MODEL_ERROR_RATE_ALERTS_LOCK_KEY)) {
					try {
						// First, with its own error handling: a failing error-rate
						// check must not silence a cost spike.
						await checkProviderCostAlerts().catch((error: unknown) => {
							logger.error(
								"Provider cost alerts failed",
								error instanceof Error ? error : new Error(String(error)),
							);
						});
						await deliverBotAlerts().catch(() =>
							logger.warn("Airside channel alert check failed"),
						);
						await checkModelErrorRateAlerts();
						await checkFailingCredentialAlerts();
					} finally {
						await releaseLock(MODEL_ERROR_RATE_ALERTS_LOCK_KEY);
					}
				}
				await interruptibleSleep(interval);
			} catch (error) {
				logger.error(
					"Error in model error-rate alerts loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Model error-rate alerts loop stopped");
	}
}

async function runAirsidePriceSyncLoop() {
	activeLoops++;
	const interval = AIRSIDE_PRICE_SYNC_INTERVAL_SECONDS * 1000;
	logger.info(
		`Starting Airside price sync loop (interval: ${AIRSIDE_PRICE_SYNC_INTERVAL_SECONDS} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				if (await acquireLock(AIRSIDE_PRICE_SYNC_LOCK_KEY)) {
					try {
						await syncAirsideCarrierPrices();
					} finally {
						await releaseLock(AIRSIDE_PRICE_SYNC_LOCK_KEY);
					}
				}
				await interruptibleSleep(interval);
			} catch (error) {
				logger.error(
					"Error in Airside price sync loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(60_000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Airside price sync loop stopped");
	}
}

async function runAirsidePayoutsLoop() {
	activeLoops++;
	const interval = AIRSIDE_PAYOUTS_INTERVAL_SECONDS * 1000;
	logger.info(
		`Starting Airside payout statements loop (interval: ${AIRSIDE_PAYOUTS_INTERVAL_SECONDS} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				if (await acquireLock(AIRSIDE_PAYOUTS_LOCK_KEY)) {
					try {
						await refreshAirsidePayoutStatements();
					} finally {
						await releaseLock(AIRSIDE_PAYOUTS_LOCK_KEY);
					}
				}
				await interruptibleSleep(interval);
			} catch (error) {
				logger.error(
					"Error in Airside payout statements loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(60_000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Airside payout statements loop stopped");
	}
}

const DATA_STREAMS_LOCK_KEY = "data_streams";

/** Keeps the lease fresh; false once it expired and another worker took it. */
export async function touchLease(id: string): Promise<boolean> {
	const touched = await db
		.update(tables.lock)
		.set({ updatedAt: new Date() })
		.where(eq(tables.lock.id, id))
		.returning({ id: tables.lock.id });
	return touched.length > 0;
}

/** Releases the lease only if it is still ours. */
export async function releaseLease(id: string): Promise<void> {
	await db.delete(tables.lock).where(eq(tables.lock.id, id));
}

/**
 * Forwards audit and request log metadata to each enabled data stream. Each
 * stream is re-read right before it runs, so a pause, credential rotation, or
 * revoked access made during the pass is honored by the rest of it. Stream
 * state is written only while `leaseId` is held; the pass stops once it is
 * lost.
 */
export async function processDataStreams(leaseId: string): Promise<void> {
	const onProgress = () => assertLeaseHeld(leaseId, "Data streams");
	const streams = await listActiveDataStreams();
	for (const listed of streams) {
		if (isStopRequested()) {
			return;
		}
		const stream = await loadActiveDataStream(listed.id);
		if (!stream) {
			continue;
		}
		// A pass can outlast the lock TTL with slow destinations; keep the lock
		// fresh so a second worker never runs the same streams concurrently.
		await onProgress();
		// One broken stream must never hold up delivery for the others.
		try {
			const result = await runDataStream(stream, { onProgress, leaseId });
			if (result.paused) {
				logger.warn("Data stream paused after repeated failures", {
					streamId: stream.id,
					error: result.error,
				});
			} else if (result.error) {
				logger.warn("Data stream delivery failed", {
					streamId: stream.id,
					failureCount: stream.failureCount + 1,
					error: result.error,
				});
			}
		} catch (error) {
			if (error instanceof LeaseLostError) {
				throw error;
			}
			logger.error("Data stream run crashed", {
				streamId: stream.id,
				error: error instanceof Error ? error : new Error(String(error)),
			});
		}
	}
}

async function runDataStreamsLoop() {
	activeLoops++;
	const interval = (process.env.NODE_ENV === "production" ? 30 : 10) * 1000;
	logger.info(
		`Starting data streams loop (interval: ${interval / 1000} seconds)...`,
	);

	try {
		while (!isStopRequested()) {
			try {
				const leaseId = await acquireLease(DATA_STREAMS_LOCK_KEY);
				if (leaseId) {
					try {
						await processDataStreams(leaseId);
					} finally {
						await releaseLease(leaseId);
					}
				}
				await interruptibleSleep(interval);
			} catch (error) {
				logger.error(
					"Error in data streams loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Data streams loop stopped");
	}
}

const PROVIDER_KEY_MODEL_SYNC_LOCK_KEY = "provider_key_model_sync";

async function runProviderKeyModelSyncLoop() {
	activeLoops++;
	// Hourly check; each credential is itself synced at most once a day.
	const interval = 60 * 60 * 1000;
	logger.info("Starting provider key model sync loop...");

	try {
		while (!isStopRequested()) {
			try {
				if (await acquireLock(PROVIDER_KEY_MODEL_SYNC_LOCK_KEY)) {
					try {
						await syncProviderKeyModels({
							signal: getStopSignal(),
							// A run outlasts the lock TTL, so keep the lock fresh.
							onProgress: async () => {
								await db
									.update(tables.lock)
									.set({ updatedAt: new Date() })
									.where(eq(tables.lock.key, PROVIDER_KEY_MODEL_SYNC_LOCK_KEY));
							},
						});
					} finally {
						await releaseLock(PROVIDER_KEY_MODEL_SYNC_LOCK_KEY);
					}
				}
				await interruptibleSleep(interval);
			} catch (error) {
				logger.error(
					"Error in provider key model sync loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await interruptibleSleep(5000);
			}
		}
	} finally {
		activeLoops--;
		logger.info("Provider key model sync loop stopped");
	}
}

async function runHistoryStartupLoop() {
	activeLoops++;
	try {
		await startHistoryAfterRecovery(() => {
			void runMinutelyHistoryLoop();
			void runCurrentMinuteHistoryLoop();
			void runModelHistoryRetentionLoop();
		});
	} finally {
		activeLoops--;
	}
}

export async function startWorker() {
	if (isWorkerRunning) {
		logger.error("Worker is already running");
		return;
	}

	if (activeLoops > 0) {
		logger.error(
			`Cannot start worker: ${activeLoops} loop(s) from previous worker still active. Please ensure previous worker has fully stopped.`,
		);
		return;
	}

	if (stopFailed) {
		logger.error(
			"Cannot start worker: previous worker stop failed. Please ensure all loops from previous worker have exited before starting a new worker.",
		);
		return;
	}

	const role = getWorkerRole();
	isWorkerRunning = true;
	resetShutdown();
	// Node keeps the full URL of a process's first 250 requests for the
	// performance timeline, which nothing here reads.
	performance.setResourceTimingBufferSize(0);
	logger.info(`Starting worker application (role: ${role})...`);

	// A log-queue worker only drains LOG_QUEUE: no model sync, singleton
	// loops or backfills, so it can run beside a full worker elsewhere.
	if (role === "log-queue") {
		logger.info(
			`- Log queue: ${LOG_QUEUE_CONCURRENCY} concurrent loop(s), each dequeues up to ${LOG_QUEUE_BATCH_SIZE} logs per iteration`,
		);
		startLogQueueLoops();
		return;
	}

	// Initialize providers and models sync - must complete before other stats syncs.
	// Counted as a loop so a shutdown during startup waits for it before
	// closing the database pool.
	activeLoops++;
	try {
		// Price alerts pause while this lock is held, so a sync that is only
		// partly written is never reported as a price change.
		// Wait for another worker's sync so two builds never write at once.
		let syncLocked = await acquireLock(MODEL_SYNC_LOCK_KEY);
		for (
			let waited = 0;
			!syncLocked && waited < MODEL_SYNC_LOCK_WAIT_MS && !isStopRequested();
			waited += 5000
		) {
			await interruptibleSleep(5000);
			syncLocked = await acquireLock(MODEL_SYNC_LOCK_KEY);
		}
		if (syncLocked) {
			try {
				await syncProvidersAndModels();
			} finally {
				await releaseLock(MODEL_SYNC_LOCK_KEY);
			}
			logger.info("Initial sync completed");
		} else {
			logger.warn("Skipping initial model sync because the lock is held");
		}
	} catch (error) {
		logger.error(
			"Error during initial sync",
			error instanceof Error ? error : new Error(String(error)),
		);
	} finally {
		activeLoops--;
	}

	if (isStopRequested()) {
		logger.info("Stop requested during startup, not starting worker loops");
		return;
	}

	void runHistoryStartupLoop();
	// Start all worker loops (all sequential — each waits for completion before scheduling next run)
	logger.info("Starting worker loops...");
	logger.info(
		`- Log queue: ${LOG_QUEUE_CONCURRENCY} concurrent loop(s), each dequeues up to ${LOG_QUEUE_BATCH_SIZE} logs per iteration`,
	);
	logger.info(
		`- Credit processing: processes up to ${CREDIT_BATCH_SIZE} logs per batch`,
	);
	logger.info("- Minutely history: runs at the first second of every minute");
	logger.info(
		"- Hourly history: rolls up minute history into hourly summaries each minute",
	);
	logger.info(
		`- Current minute history: runs every ${CURRENT_MINUTE_HISTORY_INTERVAL_SECONDS} seconds for real-time metrics`,
	);
	logger.info(
		`- Video jobs: runs every ${VIDEO_JOB_POLL_INTERVAL_SECONDS} seconds for async video status polling`,
	);
	logger.info(
		`- Video webhooks: runs every ${VIDEO_WEBHOOK_POLL_INTERVAL_SECONDS} seconds for callback delivery`,
	);
	logger.info(
		`- Model verification: runs every ${MODEL_VERIFICATION_POLL_INTERVAL_SECONDS} seconds`,
	);
	logger.info(
		`- Benchmark runs: runs every ${BENCHMARK_RUN_POLL_INTERVAL_SECONDS} seconds for admin-queued benchmarks`,
	);
	logger.info(
		"- Aggregated stats: runs every 1 minute at the start of each minute",
	);
	logger.info(
		`- Project hourly stats: runs every ${PROJECT_STATS_REFRESH_INTERVAL_SECONDS} seconds for dashboard aggregations`,
	);
	logger.info(
		`- Global stats: runs every ${GLOBAL_STATS_INTERVAL_SECONDS} seconds, processes closed buckets incrementally`,
	);
	logger.info(
		"- Routing baseline backfill: prices routed requests of the last 30 days once, then stops",
	);
	logger.info(
		"- Follow-up emails: runs every hour to check for lifecycle emails",
	);
	logger.info(
		"- API key expiration: runs every 5 minutes to disable keys whose TTL passed",
	);
	logger.info(
		`- Airside payout statements: runs every ${AIRSIDE_PAYOUTS_INTERVAL_SECONDS} seconds to open and refresh last month's previews`,
	);
	logger.info(
		`- Airside price sync: runs every ${AIRSIDE_PRICE_SYNC_INTERVAL_SECONDS} seconds to apply prices approved carriers publish on /v1/models`,
	);

	void runVideoJobsLoop();
	void runVideoWebhookLoop();
	void runBatchApiLoop();
	for (
		let consumer = 0;
		consumer < modelVerificationConcurrency();
		consumer++
	) {
		void runModelVerificationLoop();
	}
	void runDailyModelVerificationLoop();
	if (process.env.AIRSIDE_FLASHPROVE_DIR) {
		void runInferenceProofLoop(process.env.AIRSIDE_FLASHPROVE_DIR);
	}
	void runBenchmarkRunLoop();
	void runAggregatedStatsLoop();
	void runProjectStatsLoop();
	void runGlobalStatsLoop();
	void runBackfillLoop(
		"routing baseline",
		ROUTING_BASELINE_BACKFILL_LOCK_KEY,
		runRoutingBaselineBackfillStep,
	);
	void runBackfillLoop(
		"source model stats",
		SOURCE_MODEL_STATS_BACKFILL_LOCK_KEY,
		runSourceModelStatsBackfillStep,
	);
	void runBackfillLoop(
		"model stats BYOK errors",
		MODEL_STATS_BYOK_ERRORS_BACKFILL_LOCK_KEY,
		runModelStatsByokErrorsBackfillStep,
	);
	void runBackfillLoop(
		"tenant stats BYOK split",
		TENANT_STATS_BYOK_SPLIT_BACKFILL_LOCK_KEY,
		runTenantStatsByokSplitBackfillStep,
	);
	startLogQueueLoops();
	void runAutoTopUpLoop();
	void runBatchProcessLoop();
	void runDataRetentionLoop();
	void runEndUserSessionCleanupLoop();
	void runApiKeyExpirationLoop();
	void runLimitHitFlushLoop();
	void runInternalCredentialCallsFlushLoop();
	void runStaleTopUpPiCancelLoop();
	void runWebhookDeliveryLoop();
	void runMarginPayoutLoop();
	void runNotificationsLoop();
	void runModelErrorRateAlertsLoop();
	for (let worker = 0; worker < 4; worker++) {
		void runChannelBotLoop(worker);
	}
	void runChannelBotVideoLoop();
	void runChannelBotVideoLoop();
	void runAirsidePayoutsLoop();
	void runAirsidePriceSyncLoop();
	void runDataStreamsLoop();
	void runProviderKeyModelSyncLoop();
	void runFollowUpEmailsLoop({
		shouldStop: isStopRequested,
		acquireLock,
		releaseLock,
		interruptibleSleep,
		registerLoop: () => {
			activeLoops++;
		},
		unregisterLoop: () => {
			activeLoops--;
		},
	});
	void runNewModelsDigestLoop({
		shouldStop: isStopRequested,
		acquireLock,
		releaseLock,
		interruptibleSleep,
		registerLoop: () => {
			activeLoops++;
		},
		unregisterLoop: () => {
			activeLoops--;
		},
	});
}

export async function stopWorker(): Promise<boolean> {
	if (!isWorkerRunning) {
		logger.info("Worker is not running");
		return true;
	}

	logger.info("Stopping worker...");
	requestStop();

	// Wait for all loops to finish by polling activeLoops counter
	const maxWaitTime = Math.max(15000, BATCH_SHUTDOWN_DRAIN_MS + STOP_MARGIN_MS);
	const pollInterval = 100; // 100ms per iteration
	const startTime = Date.now();

	logger.info(
		`Waiting for all worker loops to finish (active loops: ${activeLoops})...`,
	);

	while (activeLoops > 0) {
		const elapsed = Date.now() - startTime;

		if (elapsed >= maxWaitTime) {
			logger.error(
				`Timeout reached (${maxWaitTime}ms) while waiting for worker loops to exit. ${activeLoops} loop(s) still active. Worker stop failed.`,
			);
			stopFailed = true;
			// Keep stop state and isWorkerRunning = true to prevent new loops from starting
			return false;
		}

		// Sleep for a short period before checking again
		await new Promise((resolve) => {
			setTimeout(resolve, pollInterval);
		});
	}

	logger.info("All worker loops have exited successfully");

	// Balance alert checks run after a batch commits, outside the loops.
	const drained = await Promise.race([
		flushBalanceAlertChecks().then(() => true),
		new Promise<boolean>((resolve) => {
			setTimeout(
				() => resolve(false),
				Math.max(0, maxWaitTime - (Date.now() - startTime)),
			).unref();
		}),
	]);
	if (!drained) {
		logger.warn("Balance alert checks still running at shutdown");
	}

	// Only set isWorkerRunning = false if all loops exited successfully
	isWorkerRunning = false;
	stopFailed = false;

	// Close database and Redis connections
	try {
		await Promise.all([
			closeDatabase(),
			closeRedisClient(),
			closeStorageRedisClient(),
		]);
		logger.info("All connections closed successfully");
	} catch (error) {
		logger.error(
			"Error closing connections",
			error instanceof Error ? error : new Error(String(error)),
		);
		// Don't throw here to allow graceful shutdown to continue
	}

	logger.info("Worker stopped gracefully");
	return true;
}
// Retain All Data moved to Enterprise on 2026-10-09 with a 30-day transition
// window. Organizations on the hosted platform that still retain payloads
// without the Enterprise `data_retention` feature are switched to Metadata
// Only once the window closes. Self-hosted installs are never downgraded.
const RETENTION_PLAN_GATING_CUTOFF = new Date("2026-11-08T00:00:00Z");
const RETENTION_PLAN_GATING_LOCK_KEY = "retention_plan_gating";

export async function enforceRetentionPlanGating(
	now: Date = new Date(),
): Promise<number> {
	if (process.env.HOSTED !== "true" || now < RETENTION_PLAN_GATING_CUTOFF) {
		return 0;
	}

	const lockAcquired = await acquireLock(RETENTION_PLAN_GATING_LOCK_KEY);
	if (!lockAcquired) {
		return 0;
	}

	try {
		const switched = await db
			.update(tables.organization)
			.set({ retentionLevel: "none", updatedAt: now })
			.where(
				and(
					eq(tables.organization.retentionLevel, "retain"),
					eq(tables.organization.kind, "default"),
					sql`(${tables.organization.plan} <> 'enterprise' OR NOT coalesce(${tables.organization.enterpriseFeatures}, '{}') @> ARRAY['data_retention'])`,
				),
			)
			.returning({ id: tables.organization.id });

		if (switched.length > 0) {
			await invalidateOrganizationsCache(switched.map((org) => org.id));
			logger.info(
				`Retention plan gating switched ${switched.length} organizations to Metadata Only`,
			);
		}

		return switched.length;
	} catch (error) {
		logger.error(
			"Error enforcing retention plan gating",
			error instanceof Error ? error : new Error(String(error)),
		);
		return 0;
	} finally {
		await releaseLock(RETENTION_PLAN_GATING_LOCK_KEY);
	}
}
async function runInferenceProofLoop(directory: string) {
	activeLoops++;
	try {
		while (!isStopRequested()) {
			try {
				await scheduleInferencePilot(directory);
			} catch {
				logger.error(
					"Check the Airside inference proof configuration and database",
				);
			}
			await interruptibleSleep(60_000);
		}
	} finally {
		activeLoops--;
	}
}
async function runDailyModelVerificationLoop() {
	activeLoops++;
	try {
		while (!isStopRequested()) {
			for (const service of [
				scheduleImageLimitReverifications,
				scheduleDailyModelVerifications,
				deliverModelVerificationRegressions,
				deliverAirsideVerificationEmails,
			]) {
				try {
					await service();
				} catch (error) {
					logger.error(
						"Error in daily model verification loop",
						error instanceof Error ? error : new Error(String(error)),
					);
				}
			}
			await interruptibleSleep(5 * 60 * 1000);
		}
	} finally {
		activeLoops--;
	}
}
