import { isMappingDeactivated } from "@llmgateway/shared/deactivation";

import type { ApiModel } from "@/lib/fetch-models";

const MODEL_PREFERENCE_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

export const IMAGE_MODEL_COOKIE = "llmgateway_model_image";
export const VIDEO_MODEL_COOKIE = "llmgateway_model_video";
export const AUDIO_MODEL_COOKIE = "llmgateway_model_audio";
export const DECISIONS_MODEL_COOKIE = "llmgateway_model_decisions";
export const CANVAS_MODEL_COOKIE = "llmgateway_model_canvas";
export const REALTIME_MODEL_COOKIE = "llmgateway_model_realtime";
export const REALTIME_TRANSCRIPTION_MODEL_COOKIE =
	"llmgateway_model_realtime_transcription";
export const REALTIME_CALL_TRANSCRIPTION_MODEL_COOKIE =
	"llmgateway_model_realtime_call_transcription";
export const ESCAPE_MODEL_COOKIE = "llmgateway_model_escape";
export const IMAGE_SERVICE_TIER_COOKIE = "llmgateway_image_service_tier";

export function decodeModelPreference(
	value: string | undefined,
): string | null {
	if (!value) {
		return null;
	}

	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

export function getModelPreferenceCookie(name: string): string | null {
	if (typeof document === "undefined") {
		return null;
	}

	const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = document.cookie.match(
		new RegExp(`(?:^|; )${escapedName}=([^;]*)`),
	);

	return decodeModelPreference(match?.[1]);
}

export function setModelPreferenceCookie(name: string, value: string) {
	document.cookie = `${name}=${encodeURIComponent(
		value,
	)}; path=/; max-age=${MODEL_PREFERENCE_COOKIE_MAX_AGE}; samesite=lax`;
}

/**
 * True when a saved `[provider/]model[:region]` preference names a catalogue
 * model whose matching mappings are all deactivated, so the gateway would
 * reject it. Unknown ids are kept: they may be custom or newer than the list.
 */
export function isRetiredModelPreference(
	value: string,
	models: readonly Pick<ApiModel, "id" | "mappings">[],
	now: Date = new Date(),
): boolean {
	const [target] = value.split(":");
	const [providerId, modelId] = target.includes("/")
		? target.split("/", 2)
		: [undefined, target];
	const mappings =
		models
			.find((model) => model.id === modelId)
			?.mappings.filter(
				(mapping) => !providerId || mapping.providerId === providerId,
			) ?? [];
	return (
		mappings.length > 0 &&
		mappings.every(
			(mapping) =>
				mapping.deactivatedAt !== null &&
				new Date(mapping.deactivatedAt) <= now,
		)
	);
}

export const DEFAULT_CANVAS_MODEL = "anthropic/claude-sonnet-5-5";

export function activeStudioModels(models: readonly ApiModel[]) {
	return models.flatMap((model) => {
		const mappings = model.mappings.filter(
			(m) => m.status === "active" && !isMappingDeactivated(m),
		);
		return mappings.length ? [{ ...model, mappings }] : [];
	});
}

export function resolveStudioModels(
	preferences: readonly (string | null | undefined)[],
	models: readonly ApiModel[],
): string[] {
	const available = new Set<string>();
	for (const model of activeStudioModels(models)) {
		available.add(model.id);
		for (const mapping of model.mappings) {
			const route = mapping.providerId + "/" + model.id;
			available.add(route);
			if (mapping.region) {
				available.add(route + ":" + mapping.region);
			}
		}
	}
	for (const saved of preferences) {
		const selected = new Set(
			saved?.split(",").filter((id) => available.has(id)),
		);
		if (selected.size) {
			return Array.from(selected).slice(0, 3);
		}
	}
	const first = available.values().next().value;
	return first ? [first] : [];
}

export function resolveCanvasModel(
	stored: string | null | undefined,
	models: ApiModel[],
): string {
	return (
		resolveStudioModels([stored, DEFAULT_CANVAS_MODEL], models)[0] ??
		DEFAULT_CANVAS_MODEL
	);
}
