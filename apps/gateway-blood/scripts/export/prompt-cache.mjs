/**
 * What `canceled-prompt-usage.ts` asks of a mapping: how its provider keeps prompts, and what of that has a price.
 */
const importPackage = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);

const { supportsOpenAIExplicitPromptCache } = await importPackage(
	"models/dist/index.js",
);
const { getProviderApiTransport } = await importPackage(
	"actions/dist/provider-api-format.js",
);

/** `MARKED_CACHE_PROVIDERS`, which TypeScript does not export. */
const KEEPS_MARKED = new Set([
	"anthropic",
	"azure-anthropic",
	"vertex-anthropic",
	"aws-bedrock",
]);

export function describe(mapping) {
	const transport = getProviderApiTransport(
		mapping.providerId,
		mapping.apiFormat,
	);
	return {
		writePriced: mapping.cacheWriteInputPrice !== undefined || undefined,
		readPriced: mapping.cachedInputPrice !== undefined || undefined,
		readFree: Number(mapping.cachedInputPrice) === 0 || undefined,
		least: mapping.minCacheableTokens,
		keepsMarked: KEEPS_MARKED.has(transport) || undefined,
		keepsMarkedIfAny: transport === "alibaba" || undefined,
		pricesPictures: mapping.imageInputPrice !== undefined || undefined,
	};
}

/** Models that take marks but keep the rest of a prompt as well. */
export const describeModels = (models) =>
	models.map(({ id }) => id).filter(supportsOpenAIExplicitPromptCache);
