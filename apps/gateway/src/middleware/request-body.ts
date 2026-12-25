import { promisify } from "node:util";
import {
	brotliDecompress,
	constants,
	gunzip,
	inflate,
	inflateRaw,
	zstdDecompress,
} from "node:zlib";

import { HTTPException } from "hono/http-exception";

import { isInternalApiOrigin } from "@/lib/api-origin.js";
import { parseApiToken } from "@/lib/extract-api-token.js";
import { resolveOrganizationIdForToken } from "@/lib/org-rate-limit.js";
import { resolveMcpBearerToken } from "@/mcp/oauth.js";

import type { ServerTypes } from "@/vars.js";
import type { Context, MiddlewareHandler } from "hono";

/** Most a request body may hold, both as sent and decoded. */
export const MAX_BODY_BYTES = 100 * 1024 * 1024;

/**
 * Most without a usable API key, and not compressed: the body is read before
 * the route refuses the caller, and nothing limits how many such requests
 * anyone sends at once.
 */
export const MAX_BODY_BYTES_WITHOUT_KEY = 64 * 1024;

async function hasUsableKey(c: Context<ServerTypes>): Promise<boolean> {
	const token = parseApiToken(c);
	const apiKey = token && (await resolveMcpBearerToken(token));
	return Boolean(apiKey && (await resolveOrganizationIdForToken(apiKey)));
}

/** The same request, whose body fails once it is larger than `maxBytes`. */
function limitBody(
	request: Request,
	maxBytes: number,
	refuse: () => HTTPException,
): Request {
	if (!request.body) {
		return request;
	}
	const reader = request.body.getReader();
	let bytes = 0;
	const body = new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				const { done, value } = await reader.read();
				if (done) {
					controller.close();
					return;
				}
				bytes += value.byteLength;
				if (bytes > maxBytes) {
					controller.error(refuse());
					return;
				}
				controller.enqueue(value);
			},
		},
		// Reads nothing for a route that answers without the body.
		{ highWaterMark: 0 },
	);
	return new Request(request, { body, duplex: "half" } as RequestInit);
}

type Decoder = (
	input: Buffer,
	options: { maxOutputLength: number },
) => Promise<Buffer>;

const gunzipAsync: Decoder = promisify(gunzip);
const inflateAsync: Decoder = promisify(inflate);
const inflateRawAsync: Decoder = promisify(inflateRaw);

/** `deflate` should be zlib-wrapped (RFC 1950), but many clients send raw RFC 1951. */
const inflateAny: Decoder = async (input, options) => {
	try {
		return await inflateAsync(input, options);
	} catch (error) {
		if (
			error instanceof Error &&
			"errno" in error &&
			error.errno === constants.Z_DATA_ERROR
		) {
			return await inflateRawAsync(input, options);
		}
		throw error;
	}
};

const decoders = new Map<string, Decoder>([
	["gzip", gunzipAsync],
	["x-gzip", gunzipAsync],
	["deflate", inflateAny],
	["br", promisify(brotliDecompress)],
	["zstd", promisify(zstdDecompress)],
]);

/** Content codings in the order they were applied, `identity` dropped. */
export function parseContentEncoding(header: string | undefined): string[] {
	if (!header) {
		return [];
	}
	return header
		.split(",")
		.map((coding) => coding.trim().toLowerCase())
		.filter((coding) => coding !== "" && coding !== "identity");
}

function isOutputTooLarge(error: unknown): boolean {
	return (
		error instanceof RangeError &&
		"code" in error &&
		error.code === "ERR_BUFFER_TOO_LARGE"
	);
}

/**
 * Decodes a `Content-Encoding` request body (gzip, deflate, br, zstd) into a
 * plain request, so validators and handlers always see the original JSON.
 * Clients such as Empryo probe zstd/gzip first and fall back on a 400/415;
 * without decoding they saw "Malformed JSON in request body".
 */
async function decodeBody(
	raw: Request,
	codings: string[],
	refusal: HTTPException,
): Promise<Request> {
	let body: Buffer = Buffer.from(await raw.arrayBuffer());
	for (const coding of [...codings].reverse()) {
		const decode = decoders.get(coding)!;
		try {
			body = await decode(body, { maxOutputLength: MAX_BODY_BYTES });
		} catch (error) {
			if (isOutputTooLarge(error)) {
				throw refusal;
			}
			throw new HTTPException(400, {
				message: `Request body is not valid ${coding} data`,
			});
		}
	}

	const headers = new Headers(raw.headers);
	headers.delete("content-encoding");
	headers.delete("transfer-encoding");
	headers.set("content-length", String(body.byteLength));
	return new Request(raw.url, {
		method: raw.method,
		headers,
		body: new Uint8Array(body),
		signal: raw.signal,
	});
}

/** Caps the request body and decodes it before anything reads it. */
export const requestBodyMiddleware: MiddlewareHandler<ServerTypes> = async (
	c,
	next,
) => {
	if (c.req.method === "GET" || c.req.method === "HEAD") {
		return await next();
	}
	// TRACE has no body, but the server reads one that is sent, past any limit.
	if (c.req.method === "TRACE") {
		throw new HTTPException(405, { message: "Method Not Allowed" });
	}
	const codings = parseContentEncoding(c.req.header("content-encoding"));
	const unsupported = codings.filter((coding) => !decoders.has(coding));
	if (unsupported.length > 0) {
		throw new HTTPException(415, {
			message: `Unsupported Content-Encoding: ${unsupported.join(", ")}. Supported: ${[...decoders.keys()].join(", ")}`,
		});
	}

	// The server reads no more than the declared length. A chunked body has none.
	const contentLength = c.req.header("content-length");
	const isSmall =
		codings.length === 0 && Number(contentLength) <= MAX_BODY_BYTES_WITHOUT_KEY;
	// An internal hop carries what this process already read.
	if (isSmall || isInternalApiOrigin(c)) {
		return await next();
	}

	const hasKey = await hasUsableKey(c);
	const maxBytes = hasKey ? MAX_BODY_BYTES : MAX_BODY_BYTES_WITHOUT_KEY;
	const refusal = hasKey
		? new HTTPException(413, {
				message: `Request body exceeds ${maxBytes} bytes`,
			})
		: new HTTPException(401, {
				message: `Unauthorized: A request body that is compressed or over ${maxBytes} bytes needs a usable API key in the Authorization or x-api-key header`,
			});
	if (Number(contentLength) > maxBytes || (codings.length > 0 && !hasKey)) {
		throw refusal;
	}
	let refused = false;
	if (contentLength === undefined) {
		c.req.raw = limitBody(c.req.raw, maxBytes, () => {
			refused = true;
			return refusal;
		});
	}
	if (codings.length > 0) {
		c.req.raw = await decodeBody(c.req.raw, codings, refusal);
	}
	await next();
	// The route may have taken the failed read for malformed input.
	if (refused) {
		throw refusal;
	}
};
