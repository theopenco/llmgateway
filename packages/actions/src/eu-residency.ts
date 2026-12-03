import {
	getInferenceLocation,
	isEuInferenceLocation,
	providers,
	type ProviderId,
} from "@llmgateway/models";

import { getProviderDefaultBaseUrl } from "./provider-default-base-urls.js";

/** Values `GATEWAY_REGION` accepts; unset means "us". */
export const GATEWAY_REGIONS = ["us", "eu"] as const;

export type GatewayRegion = (typeof GATEWAY_REGIONS)[number];

/** EU mode (eu.llmgateway.io): `GATEWAY_REGION=eu` for the whole process. */
export function isEuGatewayMode(): boolean {
	return process.env.GATEWAY_REGION === "eu";
}

/** Value for `log.gateway_region`: "eu" in EU mode, null otherwise. */
export function getLogGatewayRegion(): GatewayRegion | null {
	return isEuGatewayMode() ? "eu" : null;
}

/** An upstream target outside the EU was about to be called in EU mode. */
export class EuResidencyError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "EuResidencyError";
	}
}

const EU_AWS_REGIONS = new Set([
	"eu-central-1",
	"eu-north-1",
	"eu-west-1",
	"eu-west-3",
	"eu-south-1",
	"eu-south-2",
]);

// Google Cloud regions in EU member states. London (europe-west2) and Zurich
// (europe-west6) are not EU.
const EU_GCP_REGIONS = new Set([
	"europe-central2",
	"europe-north1",
	"europe-north2",
	"europe-southwest1",
	"europe-west1",
	"europe-west3",
	"europe-west4",
	"europe-west8",
	"europe-west9",
	"europe-west10",
	"europe-west12",
]);

export function isEuGcpRegion(region: string | null | undefined): boolean {
	return region ? EU_GCP_REGIONS.has(region) : false;
}

// Cross-region inference profile prefixes of Bedrock model ids.
const BEDROCK_PROFILE_PREFIX = /^(global|us|us-gov|eu|apac|au|jp|ca)\./;

/**
 * Whether a Bedrock model-id prefix keeps inference in the EU: the `eu.`
 * profile, or none (in-region, so the host decides).
 */
export function isEuBedrockModelPrefix(prefix: string | undefined): boolean {
	return !prefix || prefix === "eu.";
}

function getEuAzureResources(): Set<string> {
	return new Set(
		(process.env.LLM_AZURE_RESOURCE__EU ?? "")
			.split(",")
			.map((value) => value.trim().toLowerCase())
			.filter(Boolean),
	);
}

function getProviderLevelEuHosts(): Set<string> {
	const hosts = new Set<string>();
	for (const provider of providers) {
		if (!isEuInferenceLocation(getInferenceLocation(provider.id, null))) {
			continue;
		}
		const baseUrl = getProviderDefaultBaseUrl(provider.id as ProviderId);
		if (baseUrl) {
			hosts.add(new URL(baseUrl).host);
		}
	}
	return hosts;
}

function isEuHost(host: string): boolean {
	const aws =
		/^bedrock-runtime\.([a-z0-9-]+)\.amazonaws\.com$/.exec(host) ??
		/^bedrock-mantle\.([a-z0-9-]+)\.api\.aws$/.exec(host);
	if (aws) {
		return EU_AWS_REGIONS.has(aws[1]);
	}
	// Alibaba Frankfurt workspace-dedicated host. The shared trial host has no
	// SLA and is never used in EU mode.
	const alibaba = /^([a-z0-9-]+)\.eu-central-1\.maas\.aliyuncs\.com$/.exec(
		host,
	);
	if (alibaba) {
		return alibaba[1] !== "trial";
	}
	const vertex = /^([a-z0-9-]+)-aiplatform\.googleapis\.com$/.exec(host);
	if (vertex) {
		return EU_GCP_REGIONS.has(vertex[1]);
	}
	const azure =
		/^([a-z0-9-]+)\.(?:openai\.azure\.com|services\.ai\.azure\.com|cognitiveservices\.azure\.com)$/.exec(
			host,
		);
	if (azure) {
		return getEuAzureResources().has(azure[1]);
	}
	return getProviderLevelEuHosts().has(host);
}

/**
 * Whether an upstream URL runs inference in the EU. Checks the host, the
 * Vertex `locations/<region>` path segment and the Bedrock profile prefix in
 * `/model/<id>/` paths. Unknown hosts are not EU.
 */
export function isEuResidentUpstreamUrl(input: string | URL): boolean {
	let url: URL;
	try {
		url = new URL(input);
	} catch {
		return false;
	}
	if (url.protocol !== "https:") {
		return false;
	}
	const host = url.hostname.toLowerCase();
	if (!isEuHost(host)) {
		return false;
	}
	const location = /\/locations\/([^/]+)\//.exec(url.pathname)?.[1];
	if (location !== undefined && !EU_GCP_REGIONS.has(location)) {
		return false;
	}
	const bedrockModel = /\/model\/([^/]+)\//.exec(url.pathname)?.[1];
	if (bedrockModel !== undefined) {
		const prefix = BEDROCK_PROFILE_PREFIX.exec(
			decodeURIComponent(bedrockModel),
		)?.[0];
		if (!isEuBedrockModelPrefix(prefix)) {
			return false;
		}
	}
	return true;
}

/**
 * Final gate before any upstream call in EU mode. No-op outside EU mode.
 */
export function assertEuResidentUpstreamUrl(
	input: string | URL | Request,
): void {
	if (!isEuGatewayMode()) {
		return;
	}
	const url = input instanceof Request ? input.url : input;
	if (!isEuResidentUpstreamUrl(url)) {
		let host = "invalid URL";
		try {
			host = new URL(url).host;
		} catch {
			// keep the placeholder
		}
		throw new EuResidencyError(
			`Upstream ${host} is not an EU deployment; refusing to call it in EU mode`,
		);
	}
}

/**
 * Startup check: `GATEWAY_REGION` must be a known value, and in EU mode the
 * Vertex region env vars, when set, must name EU regions.
 */
export function assertGatewayRegionConfig(
	env: NodeJS.ProcessEnv = process.env,
): void {
	const region = env.GATEWAY_REGION;
	if (
		region !== undefined &&
		region !== "" &&
		!(GATEWAY_REGIONS as readonly string[]).includes(region)
	) {
		throw new Error(
			`GATEWAY_REGION must be one of ${GATEWAY_REGIONS.join(", ")} (got "${region}")`,
		);
	}
	if (region !== "eu") {
		return;
	}
	for (const name of [
		"LLM_GOOGLE_VERTEX_REGION",
		"LLM_VERTEX_ANTHROPIC_REGION",
		"LLM_VERTEX_OPENAI_REGION",
	]) {
		const value = env[name];
		if (value && !EU_GCP_REGIONS.has(value)) {
			throw new Error(
				`${name} must be an EU region when GATEWAY_REGION=eu (got "${value}")`,
			);
		}
	}
}
