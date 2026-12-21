import { activeStudioModels } from "./model-preferences";

import type { ApiModel } from "@/lib/fetch-models";

export function speechModels(models: readonly ApiModel[]): ApiModel[] {
	return activeStudioModels(models).flatMap((model) => {
		const mappings = model.mappings.filter(
			(mapping) => mapping.speechGenerations === true,
		);
		return mappings.length ? [{ ...model, mappings }] : [];
	});
}

export function initialAudioModels(
	saved: readonly (string | null | undefined)[],
	offered: readonly { id: string }[],
): string[] {
	const offeredIds = new Set(offered.map((model) => model.id));
	for (const value of saved) {
		const ids = value?.split(",").filter((id) => offeredIds.has(id)) ?? [];
		if (ids.length > 0) {
			return ids.slice(0, 3);
		}
	}
	const first = offered[0];
	return first ? [first.id] : [];
}
