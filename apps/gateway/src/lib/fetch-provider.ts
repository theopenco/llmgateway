import { raceClientAbort, readErrorBody } from "@/lib/client-abort.js";
import { buildOpenAIErrorBody } from "@/lib/error-response.js";
import { parseBufferedResponse } from "@/lib/parse-buffered-response.js";
import { createCombinedSignal, isTimeoutError } from "@/lib/timeout-config.js";
import { getTenantUpstreamDispatcher } from "@/lib/upstream-dispatcher.js";

import {
	assertEuResidentUpstreamUrl,
	fetchNoRedirect,
	RedirectError,
	isVaultProviderKey,
	protectVaultResponse,
	ProviderVaultError,
} from "@llmgateway/actions";
import {
	assertSafeUserUrl,
	isProviderUrlGuardEnabled,
} from "@llmgateway/shared";

/**
 * Route redirect policy rejections through the normal 4xx logging flow. Pass
 * the tenant-supplied base URL the request was built from, if any, so its
 * connection is checked against private and reserved addresses.
 */
export async function fetchProvider(
	input: string | URL | Request,
	init?: RequestInit,
	tenantBaseUrl?: string | null,
	vaultToken?: string,
): Promise<Response> {
	// EU mode: never reach a non-EU deployment, whichever route built the URL
	// or the Bedrock model in the body.
	if (vaultToken) {
		const url =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url;
		if (
			!url.startsWith("https://") ||
			url.includes(vaultToken) ||
			url.includes(encodeURIComponent(vaultToken))
		) {
			throw new ProviderVaultError();
		}
	}
	assertEuResidentUpstreamUrl(input, init?.body);
	const requestInit =
		tenantBaseUrl && isProviderUrlGuardEnabled()
			? ({
					...init,
					dispatcher: getTenantUpstreamDispatcher(),
				} as RequestInit)
			: init;
	try {
		const response = await fetchNoRedirect(input, requestInit);
		return vaultToken ? protectVaultResponse(response, vaultToken) : response;
	} catch (error) {
		if (!(error instanceof RedirectError)) {
			if (vaultToken && !init?.signal?.aborted) {
				throw new TypeError("Provider connection failed");
			}
			throw error;
		}
		return Response.json(
			buildOpenAIErrorBody({
				message: error.message,
				status: 400,
				code: "unexpected_redirect",
			}),
			{ status: 400, statusText: "Bad Request" },
		);
	}
}

export async function fetchBufferedProvider(
	input: string,
	init: RequestInit,
	attempt: {
		tenantBaseUrl: string | null;
		providerKey?: { tokenCiphertext: string };
		usedToken: string;
	},
	controller: AbortController,
	validResponse: (payload: Record<string, unknown>) => boolean,
	invalidResponseMessage = "Invalid response from upstream provider",
) {
	const signal = createCombinedSignal(controller);
	const startedAt = Date.now();
	let response: Response | undefined;
	try {
		controller.signal.throwIfAborted();
		response = await fetchProvider(
			input,
			{ ...init, signal },
			attempt.tenantBaseUrl,
			isVaultProviderKey(attempt.providerKey) ? attempt.usedToken : undefined,
		);
		const text = response.ok
			? await raceClientAbort(response.text(), controller.signal, controller)
			: await readErrorBody(response, controller.signal, controller);
		controller.signal.throwIfAborted();
		const duration = Date.now() - startedAt;
		const parsed = parseBufferedResponse(
			response,
			text ?? "",
			validResponse,
			invalidResponseMessage,
		);
		return { ...parsed, text: text ?? "", duration, error: null };
	} catch (error) {
		const canceled = controller.signal.aborted;
		const failure =
			!canceled && isTimeoutError(signal.reason) ? signal.reason : error;
		if (
			!response &&
			!canceled &&
			!(failure instanceof TypeError) &&
			!isTimeoutError(failure) &&
			!(failure instanceof Error && failure.name === "AbortError")
		) {
			throw error;
		}
		return {
			error: failure instanceof Error ? failure : new Error(String(failure)),
			canceled,
			duration: Date.now() - startedAt,
		};
	}
}

/**
 * Fetch a download URL a provider returned (video or audio content). A BYOK
 * base URL makes the provider tenant-controlled, so the URL gets the user-URL
 * guard: https, no internal hosts, addresses checked at connect time, no
 * redirects.
 */
export async function fetchProviderIssuedUrl(
	url: string,
	init?: RequestInit,
): Promise<Response> {
	if (!isProviderUrlGuardEnabled()) {
		return await fetchNoRedirect(url, init);
	}
	assertSafeUserUrl(url);
	return await fetchNoRedirect(url, {
		...init,
		dispatcher: getTenantUpstreamDispatcher(),
	} as RequestInit);
}
