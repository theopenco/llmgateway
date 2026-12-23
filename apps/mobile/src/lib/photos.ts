import { launchCamera, launchImageLibrary } from "react-native-image-picker";

import type { ImagePickerResponse } from "react-native-image-picker";

export interface PickedImage {
	name: string;
	mimeType: string;
	base64: string;
}

// Large enough to read small print, small enough to send over mobile data.
// "compatible" turns HEIC into JPEG, which every model accepts.
const options = {
	mediaType: "photo",
	includeBase64: true,
	quality: 0.8,
	assetRepresentationMode: "compatible",
} as const;

function readImages(response: ImagePickerResponse): PickedImage[] {
	if (response.errorCode === "permission") {
		throw new Error(
			"Allow camera access for The Lounge in iOS Settings to take a photo.",
		);
	}
	if (response.errorCode === "camera_unavailable") {
		throw new Error("This device has no camera available.");
	}
	if (response.errorCode) {
		throw new Error(response.errorMessage ?? "The photo could not be opened.");
	}
	return (response.assets ?? []).flatMap((asset, index) =>
		asset.base64
			? [
					{
						name: asset.fileName ?? `Photo ${index + 1}.jpg`,
						mimeType: asset.type ?? "image/jpeg",
						base64: asset.base64,
					},
				]
			: [],
	);
}

function fitted(maxEdge = 2048) {
	return { ...options, maxWidth: maxEdge, maxHeight: maxEdge };
}

export async function pickPhotos(limit: number, maxEdge?: number) {
	return readImages(
		await launchImageLibrary({ ...fitted(maxEdge), selectionLimit: limit }),
	);
}

export async function takePhoto(maxEdge?: number) {
	return readImages(
		await launchCamera({ ...fitted(maxEdge), saveToPhotos: false }),
	);
}
