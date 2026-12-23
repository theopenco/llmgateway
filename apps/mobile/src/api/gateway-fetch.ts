import { ensureGatewayKey } from "@/api/gateway-key";
import { steadyFetch } from "@/api/steady-fetch";

import type { Send } from "@/api/steady-fetch";

/**
 * Devices share one key per project, and each renews it when it signs in. A
 * request refused in between gets the current key and goes out once more.
 */
export function gatewayFetch(projectId: string, send?: Send): Send {
	const steady = steadyFetch(send);
	return async (request) => {
		const response = await steady(request.clone());
		if (response.status !== 401) {
			return response;
		}
		const token = await ensureGatewayKey(projectId);
		request.headers.set("Authorization", `Bearer ${token}`);
		return await steady(request);
	};
}
