import { db, inArray, sql, tables } from "@llmgateway/db";

import type { AdminRole } from "@/middleware/admin.js";
import type { SQL } from "@llmgateway/db";

/**
 * Staff only: one row per user, address and user agent, from the current
 * sessions and, for the role that can block accounts, the retained sign-in
 * records (which survive a block, sign-out and session expiry). Support and
 * viewers get the current sessions only. `by` narrows both sources to users or
 * addresses.
 */
export function signInAddresses(
	role: AdminRole | null,
	by: {
		userIds?: string[];
		ipAddresses?: string[];
	},
) {
	const s = tables.session;
	const r = tables.signInRecord;
	const where = (column: {
		userId: typeof s.userId | typeof r.userId;
		ipAddress: typeof s.ipAddress | typeof r.ipAddress;
	}): SQL => {
		const conditions = [
			...(by.userIds ? [inArray(column.userId, by.userIds)] : []),
			...(by.ipAddresses ? [inArray(column.ipAddress, by.ipAddresses)] : []),
		];
		if (conditions.length === 0) {
			throw new Error("signInAddresses needs users or addresses");
		}
		return sql.join(conditions, sql` and `);
	};
	const all = db
		.select({
			userId: sql<string>`${s.userId}`.as("user_id"),
			ipAddress: sql<string>`coalesce(${s.ipAddress}, '')`.as("ip_address"),
			userAgent: sql<string>`left(coalesce(${s.userAgent}, ''), 512)`.as(
				"user_agent",
			),
			firstSeenAt: sql<Date>`${s.createdAt}`.as("first_seen_at"),
			lastSeenAt: sql<Date>`${s.updatedAt}`.as("last_seen_at"),
		})
		.from(s)
		.where(where(s))
		.unionAll(
			db
				.select({
					userId: sql<string>`${r.userId}`.as("user_id"),
					ipAddress: sql<string>`${r.ipAddress}`.as("ip_address"),
					userAgent: sql<string>`${r.userAgent}`.as("user_agent"),
					firstSeenAt: sql<Date>`${r.firstSeenAt}`.as("first_seen_at"),
					lastSeenAt: sql<Date>`${r.lastSeenAt}`.as("last_seen_at"),
				})
				.from(r)
				.where(role === "admin" ? where(r) : sql`false`),
		)
		.as("sign_in_sources");
	return db
		.select({
			userId: all.userId,
			ipAddress: all.ipAddress,
			userAgent: all.userAgent,
			firstSeenAt: sql<Date>`min(${all.firstSeenAt})`
				.mapWith(s.createdAt)
				.as("first_seen"),
			lastSeenAt: sql<Date>`max(${all.lastSeenAt})`
				.mapWith(s.updatedAt)
				.as("last_seen"),
		})
		.from(all)
		.groupBy(all.userId, all.ipAddress, all.userAgent)
		.as("sign_in_addresses");
}
