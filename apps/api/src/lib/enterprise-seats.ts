import { assertUserOrganizationCapacity } from "@/lib/user-organization-limit.js";

import { and, db, eq, sql, tables } from "@llmgateway/db";
import {
	getEnterpriseLicenseStatus,
	hasOrganizationEnterpriseAccessForLicense,
	hasWhiteLabelAccessForLicense,
	type EnterpriseLicenseStatus,
} from "@llmgateway/shared/enterprise-license";

export class DeletedOrganizationError extends Error {
	constructor(readonly organizationId: string) {
		super("Cannot join a deleted organization");
		this.name = "DeletedOrganizationError";
	}
}

/**
 * Serializes membership changes with account-deletion teardown of one
 * organization. An advisory lock rather than the organization row lock, so
 * teardown can wait on Stripe without blocking other writes to the row
 * (credit deductions).
 */
export async function lockOrganizationMembership(
	tx: Pick<DbTransaction, "execute">,
	organizationId: string,
): Promise<void> {
	await tx.execute(
		sql`SELECT pg_advisory_xact_lock(hashtext(${`org-membership:${organizationId}`}))`,
	);
}

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

const ENTERPRISE_SEAT_LOCK_ID = 4_547_101_761;

export class EnterpriseSeatLimitError extends Error {
	constructor(
		readonly maxSeats: number,
		readonly seatsUsed: number,
	) {
		super(`The Enterprise license has reached its ${maxSeats} user seat limit`);
		this.name = "EnterpriseSeatLimitError";
	}
}

export function countEnterpriseSeatsAfterAdding(
	currentUserIds: Iterable<string>,
	candidateUserIds: Iterable<string>,
): number {
	return new Set([...currentUserIds, ...candidateUserIds]).size;
}

async function licensedUserIds(
	tx: DbTransaction,
	license: EnterpriseLicenseStatus,
): Promise<Set<string>> {
	const rows = await tx
		.selectDistinct({ userId: tables.userOrganization.userId })
		.from(tables.userOrganization)
		.innerJoin(
			tables.organization,
			eq(tables.userOrganization.organizationId, tables.organization.id),
		)
		.where(
			and(
				eq(tables.organization.plan, "enterprise"),
				eq(tables.organization.kind, "default"),
				eq(tables.organization.status, "active"),
				license.kind === "enterprise" && license.organizationId
					? eq(tables.organization.id, license.organizationId)
					: undefined,
			),
		);
	return new Set(rows.map((row) => row.userId));
}

async function assertCapacity(
	tx: DbTransaction,
	candidateUserIds: string[],
	license: EnterpriseLicenseStatus,
): Promise<void> {
	if (license.maxSeats === null) {
		return;
	}

	const current = await licensedUserIds(tx, license);
	const nextSeatCount = countEnterpriseSeatsAfterAdding(
		current,
		candidateUserIds,
	);
	if (nextSeatCount > license.maxSeats && nextSeatCount > current.size) {
		throw new EnterpriseSeatLimitError(license.maxSeats, current.size);
	}
}

async function withSeatLock<T>(
	resolveCandidates: (tx: DbTransaction) => Promise<string[]>,
	mutation: (tx: DbTransaction) => Promise<T>,
	license: EnterpriseLicenseStatus,
	beforeSeatLock?: (tx: DbTransaction) => Promise<void>,
): Promise<T> {
	return await db.transaction(async (tx) => {
		await beforeSeatLock?.(tx);
		await tx.execute(
			sql`SELECT pg_advisory_xact_lock(${ENTERPRISE_SEAT_LOCK_ID})`,
		);
		await assertCapacity(tx, await resolveCandidates(tx), license);
		return await mutation(tx);
	});
}

/**
 * Every path that adds a user to an existing organization goes through here: it
 * enforces the user's organization limit and the Enterprise license seats.
 * Callers check first whether the person may join at all: a confirmed address
 * where the path needs one, and no open removal. `mutation` checks the removal
 * again under the lock, so a join refused here never ends one.
 */
export async function withEnterpriseSeatForOrganization<T>(
	organizationId: string,
	userId: string,
	mutation: (tx: DbTransaction) => Promise<T>,
	license: EnterpriseLicenseStatus = getEnterpriseLicenseStatus(),
): Promise<T> {
	return await withSeatLock(
		async (tx) => {
			const organization = await tx.query.organization.findFirst({
				where: { id: { eq: organizationId } },
				columns: { plan: true, kind: true, status: true },
			});
			return organization?.kind === "default" &&
				organization.status === "active" &&
				hasOrganizationEnterpriseAccessForLicense(
					license,
					organizationId,
					organization.plan,
				)
				? [userId]
				: [];
		},
		mutation,
		license,
		// Before the global seat lock, so waiting on a teardown of this org or on
		// this user's other joins never stalls joins to other orgs.
		async (tx) => {
			await lockOrganizationMembership(tx, organizationId);
			const organization = await tx.query.organization.findFirst({
				where: { id: { eq: organizationId } },
				columns: { status: true },
			});
			if (organization?.status === "deleted") {
				throw new DeletedOrganizationError(organizationId);
			}
			// Without white-label access there is no admin dashboard to raise the
			// limit in, so self-hosted joins stay uncapped.
			if (hasWhiteLabelAccessForLicense(license)) {
				await assertUserOrganizationCapacity(tx, userId, organizationId);
			}
		},
	);
}

export async function withEnterpriseSeatsForPromotion<T>(
	organizationId: string,
	mutation: (tx: DbTransaction) => Promise<T>,
	license: EnterpriseLicenseStatus = getEnterpriseLicenseStatus(),
): Promise<T> {
	return await withSeatLock(
		async (tx) => {
			const organization = await tx.query.organization.findFirst({
				where: { id: { eq: organizationId } },
				columns: { kind: true, status: true },
			});
			if (
				organization?.kind !== "default" ||
				organization.status !== "active"
			) {
				return [];
			}
			const members = await tx.query.userOrganization.findMany({
				where: { organizationId: { eq: organizationId } },
				columns: { userId: true },
			});
			return members.map((member) => member.userId);
		},
		mutation,
		license,
	);
}

export async function withEnterpriseSeatsForActivation<T>(
	organizationId: string,
	mutation: (tx: DbTransaction) => Promise<T>,
	license: EnterpriseLicenseStatus = getEnterpriseLicenseStatus(),
): Promise<T> {
	return await withSeatLock(
		async (tx) => {
			const organization = await tx.query.organization.findFirst({
				where: { id: { eq: organizationId } },
				columns: { plan: true, kind: true },
			});
			if (
				organization?.kind !== "default" ||
				organization.plan !== "enterprise"
			) {
				return [];
			}
			const members = await tx.query.userOrganization.findMany({
				where: { organizationId: { eq: organizationId } },
				columns: { userId: true },
			});
			return members.map((member) => member.userId);
		},
		mutation,
		license,
	);
}
