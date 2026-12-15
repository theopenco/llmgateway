import { describe, expect, it } from "vitest";

import {
	ICON_MAX_BYTES,
	imageDataUrl,
	LOGO_MAX_BYTES,
} from "./airside-branding.js";

function svg(bytes: number) {
	const data = Buffer.from(`<svg>${" ".repeat(bytes - 11)}</svg>`);
	return `data:image/svg+xml;base64,${data.toString("base64")}`;
}

describe("Airside branding uploads", () => {
	it.each([ICON_MAX_BYTES, LOGO_MAX_BYTES])(
		"applies the %i-byte limit to decoded SVGs",
		(limit) => {
			const schema = imageDataUrl(limit);
			expect(schema.safeParse(svg(limit)).success).toBe(true);
			expect(schema.safeParse(svg(limit + 1)).success).toBe(false);
		},
	);
});
