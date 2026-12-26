/**
 * How the endpoints that build their own URL call a provider: the headers of its credential, its usual base
 * URL and those of its regions. Found by calling the TypeScript with marker values, never by naming providers.
 */
const importPackage = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);

const { getProviderDefinition, isStealthProvider } = await importPackage(
	"models/dist/index.js",
);
const { getOpenAiV1Prefix, getProviderDefaultBaseUrl } = await importPackage(
	"actions/dist/get-provider-endpoint.js",
);
const { getProviderHeaders } = await importPackage(
	"actions/dist/get-provider-headers.js",
);
const { getUpstreamClientRequestIdHeader } = await importPackage(
	"actions/dist/upstream-request-id.js",
);

const TOKEN = "~token~";

/** `name: value` with `{access}` where the credential goes. */
function headerLines(providerId, options) {
	return Object.entries(
		getProviderHeaders(providerId, TOKEN, {
			tokenType: "api-key",
			...options,
		}),
	).map(([name, value]) => `${name}: ${value.replaceAll(TOKEN, "{access}")}`);
}

export function describe(providerId) {
	const headers = headerLines(providerId);
	const unless = (lines) =>
		JSON.stringify(lines) === JSON.stringify(headers) ? undefined : lines;
	const regions = getProviderDefinition(providerId)?.regionConfig?.endpointMap;
	return {
		headers,
		// With an access token where the provider also takes API keys.
		oauthHeaders: unless(headerLines(providerId, { tokenType: "oauth" })),
		// For typed decisions over Google's own API.
		geminiHeaders: unless(
			headerLines(providerId, { decisionWireFormat: "gemini" }),
		),
		clientRequestIdHeader: getUpstreamClientRequestIdHeader(providerId),
		baseUrl: getProviderDefaultBaseUrl(providerId),
		openAiPath: getOpenAiV1Prefix(providerId),
		regionBaseUrls:
			regions && Object.keys(regions).length > 0 ? regions : undefined,
		stealth: isStealthProvider(providerId) || undefined,
	};
}
