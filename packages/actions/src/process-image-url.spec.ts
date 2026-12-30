import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	ImageSizeLimitError,
	processImageUrl,
	resolveImageFetchTimeoutMs,
} from "./process-image-url.js";
import { RequestError } from "./request-error.js";

const MAX_SIZE_MB = 1;
const REMOTE_URL = "https://example.com/huge.png";

function imageResponseWithContentLength(bytes: number): Response {
	return new Response(new Uint8Array(0), {
		headers: {
			"content-type": "image/png",
			"content-length": String(bytes),
		},
	});
}

function imageResponseWithBody(bytes: number): Response {
	// A stream body carries no Content-Length, so the pre-check is skipped and
	// the download cap is the one that rejects.
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new Uint8Array(bytes));
			controller.close();
		},
	});
	return new Response(stream, { headers: { "content-type": "image/png" } });
}

function stalledImageResponse(signal?: AbortSignal): Response {
	// Models undici: the body stream is errored when the fetch signal aborts
	// mid-download. With no signal the reader never settles, which is exactly
	// the hang this test is about.
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			signal?.addEventListener("abort", () => {
				controller.error(signal.reason);
			});
		},
		pull() {
			return new Promise<void>(() => {});
		},
	});
	return new Response(stream, { headers: { "content-type": "image/png" } });
}

