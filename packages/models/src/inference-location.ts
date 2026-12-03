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

const AWS_BEDROCK_IN_REGION: EuInferenceLocationEvidence = {
	location: "eu",
	evidenceUrl:
		"https://docs.aws.amazon.com/bedrock/latest/userguide/models-region-compatibility.html",
	verifiedAt: "2026-12-03",
};

const AWS_MANTLE_IN_REGION: EuInferenceLocationEvidence = {
	location: "eu",
	evidenceUrl:
		"https://docs.aws.amazon.com/bedrock/latest/userguide/endpoints.html",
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
	// scope. Each entry assumes the region-bound scope (Frankfurt: EU, Virginia:
	// US, Tokyo: Japan, Hong Kong: Hong Kong); a Global-scope workspace may run
	// anywhere. Singapore only offers "International" (any node outside
	// mainland China), so it carries no geographic guarantee.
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
		// Geo profile destinations depend on the source region. The `eu` endpoint
		// calls from eu-central-1, whose destinations are EU-only (Frankfurt,
		// Stockholm, Milan, Spain, Ireland, Paris); calling from eu-west-2 or
		// eu-central-2 would add London or Zurich.
		eu: {
			location: "eu",
			evidenceUrl:
				"https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-support.html",
			verifiedAt: "2026-12-03",
		},
		apac: "apac",
		au: "apac",
		jp: "apac",
		"us-east-1": "us",
		"us-east-2": "us",
		"us-west-2": "us",
		"eu-central-1": AWS_BEDROCK_IN_REGION,
		"eu-north-1": AWS_BEDROCK_IN_REGION,
		"eu-west-1": AWS_BEDROCK_IN_REGION,
		"eu-west-2": "uk",
		"eu-west-3": AWS_BEDROCK_IN_REGION,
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
		"eu-north-1": AWS_MANTLE_IN_REGION,
		"eu-central-1": AWS_MANTLE_IN_REGION,
		"eu-west-1": AWS_MANTLE_IN_REGION,
		"eu-west-2": "uk",
		"ap-northeast-1": "apac",
	},
} as const satisfies InferenceLocationTable;

function getInferenceLocationEntry(
	providerId: string,
	region: string | null | undefined,
): InferenceLocationEntry | undefined {
	const table: InferenceLocationTable = REGION_INFERENCE_LOCATIONS;
	if (!region || !Object.hasOwn(table, providerId)) {
		return undefined;
	}
	const regions = table[providerId];
	return Object.hasOwn(regions, region) ? regions[region] : undefined;
}

/**
 * Where a provider mapping runs inference. Region-less mappings and regions
 * that are not classified return "global".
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
