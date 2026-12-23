import { activeStudioModels } from "./model-preferences";

import type { AudioModelConfig } from "@/lib/audio-gen";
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

/**
 * The picked voice in the model's own spelling, or the model's default when it
 * lacks the voice. Providers of one model can differ in case (Serena, serena).
 */
export function voiceForModel(
	picked: string,
	{ voices, defaultVoice }: Pick<AudioModelConfig, "voices" | "defaultVoice">,
): string {
	if (voices.includes(picked)) {
		return picked;
	}
	const lower = picked.toLowerCase();
	return voices.find((voice) => voice.toLowerCase() === lower) ?? defaultVoice;
}
