const MEGABYTE = 1024 * 1024;
const MAX_ERROR_BODY_BYTES = MEGABYTE;
const STATUS_TEXT = /^[\t\x20-\x7e\x80-\xff]*$/;

/** A `TypeError`, like every other body that could not be read to its end. */
export class ResponseTooLargeError extends TypeError {
	public constructor(maxBytes: number) {
		super(`Response body is larger than ${maxBytes / MEGABYTE} MB`);
		this.name = "ResponseTooLargeError";
	}
}

/**
 * Bounds the body of a response from a server that a customer controls: it
 * alone decides how much it sends, into memory every customer shares. A body
 * larger than `maxBytes` fails and its connection is closed, before the first
 * byte when it declares its size. An error body is cut at 1 MB instead, so its
 * message still arrives.
 */
export function limitResponseBody(
	response: Response,
	maxBytes: number,
): Response {
	return response.ok
		? boundBody(response, maxBytes, true)
		: cutResponseBody(response, Math.min(maxBytes, MAX_ERROR_BODY_BYTES));
}

/** Keeps the first `maxBytes` of a body and closes the connection. */
export function cutResponseBody(
	response: Response,
	maxBytes: number,
): Response {
	return boundBody(response, maxBytes, false);
}

function boundBody(
	response: Response,
	maxBytes: number,
	failWhenLarger: boolean,
): Response {
	if (!response.body) {
		return response;
	}
	const reader = response.body.getReader();
	const declaredBytes = Number(response.headers.get("content-length"));
	const isRefused = failWhenLarger && declaredBytes > maxBytes;
	let room = maxBytes;
	const body = new ReadableStream<Uint8Array>(
		{
			// Called by the first read: a body nobody reads can still be cancelled.
			async pull(controller) {
				if (isRefused) {
					controller.error(new ResponseTooLargeError(maxBytes));
					await reader.cancel();
					return;
				}
				const { done, value } = await reader.read();
				if (done) {
					controller.close();
					return;
				}
				// A cut body ends once it is full, a limited one fails on the next byte.
				const rest = room - value.byteLength;
				if (rest > 0 || (rest === 0 && failWhenLarger)) {
					room = rest;
					controller.enqueue(value);
					return;
				}
				if (failWhenLarger) {
					controller.error(new ResponseTooLargeError(maxBytes));
				} else {
					controller.enqueue(value.subarray(0, room));
					controller.close();
				}
				await reader.cancel();
			},
			cancel: (reason) => reader.cancel(reason),
		},
		{ highWaterMark: 0 },
	);
	// A server can send a status and a status text that `Response` refuses.
	return new Response(body, {
		status: Math.min(response.status, 599),
		statusText: STATUS_TEXT.test(response.statusText)
			? response.statusText
			: "",
		headers: response.headers,
	});
}
