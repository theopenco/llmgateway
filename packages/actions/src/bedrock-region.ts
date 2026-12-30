import { isEuAwsRegion } from "./eu-residency.js";

import type { ProviderKeyOptions } from "@llmgateway/db";

// Amazon's public Bedrock hosts. A proxy or a private (VPC) endpoint does not
// match, and neither does GovCloud, which shares no credentials with the rest.
const PUBLIC_BEDROCK_HOST =
	/^(bedrock-(?:runtime|mantle)(?:-fips)?)\.(?!us-gov-)([a-z0-9-]+)\.(amazonaws\.com|api\.aws)$/;

const PRIVATE_BEDROCK_HOST =
	/\.bedrock-(?:runtime|mantle)(?:-fips)?\.([a-z0-9-]+)\.vpce\.amazonaws\.com$/;

// A concrete region such as `us-west-2`, not a profile group (`global`, `us`).
const AWS_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;

// London and Zurich included: not EU, but no reason to send them overseas.
const EUROPEAN_REGION = /^eu(?:$|[.-])/;

interface BedrockKeySettings {
	baseUrl?: string | null;
	region?: string | null;
	config?: Record<string, string> | null;
	options?: ProviderKeyOptions | null;
}

function hostOf(baseUrl: string): string {
	return URL.canParse(baseUrl) ? new URL(baseUrl).hostname : "";
}

/**
 * The address for a model that Bedrock serves from `region`: one of Amazon's
 * own addresses moves to that region, any other stays as configured. Check
 * {@link bedrockKeyCanServeRegion} first.
 */
export function toBedrockRegionBaseUrl(
	baseUrl: string,
	region: string | undefined,
): string {
	const host = PUBLIC_BEDROCK_HOST.exec(hostOf(baseUrl));
	if (!host || !region || !AWS_REGION.test(region) || host[2] === region) {
		return baseUrl;
	}
	const url = new URL(baseUrl);
	url.hostname = `${host[1]}.${region}.${host[3]}`;
	return url.toString();
}

/**
 * Whether any setting of a Bedrock key names Europe while the model runs in
 * `region` outside the EU. No other credential may then take over its requests.
 */
export function bedrockKeyStaysInEurope(
	key: BedrockKeySettings,
	region: string | undefined,
): boolean {
	if (!region || !AWS_REGION.test(region) || isEuAwsRegion(region)) {
		return false;
	}
	const host = hostOf(key.baseUrl ?? key.config?.baseUrl ?? "");
	return [
		PUBLIC_BEDROCK_HOST.exec(host)?.[2],
		PRIVATE_BEDROCK_HOST.exec(host)?.[1],
		key.options?.aws_bedrock_region,
		key.options?.aws_bedrock_region_prefix,
		key.config?.region,
		key.region,
	].some(
		(setting) =>
			!!setting && setting !== region && EUROPEAN_REGION.test(setting),
	);
}

/**
 * Whether a Bedrock key may be used for a model served from `region`. A proxy
 * or private endpoint always may: its address is used as configured.
 */
export function bedrockKeyCanServeRegion(
	key: BedrockKeySettings,
	region: string | undefined,
): boolean {
	const baseUrl = key.baseUrl ?? key.config?.baseUrl;
	return (
		!bedrockKeyStaysInEurope(key, region) ||
		(!!baseUrl && !PUBLIC_BEDROCK_HOST.test(hostOf(baseUrl)))
	);
}
