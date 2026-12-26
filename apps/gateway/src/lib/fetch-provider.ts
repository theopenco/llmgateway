import { raceClientAbort, readErrorBody } from "@/lib/client-abort.js";
import { buildOpenAIErrorBody } from "@/lib/error-response.js";
import { parseBufferedResponse } from "@/lib/parse-buffered-response.js";
import { createCombinedSignal, isTimeoutError } from "@/lib/timeout-config.js";
import { getTenantUpstreamDispatcher } from "@/lib/upstream-dispatcher.js";

import {
	assertEuResidentUpstreamUrl,
	fetchNoRedirect,
	logRefusedUrl,
	RedirectError,
} from "@llmgateway/actions";
import {
	assertSafeUserUrl,
	isProviderUrlGuardEnabled,
} from "@llmgateway/shared";
import { limitResponseBody } from "@llmgateway/shared/limit-response";
import { requestCustomerUrl } from "@llmgateway/shared/url-safety-node";

const MEGABYTE = 1024 * 1024;
// Four streamed completions of 128k tokens, at about 250 bytes per token.
const MAX_LONG_BYTES = 128 * MEGABYTE;

/** Most bytes held of one provider answer, or of one event of a stream. */
export function getMaxBufferedBytes(): number {
	return (Number(process.env.MAX_STREAMING_BUFFER_MB) || 50) * MEGABYTE;
}

/**
 * What a tenant-controlled answer may hold: a JSON body, a `long` one (a stream,
 * or audio), or anything, if the caller passes it on or bounds it itself.
 */
type BodyKind = "json" | "long" | "unlimited";

function limitTenantBody(response: Response, bodyKind: BodyKind): Response {
	return bodyKind === "unlimited"
		? response
		: limitResponseBody(
				response,
				bodyKind === "long" ? MAX_LONG_BYTES : getMaxBufferedBytes(),
			);
}

/** Request a tenant's URL, checked at connect time and without redirects. */
async function fetchTenantUrl(
	url: URL,
	input: string | URL | Request,
	init?: RequestInit,
): Promise<Response> {
	const requestInit = {
		...init,
		redirect: "error",
		dispatcher: getTenantUpstreamDispatcher(),
	} as RequestInit;
	try {
		return await requestCustomerUrl(url, () => fetch(input, requestInit));
	} catch (error) {
		logRefusedUrl(error);
		throw error;
	}
}

/**
 * Route redirect policy rejections through the normal 4xx logging flow. Pass
 * the tenant-supplied base URL the request was built from, if any, so its
 * connection is checked against private and reserved addresses and its answer
 * is bounded. A refused one throws `RefusedUrlError`, redirects included, which
 * callers handle like any failed connection.
 */
export async function fetchProvider(
	input: string | URL | Request,
	init?: RequestInit,
	tenantBaseUrl?: string | null,
	bodyKind: BodyKind = "json",
): Promise<Response> {
	// EU mode: never reach a non-EU deployment, whichever route built the URL
	// or the Bedrock model in the body.
	assertEuResidentUpstreamUrl(input, init?.body);
	try {
		const response =
			tenantBaseUrl && isProviderUrlGuardEnabled()
				? await fetchTenantUrl(
						new URL(input instanceof Request ? input.url : input),
						input,
						init,
					)
				: await fetchNoRedirect(input, init);
		return tenantBaseUrl ? limitTenantBody(response, bodyKind) : response;
	} catch (error) {
		if (!(error instanceof RedirectError)) {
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
	tenantBaseUrl: string | null | undefined,
	controller: AbortController,
	validResponse: (payload: Record<string, unknown>) => boolean,
	invalidResponseMessage = "Invalid response from upstream provider",
) {
	const signal = createCombinedSignal(controller);
	const startedAt = Date.now();
	let response: Response | undefined;
	try {
		controller.signal.throwIfAborted();
		response = await fetchProvider(input, { ...init, signal }, tenantBaseUrl);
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
 * redirects, and a bounded body.
 */
export async function fetchProviderIssuedUrl(
	url: string,
	init?: RequestInit,
	bodyKind: BodyKind = "json",
): Promise<Response> {
	if (!isProviderUrlGuardEnabled()) {
		return limitTenantBody(await fetchNoRedirect(url, init), bodyKind);
	}
	try {
		assertSafeUserUrl(url);
	} catch (error) {
		logRefusedUrl(error);
		throw error;
	}
	return limitTenantBody(
		await fetchTenantUrl(new URL(url), url, init),
		bodyKind,
	);
}
