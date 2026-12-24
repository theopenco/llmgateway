import { gatewayClient } from "@/api/gateway";
import { blobBase64 } from "@/lib/blob";
import { selectedMappings } from "@/lib/models";

import { getModelAudioConfig } from "@llmgateway/shared/audio-generation-config";

import type { paths } from "@/lib/api/v1";
import type { CatalogModel } from "@/lib/models";
import type {
	AudioFormat,
	AudioModelConfig,
} from "@llmgateway/shared/audio-generation-config";

export type AudioHistoryItem =
	paths["/playground/audio-history"]["get"]["responses"][200]["content"]["application/json"]["items"][number];
export type AudioResult = AudioHistoryItem["models"][number];
export type AudioGeneration = NonNullable<
	paths["/playground/audio-history"]["post"]["requestBody"]
>["content"]["application/json"];
export interface AudioSettings {
	voice: string;
	format: AudioFormat;
	speed: number;
	instructions: string;
}

/** What a model can say and how; voices in the catalogue win. */
export function audioConfig(
	catalogue: readonly CatalogModel[],
	model: string,
): AudioModelConfig {
	const config = getModelAudioConfig(model);
	const voices = selectedMappings(catalogue, model)[0]?.supportedVoices;
	return voices?.length
		? {
				...config,
				voices,
				defaultVoice: voices.includes(config.defaultVoice)
					? config.defaultVoice
					: voices[0],
			}
		: config;
}

/** The chosen voice as this model spells it (Serena, serena), or its own. */
export function fitVoice(
	chosen: string,
	{ voices, defaultVoice }: Pick<AudioModelConfig, "voices" | "defaultVoice">,
) {
	return (
		voices.find((voice) => voice === chosen) ??
		voices.find((voice) => voice.toLowerCase() === chosen.toLowerCase()) ??
		defaultVoice
	);
}

export function defaultAudioSettings(config: AudioModelConfig): AudioSettings {
	return {
		voice: config.defaultVoice,
		format: config.defaultFormat,
		speed: 1,
		instructions: "",
	};
}

export async function generateSpeech(
	projectId: string,
	model: string,
	input: string,
	settings: AudioSettings,
	config = getModelAudioConfig(model),
): Promise<AudioResult> {
	try {
		const format = config.availableFormats.includes(settings.format)
			? settings.format
			: config.defaultFormat;
		const voice = fitVoice(settings.voice, config);
		const gateway = await gatewayClient(projectId, model);
		const { data, response } = await gateway.POST("/v1/audio/speech", {
			parseAs: "blob",
			body: {
				model,
				input: input.trim(),
				// Models without preset voices (music, Qwen TTS Next) get none.
				...(voice ? { voice } : {}),
				response_format: format,
				...(config.supportsSpeed &&
				config.availableSpeeds.includes(settings.speed)
					? { speed: settings.speed }
					: {}),
				...(config.supportsInstructions && settings.instructions.trim()
					? { instructions: settings.instructions.trim() }
					: {}),
			},
		});
		if (!data?.size) {
			throw new Error("The model returned no audio.");
		}
		return {
			modelId: model,
			modelName: model,
			...(voice && { voice }),
			audio: {
				base64: await blobBase64(data),
				mediaType:
					response.headers.get("content-type")?.split(";")[0] ?? "audio/mpeg",
			},
		};
	} catch (error) {
		return {
			modelId: model,
			modelName: model,
			audio: null,
			error:
				error instanceof Error ? error.message : "Speech generation failed.",
		};
	}
}

/** Turns a WAV recording into text. */
export async function transcribeRecording(
	projectId: string,
	model: string,
	base64: string,
	signal: AbortSignal,
) {
	const gateway = await gatewayClient(projectId, model);
	signal.throwIfAborted();
	const form = new FormData();
	form.append("model", model);
	form.append("file", {
		uri: `data:audio/wav;base64,${base64}`,
		type: "audio/wav",
		name: "dictation.wav",
	});
	const { data } = await gateway.POST("/v1/audio/transcriptions", {
		signal,
		body: { model },
		bodySerializer: () => form,
	});
	return data?.text?.trim() ?? "";
}
