import { HTTPException } from "hono/http-exception";

import {
	and,
	db,
	eq,
	gt,
	inArray,
	isNull,
	ne,
	or,
	tables,
	count,
} from "@llmgateway/db";

export const MIN_API_KEY_LIFETIME_DAYS = 1;
export const MAX_API_KEY_LIFETIME_DAYS = 3650;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ApiKeyLifetimePolicy {
	maxApiKeyLifetimeDays: number | null;
}

/** Latest expiry the organization's policy allows right now; null = no limit. */
export function latestAllowedApiKeyExpiry(
	organization: ApiKeyLifetimePolicy | null | undefined,
	now: Date = new Date(),
): Date | null {
	const days = organization?.maxApiKeyLifetimeDays;
	if (days === null || days === undefined) {
		return null;
	}
	const lifetimeMs = days * DAY_MS;
	return new Date(now.getTime() + lifetimeMs);
}

function lifetimeViolation(days: number, latest: Date): HTTPException {
	return new HTTPException(400, {
		message: `This organization requires API keys to expire within ${days} days. Set an expiration date on or before ${latest.toISOString()}.`,
	});
}

/**
 * Expiry for a new key. Rejects a past expiry; under a lifetime policy an
 * omitted expiry defaults to the maximum and a later one is rejected.
 */
export function resolveNewApiKeyExpiry(
	organization: ApiKeyLifetimePolicy | null | undefined,
	requested: Date | null | undefined,
	now: Date = new Date(),
): Date | null {
	if (requested && requested.getTime() <= now.getTime()) {
		throw new HTTPException(400, {
			message: "Expiration date must be in the future.",
		});
	}
	const latest = latestAllowedApiKeyExpiry(organization, now);
	if (!latest) {
		return requested ?? null;
	}
	if (!requested) {
		return latest;
	}
	if (requested.getTime() > latest.getTime()) {
		throw lifetimeViolation(organization!.maxApiKeyLifetimeDays!, latest);
	}
	return requested;
}

/**
 * Reject an explicit expiry change that removes the expiry or moves it past
 * the organization's maximum lifetime.
 */
export function assertApiKeyExpiryChangeAllowed(
	organization: ApiKeyLifetimePolicy | null | undefined,
	next: Date | null,
	now: Date = new Date(),
): void {
	const latest = latestAllowedApiKeyExpiry(organization, now);
	if (!latest) {
		return;
	}
	if (!next || next.getTime() > latest.getTime()) {
		throw lifetimeViolation(organization!.maxApiKeyLifetimeDays!, latest);
	}
}

/**
 * Reactivating a key requires an expiry that is not in the past (none is fine
 * without a policy) and, under a lifetime policy, one within the maximum.
 */
export function assertApiKeyReactivationAllowed(
	organization: ApiKeyLifetimePolicy | null | undefined,
	expiresAt: Date | null,
	now: Date = new Date(),
): void {
	if (expiresAt && expiresAt.getTime() <= now.getTime()) {
		throw new HTTPException(400, {
			message:
				"Set a future expiration date to reactivate this API key. Its TTL has already passed.",
		});
	}
	const latest = latestAllowedApiKeyExpiry(organization, now);
	if (latest && (!expiresAt || expiresAt.getTime() > latest.getTime())) {
		throw new HTTPException(400, {
			message: `This organization requires API keys to expire within ${organization!.maxApiKeyLifetimeDays} days. Set an expiration date on or before ${latest.toISOString()} to reactivate this API key.`,
		});
	}
}

/**
 * Whether a key meets the lifetime policy: it expires no later than the
 * maximum lifetime from now. Playground keys are managed automatically and
 * exempt.
 */
export function isApiKeyLifetimeCompliant(
	organization: ApiKeyLifetimePolicy | null | undefined,
	apiKey: { expiresAt: Date | null; kind: "regular" | "playground" },
	now: Date = new Date(),
): boolean {
	if (apiKey.kind === "playground") {
		return true;
	}
	const latest = latestAllowedApiKeyExpiry(organization, now);
	if (!latest) {
		return true;
	}
	return (
		apiKey.expiresAt !== null && apiKey.expiresAt.getTime() <= latest.getTime()
	);
}

/**
 * Active developer keys in the organization that predate the policy and
 * expire later than it allows, or never. They keep working until changed.
 */
export async function countNonCompliantApiKeys(
	organizationId: string,
	organization: ApiKeyLifetimePolicy,
	now: Date = new Date(),
): Promise<number> {
	const latest = latestAllowedApiKeyExpiry(organization, now);
	if (!latest) {
		return 0;
	}
	const projects = await db.query.project.findMany({
		where: {
			organizationId: { eq: organizationId },
			status: { ne: "deleted" },
		},
		columns: { id: true },
	});
	if (!projects.length) {
		return 0;
	}
	const [row] = await db
		.select({ value: count() })
		.from(tables.apiKey)
		.where(
			and(
				inArray(
					tables.apiKey.projectId,
					projects.map((project) => project.id),
				),
				eq(tables.apiKey.status, "active"),
				eq(tables.apiKey.keyType, "user"),
				ne(tables.apiKey.kind, "playground"),
				or(
					isNull(tables.apiKey.expiresAt),
					gt(tables.apiKey.expiresAt, latest),
				),
			),
		);
	return row?.value ?? 0;
}

/** The lifetime policy of an organization; no limit when it does not exist. */
export async function loadApiKeyLifetimePolicy(
	organizationId: string,
): Promise<ApiKeyLifetimePolicy> {
	const organization = await db.query.organization.findFirst({
		where: { id: { eq: organizationId } },
		columns: { maxApiKeyLifetimeDays: true },
	});
	return { maxApiKeyLifetimeDays: organization?.maxApiKeyLifetimeDays ?? null };
}
