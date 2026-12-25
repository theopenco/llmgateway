import { logger } from "@llmgateway/logger";
import { isProviderUrlGuardEnabled } from "@llmgateway/shared";
import {
	assertSafeUserContentUrl,
	isTransientHostResolutionError,
	fetchSafeUserUrl,
} from "@llmgateway/shared/url-safety-node";

import { fetchNoRedirect } from "./fetch-no-redirect.js";
import { sniffRasterImageMimeType } from "./image-format.js";
import { parseDataUrl } from "./parse-data-url.js";
import { RequestError } from "./request-error.js";

// Types file hosts send for any download; the body decides whether it is an image.
const GENERIC_BINARY_TYPES = new Set([
	"application/octet-stream",
	"binary/octet-stream",
]);

const DEFAULT_IMAGE_FETCH_TIMEOUT_MS = 15_000;
const MAX_IMAGE_FETCH_TIMEOUT_MS = 2_147_483_647;

/**
 * undici reports connect, DNS and TLS failures as `TypeError("fetch failed")`
 * and a socket dropped while reading the body as `TypeError("terminated")`.
 */
function isFetchNetworkError(error: unknown): error is TypeError {
	return (
		error instanceof TypeError &&
		(error.message.startsWith("fetch failed") || error.message === "terminated")
	);
}

/**
 * Thrown when an image exceeds the caller's size limit. A `RequestError` so the
 * gateway maps it to a 400 and writes a client_error log row: the chat path
 * only preserves `RequestError`, so a plain `Error` here would still reach the
 * user as a generic 500 with the size message discarded.
 */
export class ImageSizeLimitError extends RequestError {
	public constructor(message: string) {
		super(message, 400);
		this.name = "ImageSizeLimitError";
	}
}

/** Host only: signed paths and query tokens must not reach logs. */
function urlHostForLog(url: string): string {
	return URL.canParse(url) ? new URL(url).host : "invalid";
}

function hasUrlCredentials(url: string): boolean {
	if (!URL.canParse(url)) {
		return false;
	}
	const { username, password } = new URL(url);
	return username !== "" || password !== "";
}

/**
 * Generates a user-friendly error message for image size limits
 */
function getImageSizeErrorMessage(
	maxSizeMB: number,
	actualSizeMB: number,
	userPlan: "free" | "pro" | "enterprise" | null,
): string {
	const isHosted = process.env.HOSTED === "true";
	const isPaidMode = process.env.PAID_MODE === "true";

	// Round the reported size up: `toFixed` alone rounds a 1,048,577-byte image
	// down onto its own 1MB limit, printing "1.0MB exceeds your limit of 1MB".
	const reportedSizeMB = (Math.ceil(actualSizeMB * 10) / 10).toFixed(1);
	const reportedLimitMB = Math.floor(maxSizeMB * 10) / 10;

	// Callers without plan context (the fixed per-endpoint caps on image/video
	// inputs) must not claim the cap is the org's plan limit, or upsell a plan
	// the org may already be on.
	if (!userPlan) {
		return `Image size (${reportedSizeMB}MB) exceeds the ${reportedLimitMB}MB limit for image inputs.`;
	}

	let message = `Image size (${reportedSizeMB}MB) exceeds your current limit of ${maxSizeMB}MB.`;

	if (isHosted && isPaidMode) {
		if (userPlan === "enterprise") {
			message += ` Contact us to increase your Enterprise plan limits.`;
		} else {
			message += ` Contact us for Enterprise plans with higher limits.`;
		}
	}

	return message;
}

