/**
 * What the rules about who may use which provider know: where it stands on data (`src/compliance.blood`)
 * and whether it computes in the EU (`src/eu.blood`).
 */
const importPackage = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);

const {
	getCredentialInferenceLocation,
	getInferenceLocation,
	isEuInferenceLocation,
	isStealthProvider,
	models,
	providers,
	REGION_INFERENCE_LOCATIONS,
} = await importPackage("models/dist/index.js");
const { getProviderDefaultBaseUrl } = await importPackage(
	"actions/dist/provider-default-base-urls.js",
);

/** The provider's own region, written as "", and its named ones, as far as they are in the EU. */
function euRegions(provider, locate) {
	const known = new Set([
		"",
		...Object.keys(REGION_INFERENCE_LOCATIONS[provider.id] ?? {}),
		...(provider.regionConfig?.regions ?? []).map(({ id }) => id),
		...models
			.flatMap((model) => model.providers)
			.filter(({ providerId }) => providerId === provider.id)
			.flatMap(({ region, regions = [] }) => [
				region ?? "",
				...regions.map(({ id }) => id),
			]),
	]);
	return [...known].filter((region) =>
		isEuInferenceLocation(locate(region || null)),
	);
}

export const describeProvider = (provider) => ({
	headquarters: provider.headquarters ?? undefined,
	stealth: isStealthProvider(provider) || undefined,
	data: provider.dataPolicy ?? undefined,
	ownKeyData: provider.ownKeyDataPolicy,
	eu: euRegions(provider, (region) =>
		getInferenceLocation(provider.id, region),
	),
	// Where customers' own keys compute, which can differ.
	euOwn: euRegions(provider, (region) =>
		getCredentialInferenceLocation(provider.id, region, { source: "byok" }),
	),
	regionOption: provider.regionConfig?.optionsKey,
});

/** The hosts of providers that compute in the EU wherever they are asked. */
export const euHosts = [
	...new Set(
		providers
			.filter(({ id }) => isEuInferenceLocation(getInferenceLocation(id, null)))
			.map(({ id }) => getProviderDefaultBaseUrl(id))
			.filter(Boolean)
			.map((url) => new URL(url).host),
	),
];
