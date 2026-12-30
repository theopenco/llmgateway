import { usedModelBaseId } from "./used-model.js";

/**
 * How model usage is grouped. `canonical` folds every provider and region that
 * served a model into one row; `mapping` keeps each `provider/model[:region]`.
 */
export type ModelView = "canonical" | "mapping";

/** Remembers the choice across pages and lets the server render it. */
export const MODEL_VIEW_COOKIE_NAME = "analytics_model_view";

export function parseModelView(value: string | null | undefined): ModelView {
	return value === "mapping" ? "mapping" : "canonical";
}

/** Series key of a usage row. Rows without a recorded model stay "unknown". */
export function modelViewKey(
	usedModel: string,
	usedProvider: string,
	view: ModelView,
): string {
	if (!usedModel || usedModel === "unknown") {
		return "unknown";
	}
	if (view === "canonical") {
		return usedModelBaseId(usedModel, usedProvider);
	}
	return usedModel.includes("/") || !usedProvider
		? usedModel
		: `${usedProvider}/${usedModel}`;
}
