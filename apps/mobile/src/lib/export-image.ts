import { exportFile } from "@/lib/export-file";

import { generatedImageMediaType } from "@llmgateway/shared/image-generation-config";

import type { GeneratedImage } from "@/api/images";
import type { ExportTarget } from "@/lib/export-file";

const extensions: Record<string, string> = {
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
	"image/svg+xml": "svg",
};

export function isSvg(image: Pick<GeneratedImage, "mediaType">) {
	return image.mediaType === "image/svg+xml";
}

export async function exportImage(image: GeneratedImage, target: ExportTarget) {
	return await exportFile(
		{
			base64: image.base64,
			name: `image.${extensions[image.mediaType] ?? "png"}`,
		},
		target,
	);
}

/** Splits an inline picture into the parts an export needs. */
export function inlineImage(url: string): GeneratedImage | undefined {
	const match = url.match(/^data:(image\/[^;]+);base64,(.*)$/s);
	return match
		? {
				mediaType: generatedImageMediaType({
					mediaType: match[1],
					base64: match[2],
				}),
				base64: match[2],
			}
		: undefined;
}
