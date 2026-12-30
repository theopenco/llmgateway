import type {
	ModelView,
	OrganizationCostGroupBy,
	ProjectCostTimeseriesGroupBy,
} from "@/lib/types";

export type UsageBreakdownScope = "organization" | "project";
export const MODEL_BREAKDOWNS = [
	{ value: "canonical", label: "Canonical" },
	{ value: "mapping", label: "Mappings" },
	{ value: "provider", label: "Providers" },
	{ value: "family", label: "Families" },
] as const;
/** `preferred` is the remembered view, used when the URL names none. */
export function parseModelView(
	value: string | null,
	preferred: ModelView,
): ModelView {
	return (
		MODEL_BREAKDOWNS.find((option) => option.value === value)?.value ??
		preferred
	);
}
export function parseUsageBreakdown(
	params: Pick<URLSearchParams, "get">,
	scope: "organization",
	preferred: ModelView,
): { groupBy: OrganizationCostGroupBy; modelView: ModelView };
export function parseUsageBreakdown(
	params: Pick<URLSearchParams, "get">,
	scope: "project",
	preferred: ModelView,
): { groupBy: ProjectCostTimeseriesGroupBy; modelView: ModelView };
export function parseUsageBreakdown(
	params: Pick<URLSearchParams, "get">,
	scope: UsageBreakdownScope,
	preferred: ModelView,
) {
	const value = params.get("breakdown");
	const groupBy =
		value === "api-key" ||
		value === "user" ||
		(value === "project" && scope === "organization") ||
		(value === "source" && scope === "project")
			? value
			: "model";
	return {
		groupBy,
		modelView: parseModelView(params.get("modelView"), preferred),
	};
}
export function updateUsageBreakdown(params: URLSearchParams, value: string) {
	const next = new URLSearchParams(params);
	if (MODEL_BREAKDOWNS.some((option) => option.value === value)) {
		next.delete("breakdown");
		next.set("modelView", value);
	} else {
		next.set("breakdown", value);
	}
	return next;
}