describe("processImageUrl size limits", () => {
	it("accepts case-insensitive data URL schemes and media types", async () => {
		await expect(
			processImageUrl("DATA:IMAGE/PNG;BASE64,YQ=="),
		).resolves.toEqual({ data: "YQ==", mimeType: "image/png" });
	});
	beforeEach(() => {
		// The message gains an upsell sentence under HOSTED + PAID_MODE, so pin
		// both rather than inheriting whatever the developer's shell exports.
		vi.stubEnv("HOSTED", "");
		vi.stubEnv("PAID_MODE", "");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it("surfaces the size message when Content-Length exceeds the limit", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			imageResponseWithContentLength(32 * 1024 * 1024),
		);

		const error = await processImageUrl(
			REMOTE_URL,
			false,
			MAX_SIZE_MB,
			"free",
		).catch((err: unknown) => err);

		expect(error).toBeInstanceOf(ImageSizeLimitError);
		expect((error as Error).message).toBe(
			"Image size (32.0MB) exceeds your current limit of 1MB.",
		);
	});

	it("surfaces the size message when the downloaded body exceeds the limit", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			imageResponseWithBody(2 * 1024 * 1024),
		);

		const error = await processImageUrl(
			REMOTE_URL,
			false,
			MAX_SIZE_MB,
			"free",
		).catch((err: unknown) => err);

		expect(error).toBeInstanceOf(ImageSizeLimitError);
		expect((error as Error).message).toBe(
			"Image size (2.0MB) exceeds your current limit of 1MB.",
		);
	});

	it("is a RequestError so the gateway answers 400 instead of 500", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			imageResponseWithContentLength(32 * 1024 * 1024),
		);

		const error = await processImageUrl(
			REMOTE_URL,
			false,
			MAX_SIZE_MB,
			"free",
		).catch((err: unknown) => err);

		expect(error).toBeInstanceOf(RequestError);
		expect((error as RequestError).statusCode).toBe(400);
	});

	it("stops reading once the limit is passed instead of buffering the body", async () => {
		const chunkSize = 256 * 1024;
		let chunksPulled = 0;
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				chunksPulled++;
				controller.enqueue(new Uint8Array(chunkSize));
			},
		});
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(stream, { headers: { "content-type": "image/png" } }),
		);

		const error = await processImageUrl(
			REMOTE_URL,
			false,
			MAX_SIZE_MB,
			"free",
		).catch((err: unknown) => err);

		expect(error).toBeInstanceOf(ImageSizeLimitError);
		// An endless body must be abandoned just past the cap, not drained.
		const capBytes = MAX_SIZE_MB * 1024 * 1024;
		const chunksToReachCap = capBytes / chunkSize;
		expect(chunksPulled).toBeLessThanOrEqual(chunksToReachCap + 2);
	});

	it("reports data URL and remote URL rejections the same way", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			imageResponseWithContentLength(2 * 1024 * 1024),
		);

		const remote = await processImageUrl(
			REMOTE_URL,
			false,
			MAX_SIZE_MB,
			"free",
		).catch((err: unknown) => err);
		const dataUrl = await processImageUrl(
			`data:image/png;base64,${"A".repeat(2 * 1024 * 1024)}`,
			false,
			MAX_SIZE_MB,
			"free",
		).catch((err: unknown) => err);

		const sizeMessage =
			/^Image size \(\d+\.\d+MB\) exceeds your current limit of 1MB\./;
		expect((dataUrl as Error).message).toMatch(sizeMessage);
		expect((remote as Error).message).toMatch(sizeMessage);
		expect(remote).toBeInstanceOf(ImageSizeLimitError);
		expect(dataUrl).toBeInstanceOf(ImageSizeLimitError);
	});

	it("never reports a size equal to the limit it exceeds", async () => {
		const oneMegabyte = 1024 * 1024;
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			imageResponseWithContentLength(oneMegabyte + 1),
		);

		const error = await processImageUrl(
			REMOTE_URL,
			false,
			MAX_SIZE_MB,
			"free",
		).catch((err: unknown) => err);

		expect((error as Error).message).not.toContain("(1.0MB)");
	});

	it("does not claim a plan limit when the caller has no plan context", async () => {
		vi.stubEnv("HOSTED", "true");
		vi.stubEnv("PAID_MODE", "true");
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			imageResponseWithContentLength(2 * 1024 * 1024),
		);

		const error = await processImageUrl(
			REMOTE_URL,
			false,
			MAX_SIZE_MB,
			null,
		).catch((err: unknown) => err);

		expect((error as Error).message).toBe(
			"Image size (2.0MB) exceeds the 1MB limit for image inputs.",
		);
	});

	it("rejects a non-image URL as a content type problem, not a size problem", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(new Uint8Array(0), {
				headers: {
					"content-type": "application/pdf",
					"content-length": String(32 * 1024 * 1024),
				},
			}),
		);

		await expect(
			processImageUrl(REMOTE_URL, false, MAX_SIZE_MB, "free"),
		).rejects.toThrow("URL does not point to a valid image");
	});

	it.each([
		[
			"application/octet-stream",
			Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
			"image/jpeg",
		],
		[
			"binary/octet-stream",
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			"image/png",
		],
		[null, Buffer.from("RIFF\x00\x00\x00\x00WEBPVP8 ", "latin1"), "image/webp"],
	])(
		"identifies a %s image by its bytes",
		async (contentType, bytes, mimeType) => {
			vi.spyOn(globalThis, "fetch").mockResolvedValue(
				new Response(new Uint8Array(bytes), {
					headers: contentType ? { "content-type": contentType } : {},
				}),
			);

			await expect(
				processImageUrl(REMOTE_URL, false, MAX_SIZE_MB, "free"),
			).resolves.toEqual({ data: bytes.toString("base64"), mimeType });
		},
	);

	it.each([
		["a non-image", Buffer.from("%PDF-1.7")],
		["an SVG", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
	])("rejects %s served as application/octet-stream", async (_, bytes) => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(new Uint8Array(bytes), {
				headers: { "content-type": "application/octet-stream" },
			}),
		);

		await expect(
			processImageUrl(REMOTE_URL, false, MAX_SIZE_MB, "free"),
		).rejects.toThrow("URL does not point to a valid image");
	});

	it("still sanitizes non-size failures", async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(
			new Error("connect ECONNREFUSED 10.0.0.1:443"),
		);

		await expect(
			processImageUrl(REMOTE_URL, false, MAX_SIZE_MB, "free"),
		).rejects.toThrow("Failed to process image from URL");
	});

	it.each([
		[
			"self-signed certificate in certificate chain",
			"SELF_SIGNED_CERT_IN_CHAIN",
		],
		["read ECONNRESET", "ECONNRESET"],
	])(
		"rejects an unreachable host (%s) as a client error",
		async (msg, code) => {
			vi.spyOn(globalThis, "fetch").mockRejectedValue(
				new TypeError("fetch failed", {
					cause: Object.assign(new Error(msg), { code }),
				}),
			);

			const error = await processImageUrl(
				REMOTE_URL,
				false,
				MAX_SIZE_MB,
				"free",
			).catch((e: unknown) => e);

			expect(error).toBeInstanceOf(RequestError);
			expect((error as RequestError).statusCode).toBe(400);
		},
	);

	it("refuses redirects even when the URL guard is disabled", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(new Uint8Array(0), {
				headers: { "content-type": "image/png" },
			}),
		);

		await processImageUrl(REMOTE_URL);

		expect(fetchSpy).toHaveBeenCalledWith(REMOTE_URL, {
			redirect: "error",
			signal: expect.any(AbortSignal),
		});
	});

	it("gives up on a server that never finishes sending the image", async () => {
		// A remote host that trickles bytes (or simply never sends the last one)
		// keeps undici's bodyTimeout alive forever: client-h1 refreshes the timer
		// on every chunk, so the 300s default is an inactivity timeout, not a
		// deadline. Only a signal on the fetch bounds the whole download.
		vi.stubEnv("IMAGE_FETCH_TIMEOUT_MS", "50");

		vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) =>
			Promise.resolve(stalledImageResponse(init?.signal ?? undefined)),
		);

		const error = await processImageUrl(
			REMOTE_URL,
			false,
			MAX_SIZE_MB,
			"free",
		).catch((err: unknown) => err);

		// A caller-chosen slow host is a client error, not a gateway 500.
		expect(error).toBeInstanceOf(RequestError);
		expect((error as Error).message).toBe("Timed out fetching image from URL");
	}, 2000);

	it("gives up on a server that never sends response headers", async () => {
		vi.stubEnv("IMAGE_FETCH_TIMEOUT_MS", "50");

		vi.spyOn(globalThis, "fetch").mockImplementation(
			(_url, init) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						reject(init.signal?.reason as Error);
					});
				}),
		);

		const error = await processImageUrl(
			REMOTE_URL,
			false,
			MAX_SIZE_MB,
			"free",
		).catch((err: unknown) => err);

		expect(error).toBeInstanceOf(RequestError);
		expect((error as Error).message).toBe("Timed out fetching image from URL");
	}, 2000);

	it("stops a download when the caller's signal aborts", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		const controller = new AbortController();
		const reason = new DOMException("deadline", "TimeoutError");
		// A stalled server: the fetch only settles when its signal aborts.
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			async (_input, init) =>
				await new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(reason));
					controller.abort(reason);
				}),
		);

		await expect(
			processImageUrl(REMOTE_URL, false, MAX_SIZE_MB, null, controller.signal),
		).rejects.toBe(reason);
		expect(fetchSpy).toHaveBeenCalledWith(REMOTE_URL, {
			signal: expect.any(AbortSignal),
			redirect: "error",
		});
	});
});

