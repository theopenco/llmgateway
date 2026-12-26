/** What a log row has to know of providers (`src/log_row.blood`). */
const importPackage = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);

const {
	getCredentialInferenceLocation,
	isStealthProvider,
	models,
	providers,
	REGION_INFERENCE_LOCATIONS,
} = await importPackage("models/dist/index.js");
const { canonicalImageSize } = await importPackage(
	"actions/dist/google-image-size.js",
);

const mappings = models.flatMap((model) => model.providers);

/** The location of every region the catalogue names. "" is no region, "*" one it does not name. */
function placesOf(provider, source) {
	const locate = (region) =>
		getCredentialInferenceLocation(provider.id, region, { source });
	const usual = locate("no-such-region");
	const regions = new Set([
		...Object.keys(REGION_INFERENCE_LOCATIONS[provider.id] ?? {}),
		...(provider.regionConfig?.regions ?? []).map(({ id }) => id),
		...mappings
			.filter(({ providerId }) => providerId === provider.id)
			.flatMap(({ region, regions = [] }) => [
				region,
				...regions.map(({ id }) => id),
			])
			.filter(Boolean),
	]);
	const places = [
		["*", usual],
		["", locate(null)],
		...[...regions].map((region) => [region, locate(region)]),
	];
	return Object.fromEntries(
		places.filter(([region, place]) => region === "*" || place !== usual),
	);
}

export const logging = {
	providers: Object.fromEntries(
		providers.map((provider) => {
			const places = placesOf(provider, "platform");
			const ownPlaces = placesOf(provider, "byok");
			const differs = JSON.stringify(places) !== JSON.stringify(ownPlaces);
			return [
				provider.id,
				{
					stealth: isStealthProvider(provider) || undefined,
					places,
					ownPlaces: differs ? ownPlaces : undefined,
				},
			];
		}),
	),
	halfSizes: [
		...new Set(
			mappings
				.filter(
					({ providerId, externalId }) =>
						canonicalImageSize("512", providerId, externalId) === "0.5K",
				)
				.map(({ providerId, externalId }) => `${providerId}/${externalId}`),
		),
	],
};
