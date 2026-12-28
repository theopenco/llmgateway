// Goldens for src/carriers.blood: listings of carriers made up here, and what the exporter says of the deployments the compiled
// `resolve-airside-model.ts` makes of them. Blood makes the same out of the row and of what the catalogue knows.
//
// EACH listings of every deployment of the catalogue, WILD ones with anything a row can say, also of providers the
// catalogue does not have for the model or at all. APIS are what `api_format` says then, also a word nobody knows. KEEP thins them.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";

const {
	WT,
	TESTDATA,
	SEED = "7",
	EACH = "2",
	WILD = "0",
	APIS = "openai-chat-completions",
	KEEP,
} = process.env;
process.env.LOG_LEVEL = "fatal";
const dist = async (path) => await import(`${WT}/${path}`);
const { models, providers, expandProviderRegions } = await dist(
	"packages/models/dist/index.js",
);
const { getTableConfig } = createRequire(`${WT}/packages/db/package.json`)(
	"drizzle-orm/pg-core",
);
const schema = await dist("packages/db/dist/schema.js");
const { catalogueMetadataFromMapping, catalogueMetadataColumns } = await dist(
	"packages/db/dist/airside-catalogue-metadata.js",
);

// `resolveAirsideModel` asks the database for the rows of a name: here it gets those of the case.
let world = [];
const ASKS = "async function selectAirsideRows(";
const CACHES = "async function findAirsidePairsByBareName(";
registerHooks({
	load(url, context, next) {
		const loaded = next(url, context);
		if (!url.endsWith("/gateway/dist/lib/cached-queries.js")) {
			return loaded;
		}
		const source = String(loaded.source);
		if (!source.includes(ASKS) || !source.includes(CACHES)) {
			throw new Error("the rows of carriers are read in another way");
		}
		return {
			...loaded,
			source: `${source.replace(
				CACHES,
				`${CACHES}modelName) {
	return groupAirsideRows(globalThis.carrierRows(modelName));
}
async function unused(`,
			)}`,
		};
	},
});
globalThis.carrierRows = (name) =>
	world.filter((row) => row.mapping.modelId === name);
const { resolveAirsideModel } = await dist(
	"apps/gateway/dist/chat/tools/resolve-airside-model.js",
);
const { exportDeployment, exportMapping } =
	await import("../../scripts/export-catalogue.mjs");
const { isUnknownFormat } = await import("../../scripts/export/endpoints.mjs");

let state = Number(SEED);
const roll = (most) => {
	state = (state * 48271) % 2147483647;
	return state % most;
};
const pick = (list) => list[roll(list.length)];
const some = (share) => roll(100) < share;
const text = (value) =>
	value === undefined || value === null ? null : String(value);

/** The cells of a row in the order of the table's columns, as Postgres sends them. */
function cells(table, values) {
	return getTableConfig(table).columns.map((column) => {
		const key = Object.keys(table).find((name) => table[name] === column);
		const value = values[key];
		if (value === undefined) {
			return null;
		}
		return value instanceof Date
			? value.toISOString().replace("T", " ").replace("Z", "")
			: value;
	});
}

/** The row a carrier gets that imports its deployment from the catalogue. */
function imported(model, mapping) {
	return {
		id: `m-${mapping.providerId}-${model.id}`,
		modelId: model.id,
		providerId: mapping.providerId,
		externalId: mapping.externalId,
		apiFormat: mapping.apiFormat ?? "provider-native",
		region: null,
		decisions: false,
		source: "airside",
		inputPrice: text(mapping.inputPrice),
		outputPrice: text(mapping.outputPrice),
		cachedInputPrice: text(mapping.cachedInputPrice),
		// As Postgres writes it.
		requestPrice: mapping.requestPrice
			? String(Number(mapping.requestPrice))
			: null,
		quantization: mapping.quantization ?? null,
		contextSize: mapping.contextSize ?? null,
		maxOutput: mapping.maxOutput ?? null,
		streaming: mapping.streaming !== false,
		vision: mapping.vision ?? false,
		audio: Boolean(mapping.audio),
		tools: mapping.tools ?? false,
		supportedToolChoices: mapping.supportedToolChoices ?? null,
		requiresBase64Images: mapping.requiresBase64Images ?? false,
		jsonOutput: mapping.jsonOutput ?? false,
		jsonOutputSchema: mapping.jsonOutputSchema ?? false,
		reasoning: mapping.reasoning ?? false,
		reasoningMaxTokens: mapping.reasoningMaxTokens ?? false,
		reasoningEfforts: mapping.reasoningEfforts ?? null,
		webSearch: mapping.webSearch ?? false,
		webSearchFormat: mapping.webSearchFormat ?? null,
		...catalogueMetadataColumns(catalogueMetadataFromMapping(mapping)),
		status: "active",
	};
}

