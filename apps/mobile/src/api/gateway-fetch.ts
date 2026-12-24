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

/**
 * For calls to our API that pass the key on, where a refused key comes back as
 * a general error. If another device renewed it meanwhile and nothing has
 * arrived yet, the call goes out once more.
 */
export async function withGatewayKey<T>(
	projectId: string,
	send: (token: string) => Promise<T>,
	{
		mayRepeat = () => true,
		clearFailed = async () => true,
	}: {
		mayRepeat?: () => boolean;
		/** Clears what the refused call left behind. The call repeats only then. */
		clearFailed?: () => Promise<boolean>;
	} = {},
): Promise<T> {
	const token = await ensureGatewayKey(projectId);
	try {
		return await send(token);
	} catch (error) {
		const current = mayRepeat()
			? await ensureGatewayKey(projectId).catch(() => token)
			: token;
		if (current === token || !(await clearFailed().catch(() => false))) {
			throw error;
		}
		return await send(current);
	}
}
