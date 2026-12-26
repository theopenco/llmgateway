/**
 * What `/v1/embeddings` and `/v1/moderations` know besides the catalogue. Both keep it to themselves, so it is read out of
 * their compiled source and their schema, and the export fails when it is no longer there.
 */
import { readFileSync } from "node:fs";

const gateway = new URL("../../../gateway/dist/", import.meta.url);
const load = async (path) => await import(new URL(path, gateway).href);
const { MODERATION_REQUEST_PRICE, moderations: route } = await load(
	"moderations/moderations.js",
);
const { formatUsedModelForDisplay } = await load("lib/model-response-id.js");
const { MODERATION_MODEL_ID, MODERATION_PROVIDER_ID } = await import(
	new URL("../../../../packages/shared/dist/index.js", import.meta.url).href
);

const source = readFileSync(
	new URL("embeddings/embeddings.js", gateway),
	"utf8",
);

/** The list behind the first match of `pattern`. */
function listOf(pattern) {
	const found = pattern.exec(source)?.[1];
	if (!found) {
		throw new Error(`embeddings.ts no longer has ${pattern}`);
	}
	return JSON.parse(found);
}

const TAKES_ONE = listOf(/singleInputOnlyModels = new Set\((\[[^\]]*\])\)/);
const TITAN_SIZES = listOf(/TITAN_EMBEDDING_DIMENSIONS = (\[[^\]]*\])/);

export function describe(mapping) {
	if (!mapping.embeddings) {
		return undefined;
	}
	const { providerId, externalId } = mapping;
	return {
		model: externalId,
		inputPrice: mapping.inputPrice,
		requestPrice: mapping.requestPrice,
		takesOne:
			(providerId === "google-vertex" && TAKES_ONE.includes(externalId)) ||
			undefined,
		sizes: providerId === "aws-bedrock" ? TITAN_SIZES : undefined,
	};
}

const schema = route.openAPIRegistry.definitions.find(
	({ type }) => type === "route",
)?.route.request.body.content["application/json"].schema;

/** The model of `/v1/moderations`, which the catalogue does not have. */
export const moderations = {
	/** What the provider is asked for when the caller names nothing or our own name for it. */
	upstreamModel: schema.parse({ input: "" }).model,
	/** The name in log rows and caps. */
	model: MODERATION_MODEL_ID,
	provider: MODERATION_PROVIDER_ID,
	/** The name in answers. */
	displayModel: formatUsedModelForDisplay(
		MODERATION_PROVIDER_ID,
		MODERATION_MODEL_ID,
	),
	requestPrice: MODERATION_REQUEST_PRICE,
};
