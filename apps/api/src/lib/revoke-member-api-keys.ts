import {
	and,
	drizzleCache,
	eq,
	getTableName,
	inArray,
	ne,
	tables,
	type db,
} from "@llmgateway/db";

/**
 * Soft-delete the personal API keys a member created in an organization. Run it
 * in the transaction that deletes their membership, so neither happens without
 * the other, and call `evictMemberAccess` after the commit.
 *
 * Scoped to `keyType: "user"` on purpose: platform and end-user keys are shared
 * org infrastructure that must not break because the individual who happened to
 * create them left.
 *
 * @returns the number of keys revoked.
 */
export async function revokeMemberApiKeys(
	database: Pick<typeof db, "select" | "update">,
	userId: string,
	organizationId: string,
): Promise<number> {
	const revoked = await database
		.update(tables.apiKey)
		.set({ status: "deleted" })
		.where(
			and(
				eq(tables.apiKey.createdBy, userId),
				inArray(
					tables.apiKey.projectId,
					database
						.select({ id: tables.project.id })
						.from(tables.project)
						.where(eq(tables.project.organizationId, organizationId)),
				),
				eq(tables.apiKey.keyType, "user"),
				ne(tables.apiKey.status, "deleted"),
			),
		)
		.returning({ id: tables.apiKey.id });
	return revoked.length;
}

/**
 * Evict the gateway's cached keys and memberships, so that a former member's
 * next request is refused. Call it after the commit: until then a request can
 * cache the old rows again.
 */
export async function evictMemberAccess(): Promise<void> {
	await drizzleCache.onMutate({
		tables: [
			getTableName(tables.apiKey),
			getTableName(tables.userOrganization),
			getTableName(tables.userProject),
		],
	});
}
