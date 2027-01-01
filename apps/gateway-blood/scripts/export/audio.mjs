/**
 * What `src/audio.blood` has to know about a mapping that speaks, sings or writes down what was said. The two
 * endpoints look a mapping up in the catalogue themselves, so there is no TypeScript function to ask.
 */
const root = new URL("../../../../", import.meta.url);
const load = async (path) => await import(new URL(path, root).href);
const { ELEVENLABS_VOICE_IDS } = await load("packages/models/dist/index.js");
const { getProviderDefaultBaseUrl } = await load(
	"packages/actions/dist/index.js",
);
const { getTranscriptionDefaultBaseUrl } = await load(
	"apps/gateway/dist/transcriptions/providers.js",
);

/** Read as they are in the catalogue. */
const COPIED = [
	...["inputPrice", "outputPrice", "requestPrice", "inputCharacterPrice"],
	...["inputAudioPrice", "outputAudioPrice", "inputAudioHourPrice"],
	"minBilledAudioSeconds",
];

export function describe(mapping) {
	const { providerId, speechGenerations, transcriptions } = mapping;
	if (!speechGenerations && !transcriptions) {
		return undefined;
	}
	if (mapping.region !== undefined) {
		// The endpoints read the catalogue before regions are written out.
		throw new Error(`${providerId}/${mapping.externalId} speaks in regions`);
	}
	return {
		speaks: speechGenerations === true,
		transcribes: transcriptions === true,
		...Object.fromEntries(COPIED.map((key) => [key, mapping[key]])),
		music: mapping.musicGenerations === true,
		textPrompt: mapping.speechTextPrompt === true,
		styleMetadata: mapping.speechStyleMetadata === true,
		instruction: mapping.speechInstruction === true ? true : undefined,
		languages: mapping.supportedSpeechLanguages,
		voices: (mapping.supportedVoices ?? []).map((name) => ({
			name,
			id: providerId === "elevenlabs" ? ELEVENLABS_VOICE_IDS[name] : undefined,
		})),
		// Speech has a table of its own for this.
		transcriptionUrl: transcriptions
			? (getTranscriptionDefaultBaseUrl(providerId) ??
				getProviderDefaultBaseUrl(providerId))
			: undefined,
	};
}
