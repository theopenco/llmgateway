/** Default ceiling for request bodies before parsing or decompression. */
export const MAX_REQUEST_BODY_BYTES = 100 * 1024 * 1024;

/**
 * Wraps a request body with a streaming byte limit. Declared lengths fail
 * immediately; streamed and misleadingly declared bodies fail while read.
 */
export function limitRequestBody(
	request: Request,
	maxBytes: number,
	tooLarge: () => Error,
): Request {
	if (!request.body) {
		return request;
	}

	const contentLength = request.headers.get("content-length")?.trim();
	if (contentLength && /^\d+$/.test(contentLength)) {
		const declaredBytes = Number(contentLength);
		if (!Number.isSafeInteger(declaredBytes) || declaredBytes > maxBytes) {
			throw tooLarge();
		}
	}
	const reader = request.body.getReader();
	let bytesRead = 0;
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			const { done, value } = await reader.read();
			if (done) {
				controller.close();
				return;
			}
			bytesRead += value.byteLength;
			if (bytesRead > maxBytes) {
				try {
					await reader.cancel();
				} finally {
					controller.error(tooLarge());
				}
				return;
			}
			controller.enqueue(value);
		},
		async cancel(reason) {
			await reader.cancel(reason);
		},
	});

	return new Request(request, {
		body,
		duplex: "half",
	} as RequestInit);
}