/** Read an image body with a byte cap and explicit reader cancellation. */
async function readBodyWithLimit(
	response: Response,
	maxSizeBytes: number,
	maxSizeMB: number,
	userPlan: "free" | "pro" | "enterprise" | null,
	signal?: AbortSignal,
): Promise<Buffer> {
	signal?.throwIfAborted();
	if (!response.body) {
		return Buffer.alloc(0);
	}
	const reader = response.body.getReader();
	// Some fetch runtimes lose body abort propagation under GC.
	const cancelOnAbort = () => cancelImageBody(reader, signal?.reason);
	signal?.addEventListener("abort", cancelOnAbort, { once: true });
	if (signal?.aborted) {
		cancelOnAbort();
	}
	const chunks: Uint8Array[] = [];
	let received = 0;
	try {
		for (;;) {
			signal?.throwIfAborted();
			const { done, value } = await reader.read();
			signal?.throwIfAborted();
			if (done) {
				break;
			}
			if (!value) {
				continue;
			}
			received += value.byteLength;
			if (received > maxSizeBytes) {
				cancelImageBody(reader);
				const actualSizeMB = received / (1024 * 1024);
				logger.warn("Image size exceeds limit while downloading", {
					size: received,
					maxSizeMB,
					actualSizeMB,
				});
				throw new ImageSizeLimitError(
					getImageSizeErrorMessage(maxSizeMB, actualSizeMB, userPlan),
				);
			}
			chunks.push(value);
		}
	} finally {
		signal?.removeEventListener("abort", cancelOnAbort);
		reader.releaseLock();
	}
	return Buffer.concat(chunks);
}

/**
 * Processes an image URL or data URL and converts it to base64.
 *
 * Remote URLs are SSRF-validated before fetching and redirects are refused.
 */
