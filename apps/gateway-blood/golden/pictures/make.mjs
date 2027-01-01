// Pictures of every kind `sharp` writes, made from drawn scenes: sizes, kinds of colour, compressions. Always the same ones.
import { createRequire } from "node:module";

const { WT, PARITY_WORKTREE } = process.env;
const sharp = createRequire(
	WT || PARITY_WORKTREE
		? `${WT || PARITY_WORKTREE}/apps/gateway/package.json`
		: new URL("../../../gateway/package.json", import.meta.url),
)("sharp");
sharp.concurrency(1);

export function random(seed) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** RGBA of a scene: a gradient, some waves, discs and boxes, grain. */
export function scene(seed, width, height) {
	const next = random(seed);
	const ground = Array.from({ length: 6 }, () => next() * 255);
	const waves = Array.from({ length: 3 }, () => [
		next() * 12,
		next() * 12,
		next() * 6,
		next() * 60,
	]);
	const shapes = Array.from({ length: 3 + Math.floor(next() * 12) }, () => ({
		round: next() < 0.5,
		x: next(),
		y: next(),
		r: 0.03 + next() * 0.3,
		colour: [next() * 255, next() * 255, next() * 255],
		alpha: next() < 0.3 ? 0 : 255 * next(),
	}));
	const grain = next() < 0.5 ? 0 : next() * 24;
	const out = Buffer.alloc(width * height * 4);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const u = x / width;
			const v = y / height;
			const colour = [0, 1, 2].map(
				(c) => ground[c] * (1 - u) + ground[c + 3] * v,
			);
			for (const [a, b, phase, size] of waves) {
				const lift = Math.sin(a * u * 6 + b * v * 6 + phase) * size;
				colour[0] += lift;
				colour[1] += lift * 0.6;
				colour[2] -= lift * 0.4;
			}
			let alpha = 255;
			for (const shape of shapes) {
				const dx = u - shape.x;
				const dy = v - shape.y;
				const inside = shape.round
					? dx * dx + dy * dy < shape.r * shape.r
					: Math.abs(dx) < shape.r && Math.abs(dy) < shape.r * 0.6;
				if (inside) {
					colour.splice(0, 3, ...shape.colour);
					alpha = shape.alpha;
				}
			}
			const at = (y * width + x) * 4;
			for (let c = 0; c < 3; c++) {
				out[at + c] = Math.max(
					0,
					Math.min(255, colour[c] + (next() - 0.5) * grain),
				);
			}
			out[at + 3] = alpha;
		}
	}
	return out;
}

const SIZES = [
	[64, 64],
	[5, 5],
	[4, 40],
	[1, 1],
	[7, 13],
	[31, 200],
	[127, 129],
	[333, 77],
	[511, 512],
	[513, 300],
	[640, 480],
	[801, 1203],
	[1500, 999],
];

const jpeg = (options) => (image) =>
	image.removeAlpha().jpeg({ mozjpeg: false, ...options });
const plain = (raw, width, height) =>
	sharp(raw, { raw: { width, height, channels: 4 } });

export const KINDS = {
	"jpeg-420": jpeg({ quality: 80 }),
	"jpeg-420-low": jpeg({ quality: 12 }),
	"jpeg-444": jpeg({ quality: 92, chromaSubsampling: "4:4:4" }),
	"jpeg-progressive": jpeg({ quality: 70, progressive: true }),
	"jpeg-mozjpeg": jpeg({ quality: 75, mozjpeg: true }),
	"jpeg-grey": (image) => image.removeAlpha().greyscale().jpeg(),
	"jpeg-p3": (image) =>
		image.removeAlpha().withIccProfile("p3").jpeg({ quality: 85 }),
	"jpeg-srgb": (image) =>
		image.removeAlpha().withIccProfile("srgb").jpeg({ quality: 85 }),
	"jpeg-cmyk": (image) => image.removeAlpha().toColourspace("cmyk").jpeg(),
	"jpeg-turned": (image) =>
		image.removeAlpha().withMetadata({ orientation: 6 }).jpeg(),
	"png-rgba": (image) => image.png(),
	"png-rgb": (image) => image.removeAlpha().png(),
	"png-interlaced": (image) => image.png({ progressive: true }),
	"png-palette": (image) => image.png({ palette: true, colours: 60 }),
	"png-palette-2": (image) =>
		image.removeAlpha().png({ palette: true, colours: 2 }),
	"png-grey": (image) => image.removeAlpha().greyscale().png(),
	"png-grey-alpha": (image) => image.greyscale().png(),
	"png-16": (image) => image.toColourspace("rgb16").png(),
	"png-grey-16": (image) => image.removeAlpha().toColourspace("grey16").png(),
	"png-p3": (image) => image.withIccProfile("p3").png(),
	"webp-lossy": (image) => image.removeAlpha().webp({ quality: 70 }),
	"webp-lossy-alpha": (image) => image.webp({ quality: 60, alphaQuality: 40 }),
	"webp-lossless": (image) => image.webp({ lossless: true }),
	"webp-lossless-rgb": (image) => image.removeAlpha().webp({ lossless: true }),
	"webp-low": (image) => image.removeAlpha().webp({ quality: 5 }),
	"webp-p3": (image) => image.withIccProfile("p3").webp({ quality: 80 }),
	gif: (image) => image.gif(),
	"gif-opaque": (image) => image.removeAlpha().gif({ colours: 32 }),
	"gif-interlaced": (image) => image.gif({ progressive: true }),
};

