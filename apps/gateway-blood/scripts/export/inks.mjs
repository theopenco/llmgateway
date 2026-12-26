/**
 * What `src/pixels.blood` takes for the ink of a CMYK picture without a profile of its own: the profile libvips has built
 * in, compressed, in base64. `sharp` gives it away with a picture that is to have it.
 */
import { createRequire } from "node:module";
import { deflateSync } from "node:zlib";

const sharp = createRequire(
	new URL("../../../gateway/package.json", import.meta.url),
)("sharp");

export async function inks() {
	const picture = await sharp({
		create: { width: 1, height: 1, channels: 3, background: "white" },
	})
		.withIccProfile("cmyk")
		.toColourspace("cmyk")
		.jpeg()
		.toBuffer();
	const { icc } = await sharp(picture).metadata();
	if (icc?.toString("latin1", 16, 20) !== "CMYK") {
		throw new Error("sharp gave no profile for CMYK");
	}
	return deflateSync(icc, { level: 9 }).toString("base64");
}
