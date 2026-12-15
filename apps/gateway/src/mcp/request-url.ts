import { isEuGatewayMode } from "@/lib/eu-mode.js";

import { getGatewayPublicBaseUrl } from "@llmgateway/shared/gateway-url";

export function assertMcpHttpsUrl(url: string | URL): void {
	if (new URL(url).protocol !== "https:") {
		throw new Error("Authenticated MCP requests require an HTTPS URL.");
	}
}

function resolveBackendUrl(
	backendUrl: string | undefined,
	publicUrl: string,
): string {
	const backend = backendUrl?.trim();
	const url = backend || publicUrl;
	// Explicit backend URLs are deployment-controlled endpoints on a trusted
	// private network, like the frontend's API_BACKEND_URL.
	if (!backend || new URL(url).protocol !== "http:") {
		assertMcpHttpsUrl(url);
	}
	return url.replace(/\/+$/, "");
}

/** Public host of the US gateway, which EU mode must never send content to. */
const US_GATEWAY_HOST = "api.llmgateway.io";
const EU_GATEWAY_URL = "https://eu.llmgateway.io";

function getPublicGatewayUrl(): string {
	// The production default is the US gateway, so EU mode calls itself.
	if (
		isEuGatewayMode() &&
		!process.env.GATEWAY_URL?.trim() &&
		process.env.NODE_ENV === "production"
	) {
		return EU_GATEWAY_URL;
	}
	return getGatewayPublicBaseUrl();
}

/**
 * Gateway the MCP tools send chat and image requests to. In EU mode it must
 * not be the US gateway: the prompts would leave the EU.
 */
export function getMcpGatewayUrl(): string {
	const override = process.env.MCP_GATEWAY_URL;
	let url: string;
	if (override !== undefined) {
		assertMcpHttpsUrl(override);
		url = override.replace(/\/+$/, "");
	} else {
		url = resolveBackendUrl(
			process.env.GATEWAY_BACKEND_URL,
			getPublicGatewayUrl(),
		);
	}
	if (
		isEuGatewayMode() &&
		new URL(url).hostname.toLowerCase() === US_GATEWAY_HOST
	) {
		throw new Error(
			"MCP on the EU gateway must not call the US gateway; set GATEWAY_URL or MCP_GATEWAY_URL to the EU gateway",
		);
	}
	return url;
}

export function getMcpApiUrl(): string {
	return resolveBackendUrl(
		process.env.API_BACKEND_URL,
		process.env.API_URL ??
			(process.env.NODE_ENV === "production"
				? "https://internal.llmgateway.io"
				: "http://localhost:4002"),
	);
}
