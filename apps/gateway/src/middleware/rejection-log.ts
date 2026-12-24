import { ContentFilterRequestState } from "@/chat/tools/content-filter-request-state.js";
import {
	isDetachedInternalRequest,
	isInternalApiOrigin,
} from "@/lib/api-origin.js";
import { logGatewayClientError } from "@/lib/client-error-log.js";
import { requestLogContext } from "@/lib/request-log-context.js";
import { formSafetyIdentifierFields } from "@/lib/safety-identifier.js";

import { logger, toError } from "@llmgateway/logger";
import { jsonExceedsDepth, resolvePathRateLimit } from "@llmgateway/shared";

import type { ServerTypes } from "@/vars.js";
import type { ApiOrigin } from "@llmgateway/db";
import type { HonoRequest, MiddlewareHandler } from "hono";

const origins: Record<string, ApiOrigin> = {
	chat_completions: "chat-completions",
	messages: "messages",
	responses: "responses",
	embeddings: "embeddings",
	moderations: "moderations",
	rerank: "rerank",
	systemone: "systemone",
	decisions: "decisions",
	search: "search",
	ocr: "ocr",
	images: "images",
	audio_speech: "speech",
	audio_transcriptions: "transcriptions",
	videos: "videos",
	ai_sdk: "ai-sdk",
	realtime: "realtime",
};

/** The log origin of an inference request, whose outcome writes a log row. */
export function getInferenceApiOrigin(
	path: string,
	method: string,
): ApiOrigin | undefined {
	const config = resolvePathRateLimit(path, method);
	return method === "POST" && config ? origins[config.key] : undefined;
}

/** The JSON body, without its objects and arrays when it nests too deeply. */
async function readJsonBody(request: HonoRequest): Promise<unknown> {
	const body: unknown = await request.json();
	if (
		typeof body !== "object" ||
		body === null ||
		!jsonExceedsDepth(await request.text())
	) {
		return body;
	}
	return Object.fromEntries(
		Object.entries(body).filter(([, value]) => typeof value !== "object"),
	);
}

export const rejectionLogMiddleware: MiddlewareHandler<ServerTypes> = async (
	c,
	next,
) => {
	const apiOrigin = getInferenceApiOrigin(c.req.path, c.req.method);
	// A detached hop (a background response) outlives the request that started
	// it, so it is logged as a request of its own.
	if (
		!apiOrigin ||
		(isInternalApiOrigin(c) &&
			!isDetachedInternalRequest(c) &&
			requestLogContext.getStore())
	) {
		return await next();
	}

	const contentFilter = new ContentFilterRequestState();
	const releaseContentFilter = contentFilter.hold();
	await requestLogContext.run({ logged: false, contentFilter }, async () => {
		try {
			await next();
		} finally {
			releaseContentFilter();
		}
		if (
			requestLogContext.getStore()?.logged ||
			c.res.status < 400 ||
			c.res.status >= 500
		) {
			return;
		}

		try {
			const body: unknown = await c.res.clone().json();
			if (typeof body !== "object" || body === null || !("error" in body)) {
				return;
			}
			const error = body.error;
			if (
				typeof error !== "object" ||
				error === null ||
				!("message" in error) ||
				typeof error.message !== "string"
			) {
				return;
			}
			// Early rate limits must not read an unconsumed request body. Hono
			// caches a read body under `text`, not `json`, so check any key.
			let rawBody: unknown;
			try {
				// Multipart routes only contribute the end-user identifier.
				rawBody =
					Object.keys(c.req.bodyCache).length === 0
						? undefined
						: c.req.header("content-type")?.includes("multipart/form-data")
							? formSafetyIdentifierFields(await c.req.parseBody({ all: true }))
							: await readJsonBody(c.req);
			} catch {
				logger.debug("Rejected request body could not be parsed");
				rawBody = undefined;
			}
			await logGatewayClientError(c, {
				apiOrigin,
				rawBody,
				modelChain: requestLogContext.getStore()?.modelChain,
				message: error.message,
				cause:
					"code" in error && typeof error.code === "string"
						? error.code
						: "gateway_rejection",
				statusCode: c.res.status,
				errorCategory:
					c.res.status === 429 &&
					c.res.headers.get("RateLimit-Policy")?.includes("concurrency")
						? "concurrency_limit"
						: undefined,
			});
		} catch (error) {
			logger.warn("Failed to log gateway rejection", { err: toError(error) });
		}
	});
};