describe("processImageUrl data URLs", () => {
	it("percent-decodes a non-base64 data URL instead of encoding the escapes", async () => {
		const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';

		const { data, mimeType } = await processImageUrl(
			`data:image/svg+xml,${encodeURIComponent(svg)}`,
		);

		expect(mimeType).toBe("image/svg+xml");
		expect(Buffer.from(data, "base64").toString("utf8")).toBe(svg);
	});

	it("rejects a non-Latin-1 data URL as a client error", async () => {
		const error = await processImageUrl("data:image/svg+xml,%E0%A4%A").catch(
			(err: unknown) => err,
		);

		expect(error).toBeInstanceOf(RequestError);
		expect((error as Error).message).toBe("Invalid image data URL format");
	});

	it.each([
		[
			"application/octet-stream",
			Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
			"image/jpeg",
		],
		[
			"binary/octet-stream",
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			"image/png",
		],
	])(
		"identifies a %s data URL image by its bytes",
		async (mediaType, bytes, mimeType) => {
			await expect(
				processImageUrl(`data:${mediaType};base64,${bytes.toString("base64")}`),
			).resolves.toEqual({ data: bytes.toString("base64"), mimeType });
		},
	);

	it.each([
		["a non-image", Buffer.from("%PDF-1.7")],
		["an SVG", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
	])("rejects %s in an application/octet-stream data URL", async (_, bytes) => {
		await expect(
			processImageUrl(
				`data:application/octet-stream;base64,${bytes.toString("base64")}`,
			),
		).rejects.toThrow("Data URL must contain an image");
	});

	it("accepts a data URL decoding to exactly the limit", async () => {
		// 1MB encodes to a padded string, so measuring the base64 length without
		// subtracting the padding puts this image 2 bytes over its own cap.
		const exactLimit = Buffer.alloc(MAX_SIZE_MB * 1024 * 1024).toString(
			"base64",
		);

		const { data } = await processImageUrl(
			`data:image/png;base64,${exactLimit}`,
			false,
			MAX_SIZE_MB,
			"free",
		);

		expect(Buffer.from(data, "base64").byteLength).toBe(
			MAX_SIZE_MB * 1024 * 1024,
		);
	});
});

describe("resolveImageFetchTimeoutMs", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("defaults to 15000 when unset", () => {
		vi.stubEnv("IMAGE_FETCH_TIMEOUT_MS", undefined);
		expect(resolveImageFetchTimeoutMs()).toBe(15_000);
	});

	it.each(["", "   ", "0", "-1", "Infinity", "1.5", "not-a-number"])(
		"falls back to 15000 for invalid value %s (never throws)",
		(value) => {
			vi.stubEnv("IMAGE_FETCH_TIMEOUT_MS", value);
			expect(resolveImageFetchTimeoutMs()).toBe(15_000);
			expect(() =>
				AbortSignal.timeout(resolveImageFetchTimeoutMs()),
			).not.toThrow();
		},
	);

	it("honours a valid integer value", () => {
		vi.stubEnv("IMAGE_FETCH_TIMEOUT_MS", "5000");
		expect(resolveImageFetchTimeoutMs()).toBe(5000);
	});

	it("trims surrounding whitespace", () => {
		vi.stubEnv("IMAGE_FETCH_TIMEOUT_MS", " 5000 ");
		expect(resolveImageFetchTimeoutMs()).toBe(5000);
	});
});

