export interface AuditLogDetailLine {
	label: string;
	value: string;
}

export interface AuditLogDetails {
	title: string | null;
	lines: AuditLogDetailLine[];
}

const MAX_VALUE_LENGTH = 120;

// Rendered in the actor column or the title.
const HIDDEN_KEYS = new Set(["actorType", "resourceName", "targetUserEmail"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSameValue(a: unknown, b: unknown): boolean {
	return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export function humanizeAuditLogField(field: string): string {
	const words = field
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/_/g, " ")
		.toLowerCase()
		.replace(/\b(api|id|ids|sso|scim|iam|ip|url)\b/g, (word) =>
			word === "ids" ? "IDs" : word.toUpperCase(),
		);
	return words.charAt(0).toUpperCase() + words.slice(1);
}

export function formatAuditLogValue(value: unknown): string {
	if (value === null || value === undefined || value === "") {
		return "none";
	}
	let text: string;
	if (typeof value === "string") {
		// Date-only values are stored as midnight UTC.
		text = /^\d{4}-\d{2}-\d{2}T00:00:00(\.000)?Z$/.test(value)
			? value.slice(0, 10)
			: value;
	} else if (typeof value === "number" || typeof value === "boolean") {
		text = String(value);
	} else {
		text = JSON.stringify(value);
	}
	return text.length > MAX_VALUE_LENGTH
		? `${text.slice(0, MAX_VALUE_LENGTH - 1)}…`
		: text;
}

/**
 * Turns audit log metadata into readable lines: `changes: { field: { old, new } }`
 * entries, legacy `previousX` / `newX` pairs, then the remaining fields.
 */
export function describeAuditLogMetadata(metadata: unknown): AuditLogDetails {
	if (!isRecord(metadata)) {
		return { title: null, lines: [] };
	}

	const titleParts = [metadata.resourceName, metadata.targetUserEmail].filter(
		(part): part is string => typeof part === "string" && part.length > 0,
	);
	const lines: AuditLogDetailLine[] = [];
	const consumed = new Set<string>();

	if (isRecord(metadata.changes)) {
		for (const [field, change] of Object.entries(metadata.changes)) {
			lines.push({
				label: humanizeAuditLogField(field),
				value:
					isRecord(change) && ("old" in change || "new" in change)
						? `${formatAuditLogValue(change.old)} → ${formatAuditLogValue(change.new)}`
						: formatAuditLogValue(change),
			});
		}
	}

	for (const key of Object.keys(metadata)) {
		const match = /^previous([A-Z]\w*)$/.exec(key);
		const newKey = match ? `new${match[1]}` : null;
		if (!match || !newKey || !(newKey in metadata)) {
			continue;
		}
		consumed.add(key);
		consumed.add(newKey);
		const previous = metadata[key];
		const next = metadata[newKey];
		if (!isSameValue(previous, next)) {
			lines.push({
				label: humanizeAuditLogField(match[1]),
				value: `${formatAuditLogValue(previous)} → ${formatAuditLogValue(next)}`,
			});
		}
	}

	for (const [key, value] of Object.entries(metadata)) {
		const isStructuredChanges = key === "changes" && isRecord(value);
		if (
			HIDDEN_KEYS.has(key) ||
			isStructuredChanges ||
			consumed.has(key) ||
			value === undefined
		) {
			continue;
		}
		lines.push({
			label: humanizeAuditLogField(key),
			value: formatAuditLogValue(value),
		});
	}

	return {
		title: titleParts.length > 0 ? titleParts.join(" · ") : null,
		lines,
	};
}
