import {
	getInferenceLocation,
	isEuInferenceLocation,
	providers,
	type ProviderId,
} from "@llmgateway/models";

import { getProviderDefaultBaseUrl } from "./provider-default-base-urls.js";
import { assertUsGatewayConfig } from "./us-residency.js";

/** Values `GATEWAY_REGION` accepts; unset means "us". */
export const GATEWAY_REGIONS = ["us", "eu", "us-only"] as const;

export type GatewayRegion = (typeof GATEWAY_REGIONS)[number];

/** EU mode (eu.llmgateway.io): `GATEWAY_REGION=eu` for the whole process. */
export function isEuGatewayMode(): boolean {
	return process.env.GATEWAY_REGION === "eu";
}

export function isUsOnlyGatewayMode(): boolean {
	return process.env.GATEWAY_REGION === "us-only";
}

export function isRegionalGatewayMode(): boolean {
	return isEuGatewayMode() || isUsOnlyGatewayMode();
}

/** An explicit inference boundary, never the legacy unrestricted `us` mode. */
export function getLogGatewayRegion(): "eu" | "us" | null {
	return isEuGatewayMode() ? "eu" : isUsOnlyGatewayMode() ? "us" : null;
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

/** An EU Google Cloud region or the Vertex `eu` multi-region. */
export function isEuGcpRegion(region: string | null | undefined): boolean {
	return region ? region === "eu" || EU_GCP_REGIONS.has(region) : false;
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

const VERTEX_EU_MULTI_REGION_HOST = "aiplatform.eu.rep.googleapis.com";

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
	// Vertex AI EU multi-region endpoint (data residency within the EU).
	if (host === VERTEX_EU_MULTI_REGION_HOST) {
		return true;
	}
	const vertex = /^([a-z0-9-]+)-aiplatform\.googleapis\.com$/.exec(host);
	if (vertex) {
		return EU_GCP_REGIONS.has(vertex[1]);
	}
	// Azure has no EU attestation yet, so it is never EU (falls through).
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
	if (location !== undefined && !isEuGcpRegion(location)) {
		return false;
	}
	const bedrockModel = /\/model\/([^/]+)\//.exec(url.pathname)?.[1];
	if (bedrockModel !== undefined) {
		let modelId: string;
		try {
			modelId = decodeURIComponent(bedrockModel);
		} catch {
			return false;
		}
		if (!isEuBedrockModelId(modelId)) {
			return false;
		}
	}
	return true;
}

// `arn:<partition>:bedrock:<region>:<account>:<resource-type>/<id>`
const BEDROCK_ARN = /^arn:aws[a-z-]*:bedrock:([a-z0-9-]+):\d*:([a-z-]+)\/(.+)$/;

// ARN resources that run inference in their own Region.
const IN_REGION_BEDROCK_RESOURCES = new Set([
	"foundation-model",
	"provisioned-model",
	"custom-model",
	"custom-model-deployment",
	"imported-model",
]);

/**
 * Whether a Bedrock model id keeps inference in the EU: an unprefixed id or
 * an `eu.` profile, or an ARN in an EU Region of an in-Region resource or an
 * `eu.` inference profile. Application inference profiles can wrap any
 * profile, and unknown ARNs are not EU.
 */
export function isEuBedrockModelId(modelId: string): boolean {
	const id = modelId.toLowerCase();
	if (!id.startsWith("arn:")) {
		return isEuBedrockModelPrefix(BEDROCK_PROFILE_PREFIX.exec(id)?.[0]);
	}
	const arn = BEDROCK_ARN.exec(id);
	if (!arn || !EU_AWS_REGIONS.has(arn[1])) {
		return false;
	}
	const [, , resource, resourceId] = arn;
	if (resource === "inference-profile") {
		return BEDROCK_PROFILE_PREFIX.exec(resourceId)?.[0] === "eu.";
	}
	return IN_REGION_BEDROCK_RESOURCES.has(resource);
}

const AWS_BEDROCK_HOST =
	/^bedrock-(?:runtime\.[a-z0-9-]+\.amazonaws\.com|mantle\.[a-z0-9-]+\.api\.aws)$/;

/**
 * `isEuResidentUpstreamUrl` plus the Bedrock model in a JSON body, which picks
 * the inference profile on paths without `/model/<id>/` (Messages and
 * OpenAI-compatible APIs). An unparseable Bedrock body is not EU; without a
 * body only the URL is checked.
 */
export function isEuResidentUpstreamRequest(
	input: string | URL,
	body: string | undefined,
): boolean {
	if (!isEuResidentUpstreamUrl(input)) {
		return false;
	}
	if (
		body === undefined ||
		!AWS_BEDROCK_HOST.test(new URL(input).hostname.toLowerCase())
	) {
		return true;
	}
	let model: unknown;
	try {
		const parsed: unknown = JSON.parse(body);
		model =
			parsed !== null && typeof parsed === "object"
				? (parsed as { model?: unknown }).model
				: undefined;
	} catch {
		return false;
	}
	if (model === undefined) {
		return true;
	}
	if (typeof model !== "string") {
		return false;
	}
	return isEuBedrockModelId(model);
}

/** Request body as text; "" (not JSON) when it cannot be read synchronously. */
function readableBody(body: RequestInit["body"]): string | undefined {
	if (body === undefined || body === null) {
		return undefined;
	}
	if (typeof body === "string") {
		return body;
	}
	if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
		return new TextDecoder().decode(body);
	}
	return "";
}

/**
 * Final gate before any upstream call in EU mode: the URL and, on Bedrock,
 * the body's model. No-op outside EU mode.
 */
export function assertEuResidentUpstreamUrl(
	input: string | URL | Request,
	body?: RequestInit["body"],
): void {
	if (!isEuGatewayMode()) {
		return;
	}
	const url = input instanceof Request ? input.url : input;
	if (!isEuResidentUpstreamRequest(url, readableBody(body))) {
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
 * Reject unknown regions and incompatible provider overrides at startup.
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
	if (region === "us-only") {
		assertUsGatewayConfig(env);
		return;
	}
	if (region !== "eu") {
		return;
	}
	for (const name of [
		"LLM_GOOGLE_VERTEX_REGION",
		"LLM_VERTEX_ANTHROPIC_REGION",
		"LLM_VERTEX_OPENAI_REGION",
	]) {
		for (const value of splitEnvList(env[name])) {
			if (!isEuGcpRegion(value)) {
				throw new Error(
					`${name} must be an EU region when GATEWAY_REGION=eu (got "${value}")`,
				);
			}
		}
	}
	// A Bedrock base URL override outside the EU would be refused on every
	// request; fail at startup instead.
	for (const value of splitEnvList(env.LLM_AWS_BEDROCK_BASE_URL)) {
		if (!isEuResidentUpstreamUrl(value)) {
			throw new Error(
				"LLM_AWS_BEDROCK_BASE_URL must be an EU Bedrock host when GATEWAY_REGION=eu",
			);
		}
	}
	// The Bedrock inference-profile prefix (`global.`, `us.`, `eu.`, …).
	for (const value of splitEnvList(env.LLM_AWS_BEDROCK_REGION)) {
		if (!isEuBedrockModelPrefix(value)) {
			throw new Error(
				`LLM_AWS_BEDROCK_REGION must be "eu." or empty when GATEWAY_REGION=eu (got "${value}")`,
			);
		}
	}
}

function splitEnvList(value: string | undefined): string[] {
	return (value ?? "")
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean);
}
