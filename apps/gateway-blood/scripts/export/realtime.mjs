/**
 * The mappings of `/v1/realtime` and `/v1/live/sessions`, in the order of the catalogue, which decides
 * between two that fit. `src/realtime_catalog.blood` reads them.
 */
const importPackage = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);

const { models } = await importPackage("models/dist/index.js");
const { getUpstreamClientRequestIdHeader } = await importPackage(
	"actions/dist/index.js",
);

const PRICES = [
	...["inputPrice", "cachedInputPrice", "inputAudioPrice"],
	...["cachedInputAudioPrice", "imageInputPrice", "cachedImageInputPrice"],
	...["outputPrice", "outputAudioPrice", "requestPrice"],
	...["inputAudioHourPrice", "inputTextItemPrice", "standbyAudioHourPrice"],
];

export const realtime = models.flatMap((model) =>
	model.providers
		.filter(
			(mapping) =>
				(mapping.realtime === true || mapping.realtimeTranscription === true) &&
				// Qwen-Audio-Live is not ported: the TypeScript gateway keeps its sessions.
				!(
					mapping.providerId === "alibaba" && mapping.realtimeProtocol === "live"
				),
		)
		.map((mapping) => ({
			model: model.id,
			aliases: model.aliases ?? [],
			providerId: mapping.providerId,
			externalId: mapping.externalId,
			region: mapping.region,
			speaks: mapping.realtime === true,
			protocol: mapping.realtimeProtocol,
			transcribes: mapping.realtimeTranscription === true,
			turnDetection: mapping.realtimeTranscriptionTurnDetection,
			vision: mapping.vision === true,
			voices: mapping.supportedVoices ?? [],
			deactivatedAtMs: mapping.deactivatedAt?.getTime(),
			requestIdHeader:
				getUpstreamClientRequestIdHeader(mapping.providerId) ?? undefined,
			prices: Object.fromEntries(
				PRICES.filter((name) => mapping[name] !== undefined).map((name) => [
					name,
					mapping[name],
				]),
			),
		})),
);
