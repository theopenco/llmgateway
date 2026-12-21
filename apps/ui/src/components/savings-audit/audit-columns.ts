import type { Decimal } from "decimal.js";

// Catalogue-free pieces of the audit, imported statically by the page.
// Everything that pulls in @llmgateway/models stays in ./audit, which the
// client loads on demand.

export const COLUMN_ROLES = [
	"model",
	"inputTokens",
	"outputTokens",
	"cachedTokens",
	"cost",
] as const;
export type ColumnRole = (typeof COLUMN_ROLES)[number];
export type ColumnMapping = Partial<Record<ColumnRole, string>>;

export const REQUIRED_ROLES: readonly ColumnRole[] = [
	"model",
	"inputTokens",
	"outputTokens",
];

export const ROLE_LABELS: Record<ColumnRole, string> = {
	model: "Model",
	inputTokens: "Input tokens",
	outputTokens: "Output tokens",
	cachedTokens: "Cached input tokens",
	cost: "Cost (USD)",
};

// Header names used by common usage exports, most specific first.
const COLUMN_ALIASES: Record<ColumnRole, string[]> = {
	model: ["model_permaslug", "model_slug", "model_id", "model_name", "model"],
	inputTokens: [
		"tokens_prompt",
		"prompt_tokens",
		"input_tokens",
		"n_context_tokens_total",
		"native_tokens_prompt",
	],
	outputTokens: [
		"tokens_completion",
		"completion_tokens",
		"output_tokens",
		"n_generated_tokens_total",
		"native_tokens_completion",
	],
	cachedTokens: [
		"tokens_cached",
		"cached_tokens",
		"input_cached_tokens",
		"cache_read_input_tokens",
		"native_tokens_cached",
	],
	cost: ["cost_total", "total_cost", "cost_usd", "amount_usd", "cost"],
};

function normalizeHeader(header: string): string {
	return header
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
}

/** Guess which CSV column plays each role from its header name. */
export function detectColumns(headers: string[]): ColumnMapping {
	const byNormalized = new Map<string, string>();
	for (const header of headers) {
		const key = normalizeHeader(header);
		if (!byNormalized.has(key)) {
			byNormalized.set(key, header);
		}
	}
	const mapping: ColumnMapping = {};
	for (const role of COLUMN_ROLES) {
		const alias = COLUMN_ALIASES[role].find((name) => byNormalized.has(name));
		if (alias) {
			mapping[role] = byNormalized.get(alias);
		}
	}
	return mapping;
}

export function missingRoles(mapping: ColumnMapping): ColumnRole[] {
	return REQUIRED_ROLES.filter((role) => !mapping[role]);
}

/** USD with enough digits that small audits do not read as $0.00. */
export function formatAuditUsd(amount: Decimal): string {
	const abs = amount.abs();
	const digits = abs.gt(0) && abs.lt(1) ? 4 : 2;
	const formatted = new Intl.NumberFormat("en-US", {
		style: "currency",
		currency: "USD",
		minimumFractionDigits: 2,
		maximumFractionDigits: digits,
	}).format(abs.toNumber());
	return amount.isNegative() ? `-${formatted}` : formatted;
}
