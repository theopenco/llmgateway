import {
	errorCodes,
	isErrorWithCode,
	pick,
	types,
} from "@react-native-documents/picker";
import { FileSystem } from "react-native-file-access";

import { isPdfFile } from "@llmgateway/shared/knowledge-files";

const maxFileBytes = 10_000_000;

async function pickContent(
	allowedTypes: string[],
	encoding: "base64" | "utf8",
	maxBytes: number,
	maxPdfBytes = maxBytes,
) {
	try {
		const [file] = await pick({ mode: "import", type: allowedTypes });
		if (file.error) {
			throw new Error(file.error);
		}
		if (!file.hasRequestedType) {
			throw new Error("Choose a supported file type.");
		}
		const path = decodeURIComponent(file.uri.replace(/^file:\/\//, ""));
		try {
			const stat = await FileSystem.stat(path);
			const isPdf = isPdfFile(file.name ?? "", file.type);
			const limit = isPdf ? maxPdfBytes : maxBytes;
			if (stat.size > limit) {
				throw new Error(
					`Choose a ${limit === maxBytes ? "file" : "PDF"} smaller than ${Math.round(limit / 1_000_000)} MB.`,
				);
			}
			return {
				name: file.name ?? "attachment",
				mimeType: file.type ?? "application/octet-stream",
				content: await FileSystem.readFile(path, encoding),
			};
		} finally {
			await FileSystem.unlink(path);
		}
	} catch (error) {
		if (
			isErrorWithCode(error) &&
			error.code === errorCodes.OPERATION_CANCELED
		) {
			return null;
		}
		throw error;
	}
}

/** Resolves to null when the person backs out. */
export async function pickFile(
	allowedTypes: string[] = [
		types.pdf,
		types.plainText,
		...[types.csv].flat(),
		types.xls,
		types.xlsx,
	],
	maxPdfBytes = maxFileBytes,
) {
	const file = await pickContent(
		allowedTypes,
		"base64",
		maxFileBytes,
		maxPdfBytes,
	);
	return (
		file && { name: file.name, mimeType: file.mimeType, base64: file.content }
	);
}

export async function pickText() {
	return await pickContent([types.allFiles], "utf8", 1_000_000);
}
