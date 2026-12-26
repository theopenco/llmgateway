import { Decimal } from "decimal.js";
import Stripe from "stripe";

import { lockOrganizationMembership } from "@/lib/enterprise-seats.js";
import { deleteMemberRemovals } from "@/lib/member-removals.js";
import { getStripe } from "@/routes/payments.js";

import {
	and,
	db,
	eq,
	invalidateOrganizationsCache,
	isNull,
	sql,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { isOnLegalHold } from "@llmgateway/shared/flagged-payload";

// An org holds at most three subscriptions, so teardown waits on Stripe for at
// most 3 × TEARDOWN_STRIPE_TIMEOUT_MS while its transaction is idle.
const TEARDOWN_STRIPE_TIMEOUT_MS = 20_000;
const TEARDOWN_IDLE_TIMEOUT_MS = 90_000;

/**
 * Credit balances at or above this are worth warning about before the account
 * is deleted and the balance is forfeited. Dust below it isn't worth a scary
 * dialog.
 */
export const CREDIT_FORFEIT_WARNING_THRESHOLD = new Decimal("1");

/**
 * Every Stripe subscription an organization can hold: the dashboard
 * Pro/Enterprise plan, the DevPass (dev plan) subscription, and the Chat plan
 * subscription. They live in three separate columns, so any teardown path that
 * only looks at one of them silently leaves the others billing.
 */
export interface OrganizationSubscriptionRefs {
	stripeSubscriptionId: string | null;
	devPlanStripeSubscriptionId: string | null;
	chatPlanStripeSubscriptionId: string | null;
}

export function getOrganizationSubscriptionIds(
	org: OrganizationSubscriptionRefs,
): string[] {
	return [
		org.stripeSubscriptionId,
		org.devPlanStripeSubscriptionId,
		org.chatPlanStripeSubscriptionId,
	].filter((id): id is string => Boolean(id));
}

/**
 * Whether a Stripe error means the subscription is already in the terminal
 * state a cancel was aiming for — gone, or cancelled earlier. Callers treat
 * this as success rather than failing an otherwise-complete teardown.
 */
export function isTerminalSubscriptionError(
	error: unknown,
): error is Stripe.errors.StripeInvalidRequestError {
	return (
		error instanceof Stripe.errors.StripeInvalidRequestError &&
		(error.code === "resource_missing" ||
			error.statusCode === 404 ||
			error.message.includes("already been canceled") ||
			error.message.includes("already canceled"))
	);
}

/**
 * Cancels every Stripe subscription an organization holds, immediately and
 * without a final proration invoice.
 *
 * Treats already-cancelled or missing subscriptions as success — their terminal
 * state is exactly what we want — and re-throws every other Stripe error so the
 * caller can abort instead of tearing down local state while Stripe keeps
 * charging.
 */
export async function cancelOrganizationSubscriptions(
	org: OrganizationSubscriptionRefs,
	requestOptions?: Stripe.RequestOptions,
): Promise<string[]> {
	const cancelled: string[] = [];
	const params = { invoice_now: false, prorate: false };

	for (const subscriptionId of getOrganizationSubscriptionIds(org)) {
		try {
			await (requestOptions
				? getStripe().subscriptions.cancel(
						subscriptionId,
						params,
						requestOptions,
					)
				: getStripe().subscriptions.cancel(subscriptionId, params));
			cancelled.push(subscriptionId);
		} catch (error) {
			if (isTerminalSubscriptionError(error)) {
				logger.info(
					`Stripe subscription ${subscriptionId} already terminal, skipping cancel: ${error.message}`,
				);
				cancelled.push(subscriptionId);
				continue;
			}
			throw error;
		}
	}

	return cancelled;
}

/**
 * Clears every subscription-backed entitlement after all Stripe subscriptions
 * have been cancelled. Historical transactions remain intact for accounting.
 */
export function getCancelledOrganizationPlanState(now = new Date()) {
	return {
		plan: "free" as const,
		stripeSubscriptionId: null,
		subscriptionCancelled: true,
		planExpiresAt: now,
		isTrialActive: false,
		autoTopUpEnabled: false,
		devPlan: "none" as const,
		devPlanStripeSubscriptionId: null,
		devPlanCancelled: true,
		devPlanExpiresAt: now,
		devPlanPendingTier: null,
		chatPlan: "none" as const,
		chatPlanStripeSubscriptionId: null,
		chatPlanCancelled: true,
		chatPlanExpiresAt: now,
	};
}

export const LEGAL_HOLD_ACCOUNT_DELETE_MESSAGE =
	"Your account cannot be deleted at this time. Please contact support.";

/**
 * Whether any organization the user belongs to is on legal hold. Deleting the
 * account would cascade away the user's memberships and API keys, so it is
 * refused until every hold lapses.
 */
export async function hasLegalHoldMembership(
	userId: string,
	now = new Date(),
	executor: Pick<typeof db, "select"> = db,
	lock = false,
): Promise<boolean> {
	const query = executor
		.select({ legalHoldUntil: tables.organization.legalHoldUntil })
		.from(tables.organization)
		.innerJoin(
			tables.userOrganization,
			eq(tables.userOrganization.organizationId, tables.organization.id),
		)
		.where(eq(tables.userOrganization.userId, userId));
	const rows = lock
		? await query.for("share", { of: tables.organization })
		: await query;
	return rows.some((row) => isOnLegalHold(row.legalHoldUntil, now));
}

/**
 * Deletes the user unless one of their organizations is on legal hold.
 * Share-locks those organization rows first, so a concurrent hold either
 * commits before the check or waits until the delete has committed.
 */
/**
 * Deletes the user unless one of their organizations is on legal hold.
 * Locks the user row first, so a membership insert (its foreign key check
 * takes a key-share lock on that row) either commits before the check or waits
 * until the delete, then share-locks the organization rows so a concurrent
 * hold either commits before the check or waits until the delete.
 */
export async function deleteUserUnlessLegalHold(
	userId: string,
): Promise<boolean> {
	return await db.transaction(async (tx) => {
		await tx
			.select({ id: tables.user.id })
			.from(tables.user)
			.where(eq(tables.user.id, userId))
			.for("update");
		if (await hasLegalHoldMembership(userId, new Date(), tx, true)) {
			return false;
		}
		// Only a removal outlives the account. Before the memberships, which a
		// removal deletes after its history, too.
		await tx
			.delete(tables.organizationMemberHistory)
			.where(
				and(
					eq(tables.organizationMemberHistory.userId, userId),
					isNull(tables.organizationMemberHistory.removedAt),
				),
			);
		await tx.delete(tables.user).where(eq(tables.user.id, userId));
		return true;
	});
}

export interface SoleMemberOrganization {
	id: string;
	name: string;
	kind: "default" | "chat" | "devpass";
	plan: "free" | "pro" | "enterprise";
	devPlan: "none" | "lite" | "pro" | "max";
	chatPlan: "none" | "starter" | "plus" | "pro";
	credits: string;
	/** Balance is large enough that losing it deserves an explicit warning. */
	hasForfeitableCredits: boolean;
	subscriptions: OrganizationSubscriptionRefs;
	subscriptionIds: string[];
}

/**
 * Returns the organizations the user is the *only* remaining member of.
 *
 * Deleting a user only cascades away their `user_organization` row — the
 * organization itself survives with no members and no way to reach it from any
 * UI, so anything still attached to it (most importantly a live Stripe
 * subscription) keeps charging the card forever. These are the orgs that have
 * to be torn down along with the account. DevPass and Chat orgs are personal by
 * construction, so they always land here; a shared team org only does when the
 * user is its last member.
 */
export async function findSoleMemberOrganizations(
	userId: string,
): Promise<SoleMemberOrganization[]> {
	const memberships = await db.query.userOrganization.findMany({
		where: { userId: { eq: userId } },
		columns: { organizationId: true },
	});

	const orgIds = memberships.map((m) => m.organizationId);
	if (orgIds.length === 0) {
		return [];
	}

	const allMembers = await db.query.userOrganization.findMany({
		where: { organizationId: { in: orgIds } },
		columns: { organizationId: true, userId: true },
	});

	const orgIdsWithOtherMembers = new Set(
		allMembers
			.filter((member) => member.userId !== userId)
			.map((member) => member.organizationId),
	);

	const soleOrgIds = orgIds.filter((id) => !orgIdsWithOtherMembers.has(id));
	if (soleOrgIds.length === 0) {
		return [];
	}

	// Teardown cancels subscriptions org by org and stops at the first Stripe
	// failure, so the order has to be reproducible: without it, which orgs were
	// already cancelled before an outage depends on the row order Postgres
	// happens to return.
	const organizations = await db.query.organization.findMany({
		where: { id: { in: soleOrgIds } },
		orderBy: { createdAt: "asc", id: "asc" },
	});

	return organizations
		.filter((org) => org.status !== "deleted")
		.map((org) => {
			const subscriptions: OrganizationSubscriptionRefs = {
				stripeSubscriptionId: org.stripeSubscriptionId,
				devPlanStripeSubscriptionId: org.devPlanStripeSubscriptionId,
				chatPlanStripeSubscriptionId: org.chatPlanStripeSubscriptionId,
			};

			return {
				id: org.id,
				name: org.name,
				kind: org.kind,
				plan: org.plan,
				devPlan: org.devPlan,
				chatPlan: org.chatPlan,
				credits: org.credits,
				hasForfeitableCredits: new Decimal(org.credits).gte(
					CREDIT_FORFEIT_WARNING_THRESHOLD,
				),
				subscriptions,
				subscriptionIds: getOrganizationSubscriptionIds(subscriptions),
			};
		});
}

/**
 * Tears down the organizations a user is the last member of, as part of
 * deleting their account: cancels every Stripe subscription those orgs hold,
 * then marks them deleted with all plan state cleared.
 *
 * Stripe is called before any local write so a Stripe failure aborts the whole
 * account deletion — leaving the account intact and retryable is strictly
 * better than deleting it while a subscription keeps charging the card.
 *
 * The subscription id columns are nulled once cancelled, which also makes the
 * trailing `customer.subscription.deleted` webhook a no-op (every handler gates
 * on the stored id) — the terminal state is already applied here.
 */
export async function tearDownSoleMemberOrganizations(
	userId: string,
): Promise<SoleMemberOrganization[]> {
	const organizations = await findSoleMemberOrganizations(userId);
	if (organizations.length === 0) {
		return [];
	}

	const now = new Date();
	const closed: SoleMemberOrganization[] = [];

	for (const org of organizations) {
		// Under the membership lock a concurrent join either committed before the
		// re-check below (the org is no longer sole-member and survives) or waits
		// and then sees the org deleted.
		const deleted = await db.transaction(async (tx) => {
			await lockOrganizationMembership(tx, org.id);
			const current = await tx.query.organization.findFirst({
				where: { id: { eq: org.id } },
			});
			if (!current || current.status === "deleted") {
				return false;
			}
			const members = await tx.query.userOrganization.findMany({
				where: { organizationId: { eq: org.id } },
				columns: { userId: true },
			});
			if (members.some((member) => member.userId !== userId)) {
				return false;
			}

			// The transaction sits idle while Stripe runs: bound every call and
			// keep the idle timeout above the worst case, so the lock and the
			// update below never outlive a cancellation that succeeded.
			await tx.execute(
				sql`SELECT set_config('idle_in_transaction_session_timeout', ${String(TEARDOWN_IDLE_TIMEOUT_MS)}, true)`,
			);
			const cancelled = await cancelOrganizationSubscriptions(current, {
				timeout: TEARDOWN_STRIPE_TIMEOUT_MS,
				maxNetworkRetries: 0,
			});
			if (cancelled.length > 0) {
				logger.info(
					`Cancelled Stripe subscriptions for organization ${org.id} on account deletion of user ${userId}: ${cancelled.join(", ")}`,
				);
			}

			await tx
				.update(tables.organization)
				.set({
					status: "deleted",
					...getCancelledOrganizationPlanState(now),
				})
				.where(eq(tables.organization.id, org.id));
			await deleteMemberRemovals(tx, org.id);
			return true;
		});
		if (!deleted) {
			continue;
		}
		// Evict per org so a later Stripe failure cannot leave this one cached.
		await invalidateOrganizationsCache([org.id]);
		closed.push(org);
	}

	return closed;
}
