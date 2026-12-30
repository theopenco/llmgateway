import { supportsRealtimeTranscription } from "@/lib/transcription-model";

import type { operations } from "@/lib/api/v1";

export type CatalogModel =
	operations["internal_get_models"]["responses"][200]["content"]["application/json"]["models"][number];
export type CatalogMapping = CatalogModel["mappings"][number];

/** "writing" leaves out chat models that also draw. */
export type ModelOutput =
	| "text"
	| "writing"
	| "image"
	| "video"
	| "audio"
	| "transcription"
	| "decision";
export type ModelCapability = "realtime" | "realtimeTranscription";

export const modelFilters = [
	{ id: "all", label: "All" },
	{ id: "favorites", label: "Favorites" },
	{ id: "free", label: "Free" },
	{ id: "vision", label: "Sees images" },
	{ id: "reasoning", label: "Reasoning" },
	{ id: "webSearch", label: "Web search" },
	{ id: "document", label: "Reads files" },
	{ id: "tools", label: "Uses apps" },
] as const;
export type ModelFilter = (typeof modelFilters)[number]["id"];

export function isLive(mapping: CatalogMapping) {
	return (
		mapping.status === "active" &&
		(!mapping.deactivatedAt ||
			new Date(mapping.deactivatedAt).getTime() > Date.now())
	);
}

/** `provider/model:region` for a mapping, the form the gateway pins to. */
export function mappingId(model: CatalogModel, mapping: CatalogMapping) {
	return `${mapping.providerId}/${model.id}${mapping.region ? `:${mapping.region}` : ""}`;
}

/** The catalogue id inside a selection such as `openai/gpt-5:eu`. */
export function modelId(selection: string) {
	return selection.split("/").pop()?.split(":")[0] ?? selection;
}

export function findModel(
	models: readonly CatalogModel[] | undefined,
	selection: string,
) {
	const id = modelId(selection);
	return models?.find((model) => model.id === id);
}

/** Live mappings a selection can reach: all of them, or the pinned one. */
export function selectedMappings(
	models: readonly CatalogModel[] | undefined,
	selection: string,
) {
	const model = findModel(models, selection);
	const live = model?.mappings.filter(isLive) ?? [];
	return model && selection.includes("/")
		? live.filter(
				(mapping) =>
					mappingId(model, mapping) === selection ||
					`${mapping.providerId}/${model.id}` === selection,
			)
		: live;
}

/** What a selection can do with a message; Auto can reach a model for each. */
export function turnAbilities(
	models: readonly CatalogModel[] | undefined,
	selection: string,
) {
	const model = findModel(models, selection);
	const mappings = selectedMappings(models, selection);
	const can = (
		key: "vision" | "audio" | "document" | "reasoning" | "webSearch",
	) =>
		selection === "auto" ||
		!model ||
		mappings.some((mapping) => !!mapping[key]);
	return {
		vision: can("vision"),
		audio: can("audio"),
		document: can("document"),
		reasoning: can("reasoning"),
		webSearch: can("webSearch"),
		draws: !!model?.output?.includes("image"),
		readsDocuments: !!model?.output?.includes("ocr"),
		fast: mappings.some((mapping) =>
			mapping.serviceTiers?.includes("priority"),
		),
		efforts: [
			...new Set(mappings.flatMap((mapping) => mapping.reasoningEfforts ?? [])),
		],
	};
}
export type TurnAbilities = ReturnType<typeof turnAbilities>;

export function modelName(
	models: readonly CatalogModel[] | undefined,
	selection: string,
) {
	if (!selection) {
		return "Choose a model";
	}
	if (selection === "auto") {
		return "Auto";
	}
	return findModel(models, selection)?.name ?? modelId(selection);
}

function supports(mapping: CatalogMapping, capability: ModelCapability) {
	return capability === "realtimeTranscription"
		? supportsRealtimeTranscription(mapping)
		: !!mapping.realtime && mapping.realtimeProtocol !== "live";
}

/** Voice and dictation models answer calls, not messages. */
function isCallModel(model: CatalogModel) {
	return (
		model.mappings.length > 0 &&
		model.mappings.every(
			(mapping) =>
				!!mapping.realtime ||
				!!mapping.realtimeTranscription ||
				mapping.realtimeProtocol === "live",
		)
	);
}

function writes(model: CatalogModel) {
	return (
		(!model.output || model.output.includes("text")) && !isCallModel(model)
	);
}

/**
 * Models changed to stop declining requests. An App Store app keeps the
 * safeguards on, so these stay on the web.
 */
export function isUnguarded(selection: string) {
	return /uncensored|abliterated|-cyber/.test(selection);
}

/** Models that can do the job today, each narrowed to what can do it. */
export function eligibleModels(
	models: readonly CatalogModel[],
	output: ModelOutput,
	capability?: ModelCapability,
) {
	return models
		.map((model) => ({
			...model,
			mappings: model.mappings
				.filter(
					(mapping) =>
						isLive(mapping) &&
						(capability
							? supports(mapping, capability)
							: output === "audio"
								? !!mapping.speechGenerations
								: output !== "transcription" || !mapping.realtimeTranscription),
				)
				// A model's own maker comes before companies that resell it.
				.sort(
					(a, b) =>
						Number(b.providerId === model.family) -
						Number(a.providerId === model.family),
				),
		}))
		.filter(
			(model) =>
				model.status === "active" &&
				!isUnguarded(model.id) &&
				model.mappings.length > 0 &&
				(capability
					? true
					: output === "text" || output === "writing"
						? writes(model) &&
							(output === "text" || !model.output?.includes("image"))
						: !!model.output?.includes(output)),
		);
}

/**
 * What each screen begins with. The catalogue lists the newest model first, and
 * a new one can be there before its company lets us use it.
 */
export const starters = {
	video: "gemini-omni-1.2-flash",
	audio: "gpt-4o-mini-tts",
	decision: "gemini-decision-1",
	transcription: "voxtral-small-transcribe-3-1",
	realtime: "grok-voice-3-0",
	realtimeTranscription: "scribe-v3-live",
} as const;

export function starterFirst(
	offered: CatalogModel[],
	use: keyof typeof starters,
) {
	const starter = offered.find((model) => model.id === starters[use]);
	return starter
		? [starter, ...offered.filter((model) => model !== starter)]
		: offered;
}

export function matchesFilter(
	model: CatalogModel,
	filter: ModelFilter,
	favorites: readonly string[],
) {
	switch (filter) {
		case "all":
			return true;
		case "favorites":
			return favorites.includes(model.id);
		case "free":
			return !!model.free;
		default:
			return model.mappings.some(
				(mapping) => isLive(mapping) && !!mapping[filter],
			);
	}
}

/** What a model can do, in the order the picker shows it. */
export function modelAbilities(model: CatalogModel) {
	const some = (key: "vision" | "reasoning" | "webSearch" | "tools") =>
		model.mappings.some((mapping) => isLive(mapping) && !!mapping[key]);
	return [
		some("vision") && ({ icon: "visible", label: "Sees images" } as const),
		some("reasoning") && ({ icon: "brain", label: "Reasoning" } as const),
		some("webSearch") && ({ icon: "globe", label: "Web search" } as const),
		some("tools") && ({ icon: "connectors", label: "Uses apps" } as const),
	].filter((ability) => !!ability);
}
