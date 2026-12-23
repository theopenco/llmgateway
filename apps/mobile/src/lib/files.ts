import {
	errorCodes,
	isErrorWithCode,
	pick,
	types,
} from "@react-native-documents/picker";
import { FileSystem } from "react-native-file-access";

async function pickContent(
	allowedTypes: string[],
	encoding: "base64" | "utf8",
	maxBytes: number,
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
			if (stat.size > maxBytes) {
				throw new Error(
					`Choose a file smaller than ${Math.round(maxBytes / 1_000_000)} MB.`,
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
) {
	const file = await pickContent(allowedTypes, "base64", 10_000_000);
	return (
		file && { name: file.name, mimeType: file.mimeType, base64: file.content }
	);
}

export async function pickText() {
	return await pickContent([types.allFiles], "utf8", 1_000_000);
}
