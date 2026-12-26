import { isProviderUrlGuardEnabled } from "@llmgateway/shared";
import { requestCustomerUrl } from "@llmgateway/shared/url-safety-node";

/**
 * Run a request to a provider. On a customer's or a carrier's `baseUrl` every
 * refusal throws `RefusedUrlError`; our own base URLs are requested as they are.
 */
export async function requestProviderUrl<T>(
	endpoint: string,
	baseUrl: string | null | undefined,
	request: () => Promise<T>,
): Promise<T> {
	return baseUrl && isProviderUrlGuardEnabled()
		? await requestCustomerUrl(new URL(endpoint), request)
		: await request();
}
