import { isProviderUrlGuardEnabled } from "@llmgateway/shared";
import {
	fetchSafeProviderUrl,
	requestCustomerUrl,
} from "@llmgateway/shared/url-safety-node";

/**
 * The `fetch` for a provider: on a customer's or a carrier's `baseUrl` it
 * checks the URL, and its address while connecting.
 */
export function getProviderFetch(
	baseUrl: string | null | undefined,
): typeof fetch {
	return baseUrl && isProviderUrlGuardEnabled() ? fetchSafeProviderUrl : fetch;
}

/**
 * Run a request to a provider with the `fetch` it is given. On a customer's or
 * a carrier's `baseUrl` every refusal throws `RefusedUrlError`; our own base
 * URLs are requested as they are.
 */
export async function requestProviderUrl<T>(
	endpoint: string,
	baseUrl: string | null | undefined,
	request: (send: typeof fetch) => Promise<T>,
): Promise<T> {
	const send = getProviderFetch(baseUrl);
	return baseUrl && isProviderUrlGuardEnabled()
		? await requestCustomerUrl(new URL(endpoint), () => request(send))
		: await request(send);
}
