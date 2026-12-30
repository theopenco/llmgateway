import { raceClientAbort } from "@/lib/client-abort.js";

// Not the package root, which also connects to the database.
import { sniffRasterImageMimeType } from "@llmgateway/actions/image-format";
import { logRefusedUrl } from "@llmgateway/actions/refused-url-log";
import { logger } from "@llmgateway/logger";
import { isProviderUrlGuardEnabled } from "@llmgateway/shared";
import {
	assertSafeUserContentUrl,
	fetchSafeUserUrl,
} from "@llmgateway/shared/url-safety-node";

import type { ImageObject } from "./types.js";

// Per-attempt deadline for provider-returned image downloads.
const DEFAULT_IMAGE_FETCH_TIMEOUT_MS = 15_000;
// Node clamps larger timer delays to 1 ms.
const MAX_IMAGE_FETCH_TIMEOUT_MS = 2_147_483_647;

/** Use positive, timer-safe integers; zero must not disable image conversion. */
export function resolveImageFetchTimeoutMs(): number {
	const value = process.env.IMAGE_FETCH_TIMEOUT_MS?.trim();
	if (!value) {
		return DEFAULT_IMAGE_FETCH_TIMEOUT_MS;
	}
	const raw = Number(value);
	return Number.isInteger(raw) && raw > 0 && raw <= MAX_IMAGE_FETCH_TIMEOUT_MS
		? raw
		: DEFAULT_IMAGE_FETCH_TIMEOUT_MS;
}

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 1000;
const PARALLEL_DOWNLOADS = 8;

/** An image this gateway does not take, however often it asks. */
class RefusedImageError extends Error {}

/** The declared type, or the one of the bytes when a host declares no image. */
function readImageType(declared: string | null, bytes: Buffer): string {
	const type = declared?.split(";", 1)[0].trim().toLowerCase();
	const imageType = type?.startsWith("image/")
		? type
		: sniffRasterImageMimeType(bytes);
	if (!imageType) {
		throw new RefusedImageError(`Not an image: ${type ?? "no type"}`);
	}
	return imageType;
}

async function fetchImageWithRetry(
	url: string,
	budget: { remaining: number },
): Promise<{ contentType: string; base64: string } | null> {
	let urlValidated = false;
	for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
		const controller = new AbortController();
		// Keep the controller alive through body consumption, including during GC.
		const timeout = setTimeout(() => {
			controller.abort(
				new DOMException(
					"The operation was aborted due to timeout",
					"TimeoutError",
				),
			);
		}, resolveImageFetchTimeoutMs());
		timeout.unref();
		try {
			if (!urlValidated) {
				try {
					await raceClientAbort(
						assertSafeUserContentUrl(url),
						controller.signal,
						controller,
					);
					controller.signal.throwIfAborted();
				} catch (error) {
					logRefusedUrl(error);
					logger.warn("Refusing unsafe image URL from provider response", {
						url,
						error: error instanceof Error ? error.message : String(error),
					});
					return null;
				}
				urlValidated = true;
			}
			// Connect-time address check closes the DNS-rebinding window left
			// by the validation above (GHSA-qxx2-285f-5fm3).
			const init = { redirect: "error" as const, signal: controller.signal };
			const response =
				isProviderUrlGuardEnabled() && !url.startsWith("data:")
					? await fetchSafeUserUrl(url, init)
					: await fetch(url, init);
			if (response.ok) {
				return await readImageResponse(response, controller.signal, budget);
			}

			await response.body?.cancel();

			// Retry on 404 (CDN propagation delay) or 5xx (transient server error)
			if (response.status === 404 || response.status >= 500) {
				logger.debug("Image fetch returned retryable status, will retry", {
					url: url.substring(0, 100),
					status: response.status,
					attempt: attempt + 1,
					maxRetries: MAX_RETRIES,
				});
				if (attempt < MAX_RETRIES - 1) {
					await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
					continue;
				}
			}

			logger.warn("Failed to fetch image for base64 conversion", {
				url,
				status: response.status,
			});
			return null;
		} catch (error) {
			if (attempt < MAX_RETRIES - 1 && !(error instanceof RefusedImageError)) {
				await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
				continue;
			}
			logRefusedUrl(error);
			logger.warn("Error converting image to base64", {
				url,
				error: error instanceof Error ? error.message : String(error),
			});
			return null;
		} finally {
			clearTimeout(timeout);
			controller.abort();
		}
	}
	return null;
}

/**
 * Converts external image URLs to base64 data URLs
 * Used for providers like Alibaba that return external URLs instead of base64
 * Retries on 404/5xx to handle CDN propagation delays
 *
 * An image that cannot be read keeps its URL, as does one that does not fit
 * `maxBytes` together with the others. A customer's own server picks the URLs of
 * its answer, and with them how much lands in memory that all requests share.
 */
export async function convertImagesToBase64(
	images: ImageObject[],
	maxBytes = Infinity,
): Promise<ImageObject[]> {
	const converted = [...images];
	const budget = { remaining: maxBytes };
	let next = 0;
	const convertRemaining = async () => {
		while (next < images.length) {
			const index = next++;
			const { url } = images[index].image_url;
			// Skip if already a data URL
			if (url.startsWith("data:") || budget.remaining <= 0) {
				continue;
			}
			const result = await fetchImageWithRetry(url, budget);
			if (result) {
				converted[index] = {
					type: "image_url",
					image_url: {
						url: `data:${result.contentType};base64,${result.base64}`,
					},
				};
			}
		}
	};
	await Promise.all(
		Array.from({ length: PARALLEL_DOWNLOADS }, convertRemaining),
	);
	return converted;
}

async function readImageResponse(
	response: Response,
	signal: AbortSignal,
	budget: { remaining: number },
): Promise<{ contentType: string; base64: string }> {
	const declaredType = response.headers.get("content-type");
	const reader = response.body?.getReader();
	if (!reader) {
		return {
			contentType: readImageType(declaredType, Buffer.alloc(0)),
			base64: "",
		};
	}
	const chunks: Uint8Array[] = [];
	let size = 0;
	// Older fetch implementations can lose body aborts during garbage collection.
	const cancel = () => {
		void reader.cancel(signal.reason).catch((error: unknown) => {
			if (error !== signal.reason) {
				logger.warn("Failed to cancel image download", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		});
	};
	signal.addEventListener("abort", cancel, { once: true });
	try {
		if (signal.aborted) {
			cancel();
		}
		signal.throwIfAborted();
		const declaredSize = Number(response.headers.get("content-length"));
		if (declaredSize > budget.remaining) {
			cancel();
			throw new RefusedImageError("Too large");
		}
		while (true) {
			const { done, value } = await reader.read();
			signal.throwIfAborted();
			if (done) {
				const bytes = Buffer.concat(chunks);
				return {
					contentType: readImageType(declaredType, bytes),
					base64: bytes.toString("base64"),
				};
			}
			size += value.byteLength;
			budget.remaining -= value.byteLength;
			if (budget.remaining < 0) {
				cancel();
				throw new RefusedImageError("Too large");
			}
			chunks.push(value);
		}
	} catch (error) {
		// A download that is not kept gives its bytes back.
		budget.remaining += size;
		throw error;
	} finally {
		signal.removeEventListener("abort", cancel);
		reader.releaseLock();
	}
}
