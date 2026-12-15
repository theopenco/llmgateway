import { HTTPException } from "hono/http-exception";

import { parseFileDataUrl } from "@llmgateway/actions";

import { loadDecisionImage } from "./load-decision-image.js";
import { fromKeyedAnswers, toKeyedQuestion } from "./typesafe-translation.js";

import type { DecisionUpstreamRequest } from "./handle-decision-request.js";
import type {
	DecisionInputPart,
	DecisionQuestion,
	DecisionRequestBody,
} from "./typesafe-translation.js";

const MAX_IMAGES = 16;
const MAX_IMAGE_MB = 16;
const MAX_MEDIA_BYTES = 50_000_000;

function questionId(index: number) {
	return `q${index}`;
}

function fileBlock(fileData: string) {
	const file = parseFileDataUrl(fileData);
	const mime = file?.mimeType.toLowerCase();
	if (
		!file?.data ||
		!mime ||
		(mime !== "application/pdf" &&
			!mime.startsWith("video/") &&
			!mime.startsWith("audio/"))
	) {
		throw new HTTPException(400, {
			message:
				"input_file requires a base64 audio, video or PDF data URL in file_data.",
		});
	}
	const type = mime === "application/pdf" ? "document" : mime.split("/")[0];
	return { type, mime_type: mime, data: file.data };
}

export function toGeminiDecisionRequest(
	model: string,
	request: DecisionRequestBody,
): Omit<DecisionUpstreamRequest, "path"> {
	if (request.questions.length > 1000) {
		throw new HTTPException(400, {
			message: "Gemini accepts at most 1,000 questions per request.",
		});
	}
	const questions = Object.fromEntries(
		request.questions.map((question, index) => [
			questionId(index),
			toKeyedQuestion(question, "gemini"),
		]),
	);
	if (typeof request.input === "string") {
		return { body: { model, input: request.input, questions } };
	}

	const input: Record<string, unknown>[] = [];
	const images: {
		index: number;
		part: Extract<DecisionInputPart, { type: "input_image" }>;
	}[] = [];
	let remaining = MAX_MEDIA_BYTES;
	for (const { content } of request.input) {
		const parts =
			typeof content === "string"
				? [{ type: "input_text" as const, text: content }]
				: content;
		for (const part of parts) {
			switch (part.type) {
				case "input_text": {
					const separator = input.at(-1)?.type === "text" ? "\n" : "";
					input.push({ type: "text", text: separator + part.text });
					break;
				}
				case "input_file": {
					const block = fileBlock(part.file_data);
					remaining -= Buffer.byteLength(block.data, "base64");
					if (remaining < 0) {
						throw new HTTPException(400, {
							message: "Gemini decision media may total at most 50 MB.",
						});
					}
					input.push(block);
					break;
				}
				case "input_image": {
					if (images.length >= MAX_IMAGES) {
						throw new HTTPException(400, {
							message: `Gemini decisions accept at most ${MAX_IMAGES} images.`,
						});
					}
					images.push({ index: input.length, part });
					input.push({ type: "image" });
					break;
				}
			}
		}
	}
	if (!images.length) {
		return { body: { model, input, questions } };
	}
	return {
		body: { model, questions },
		loadBody: async (signal) => {
			for (const { index, part } of images) {
				const limit = Math.min(MAX_IMAGE_MB, remaining / (1024 * 1024));
				const { data, mimeType } = await loadDecisionImage(
					part.image_url,
					limit,
					signal,
				);
				remaining -= Buffer.byteLength(data, "base64");
				const detail = part.detail === "original" ? "ultra_high" : part.detail;
				input[index] = {
					type: "image",
					mime_type: mimeType,
					data,
					...(detail && detail !== "auto" ? { resolution: detail } : {}),
				};
			}
			return { input };
		},
	};
}

export function fromGeminiAnswers(
	answers: unknown,
	questions: DecisionQuestion[],
) {
	return fromKeyedAnswers(
		answers,
		questions,
		questions.map((_, index) => questionId(index)),
	);
}