const PRICES = ["0", "0.0000001", "0.00000325", "0.0000150", "3e-6"];
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const PARAMETERS = [
	...["temperature", "max_tokens", "top_p", "frequency_penalty"],
	...["presence_penalty", "stop", "seed", "tools", "tool_choice", "effort"],
	...["reasoning_effort", "parallel_tool_calls", "response_format"],
];
/** Some of a list in any order, all, nothing or null. */
const any = (list) =>
	some(30)
		? null
		: some(10)
			? pick([[], list])
			: list
					.filter(() => some(45))
					.map((item) => [roll(1000), item])
					.toSorted(([a], [b]) => a - b)
					.map(([, item]) => item);
/** Changes that leave the wording of requests alone, but for the last ones. */
const CHANGES = [
	() => ({ inputPrice: pick(PRICES), outputPrice: pick(PRICES) }),
	() => ({ cachedInputPrice: pick([...PRICES, null]) }),
	() => ({ requestPrice: pick(["0.001", "0", null]) }),
	() => ({ contextSize: pick([9000, 200000, null]) }),
	() => ({ maxOutput: pick([1000, 64000, 900000, null]) }),
	() => ({ externalId: pick(["other-id", "vendor/other"]) }),
	() => ({ tools: some(50), jsonOutput: some(50), jsonOutputSchema: some(50) }),
	() => ({ vision: some(50), audio: some(50) }),
	() => ({ requiresBase64Images: some(70) }),
	() => ({ supportsAssistantPrefill: pick([true, false, null]) }),
	() => ({ maxChatInputImages: pick([2, null]) }),
	() => ({ stability: pick(["stable", "beta", "unstable", "experimental"]) }),
	() => ({ webSearchPrice: pick(["0.01", null]) }),
	() => ({ cacheWriteInputPrice: pick(["0.000004", null]) }),
	() => ({ cacheReadInputPrice: pick(["0.0000004", null]) }),
	() => ({ cacheWriteInputPrice1h: pick(["0.000006", null]) }),
	() => ({ deprecatedAt: new Date("2026-11-01T00:00:00Z") }),
	() => ({ deactivatedAt: new Date("2099-11-01T00:00:00Z") }),
	() => ({ supportedToolChoices: pick([["auto"], ["auto", "none"], null]) }),
	() => ({ reasoning: some(50) }),
	() => ({ reasoningEfforts: pick([["low", "high"], null]) }),
	() => ({ supportsDeveloperRole: pick([true, false, null]) }),
	() => ({ supportedParameters: pick([["temperature"], null]) }),
	() => ({ maxTemperature: pick([1, null]) }),
	() => ({ apiFormat: pick(["openai-chat-completions", null]) }),
];
/** Anything a row can say of how it is asked. */
const anything = (providerId, model) => ({
	apiFormat: pick(APIS.split(",").map((api) => (api === "null" ? null : api))),
	externalId: pick([
		...["other-id", "vendor/other", `${providerId}/own`, model.id],
	]),
	reasoning: some(65),
	reasoningMaxTokens: some(40),
	reasoningEfforts: any(EFFORTS),
	reasoningOutput: pick(["omit", null]),
	supportedParameters: any(PARAMETERS),
	supportedToolChoices: any(["auto", "none", "required", "function"]),
	supportsDeveloperRole: pick([true, false, null]),
	webSearch: some(50),
	webSearchFormat: pick([
		...["web_search_options", "web_search_tool", null, null],
	]),
	webSearchForcedOnly: pick([true, false, null]),
	minCacheableTokens: pick([null, 512, 4096]),
	maxTemperature: pick([null, 1, 0.8]),
	streaming: some(95),
});

