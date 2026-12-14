import { raceClientAbort, readErrorBody } from "@/lib/client-abort.js";
import { buildOpenAIErrorBody } from "@/lib/error-response.js";
import { createCombinedSignal, isTimeoutError } from "@/lib/timeout-config.js";
import { getTenantUpstreamDispatcher } from "@/lib/upstream-dispatcher.js";

import {
	assertEuResidentUpstreamUrl,
	fetchNoRedirect,
	RedirectError,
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
): Promise<Response> {
	// EU mode: never reach a non-EU deployment, whichever route built the URL
	// or the Bedrock model in the body.
	assertEuResidentUpstreamUrl(input, init?.body);
	const requestInit =
		tenantBaseUrl && isProviderUrlGuardEnabled()
			? ({
					...init,
					dispatcher: getTenantUpstreamDispatcher(),
				} as RequestInit)
			: init;
	try {
		return await fetchNoRedirect(input, requestInit);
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

function isResponseObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function bufferedErrorStatus(body: Record<string, unknown>): number | null {
	const error = isResponseObject(body.error) ? body.error : body;
	for (const value of [
		error.status,
		error.status_code,
		error.statusCode,
		body.status,
		body.status_code,
		body.statusCode,
		error.code,
	]) {
		const status =
			typeof value === "string" && /^\d{3}$/.test(value)
				? Number(value)
				: value;
		if (
			typeof status === "number" &&
			Number.isInteger(status) &&
			status >= 400 &&
			status <= 599
		) {
			return status;
		}
	}
	for (const value of [error.type, error.code, error.status, body.type]) {
		if (
			typeof value === "string" &&
			["invalid_request_error", "invalid_request", "invalid_argument"].includes(
				value.toLowerCase(),
			)
		) {
			return 400;
		}
	}
	return body.error || body.type === "error" ? 502 : null;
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
		let json: unknown = null;
		if (text) {
			try {
				json = JSON.parse(text);
			} catch {
				json = text;
			}
		}
		if (response.ok) {
			const payload = isResponseObject(json) ? json : null;
			const errorStatus = payload && bufferedErrorStatus(payload);
			if (!payload || errorStatus || !validResponse(payload)) {
				const status = errorStatus ?? 502;
				response = new Response(null, {
					status,
					statusText:
						status === 400 ? "Invalid request" : invalidResponseMessage,
					headers: response.headers,
				});
				json =
					status === 400
						? buildOpenAIErrorBody({ status, message: "Invalid request" })
						: null;
			}
		}
		return { response, text: text ?? "", json, duration, error: null };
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
