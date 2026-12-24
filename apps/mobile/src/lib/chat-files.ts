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

const types = {
	pictures: [
		"public.png",
		"public.jpeg",
		"org.webmproject.webp",
		"com.compuserve.gif",
	],
	audio: ["public.audio"],
	documents: [
		"com.adobe.pdf",
		"public.text",
		"public.comma-separated-values-text",
		"org.openxmlformats.wordprocessingml.document",
		"org.openxmlformats.spreadsheetml.sheet",
	],
};

/** The kinds of files a model or a studio can use. */
export type AttachmentKinds = Partial<Record<keyof typeof types, boolean>>;

export async function pickAttachments(
	source: AttachmentSource,
	room: number,
	takes: AttachmentKinds,
	/** Scales photos down to fit. */
	maxEdge?: number,
): Promise<Attachment[]> {
	if (source === "photos") {
		return (await pickPhotos(room, maxEdge)).map(attachment);
	}
	if (source === "camera") {
		return (await takePhoto(maxEdge)).map(attachment);
	}
	const file = await pickFile([
		...(takes.pictures ? types.pictures : []),
		...(takes.audio ? types.audio : []),
		...(takes.documents ? types.documents : []),
	]);
	return file ? [attachment(file)] : [];
}