/** One picture of a kind. */
export async function picture(kind, seed, width, height) {
	return await KINDS[kind](
		plain(scene(seed, width, height), width, height),
	).toBuffer();
}

/** Calls `each(name, bytes)` for a JPEG of every space, or a PNG with 16 bits, with every profile of `sets`. */
export async function makeWithProfiles(
	each,
	sets,
	withProfile,
	sizes = [
		[200, 150],
		[640, 700],
	],
) {
	const spaces = {
		rgb: (image) => image.jpeg({ quality: 90 }),
		grey: (image) => image.greyscale().jpeg({ quality: 90 }),
		cmyk: (image) => image.toColourspace("cmyk").jpeg({ quality: 90 }),
		wide: (image) => image.toColourspace("rgb16").png(),
	};
	for (const [space, set] of Object.entries(sets)) {
		for (const [at, [name, icc]] of Object.entries(set).entries()) {
			for (const [width, height] of sizes) {
				const raw = scene(at * 31 + width, width, height);
				const bytes = await spaces[space](
					plain(raw, width, height).removeAlpha(),
				).toBuffer();
				await each(
					`icc-${space}-${name}-${width}x${height}`,
					withProfile(bytes, icc),
				);
			}
		}
	}
}

/** Calls `each(name, bytes)` for files cut short and files with a changed byte. */
export async function makeBroken(each, [width, height] = [120, 90]) {
	for (const [at, [kind, write]] of Object.entries(KINDS).entries()) {
		const next = random(at + 77);
		const raw = scene(at + 900, width, height);
		const bytes = await write(plain(raw, width, height)).toBuffer();
		const cut = (part) => bytes.subarray(0, Math.floor(bytes.length * part));
		for (const part of [0.02, 0.3, 0.7, 0.98]) {
			await each(`cut-${kind}-120x${part}`, cut(part));
		}
		await each(`cut-${kind}-120xlast`, bytes.subarray(0, -1));
		await each(
			`longer-${kind}-120x1`,
			Buffer.concat([bytes, Buffer.from("tail")]),
		);
		for (let i = 0; i < 12; i++) {
			const changed = Buffer.from(bytes);
			const place = Math.floor(
				(i < 5 ? Math.min(400, bytes.length) : bytes.length) * next(),
			);
			changed[place] ^= 1 << Math.floor(next() * 8);
			await each(`changed-${kind}-120x${i}at${place}`, changed);
		}
	}
}

/** Formats that Blood's decoder reads and the gateway does not hash, all without compression. */
export async function makeUnhashed(each, [width, height] = [16, 12]) {
	const rgba = scene(1, width, height);
	const bgra = Buffer.alloc(rgba.length);
	for (let i = 0; i < rgba.length; i += 4) {
		bgra.set([rgba[i + 2], rgba[i + 1], rgba[i], 255], i);
	}
	const tga = Buffer.alloc(18);
	tga[2] = 2;
	tga.writeUInt16LE(width, 12);
	tga.writeUInt16LE(height, 14);
	tga.set([32, 0x28], 16);
	const footer = Buffer.from("\0\0\0\0\0\0\0\0TRUEVISION-XFILE.\0");
	await each("tga", Buffer.concat([tga, bgra, footer]));
	await each(
		"tiff",
		await sharp(rgba, { raw: { width, height, channels: 4 } })
			.removeAlpha()
			.tiff({ compression: "none" })
			.toBuffer(),
	);
	const bmp = Buffer.alloc(70);
	bmp.write("BM");
	bmp.writeUInt32LE(bmp.length + bgra.length, 2);
	bmp.writeUInt32LE(bmp.length, 10);
	bmp.writeUInt32LE(40, 14);
	bmp.writeInt32LE(width, 18);
	bmp.writeInt32LE(height, 22);
	bmp.writeUInt16LE(1, 26);
	bmp.writeUInt16LE(32, 28);
	bmp.writeUInt32LE(6, 30);
	for (const [i, mask] of [0xff0000, 0xff00, 0xff, 0xff000000].entries()) {
		bmp.writeUInt32LE(mask, 54 + 4 * i);
	}
	await each("bmp-alpha", Buffer.concat([bmp, bgra]));
}

/** Calls `each(name, bytes)` for every kind in every size, `rounds` times with other scenes. */
export async function make(
	each,
	{ rounds = 1, sizes = SIZES, wants = () => true } = {},
) {
	for (let round = 0; round < rounds; round++) {
		for (const [place, [width, height]] of sizes.entries()) {
			// Four scenes a size: drawing takes longer than writing.
			const scenes = [];
			for (const [at, [kind, write]] of Object.entries(KINDS).entries()) {
				const name = `${kind}-${width}x${height}-${round}`;
				if (!wants(name)) {
					continue;
				}
				scenes[at % 4] ??= scene(
					round * 10007 + place * 101 + (at % 4) * 7 + 1,
					width,
					height,
				);
				await each(
					name,
					await write(plain(scenes[at % 4], width, height)).toBuffer(),
				);
			}
		}
	}
}
