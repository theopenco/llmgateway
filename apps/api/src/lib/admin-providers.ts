import { db, tables } from "@llmgateway/db";
import { providers } from "@llmgateway/models";

export interface AdminProvider {
	id: string;
	name: string;
	color: string | null;
	status: "active" | "inactive";
	/** `database`: known only as a row, such as an Airside carrier. */
	source: "catalogue" | "database";
	/** Requests on platform keys in the last hour, from the worker's rollup. */
	recentRequests: number;
}

/**
 * Every provider an admin can reference: the static catalogue plus database
 * rows, which also hold Airside carriers and providers that left the catalogue
 * (inactive). A catalogue entry wins over its row.
 */
export async function listAdminProviders(): Promise<AdminProvider[]> {
	const rows = await db
		.select({
			id: tables.provider.id,
			name: tables.provider.name,
			color: tables.provider.color,
			status: tables.provider.status,
			recentRequests: tables.provider.logsCount,
		})
		.from(tables.provider);
	const rowsById = new Map(rows.map((row) => [row.id, row]));
	const catalogueIds = new Set<string>(providers.map(({ id }) => id));
	return [
		...providers.map(({ id, name, color }) => ({
			id,
			name,
			color: color ?? null,
			status: "active" as const,
			source: "catalogue" as const,
			recentRequests: rowsById.get(id)?.recentRequests ?? 0,
		})),
		...rows
			.filter((row) => !catalogueIds.has(row.id))
			.map((row) => ({ ...row, source: "database" as const })),
	];
}
