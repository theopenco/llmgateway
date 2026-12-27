// JPEG of the kinds `sharp` reads but does not write: samplings, restart marks, scans, colours, and all of them damaged.
// Needs ImageMagick (`magick`) and libjpeg's `jpegtran` and `cjpeg`.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { picture, random } from "./make.mjs";

const SAMPLINGS = [
	...["1x1", "2x1", "1x2", "2x2", "4x1", "4x2", "1x4", "3x1"],
	...["2x2,1x2,1x2", "2x2,2x1,2x1", "2x2,1x1,2x1", "1x1,2x2,2x2"],
];
const run = (tool, args, input) =>
	execFileSync(tool, args, { input, maxBuffer: 1 << 28 });

/** Calls `each(name, bytes)` for every kind in every size, and for as many damaged copies as `changes` says. */
export async function makeJpegs(
	each,
	{
		sizes = [
			[37, 29],
			[16, 9],
			[17, 8],
			[200, 150],
			[900, 701],
			[6, 5],
		],
		samplings = SAMPLINGS,
		changes = 0,
	} = {},
) {
	const folder = mkdtempSync(join(tmpdir(), "jpegs-"));
	const scans = (name, text) => {
		const path = join(folder, name);
		writeFileSync(path, text);
		return ["-scans", path];
	};
	const next = random(7);
	const keep = async (name, bytes) => {
		await each(name, bytes);
		const data = bytes.indexOf(Buffer.from([0xff, 0xda])) + 10;
		for (let i = 0; i < changes; i++) {
			const changed = Buffer.from(bytes);
			// Most in the pixels, of these some near the end, and some in what is before them.
			const from = i % 4 === 3 ? 2 : data;
			const part = i % 4 === 2 ? 0.8 + 0.2 * next() : next();
			const place = from + Math.floor((bytes.length - from) * part);
			changed[place] ^= 1 << Math.floor(next() * 8);
			await each(`changed-${name}-${i}at${place}`, changed);
		}
	};
	const ways = {
		"restart-1b": ["-restart", "1B"],
		"restart-5b": ["-restart", "5B"],
		"restart-1": ["-restart", "1"],
		progressive: ["-progressive"],
		"progressive-restart": ["-progressive", "-restart", "3B"],
	};
	const colours = { ...ways, apart: scans("apart", "0;\n1;\n2;\n") };
	const inks = { ...ways, apart: scans("inks", "0;\n1 2 3;\n") };
	try {
		for (const [at, [width, height]] of sizes.entries()) {
			const size = `${width}x${height}`;
			const png = await picture("png-rgb", at + 40, width, height);
			const jpeg = (sampling, ...options) =>
				run(
					"magick",
					[
						...["png:-", ...options, "-quality", "84"],
						...["-sampling-factor", sampling, "jpeg:-"],
					],
					png,
				);
			for (const sampling of samplings) {
				const base = jpeg(sampling);
				const name = `${size}-${sampling.replaceAll(",", "+")}`;
				await keep(`sampled-${name}`, base);
				for (const [way, options] of Object.entries(colours)) {
					await keep(`${way}-${name}`, run("jpegtran", options, base));
				}
			}
			for (const sampling of ["1x1", "2x2", "2x1", "1x2"]) {
				const base = jpeg(sampling, "-colorspace", "CMYK");
				await keep(`cmyk-${size}-${sampling}`, base);
				for (const [way, options] of Object.entries(inks)) {
					await keep(
						`cmyk-${way}-${size}-${sampling}`,
						run("jpegtran", options, base),
					);
				}
			}
			await keep(
				`plain-rgb-${size}`,
				run("cjpeg", ["-rgb"], run("magick", ["png:-", "ppm:-"], png)),
			);
			const sampled = jpeg("2x2");
			await keep(`grey-${size}`, run("jpegtran", ["-grayscale"], sampled));
			await keep(
				`grey-restart-${size}`,
				run("jpegtran", ["-grayscale", "-restart", "1"], sampled),
			);
		}
	} finally {
		rmSync(folder, { recursive: true });
	}
}