describe("processImageUrl caller deadline", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it("preserves the caller timeout while reading a stalled body", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		const controller = new AbortController();
		const reason = new DOMException("image deadline", "TimeoutError");
		let reading!: () => void;
		const readStarted = new Promise<void>((resolve) => {
			reading = resolve;
		});
		const response = new Response(
			new ReadableStream<Uint8Array>(
				{
					start(stream) {
						controller.signal.addEventListener("abort", () =>
							stream.error(reason),
						);
					},
					pull() {
						reading();
					},
				},
				{ highWaterMark: 0 },
			),
			{ headers: { "content-type": "image/png" } },
		);
		vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
		const result = processImageUrl(
			REMOTE_URL,
			false,
			MAX_SIZE_MB,
			null,
			controller.signal,
		);
		const rejection = expect(result).rejects.toBe(reason);
		await readStarted;
		controller.abort(reason);
		await rejection;
		expect(response.body?.locked).toBe(false);
	});
});
async function testStalledImageCancellation() {
	vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
	const controller = new AbortController();
	const reason = new DOMException("image deadline", "TimeoutError");
	let started!: () => void;
	let source!: ReadableStreamDefaultController<Uint8Array>;
	const reading = new Promise<void>((resolve) => {
		started = resolve;
	});
	const cancelled = vi.fn();
	const response = new Response(
		new ReadableStream<Uint8Array>(
			{
				start(stream) {
					source = stream;
				},
				pull() {
					started();
				},
				cancel: cancelled,
			},
			{ highWaterMark: 0 },
		),
		{ headers: { "content-type": "image/png" } },
	);
	vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
	const result = processImageUrl(
		REMOTE_URL,
		false,
		MAX_SIZE_MB,
		null,
		controller.signal,
	).catch((error: unknown) => error);
	try {
		await reading;
		global.gc?.();
		controller.abort(reason);
		const settled = await Promise.race([
			result,
			new Promise((resolve) => setTimeout(() => resolve("stalled"), 50)),
		]);
		expect(settled).toBe(reason);
		expect(cancelled).toHaveBeenCalledOnce();
		expect(response.body?.locked).toBe(false);
	} finally {
		if (cancelled.mock.calls.length === 0) {
			source.close();
		}
		await result;
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	}
}

it(
	"cancels a stalled image reader even when fetch loses the abort",
	testStalledImageCancellation,
);