export async function processImageUrl(
	url: string,
	isProd = false,
	maxSizeMB = 20,
	userPlan: "free" | "pro" | "enterprise" | null = null,
	callerSignal?: AbortSignal,
): Promise<{ data: string; mimeType: string }> {
	callerSignal?.throwIfAborted();
	// Handle data URLs directly without network fetch
	if (url.slice(0, 5).toLowerCase() === "data:") {
		const parsed = parseDataUrl(url);
		if (!parsed) {
			logger.warn("Invalid data URL format provided");
			throw new RequestError("Invalid image data URL format");
		}

		const { data, isBase64 } = parsed;
		let mimeType = parsed.mediaType.toLowerCase();
		// A generic binary type is identified by its bytes, as for remote URLs.
		const sniffMimeType = GENERIC_BINARY_TYPES.has(mimeType);

		// Validate it's an image MIME type
		if (!sniffMimeType && !mimeType.startsWith("image/")) {
			logger.warn("Non-image MIME type in data URL", { mimeType });
			throw new RequestError("Data URL must contain an image");
		}

		// A non-base64 data URL carries percent-encoded text, which `parseDataUrl`
		// returns verbatim. `btoa` on that would base64 the escapes themselves
		// (silently corrupting e.g. SVG) and throws on any non-Latin-1 character.
		let base64Data: string;
		if (isBase64) {
			base64Data = data;
		} else {
			try {
				base64Data = Buffer.from(decodeURIComponent(data), "utf8").toString(
					"base64",
				);
			} catch {
				logger.warn("Malformed percent-encoding in data URL");
				throw new RequestError("Invalid image data URL format");
			}
		}

		// Validate size. Base64 encodes 3 bytes per 4 characters, minus one byte
		// per `=` of padding — without that subtraction an image sitting exactly on
		// the cap is over-measured by up to 2 bytes and rejected.
		const padding = base64Data.endsWith("==")
			? 2
			: base64Data.endsWith("=")
				? 1
				: 0;
		const encodedBytes = (base64Data.length * 3) / 4;
		const estimatedSize = encodedBytes - padding;
		const maxSizeBytes = maxSizeMB * 1024 * 1024;
		if (estimatedSize > maxSizeBytes) {
			const actualSizeMB = estimatedSize / (1024 * 1024);
			logger.warn("Data URL image size exceeds limit", {
				estimatedSize,
				maxSizeMB,
				actualSizeMB,
			});
			throw new ImageSizeLimitError(
				getImageSizeErrorMessage(maxSizeMB, actualSizeMB, userPlan),
			);
		}

		if (sniffMimeType) {
			const head = Buffer.from(base64Data.slice(0, 16), "base64");
			const sniffed = sniffRasterImageMimeType(head);
			if (!sniffed) {
				logger.warn("Non-image MIME type in data URL", { mimeType });
				throw new RequestError("Data URL must contain an image");
			}
			mimeType = sniffed;
		}

		return {
			data: base64Data,
			mimeType,
		};
	}

	// Validate HTTPS URLs only in production environment
	if (!url.startsWith("https://") && isProd) {
		logger.warn("Non-HTTPS URL provided for image fetch in production", {
			host: urlHostForLog(url),
		});
		throw new RequestError("Image URLs must use HTTPS protocol in production");
	}

	// `fetch` throws on a URL with credentials, which is the caller's input.
	if (hasUrlCredentials(url)) {
		logger.warn("Image URL with credentials rejected", {
			host: urlHostForLog(url),
		});
		throw new RequestError("Image URLs must not include credentials");
	}

	// SSRF: remote content must not resolve to an internal host. This also
	// enforces HTTPS unless explicitly disabled for a self-hosted deployment.
	callerSignal?.throwIfAborted();
	const deadline = createImageFetchDeadline(callerSignal);
	const { signal } = deadline;
	let response: Response | undefined;
	let urlValidated = false;
	try {
		await validateImageUrl(url, signal);
		signal.throwIfAborted();
		urlValidated = true;
		// Validate the socket's DNS result too: it can change after preflight.
		const init = signal ? { signal } : undefined;
		response = await fetchNoRedirect(
			url,
			init,
			isProviderUrlGuardEnabled()
				? () => fetchSafeUserUrl(url, init)
				: undefined,
		);

		if (!response.ok) {
			logger.warn(`Failed to fetch image from URL (${response.status})`, {
				host: urlHostForLog(url),
			});
			throw new RequestError(`Failed to fetch image: HTTP ${response.status}`);
		}

		// Calculate max size in bytes once
		const maxSizeBytes = maxSizeMB * 1024 * 1024;

		// Content type first: an oversized non-image would otherwise be reported
		// as a size problem, sending the user off to shrink a file that was never
		// going to be accepted. File hosts such as Telegram serve images as a
		// generic binary type; those are read and identified by their bytes.
		const contentType = response.headers
			.get("content-type")
			?.split(";", 1)[0]
			.trim()
			.toLowerCase();
		const sniffContentType =
			!contentType || GENERIC_BINARY_TYPES.has(contentType);
		if (!sniffContentType && !contentType.startsWith("image/")) {
			logger.warn("Invalid content type for image URL", {
				contentType,
				host: urlHostForLog(url),
			});
			throw new RequestError("URL does not point to a valid image");
		}

		// Check content length
		const contentLength = response.headers.get("content-length");
		if (contentLength && parseInt(contentLength, 10) > maxSizeBytes) {
			const actualSizeMB = parseInt(contentLength, 10) / (1024 * 1024);
			logger.warn("Image size exceeds limit via Content-Length", {
				contentLength,
				maxSizeMB,
				actualSizeMB,
			});
			throw new ImageSizeLimitError(
				getImageSizeErrorMessage(maxSizeMB, actualSizeMB, userPlan),
			);
		}

		// Read with a running cap rather than buffering the whole body first: a
		// response with no (or an understated) Content-Length would otherwise be
		// fully resident in memory before the size check ever runs.
		const imageBytes = await readBodyWithLimit(
			response,
			maxSizeBytes,
			maxSizeMB,
			userPlan,
			signal,
		);

		const mimeType = sniffContentType
			? sniffRasterImageMimeType(imageBytes)
			: contentType;
		if (!mimeType) {
			logger.warn("Invalid content type for image URL", {
				contentType: contentType ?? null,
				host: urlHostForLog(url),
			});
			throw new RequestError("URL does not point to a valid image");
		}

		return {
			data: imageBytes.toString("base64"),
			mimeType,
		};
	} catch (error) {
		// Preserve preflight DNS errors and their transient/non-transient classification.
		if (!urlValidated && !signal.aborted) {
			throw error;
		}
		// Preserve client errors for the gateway's 4xx response and request log.
		if (error instanceof RequestError) {
			throw error;
		}
		// The guarded connector rejects a rebinding DNS result with EACCES.
		if (
			isProviderUrlGuardEnabled() &&
			error instanceof Error &&
			(error.cause as NodeJS.ErrnoException | undefined)?.code === "EACCES"
		) {
			throw new RequestError(
				"Image URL is invalid or points to a disallowed host",
			);
		}
		// The caller cancelled or timed out the download; it decides how to report it.
		if (callerSignal?.aborted) {
			throw callerSignal.reason;
		}
		if (signal.aborted && signal.reason === deadline.timeoutReason) {
			logger.warn("Timed out fetching image from URL", {
				timeoutMs: deadline.timeoutMs,
				host: urlHostForLog(url),
			});
			throw new RequestError("Timed out fetching image from URL");
		}

		// The user's host was unreachable or failed TLS (refused, reset, bad
		// certificate, dropped mid-body): a client error, not a gateway fault.
		if (isFetchNetworkError(error)) {
			logger.warn("Failed to connect to image URL host", {
				err: error,
				host: urlHostForLog(url),
			});
			throw new RequestError(
				"Failed to fetch image: could not connect to the image host (connection or TLS error)",
			);
		}

		// Log the full error internally but sanitize the thrown error
		logger.error("Error processing image URL", {
			err: error instanceof Error ? error : new Error(String(error)),
			host: urlHostForLog(url),
		});

		// Generic error for all other cases
		throw new Error("Failed to process image from URL");
	} finally {
		if (response?.body && !response.bodyUsed) {
			cancelImageBody(response.body);
		}
		deadline.dispose();
	}
}