const modelRow = (model) =>
	cells(schema.model, {
		...model,
		createdAt: new Date("2026-01-01T00:00:00Z"),
		updatedAt: new Date("2026-01-01T00:00:00Z"),
		aliases: model.aliases ?? [],
		free: model.free ?? false,
		output: model.output ?? ["text"],
		imageInputRequired: model.imageInputRequired ?? false,
		stability: model.stability ?? "stable",
		status: "active",
	});

const USUALLY_ON = new Set([
	"supportsDeveloperRole",
	"supportsAssistantPrefill",
]);
/**
 * The exporter only takes properties somebody has looked at. A listing names what every row has, also where that is as good as
 * nothing said, and whether its root is a deployment, which only the choice of one asks.
 */
const withoutNothing = ({ routableRoot: _, ...listed }, known) =>
	Object.fromEntries(
		Object.entries(listed).filter(
			([key, value]) =>
				key in known || key === "streaming" || value !== USUALLY_ON.has(key),
		),
	);

/** Carriers the catalogue does not know, and what their claim says. */
const STRANGERS = ["acme-sky", "beam-air"];
const isStrange = (id) => STRANGERS.includes(id);
const CLAIM = {
	status: "active",
	kind: "custom",
	customBaseUrl: "https://sky.example",
};

/** A listing of `mapping`, what the catalogue has of the provider for the model or what stands for that. */
async function listingOf(model, mapping, places, row) {
	const regions = some(places.length > 0 ? 50 : 15)
		? [
				...(places.length > 0 ? [pick(places).region] : []),
				...(places.length === 0 || some(20) ? ["nowhere"] : []),
			]
		: [];
	const rows = [
		row,
		...regions.map((region) => ({
			...row,
			region,
			inputPrice: pick([...PRICES, null]),
			outputPrice: pick(PRICES),
			cachedInputPrice: some(50) ? row.cachedInputPrice : null,
		})),
	];
	world = rows.map((one) => ({
		model: { ...model, aliases: model.aliases ?? [] },
		mapping: one,
		carrier: isStrange(mapping.providerId) ? CLAIM : null,
	}));
	// Whether a provider the catalogue does not know is a carrier is asked of the database.
	const answer = await resolveAirsideModel(
		isStrange(mapping.providerId)
			? model.id
			: `${mapping.providerId}/${model.id}`,
	);
	const merged = answer.modelInfoResult.modelInfo;
	const own = merged.providers.at(-1);
	const wanted = [];
	for (const listed of expandProviderRegions(own)) {
		// Nothing for what nobody here can describe.
		const after = await exportDeployment(
			merged,
			withoutNothing(listed, mapping),
		).catch(({ message }) => ({ obstacle: message }));
		if (after.uncovered) {
			// `applyAirsidePricingMapping` finds a listing again, but its name for the model is lost, and so is whether that thinks.
			after.uncovered = await exportMapping(merged, {
				...withoutNothing(listed, mapping),
				externalId: model.id,
				reasoning: false,
			});
		}
		wanted.push(after);
	}
	return {
		provider: mapping.providerId,
		model: model.id,
		odd: isUnknownFormat(own.apiFormat) || undefined,
		rows: rows.map((one) => [
			...modelRow(model),
			...cells(schema.modelProviderMapping, one),
			...(isStrange(mapping.providerId)
				? [CLAIM.status, CLAIM.kind, CLAIM.customBaseUrl]
				: [null, null, null]),
		]),
		wanted: JSON.parse(JSON.stringify(wanted)),
	};
}

