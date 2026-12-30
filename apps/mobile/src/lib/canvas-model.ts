import { createModelPreference } from "@/lib/model-preference";

/** The web app's choice. Auto can pick a model too small to draw a screen. */
export const defaultCanvasModel = "claude-sonnet-5-5";

export const {
	clear: clearCanvasModel,
	load: loadCanvasModel,
	save: saveCanvasModel,
	useModel: useCanvasModel,
} = createModelPreference("canvas", defaultCanvasModel);
