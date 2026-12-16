import {
	expandProviderRegions,
	getInferenceLocation,
	getProviderDefinition,
	models,
} from "@llmgateway/models";

import {
	getBedrockMantleRegion,
	getBedrockProfilePrefix,
} from "./provider-api-format.js";

/** A US address alone is not proof: the same host also serves global profiles. */
export function isUsInferenceDeployment(
	provider: string,
	region: string | null | undefined,
): boolean {
	return (
		(provider === "aws-bedrock" || provider === "aws-mantle") &&
		getInferenceLocation(provider, region) === "us"
	);
}

export class UsResidencyError extends Error {
	public constructor() {
		super("An explicit US inference deployment is required in US-only mode");
		this.name = "UsResidencyError";
	}
}

export function assertUsGatewayConfig(env: NodeJS.ProcessEnv): void {
	for (const [name, value] of Object.entries(env)) {
		if (!value || !/^LLM_AWS_(BEDROCK|MANTLE)_/.test(name)) {
			continue;
		}
		if (/_(?:BASE_URL|REGION)(?:_|$)/.test(name)) {
			const provider = name.startsWith("LLM_AWS_BEDROCK_")
				? "aws-bedrock"
				: "aws-mantle";
			if (
				name.includes("_BASE_URL") ||
				value
					.split(",")
					.some((part) =>
						provider === "aws-bedrock"
							? part !== "us." && part !== ""
							: !isUsInferenceDeployment(provider, part),
					)
			) {
				throw new Error(`${name} is incompatible with GATEWAY_REGION=us-only`);
			}
		}
	}
}

function usEndpoint(provider: string, region: string): string | undefined {
	if (!isUsInferenceDeployment(provider, region)) {
		return undefined;
	}
	return getProviderDefinition(provider)?.regionConfig?.endpointMap[region];
}

/** Only catalogue deployments, never custom hosts or unverified workspace scopes. */
export function assertUsEndpoint(
	provider: string,
	region: string | undefined,
	url: string,
): void {
	const origin = new URL(url).origin;
	if (
		!region ||
		!isUsInferenceDeployment(provider, region) ||
		(usEndpoint(provider, region) !== origin &&
			!(
				provider === "aws-bedrock" &&
				url.endsWith("/openai/v1/chat/completions") &&
				usEndpoint("aws-mantle", getBedrockMantleRegion(region)) === origin
			))
	) {
		throw new UsResidencyError();
	}
}

/** Match the final wire id, not a guessed list of foreign profile prefixes. */
function buildUsTargets(): Set<string> {
	const targets = new Set<string>();
	for (const model of models) {
		for (const provider of model.providers) {
			if (
				provider.providerId !== "aws-bedrock" &&
				provider.providerId !== "aws-mantle"
			) {
				continue;
			}
			for (const mapping of expandProviderRegions(provider)) {
				if (!mapping.region) {
					continue;
				}
				const origin = usEndpoint(mapping.providerId, mapping.region);
				if (!origin) {
					continue;
				}
				const id =
					mapping.region === "us"
						? `us.${mapping.externalId}`
						: mapping.externalId;
				if (mapping.providerId === "aws-mantle") {
					const path =
						mapping.apiFormat === "openai-chat-completions"
							? "/v1/chat/completions"
							: "/openai/v1/responses";
					targets.add(`${origin}${path}#${id}`);
				} else if (mapping.apiFormat === "anthropic-messages") {
					targets.add(`${origin}/anthropic/v1/messages#${id}`);
				} else if (mapping.apiFormat === "openai-chat-completions") {
					const prefix = getBedrockProfilePrefix(mapping, mapping.region);
					const host = prefix
						? origin
						: usEndpoint("aws-mantle", getBedrockMantleRegion(mapping.region));
					if (host && (!prefix || prefix === "us.")) {
						targets.add(
							`${host}/openai/v1/chat/completions#${prefix ?? ""}${mapping.externalId}`,
						);
					}
				} else {
					targets.add(`${origin}/model/${id}/converse`);
					targets.add(`${origin}/model/${id}/converse-stream`);
				}
			}
		}
	}
	return targets;
}

let usTargets: Set<string> | undefined;

export function assertUsUpstreamRequest(
	input: string | URL | Request,
	body: RequestInit["body"],
): void {
	if (input instanceof Request || typeof body !== "string") {
		throw new UsResidencyError();
	}
	let payload: unknown;
	try {
		payload = JSON.parse(body);
	} catch {
		throw new UsResidencyError();
	}
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		throw new UsResidencyError();
	}
	const url = String(input);
	const model = "model" in payload ? payload.model : undefined;
	if (url.includes("#") || (model !== undefined && typeof model !== "string")) {
		throw new UsResidencyError();
	}
	usTargets ??= buildUsTargets();
	if (!usTargets.has(model === undefined ? url : `${url}#${model}`)) {
		throw new UsResidencyError();
	}
}
