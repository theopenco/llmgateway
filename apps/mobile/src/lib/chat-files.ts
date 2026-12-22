import { pickFile } from "@/lib/files";
import { pickPhotos, takePhoto } from "@/lib/photos";

import type { Attachment } from "@/api/chat-messages";

export type AttachmentSource = "photos" | "camera" | "files";

export const attachmentLimit = 4;

let sequence = 0;
function attachment(file: {
	name: string;
	mimeType: string;
	base64: string;
}): Attachment {
	return {
		id: `attachment-${++sequence}`,
		name: file.name,
		mediaType: file.mimeType,
		url: `data:${file.mimeType};base64,${file.base64}`,
	};
}

const pictureTypes = [
	"public.png",
	"public.jpeg",
	"org.webmproject.webp",
	"com.compuserve.gif",
];

export async function pickAttachments(
	source: AttachmentSource,
	room: number,
	/** Studios take pictures only, sometimes small ones. */
	pictures?: { maxEdge?: number },
): Promise<Attachment[]> {
	if (source === "photos") {
		return (await pickPhotos(room, pictures?.maxEdge)).map(attachment);
	}
	if (source === "camera") {
		return (await takePhoto(pictures?.maxEdge)).map(attachment);
	}
	if (pictures) {
		const picture = await pickFile(pictureTypes);
		return picture ? [attachment(picture)] : [];
	}
	const file = await pickFile([
		...pictureTypes,
		"public.audio",
		"com.adobe.pdf",
		"public.text",
		"public.comma-separated-values-text",
		"org.openxmlformats.wordprocessingml.document",
		"org.openxmlformats.spreadsheetml.sheet",
	]);
	return file ? [attachment(file)] : [];
}
