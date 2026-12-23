import createClient from "openapi-fetch";

import { assertResponseOk } from "@/api/errors";
import { gatewayFetch } from "@/api/gateway-fetch";
import { ensureGatewayKey } from "@/api/gateway-key";
import { config } from "@/config";

import { generatedImageMediaType } from "@llmgateway/shared/image-generation-config";
import { LOUNGE_SOURCE } from "@llmgateway/shared/lounge-source";

import type { paths } from "@/lib/api/gateway";

export async function gatewayClient(projectId: string, model = "auto") {
	const token = await ensureGatewayKey(projectId);
	const gateway = createClient<paths>({
		baseUrl: config.gatewayUrl.replace(/\/v1\/?$/, ""),
		fetch: gatewayFetch(projectId),
		headers: {
			Authorization: `Bearer ${token}`,
			"x-source": LOUNGE_SOURCE,
			...(model.includes("/") && { "x-no-fallback": "true" }),
		},
	});
	gateway.use({ onResponse: ({ response }) => assertResponseOk(response) });
	return gateway;
}

export function imageMediaType(base64: string) {
	if (base64.startsWith("/9j/")) {
		return "image/jpeg";
	}
	if (base64.startsWith("UklGR")) {
		return "image/webp";
	}
	return generatedImageMediaType({ base64 });
}