function cancelImageBody(
	body: ReadableStream<Uint8Array> | ReadableStreamDefaultReader<Uint8Array>,
	reason?: unknown,
): void {
	void body.cancel(reason).catch((error: unknown) => {
		if (error === reason) {
			return;
		}
		logger.warn("Could not cancel image response body", {
			err: error instanceof Error ? error : new Error(String(error)),
		});
	});
}
/** Resolve a positive Node timer delay; invalid values use the default. */
export function resolveImageFetchTimeoutMs(): number {
	const value = process.env.IMAGE_FETCH_TIMEOUT_MS?.trim();
	if (!value) {
		return DEFAULT_IMAGE_FETCH_TIMEOUT_MS;
	}
	const raw = Number(value);
	return Number.isInteger(raw) && raw >= 1 && raw <= MAX_IMAGE_FETCH_TIMEOUT_MS
		? raw
		: DEFAULT_IMAGE_FETCH_TIMEOUT_MS;
}
function createImageFetchDeadline(callerSignal?: AbortSignal) {
	const timeoutMs = resolveImageFetchTimeoutMs();
	const controller = new AbortController();
	const timeoutReason = new DOMException(
		"Image download deadline exceeded",
		"TimeoutError",
	);
	const timer = setTimeout(() => controller.abort(timeoutReason), timeoutMs);
	timer.unref();
	return {
		timeoutMs,
		timeoutReason,
		signal: callerSignal
			? AbortSignal.any([callerSignal, controller.signal])
			: controller.signal,
		dispose() {
			clearTimeout(timer);
			controller.abort();
		},
	};
}
function validateImageUrl(url: string, signal: AbortSignal): Promise<void> {
	// Native DNS cannot be cancelled; stop waiting without allowing a late fetch.
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			signal.removeEventListener("abort", onAbort);
			reject(signal.reason as Error);
		};
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		assertSafeUserContentUrl(url).then(
			() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(
					isTransientHostResolutionError(error)
						? (error as Error)
						: new RequestError(
								"Image URL is invalid or points to a disallowed host",
							),
				);
			},
		);
	});
}