const found = [];
for (const model of models) {
	for (const root of model.providers) {
		if (root.providerId === "llmgateway") {
			continue;
		}
		const [first, ...places] = expandProviderRegions(root);
		for (let round = 0; round < Number(EACH); round++) {
			const row = imported(model, first);
			for (let i = round === 0 ? 0 : 1 + roll(3); i > 0; i--) {
				Object.assign(row, pick(CHANGES)());
			}
			found.push(await listingOf(model, first, places, row));
		}
	}
}
const chats = models.filter(
	({ output = ["text"], providers: list }) =>
		output.join() === "text" &&
		list.every(({ providerId }) => providerId !== "llmgateway"),
);
const carriers = [
	...providers.filter(({ id }) => id !== "llmgateway" && id !== "custom"),
	...STRANGERS.map((id) => ({
		id,
		regionConfig: { regions: [{ id: "au" }, { id: "eu-central-1" }] },
	})),
];
if (carriers.length !== new Set(carriers.map(({ id }) => id)).size) {
	throw new Error("the catalogue knows one of the made up carriers by now");
}
/** Only the catalogue says that a deployment draws. Over the other two APIs it is asked for a chat, which nobody describes. */
const drawings = models.flatMap((model) =>
	model.providers
		.filter(({ imageGenerations }) => imageGenerations)
		.map((root) => ({ model, root })),
);
const DRAWING_APIS = [
	null,
	null,
	"openai-chat-completions",
	"openai-responses",
];
if (APIS.includes("odd")) {
	DRAWING_APIS.push("odd-format");
}
for (let i = 0; i < Number(WILD); i++) {
	const drawing = some(8) ? pick(drawings) : undefined;
	const model = drawing?.model ?? pick(chats);
	const { id, regionConfig } = drawing
		? carriers.find((one) => one.id === drawing.root.providerId)
		: pick(carriers);
	const root = model.providers.find((one) => one.providerId === id);
	const [first, ...places] = root
		? expandProviderRegions(root)
		: [
				{ providerId: id, externalId: model.id },
				...(regionConfig?.regions ?? []).map((one) => ({ region: one.id })),
			];
	const row = Object.assign(
		imported(model, first),
		...CHANGES.map((change) => change()),
		anything(id, model),
		drawing && { apiFormat: pick(DRAWING_APIS) },
	);
	found.push(await listingOf(model, first, places, row));
}

// KEEP listings for each API, those with something seldom first, one more that takes tools in the middle of a conversation, and
// the catalogue as far as they need it.
const rarity = new Map();
const signs = ({ provider, model, wanted }) => [
	provider,
	models.find(({ id }) => id === model).family,
	...wanted.flatMap(({ native, prices, wireTraits, search }) => [
		`${native}`,
		...Object.keys(prices ?? {}),
		...Object.keys(wireTraits?.tails ?? {}),
		`${search?.form}`,
	]),
];
for (const sign of found.flatMap(signs)) {
	rarity.set(sign, (rarity.get(sign) ?? 0) + 1);
}
const rank = (one) => Math.min(...signs(one).map((sign) => rarity.get(sign)));
/** Not one of a model that embeds, speaks or decides, whose requests are written elsewhere. */
const isChat = ({ wanted }) => wanted.some(({ native }) => native);
const addsTools = ({ wanted }) =>
	wanted.some(
		({ wireTraits }) => wireTraits?.addsTools || wireTraits?.takesInteractions,
	);
const kept =
	KEEP === undefined
		? found
		: Object.values(
				Object.groupBy(found.filter(isChat), ({ wanted }) => wanted[0].wire),
			).flatMap((list) => {
				const first = list.toSorted((a, b) => rank(a) - rank(b));
				const adding = first.find(addsTools);
				return [
					...new Set([
						...first.slice(0, Number(KEEP)),
						...(adding ? [adding] : []),
					]),
				];
			});
