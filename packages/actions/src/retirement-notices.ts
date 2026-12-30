import { db } from "@llmgateway/db";

import type { notification } from "@llmgateway/db";

type NotificationRow = Pick<
	typeof notification.$inferSelect,
	"id" | "type" | "eventKey" | "projectId" | "message"
>;

export type RetirementKind = "deprecated" | "deactivated";

/** Shown once per email, after the grouped notices. */
export const RETIREMENT_ADVICE =
	"Move to a newer active model before this date; compare capabilities and pricing in the model catalogue.";

const list = new Intl.ListFormat("en-US", { type: "conjunction" });

const EVENT_KEY =
	/^retirement:[^:]+:(.+):(deprecated|deactivated):(\d{4}-\d{2}-\d{2})T/;

export function retirementEventKey(
	audience: string,
	mappingId: string,
	kind: RetirementKind,
	date: Date,
): string {
	return `retirement:${audience}:${mappingId}:${kind}:${date.toISOString()}`;
}

function unique(values: string[]): string[] {
	return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

/**
 * Retirements are stored per mapping and project, so access checks and
 * deduplication stay exact. For display, merge the rows about the same model
 * and date into one notice that lists every provider and project. Other rows
 * pass through as groups of one, in their original order.
 */
export async function groupRetirementNotices<T extends NotificationRow>(
	rows: T[],
): Promise<{ message: string; rows: [T, ...T[]] }[]> {
	const events = new Map(
		rows.flatMap((row) => {
			const match =
				row.type === "model_retirement" ? EVENT_KEY.exec(row.eventKey) : null;
			return match
				? [[row.id, { mappingId: match[1], kind: match[2], date: match[3] }]]
				: [];
		}),
	);
	if (events.size === 0) {
		return rows.map((row) => ({ message: row.message, rows: [row] }));
	}
	const projectIds = rows.flatMap((row) =>
		events.has(row.id) && row.projectId ? [row.projectId] : [],
	);
	const [mappings, projects] = await Promise.all([
		db.query.modelProviderMapping.findMany({
			columns: { id: true, modelId: true, providerId: true, region: true },
			where: {
				id: { in: [...new Set([...events.values()].map((e) => e.mappingId))] },
			},
		}),
		db.query.project.findMany({
			columns: { id: true, name: true },
			where: { id: { in: [...new Set(projectIds)] } },
			with: { organization: { columns: { name: true } } },
		}),
	]);
	const mappingById = new Map(mappings.map((m) => [m.id, m]));
	const projectById = new Map(projects.map((p) => [p.id, p]));

	const groups = new Map<string, [T, ...T[]]>();
	for (const row of rows) {
		const event = events.get(row.id);
		const mapping = event && mappingById.get(event.mappingId);
		const key = mapping
			? `${mapping.modelId}:${event.kind}:${event.date}`
			: row.id;
		const group = groups.get(key);
		if (group) {
			group.push(row);
		} else {
			groups.set(key, [row]);
		}
	}

	return [...groups.values()].map((group) => {
		const event = events.get(group[0].id);
		const model = event && mappingById.get(event.mappingId)?.modelId;
		if (!model) {
			return { message: group[0].message, rows: group };
		}
		const regions = new Map<string, string[]>();
		for (const row of group) {
			const mapping = mappingById.get(events.get(row.id)!.mappingId)!;
			regions.set(mapping.providerId, [
				...(regions.get(mapping.providerId) ?? []),
				mapping.region ?? "default",
			]);
		}
		const providers = unique([...regions.keys()]).map((provider) => {
			const names = unique(regions.get(provider)!);
			return names.length === 1 && names[0] === "default"
				? provider
				: `${provider} (${names.join(", ")})`;
		});
		const used = [...new Set(group.map((row) => row.projectId))].flatMap(
			(id) => projectById.get(id ?? "") ?? [],
		);
		// Every organization starts with a "Default Project"; tell them apart.
		const names = unique(
			used.map((project) =>
				used.some((p) => p.id !== project.id && p.name === project.name)
					? `${project.name} (${project.organization?.name})`
					: project.name,
			),
		);
		return {
			message: `${model} is scheduled to be ${event.kind} on ${event.date} on ${list.format(providers)}.\nUsed in the last 30 days by: ${names.join(", ")}`,
			rows: group,
		};
	});
}
