/**
 * What `/v1/rerank`, `/v1/ocr` and `/v1/search` know of a mapping besides the catalogue. They look it up themselves, so there
 * is no TypeScript function to ask. The models of a search without a name are read out of its compiled source, and the export
 * fails when they are no longer there.
 */
import { readFileSync } from "node:fs";

export function describe(mapping) {
	const apis = ["rerank", "ocr", "search"].filter((api) => mapping[api]);
	if (apis.length === 0) {
		return undefined;
	}
	const { providerId, externalId, region, rerankScoreType } = mapping;
	const [api] = apis;
	if (apis.length > 1 || (api !== "rerank" && region !== undefined)) {
		throw new Error(`${providerId}/${externalId} is served in another way`);
	}
	return {
		api,
		model: externalId,
		inputPrice: mapping.inputPrice,
		requestPrice: mapping.requestPrice,
		pagePrice: mapping.ocrPagePrice,
		isLogit: rerankScoreType === "logit" || undefined,
		bySearchUnit: mapping.requestPriceUnit === "search_unit" || undefined,
	};
}

const source = readFileSync(
	new URL("../../../gateway/dist/search/search.js", import.meta.url),
	"utf8",
);

/** What the first match of `pattern` says. */
function found(pattern) {
	const text = pattern.exec(source)?.[1];
	if (!text) {
		throw new Error(`search.ts no longer has ${pattern}`);
	}
	return text;
}

/** Where a search goes that names no model. */
export const searches = {
	model: found(/DEFAULT_SEARCH_MODEL = "([^"]+)"/),
	byType: Object.fromEntries(
		found(/SEARCH_MODEL_BY_TYPE = \{([^}]*)\}/)
			.matchAll(/(\w+): "([^"]+)"/g)
			.map(([, type, model]) => [type, model]),
	),
};