const catalogue = JSON.parse(
	readFileSync(new URL("../../catalogue.json", import.meta.url), "utf8"),
);
const named = new Set(kept.map(({ model }) => model));
const owners = new Set(kept.map(({ provider }) => provider));
const pairs = new Set(
	kept.map(({ provider, model }) => `${provider}/${model}`),
);
const only = (list) =>
	list
		.filter(({ id }) => named.has(id))
		.map((model) => ({
			...model,
			providers: model.providers.filter(
				({ providerId }, place) =>
					// What the model is like is read off its first deployment.
					place === 0 ||
					providerId === "openai" ||
					pairs.has(`${providerId}/${model.id}`),
			),
		}));

/** `?` is what the exporter calls every carrier the catalogue does not know. */
const isKept = (id) => id === "openai" || id === "?" || owners.has(id);

/** What a row can say in `api_format`. The other stems are for what the catalogue says of a model. */
const FORMATS = [
	...["openai-chat-completions", "openai-responses"],
	...["google-vertex", "anthropic-messages"],
];
const UNKNOWN = "the-probed-format";
/** What `src/wording.blood` needs for the models and carriers that are left. */
function wordingOf({ stems, shapes, traits, nuances, ...others }) {
	const used = { traits: [], nuances: [] };
	const renumbered = (list, place) => {
		if (place === null) {
			return null;
		}
		if (!list.includes(place)) {
			list.push(place);
		}
		return list.indexOf(place);
	};
	const left = Object.entries(shapes)
		.filter(([key]) => isKept(key.split(" ")[0]))
		.map(([key, { usual, prefixes, names }]) => {
			const list = key.endsWith(" responses") ? used.nuances : used.traits;
			return [
				key,
				{
					usual: renumbered(list, usual),
					prefixes: prefixes.map(([prefix, place]) => [
						prefix,
						[...named].some((id) => id.startsWith(prefix))
							? renumbered(list, place)
							: null,
					]),
					names: Object.fromEntries(
						Object.entries(names)
							.filter(([id]) => named.has(id))
							.map(([id, place]) => [id, renumbered(list, place)]),
					),
				},
			];
		});
	const places = new Set(
		kept.flatMap(({ provider, wanted }) =>
			wanted.map(({ region }) => `${provider} ${region ?? ""}`),
		),
	);
	const drawing = new Set(
		kept
			.filter(({ wanted }) => wanted.some(({ images }) => images))
			.map(({ provider }) => provider),
	);
	return {
		...others,
		stems: stems.filter(
			({ providerId, api, region }) =>
				isKept(providerId) &&
				(!region ||
					region.includes("probed") ||
					places.has(`${providerId} ${region}`)) &&
				(!api.startsWith("drawing ") || drawing.has(providerId)) &&
				(api !== UNKNOWN ||
					kept.some(
						({ provider, odd }) =>
							odd &&
							(provider === providerId ||
								(providerId === "?" && isStrange(provider))),
					)) &&
				(!FORMATS.includes(api) ||
					kept.some(
						({ provider, rows: [row] }) =>
							(provider === providerId ||
								(providerId === "?" && isStrange(provider))) &&
							row.includes(api),
					)),
		),
		shapes: Object.fromEntries(left),
		traits: used.traits.map((place) => traits[place]),
		nuances: used.nuances.map((place) => nuances[place]),
	};
}
writeFileSync(
	`${TESTDATA}/carriers-catalogue.json`,
	JSON.stringify({
		schemaCacheVersion: "",
		aliases: [],
		providers: catalogue.providers.filter(({ id }) => owners.has(id)),
		models: only(catalogue.models),
		listing: {
			...catalogue.listing,
			models: catalogue.listing.models.filter(({ id }) => named.has(id)),
		},
		wording: wordingOf(catalogue.wording),
	}),
);
writeFileSync(
	`${TESTDATA}/carriers.json`,
	JSON.stringify({ now: Date.now(), listings: kept }),
);
process.stdout.write(`${kept.length} of ${found.length} listings\n`);
process.exit(0);
