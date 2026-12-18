import { HTTPException } from "hono/http-exception";

import { raceClientAbort } from "@/lib/client-abort.js";
import { CodedHTTPException } from "@/lib/error-response.js";
import { fetchProvider } from "@/lib/fetch-provider.js";

import { getProviderDefaultBaseUrl } from "@llmgateway/actions";
import { logger } from "@llmgateway/logger";

import { acquirePoll } from "./registry.js";

import type { TrainingAccess } from "./access.js";
import type { z } from "zod";

const MAX_RESPONSE_BYTES = 256 * 1024;

export function invalidResponse(): never {
	throw new CodedHTTPException(502, {
		code: "invalid_fine_tuning_response",
		message: "Invalid fine-tuning provider response",
	});
}

export async function openAI<T>(
	access: TrainingAccess,
	path: string,
	schema: z.ZodType<T>,
	method: "GET" | "POST" | "DELETE" = "GET",
	body?: FormData | string,
	refundBeforeDispatch?: () => Promise<void>,
): Promise<T> {
	const { signal, headers } = access;
	const release = method === "GET" ? await acquirePoll(access) : undefined;
	if (signal.aborted && refundBeforeDispatch) {
		await refundBeforeDispatch();
	}
	const controller = new AbortController();
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	try {
		signal.throwIfAborted();
		const response = await raceClientAbort(
			fetchProvider(`${getProviderDefaultBaseUrl("openai")}/v1/${path}`, {
				method,
				body,
				headers: {
					...headers,
					...(typeof body === "string"
						? { "Content-Type": "application/json" }
						: {}),
				},
				signal: controller.signal,
			}),
			signal,
			controller,
		);
		reader = response.body?.getReader();
		if (!response.ok) {
			const { status } = response;
			throw new CodedHTTPException(
				status === 400 || status === 404 || status === 409 || status === 429
					? status
					: 502,
				{
					code: "fine_tuning_provider_error",
					message:
						"OpenAI rejected the fine-tuning request. Check the provider account for details.",
				},
			);
		}
		if (
			!reader ||
			Number(response.headers.get("Content-Length")) > MAX_RESPONSE_BYTES
		) {
			invalidResponse();
		}
		const chunks: Uint8Array[] = [];
		let size = 0;
		for (;;) {
			const { done, value } = await raceClientAbort(
				reader.read(),
				signal,
				controller,
			);
			if (done) {
				break;
			}
			size += value.byteLength;
			if (size > MAX_RESPONSE_BYTES || chunks.length >= 4096) {
				invalidResponse();
			}
			chunks.push(value);
		}
		const parsed = schema.safeParse(
			JSON.parse(Buffer.concat(chunks, size).toString("utf8")),
		);
		if (!parsed.success) {
			invalidResponse();
		}
		return parsed.data;
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		if (signal.aborted) {
			throw new DOMException(
				"Fine-tuning request interrupted",
				signal.reason?.name === "TimeoutError" ? "TimeoutError" : "AbortError",
			);
		}
		return invalidResponse();
	} finally {
		controller.abort();
		void reader
			?.cancel()
			.catch(() => logger.warn("Could not cancel fine-tuning response stream"));
		if (release) {
			const cleanup = release().catch(() => {
				logger.warn("Could not release fine-tuning polling slot");
			});
			await raceClientAbort(cleanup, signal, controller).catch(() => {
				logger.warn("Fine-tuning request ended before polling slot release");
			});
		}
	}
}
