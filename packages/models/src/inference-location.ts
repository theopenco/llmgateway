import { getProviderDefinition } from "./providers.js";

/** Where a deployment runs inference. "global" means no geographic guarantee. */
export const INFERENCE_LOCATIONS = [
	"eu",
	"uk",
	"ch",
	"us",
	"apac",
	"cn",
	"global",
] as const;

export type InferenceLocation = (typeof INFERENCE_LOCATIONS)[number];

/** An `eu` classification must cite the provider's own documentation. */
export interface EuInferenceLocationEvidence {
	location: "eu";
	evidenceUrl: string;
	/** YYYY-MM-DD */
	verifiedAt: `${number}-${number}-${number}`;
}

export type InferenceLocationEntry =
	Exclude<InferenceLocation, "eu"> | EuInferenceLocationEvidence;

/** Provider id → region id → location. */
export type InferenceLocationTable = Readonly<
	Record<string, Readonly<Record<string, InferenceLocationEntry>>>
>;

// In-Region requests never leave the Region called, on bedrock-runtime and
// bedrock-mantle alike.
const AWS_IN_REGION: EuInferenceLocationEvidence = {
	location: "eu",
	evidenceUrl:
		"https://docs.aws.amazon.com/bedrock/latest/userguide/models-region-compatibility.html",
	verifiedAt: "2026-12-03",
};

// The `eu` multi-region excludes the UK and Switzerland.
const VERTEX_EU_MULTI_REGION: EuInferenceLocationEvidence = {
	location: "eu",
	evidenceUrl:
		"https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/data-residency",
	verifiedAt: "2026-12-03",
};

// Regional endpoints keep ML processing in their region.
const VERTEX_IN_REGION: EuInferenceLocationEvidence = {
	location: "eu",
	evidenceUrl:
		"https://docs.cloud.google.com/vertex-ai/generative-ai/docs/learn/locations",
	verifiedAt: "2026-12-03",
};

// `providers` is typed `ProviderDefinition[]`, so region ids are plain strings;
// inference-location.spec.ts fails when a regionConfig region is unclassified.
export const REGION_INFERENCE_LOCATIONS = {
	"google-vertex": {
		global: "global",
		eu: VERTEX_EU_MULTI_REGION,
	},
	"vertex-anthropic": {
		global: "global",
		eu: VERTEX_EU_MULTI_REGION,
		"europe-west1": VERTEX_IN_REGION,
	},
	"vertex-openai": {
		global: "global",
	},
	// Alibaba schedules inference within the workspace's service deployment
	// scope, chosen per workspace. Each entry assumes the region-bound scope
	// (Frankfurt: EU, Virginia: US, Tokyo: Japan, Hong Kong: China (Hong Kong));
	// a Global-scope workspace may run anywhere, mainland China included. These
	// entries describe the catalogue deployments, which run on managed
	// region-scoped workspaces. Provider keys record no scope, so a customer's
	// own Frankfurt key is not proof of EU inference. Singapore only offers
	// "International" (any node outside mainland China), so it carries no
	// geographic guarantee.
	alibaba: {
		singapore: "global",
		"eu-frankfurt": {
			location: "eu",
			evidenceUrl:
				"https://www.alibabacloud.com/help/en/model-studio/germany-frankfurt-global",
			verifiedAt: "2026-12-03",
		},
		"us-virginia": "us",
		"cn-beijing": "cn",
		"cn-hongkong": "cn",
		"ap-tokyo": "apac",
	},
	"aws-bedrock": {
		global: "global",
		us: "us",
		// Geo profile destinations depend on the model and the source region, and
		// each model card lists them. The `eu` endpoint calls from eu-central-1,
		// whose destinations are EU-only for every catalogue model with an `eu`
		// region (Frankfurt, Stockholm, Milan, Spain, Ireland, Paris); calling
		// from eu-central-2 would add Zurich. The spec pins the verified models.
		eu: {
			location: "eu",
			evidenceUrl:
				"https://docs.aws.amazon.com/bedrock/latest/userguide/model-cards.html",
			verifiedAt: "2026-12-03",
		},
		apac: "apac",
		au: "apac",
		jp: "apac",
		"us-east-1": "us",
		"us-east-2": "us",
		"us-west-2": "us",
		"eu-central-1": AWS_IN_REGION,
		"eu-north-1": AWS_IN_REGION,
		"eu-west-1": AWS_IN_REGION,
		"eu-west-2": "uk",
		"eu-west-3": AWS_IN_REGION,
		"ap-northeast-1": "apac",
		"ap-northeast-2": "apac",
		"ap-southeast-1": "apac",
	},
	"aws-mantle": {
		global: "global",
		us: "us",
		"us-east-1": "us",
		"us-east-2": "us",
		"us-west-2": "us",
		"eu-north-1": AWS_IN_REGION,
		"eu-central-1": AWS_IN_REGION,
		"eu-west-1": AWS_IN_REGION,
		"eu-west-2": "uk",
		"ap-northeast-1": "apac",
	},
} as const satisfies InferenceLocationTable;

