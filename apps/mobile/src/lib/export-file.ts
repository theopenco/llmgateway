import {
	errorCodes,
	isErrorWithCode,
	saveDocuments,
} from "@react-native-documents/picker";
import { Share } from "react-native";
import { Dirs, FileSystem } from "react-native-file-access";

import NativeLoungeDevice from "@/native/NativeLoungeDevice";

/** Photos keeps pictures and videos, Files keeps anything, Share asks. */
export type ExportTarget = "photos" | "files" | "share";

let exportSequence = 0;

function temporaryPath(name: string) {
	return `${Dirs.CacheDir}/Lounge-${Date.now()}-${++exportSequence}-${name.replace(/[\\/]/g, "-")}`;
}

export async function exportRemoteFile(
	file: { url: string; name: string },
	target: ExportTarget,
) {
	const path = temporaryPath(file.name);
	try {
		const response = await FileSystem.fetch(file.url, { path });
		if (!response.ok) {
			throw new Error(
				`Download failed (${response.status}). Try refreshing the video.`,
			);
		}
		return await exportLocalFile(path, target);
	} finally {
		if (await FileSystem.exists(path)) {
			await FileSystem.unlink(path);
		}
	}
}

export async function exportFile(
	file: { name: string } & ({ base64: string } | { text: string }),
	target: ExportTarget,
) {
	const path = temporaryPath(file.name);
	await ("text" in file
		? FileSystem.writeFile(path, file.text, "utf8")
		: FileSystem.writeFile(path, file.base64, "base64"));
	try {
		return await exportLocalFile(path, target);
	} finally {
		await FileSystem.unlink(path);
	}
}

/** Resolves to false when the person backs out. */
export async function exportLocalFile(path: string, target: ExportTarget) {
	try {
		const url = `file://${path.split("/").map(encodeURIComponent).join("/")}`;
		if (target === "photos") {
			await NativeLoungeDevice.saveToPhotos(path, /\.(mp4|mov)$/i.test(path));
			return true;
		}
		if (target === "share") {
			const result = await Share.share({ url });
			return result.action !== Share.dismissedAction;
		}
		const [result] = await saveDocuments({ sourceUris: [url], copy: true });
		if (result?.error) {
			throw new Error(result.error);
		}
		return true;
	} catch (error) {
		if (
			isErrorWithCode(error) &&
			error.code === errorCodes.OPERATION_CANCELED
		) {
			return false;
		}
		throw error;
	}
}
