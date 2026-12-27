// Small pictures of the kinds callers send, always the same, made with the `sharp` of the TypeScript gateway.
import { picture } from "../../golden/pictures/make.mjs";

const KINDS = [
	["jpeg", "jpeg-420", "image/jpeg"],
	["png", "png-rgba", "image/png"],
	["gif", "gif", "image/gif"],
	["webp", "webp-lossy", "image/webp"],
	["grey", "jpeg-grey", "image/jpeg"],
	["display-p3", "jpeg-p3", "image/jpeg"],
];

export async function makePictures() {
	const pictures = {};
	for (const [name, kind, mime] of KINDS) {
		const bytes = await picture(kind, name.length, 60, 45);
		pictures[name] = { mime, base64: bytes.toString("base64") };
	}
	return pictures;
}
