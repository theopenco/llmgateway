import { gatewayClient } from "@/api/gateway";
import { generateImages } from "@/api/images";

import type { Attachment, ChatMessage } from "@/api/chat-messages";
import type { GeneratedImage, ImageSettings } from "@/api/images";
import type { Reply } from "@/api/reply";
import type { operations } from "@/lib/api/gateway";

function inlineImage(attachment: Attachment): GeneratedImage[] {
	const match = attachment.url.match(/^data:(image\/[^;]+);base64,(.*)$/s);
	return match ? [{ mediaType: match[1], base64: match[2] }] : [];
}

/** Pictures to edit: the ones just attached, or the last ones drawn. */
export function referenceImages(
	files: readonly Attachment[],
	earlier: readonly ChatMessage[],
) {
	const attached = files.flatMap(inlineImage);
	if (attached.length) {
		return attached;
	}
	const drawn = [...earlier]
		.reverse()
		.find(
			(message) =>
				message.role === "assistant" &&
				message.attachments.some((item) => item.mediaType.startsWith("image/")),
		);
	return drawn?.attachments.flatMap(inlineImage) ?? [];
}

export async function drawReply({
	projectId,
	prompt,
	settings,
	count,
	references,
	signal,
}: {
	projectId: string;
	prompt: string;
	settings: ImageSettings;
	count: number;
	references: GeneratedImage[];
	signal: AbortSignal;
}): Promise<Reply> {
	const base: Reply = {
		model: settings.model,
		content: "",
		reasoning: "",
		sources: [],
	};
	const startedAt = Date.now();
	try {
		const result = await generateImages(
			projectId,
			prompt,
			settings,
			references,
			count,
			signal,
		);
		return {
			...base,
			durationMs: Date.now() - startedAt,
			images: result.images.map(
				(image) => `data:${image.mediaType};base64,${image.base64}`,
			),
		};
	} catch (cause) {
		const error = signal.aborted
			? new Error("Response stopped.")
			: cause instanceof Error
				? cause
				: new Error("The picture could not be created. Please try again.");
		return { ...base, content: error.message, empty: true, error };
	}
}

type OcrDocument = NonNullable<
	operations["v1_ocr"]["requestBody"]
>["content"]["application/json"]["document"];

/** Reads the text out of one attached picture or document. */
export async function readDocumentReply({
	projectId,
	model,
	file,
	signal,
}: {
	projectId: string;
	model: string;
	file: Attachment;
	signal: AbortSignal;
}): Promise<Reply> {
	const base: Reply = { model, content: "", reasoning: "", sources: [] };
	const startedAt = Date.now();
	try {
		const gateway = await gatewayClient(projectId, model);
		const document: OcrDocument = file.mediaType.startsWith("image/")
			? { type: "image_url", image_url: file.url }
			: {
					type: "document_url",
					document_url: file.url,
					document_name: file.name,
				};
		const { data } = await gateway.POST("/v1/ocr", {
			body: { model, document },
			signal,
		});
		// Figures come back as relative links that cannot load in a chat.
		const text = (data?.pages ?? [])
			.map((page) =>
				(page.markdown ?? "").replace(
					/!\[[^\]]*\]\((?!https?:\/\/)[^)]*\)/g,
					"",
				),
			)
			.filter((page) => page.trim())
			.join("\n\n---\n\n");
		return {
			...base,
			durationMs: Date.now() - startedAt,
			content: text || "_No text was found in this document._",
		};
	} catch (cause) {
		const error = signal.aborted
			? new Error("Response stopped.")
			: cause instanceof Error
				? cause
				: new Error("The document could not be read. Please try again.");
		return { ...base, content: error.message, empty: true, error };
	}
}