/** Provider id → location, for providers without a regionConfig. */
export type ProviderInferenceLocationTable = Readonly<
	Record<string, InferenceLocationEntry>
>;

// Providers that run every request in one place. Unlisted region-less
// providers are "global"; inference-location.spec.ts rejects a provider listed
// here that also has a regionConfig.
export const PROVIDER_INFERENCE_LOCATIONS = {
	// Models run only in Hetzner's own data centers; no key or account scope
	// changes that, so customer keys are EU too.
	hetzner: {
		location: "eu",
		evidenceUrl: "https://www.hetzner.com/ai/inference-api/",
		verifiedAt: "2026-12-08",
	},
	// "eu" here means the EEA, which can include Norway: data is hosted in the
	// EEA by default for every account, and only the separate US endpoint
	// (api.us.mistral.ai) runs inference in the US. Studio/API sub-processors:
	// https://trust.mistral.ai/subprocessors. The gateway only calls the
	// default host, api.mistral.ai, so customer keys are EEA too; eu-residency
	// rejects every other Mistral host. Mistral's US-hosted image generation
	// and web search tools are not used by the gateway.
	mistral: {
		location: "eu",
		evidenceUrl:
			"https://help.mistral.ai/en/articles/347629-where-do-you-store-my-data-or-my-organization-s-data",
		verifiedAt: "2026-12-09",
	},
} as const satisfies ProviderInferenceLocationTable;

function getInferenceLocationEntry(
	providerId: string,
	region: string | null | undefined,
): InferenceLocationEntry | undefined {
	const table: InferenceLocationTable = REGION_INFERENCE_LOCATIONS;
	if (!Object.hasOwn(table, providerId)) {
		// A region on a fixed-location provider (e.g. an Airside listing's own
		// deployment) is not the provider's default endpoint, so it is
		// unclassified.
		if (region) {
			return undefined;
		}
		const fixed: ProviderInferenceLocationTable = PROVIDER_INFERENCE_LOCATIONS;
		return Object.hasOwn(fixed, providerId) ? fixed[providerId] : undefined;
	}
	if (!region) {
		return undefined;
	}
	const regions = table[providerId];
	return Object.hasOwn(regions, region) ? regions[region] : undefined;
}

/**
 * Where a provider mapping runs inference. Providers without a regionConfig
 * use `PROVIDER_INFERENCE_LOCATIONS`; region-less mappings of regional
 * providers and unclassified regions or providers return "global".
 */
export function getInferenceLocation(
	providerId: string,
	region?: string | null,
): InferenceLocation {
	const entry = getInferenceLocationEntry(providerId, region);
	if (!entry) {
		return "global";
	}
	return typeof entry === "string" ? entry : entry.location;
}

export function isEuInferenceLocation(location: InferenceLocation): boolean {
	return location === "eu";
}

// Providers whose region fixes the location only for a workspace with a
// region-bound deployment scope. Provider keys record no scope.
const SCOPE_DEPENDENT_PROVIDERS: ReadonlySet<string> = new Set(["alibaba"]);

export interface InferenceCredential {
	/** A customer's own key (`byok`) or an LLM Gateway credential. */
	source: "byok" | "platform";
	/** The key's workspace is known to use a region-bound deployment scope. */
	regionBoundScope?: boolean;
}

/**
 * Where a request served with `credential` runs inference. A customer's own
 * key for a scope-dependent provider (Alibaba) is "global" unless its scope is
 * known to be region-bound; platform credentials use `getInferenceLocation`.
 */
export function getCredentialInferenceLocation(
	providerId: string,
	region: string | null | undefined,
	credential: InferenceCredential,
): InferenceLocation {
	if (
		credential.source === "byok" &&
		!credential.regionBoundScope &&
		SCOPE_DEPENDENT_PROVIDERS.has(providerId)
	) {
		return "global";
	}
	return getInferenceLocation(providerId, region);
}

/** Display label of a provider region, from `regionConfig.regions`. */
export function getRegionLabel(
	providerId: string,
	region?: string | null,
): string | undefined {
	if (!region) {
		return undefined;
	}
	return getProviderDefinition(providerId)?.regionConfig?.regions.find(
		({ id }) => id === region,
	)?.label;
}

export function isEuEligibleMapping(mapping: {
	providerId: string;
	region?: string | null;
}): boolean {
	return isEuInferenceLocation(
		getInferenceLocation(mapping.providerId, mapping.region),
	);
}
