import type { ApiModel } from "@/lib/fetch-models";

/** Outputs that no chat surface or studio can serve. */
const NON_CHAT_OUTPUTS = [
	"embedding",
	"rerank",
	"decision",
	"search",
	"transcription",
];

export interface ModelStudio {
	/** Studio name, e.g. "Video Studio". */
	name: string;
	/** What the model is, completing "<model> is …". */
	kind: string;
	href: string;
}

/**
 * Whether only the gateway's /v1/live/sessions endpoint serves the model
 * (OpenAI Live). No Lounge surface speaks that protocol yet.
 */
function isLiveOnlyModel(model: Pick<ApiModel, "mappings">): boolean {
	return (
		model.mappings.length > 0 &&
		model.mappings.every((mapping) => mapping.realtimeProtocol === "live")
	);
}

/**
 * Whether the chat model picker lists the model. Models served by a studio
 * stay listed and open it on selection (getModelStudio).
 */
export function isChatPickerModel(
	model: Pick<ApiModel, "output" | "mappings">,
): boolean {
	return (
		!NON_CHAT_OUTPUTS.some((output) => model.output?.includes(output)) &&
		!isLiveOnlyModel(model)
	);
}

/** Group chat is text-only and cannot hand a model off to a studio. */
export function isGroupChatModel(
	model: Pick<ApiModel, "id" | "output" | "mappings">,
): boolean {
	return (
		isChatPickerModel(model) &&
		!model.output?.includes("image") &&
		getModelStudio(model) === null
	);
}

/**
 * The studio that serves a model the chat cannot, or null for chat models
 * and for Live models, which no studio serves.
 */
export function getModelStudio(
	model: Pick<ApiModel, "id" | "output" | "mappings">,
): ModelStudio | null {
	if (isLiveOnlyModel(model)) {
		return null;
	}
	const id = encodeURIComponent(model.id);
	if (model.output?.includes("video")) {
		return {
			name: "Video Studio",
			kind: "a video generation model",
			href: `/video?model=${id}`,
		};
	}
	const servedOnlyBy = (
		capability: "realtime" | "realtimeTranscription",
	): boolean =>
		model.mappings.length > 0 &&
		model.mappings.every((mapping) => mapping[capability] === true);
	if (servedOnlyBy("realtime")) {
		return {
			name: "Voice Calls",
			kind: "a realtime voice model",
			href: `/realtime?model=${id}`,
		};
	}
	if (servedOnlyBy("realtimeTranscription")) {
		return {
			name: "Voice Calls",
			kind: "a realtime transcription model",
			href: `/realtime?mode=transcribe&model=${id}`,
		};
	}
	if (model.output?.includes("audio")) {
		return {
			name: "Audio Studio",
			kind: "a speech generation model",
			href: `/audio?model=${id}`,
		};
	}
	return null;
}
