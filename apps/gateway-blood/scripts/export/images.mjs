/**
 * How a mapping that is reached over an image API is asked, found by building bodies with the TypeScript.
 * `src/image_body.blood` explains the fields (`Traits`).
 */
const load = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);
const { prepareRequestBody } = await load(
	"actions/dist/prepare-request-body.js",
);
const { getProviderApiTransport } = await load(
	"actions/dist/provider-api-format.js",
);
const { FAL_IMAGE_SIZES } = await load(
	"shared/dist/image-generation-config.js",
);

const APIS = new Map([
	["openai", "openai"],
	["azure", "openai"],
	["xai", "xai"],
	["zai", "zai"],
	["minimax", "minimax"],
	["meta", "meta"],
	["alibaba", "alibaba"],
	["bytedance", "bytedance"],
	["tencent", "tencent"],
	["fal-ai", "fal"],
]);
/** `forceImageStreamUpstream` goes by the provider, whatever it is asked over. */
const STREAMED = new Set(["openai", "azure"]);
/**
 * Whether a deployment that draws is answered with pictures. A carrier can have it asked over another API: then the answer is read
 * as one of that API, unless the provider was made to stream a picture.
 */
export function answersWithPictures({
	providerId,
	apiFormat,
	imageGenerations,
}) {
	return (
		imageGenerations === true &&
		(apiFormat === undefined ||
			(STREAMED.has(providerId) &&
				APIS.get(getProviderApiTransport(providerId, apiFormat)) === "openai"))
	);
}
const PICTURE = "data:image/png;base64,iVBORw0KGgo=";

/** The body TypeScript builds for a prompt, some pictures and an `image_config`. */
export const imageBody = async (
	model,
	mapping,
	messages,
	config,
	safetyIdentifier,
) =>
	await prepareRequestBody(
		getProviderApiTransport(mapping.providerId, mapping.apiFormat),
		model.id,
		mapping.region ?? null,
		mapping.externalId,
		messages,
		false,
		...Array(6).fill(undefined), // sampling and response_format
		...Array(3).fill(undefined), // tools, tool_choice, reasoning_effort
		false, // supportsReasoning
		true, // isProd
		20,
		null,
		undefined,
		config,
		undefined,
		true, // imageGenerations
		undefined,
		undefined,
		mapping.supportsResponsesApi === true,
		undefined,
		undefined,
		"auto",
		...Array(6).fill(undefined), // n … reasoning_context
		safetyIdentifier,
		mapping,
	);

const refuses = async (model, mapping, pictures, config) => {
	const content = [{ type: "text", text: "a" }];
	for (let i = 0; i < pictures; i++) {
		content.push({ type: "image_url", image_url: { url: PICTURE } });
	}
	try {
		return [
			false,
			await imageBody(model, mapping, [{ role: "user", content }], config),
		];
	} catch {
		return [true];
	}
};

export async function describe(model, mapping) {
	const api = APIS.get(
		getProviderApiTransport(mapping.providerId, mapping.apiFormat),
	);
	if (mapping.imageGenerations !== true || api === undefined) {
		return undefined;
	}
	// With a tool that draws. `responses.mjs` has the rest.
	if (api === "meta" && mapping.supportsResponsesApi === true) {
		return { api: "responses" };
	}
	const resolutions = api === "fal" ? mapping.supportedImageResolutions : [];
	const byTier = (resolutions?.length ?? 0) > 0;
	const [, optional] = await refuses(model, mapping, 0, {
		...(byTier ? {} : { image_size: "1024x1024" }),
		seed: 7,
	});
	return {
		api,
		streams: STREAMED.has(mapping.providerId) || undefined,
		resolutions: byTier ? resolutions : undefined,
		ratios: byTier ? mapping.supportedAspectRatios : undefined,
		sizes: api === "fal" && !byTier ? FAL_IMAGE_SIZES : undefined,
		mostInputs:
			api === "meta" || api === "alibaba" ? mapping.maxInputImages : undefined,
		mostDrawn: api === "alibaba" ? mapping.maxImagesPerRequest : undefined,
		leastPixels: mapping.imagePixelLimits?.minPixels,
		mostPixels: mapping.imagePixelLimits?.maxPixels,
		stretch: mapping.imagePixelLimits?.maxAspectRatio,
		capsEdits:
			(api === "alibaba" &&
				(await refuses(model, mapping, 1, { image_size: "2049x2048" }))[0]) ||
			undefined,
		takesOptions:
			((api === "bytedance" || (api === "fal" && !byTier)) &&
				optional?.seed === 7) ||
			undefined,
		forcesAlpha:
			(api === "alibaba" &&
				(await refuses(model, mapping, 0, { background: "transparent" }))[1]
					?.parameters?.force_rgba) ||
			undefined,
	};
}

/** The price fields `src/image_costs.blood` computes with. */
const PRICED = new Set([
	...["inputPrice", "outputPrice", "cachedInputPrice", "requestPrice"],
	...["contentFilterPrice", "imageInputPrice", "cachedImageInputPrice"],
	...["imageOutputPrice", "perInputImagePrice", "perImagePrice"],
	"perImagePriceByPixels",
	// No answer of an image API counts searches or what its prompt left in a cache.
	...["webSearchPrice", "cacheReadInputPrice", "cacheWriteInputPrice"],
	"cacheWriteInputPrice1h",
]);
const isPriceField = (key) => /price|pricing|tier|discount|cost|fee/i.test(key);
/** Providers whose prompt tokens include those of the pictures sent in, as `calculateCosts` has it. */
const HOLDS = {
	openai: "always",
	azure: "always",
	xai: "always",
	minimax: "reported",
};
const listed = (bySize, name) =>
	bySize &&
	Object.entries(bySize).map(([size, value]) => ({ size, [name]: value }));

/** What a mapping of an image API costs, or `undefined` when it has a price the port does not know. */
export function describePrices(model, mapping) {
	if (
		mapping.imageGenerations !== true ||
		!model.output?.includes("image") ||
		Object.entries(mapping).some(
			([key, value]) =>
				value !== undefined && isPriceField(key) && !PRICED.has(key),
		)
	) {
		return undefined;
	}
	const text = (value) => (value === undefined ? undefined : String(value));
	const each = mapping.perImagePrice;
	const input = text(mapping.inputPrice) ?? "0";
	return {
		input,
		output: text(mapping.outputPrice) ?? "0",
		cached: text(mapping.cachedInputPrice) ?? input,
		request: text(mapping.requestPrice) ?? "0",
		contentFilter: text(mapping.contentFilterPrice) ?? "0",
		read: text(mapping.imageInputPrice),
		readCached: text(mapping.cachedImageInputPrice),
		drawn: text(mapping.imageOutputPrice),
		eachRead: text(mapping.perInputImagePrice),
		freeReads: mapping.freeInputImages,
		eachDrawn: listed(each, "price"),
		dearest: Object.values(each ?? {}).reduce(
			(most, price) => (Number(price) > Number(most) ? price : most),
			"0",
		),
		areas: mapping.perImagePriceByPixels?.map(({ upToPixels, price }) => ({
			mostPixels: upToPixels,
			price,
		})),
		readTokens: listed(mapping.imageInputTokensByResolution, "tokens"),
		drawnTokens: listed(mapping.imageOutputTokensByResolution, "tokens"),
		maxOutput: mapping.maxOutput,
		sizes:
			mapping.providerId === "xai"
				? "xai"
				: mapping.providerId === "fal-ai" &&
					  mapping.supportedImageResolutions?.length
					? "tiers"
					: "asSent",
		holds: HOLDS[mapping.providerId] ?? "never",
	};
}
