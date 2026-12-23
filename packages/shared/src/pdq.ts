/**
 * PDQ perceptual image hash (Meta ThreatExchange), ported from the reference
 * C++ implementation (`pdq/cpp/hashing/pdqhashing.cpp`): float luma, two
 * Jarosz box-filter passes, 64x64 decimation, a 16x16 DCT and a median
 * threshold. Hashes are 64 hex digits in the reference's word order, so they
 * compare directly with industry hash lists (match at Hamming distance <= 31).
 * Arithmetic is rounded to float32 at every step, like the reference.
 */

const f = Math.fround;

const LUMA_R = f(0.299);
const LUMA_G = f(0.587);
const LUMA_B = f(0.114);
const DOWNSAMPLE_DIMENSION = 64;
const JAROSZ_PASSES = 2;

/** Hamming distance at or below which two PDQ hashes are the same image. */
export const PDQ_MATCH_DISTANCE = 31;

/** Images narrower or shorter than this hash to all zeros, as in the reference. */
export const PDQ_MIN_DIMENSION = 5;

/** Hashes below this quality (0-100) are too featureless to match on. */
export const PDQ_MIN_QUALITY = 50;

export interface PdqHash {
	/** 64 lowercase hex digits. */
	hash: string;
	/** 0-100; the reference discards matches on hashes below 50. */
	quality: number;
}

function jaroszWindowSize(oldDimension: number, newDimension: number): number {
	const doubled = 2 * newDimension;
	return Math.floor((oldDimension + doubled - 1) / doubled);
}

function box1D(
	input: Float32Array,
	output: Float32Array,
	offset: number,
	length: number,
	stride: number,
	fullWindowSize: number,
): void {
	const halfWindowSize = Math.floor((fullWindowSize + 2) / 2);
	const phase1 = halfWindowSize - 1;
	const phase2 = fullWindowSize - halfWindowSize + 1;
	const phase3 = length - fullWindowSize;
	const phase4 = halfWindowSize - 1;
	let li = offset;
	let ri = offset;
	let oi = offset;
	let sum = 0;
	let windowSize = 0;
	for (let i = 0; i < phase1; i++) {
		sum = f(sum + input[ri]!);
		windowSize++;
		ri += stride;
	}
	for (let i = 0; i < phase2; i++) {
		sum = f(sum + input[ri]!);
		windowSize++;
		output[oi] = sum / windowSize;
		ri += stride;
		oi += stride;
	}
	for (let i = 0; i < phase3; i++) {
		sum = f(sum + input[ri]!);
		sum = f(sum - input[li]!);
		output[oi] = sum / windowSize;
		li += stride;
		ri += stride;
		oi += stride;
	}
	for (let i = 0; i < phase4; i++) {
		sum = f(sum - input[li]!);
		windowSize--;
		output[oi] = sum / windowSize;
		li += stride;
		oi += stride;
	}
}

function jaroszFilter(
	buffer1: Float32Array,
	buffer2: Float32Array,
	rows: number,
	cols: number,
	windowAlongRows: number,
	windowAlongCols: number,
): void {
	for (let pass = 0; pass < JAROSZ_PASSES; pass++) {
		for (let i = 0; i < rows; i++) {
			box1D(buffer1, buffer2, i * cols, cols, 1, windowAlongRows);
		}
		for (let j = 0; j < cols; j++) {
			box1D(buffer2, buffer1, j, rows, cols, windowAlongCols);
		}
	}
}

function decimate(input: Float32Array, rows: number, cols: number) {
	const n = DOWNSAMPLE_DIMENSION;
	const out = new Float32Array(n * n);
	for (let i = 0; i < n; i++) {
		const inRow = Math.floor(((i + 0.5) * rows) / n) * cols;
		const outRow = i * n;
		for (let j = 0; j < n; j++) {
			const inCol = Math.floor(((j + 0.5) * cols) / n);
			out[outRow + j] = input[inRow + inCol]!;
		}
	}
	return out;
}

function gradient(u: number, v: number): number {
	const scaled = f(f(u - v) * 100);
	return Math.abs(Math.trunc(f(scaled / 255)));
}

function quality(buffer: Float32Array): number {
	const n = DOWNSAMPLE_DIMENSION;
	let gradientSum = 0;
	for (let i = 0; i < n - 1; i++) {
		const row = i * n;
		const next = row + n;
		for (let j = 0; j < n; j++) {
			gradientSum += gradient(buffer[row + j]!, buffer[next + j]!);
		}
	}
	for (let i = 0; i < n; i++) {
		const row = i * n;
		for (let j = 0; j < n - 1; j++) {
			const cell = row + j;
			gradientSum += gradient(buffer[cell]!, buffer[cell + 1]!);
		}
	}
	return Math.min(100, Math.floor(gradientSum / 90));
}

let dctMatrix: Float32Array | null = null;

function getDctMatrix(): Float32Array {
	if (!dctMatrix) {
		const n = DOWNSAMPLE_DIMENSION;
		dctMatrix = new Float32Array(16 * n);
		// A float in the reference: rounding it changes the matrix in the last bit.
		const scale = f(Math.sqrt(2 / n));
		const step = Math.PI / 2 / n;
		for (let i = 0; i < 16; i++) {
			const row = i * n;
			const frequency = step * (i + 1);
			for (let j = 0; j < n; j++) {
				const twoJ = 2 * j;
				dctMatrix[row + j] = scale * Math.cos(frequency * (twoJ + 1));
			}
		}
	}
	return dctMatrix;
}

function dct64To16(input: Float32Array): Float32Array {
	const n = DOWNSAMPLE_DIMENSION;
	const d = getDctMatrix();
	const t = new Float32Array(16 * n);
	for (let i = 0; i < 16; i++) {
		const dRow = i * n;
		for (let j = 0; j < n; j++) {
			let sum = 0;
			for (let k = 0; k < n; k++) {
				const inputRow = k * n;
				sum = f(sum + f(d[dRow + k]! * input[inputRow + j]!));
			}
			t[dRow + j] = sum;
		}
	}
	const out = new Float32Array(256);
	for (let i = 0; i < 16; i++) {
		const tRow = i * n;
		const outRow = i * 16;
		for (let j = 0; j < 16; j++) {
			const dRow = j * n;
			let sum = 0;
			for (let k = 0; k < n; k++) {
				sum = f(sum + f(t[tRow + k]! * d[dRow + k]!));
			}
			out[outRow + j] = sum;
		}
	}
	return out;
}

function toHex(dct: Float32Array): string {
	// The reference's Torben median: the 128th smallest of the 256 values.
	const median = Float32Array.from(dct).sort()[127]!;
	const words = new Uint16Array(16);
	for (let k = 0; k < 256; k++) {
		if (dct[k]! > median) {
			words[k >> 4]! |= 1 << (k & 15);
		}
	}
	let hex = "";
	for (let w = 15; w >= 0; w--) {
		hex += words[w]!.toString(16).padStart(4, "0");
	}
	return hex;
}

/** PDQ of a float luma image, row-major, `rows` x `cols`. */
export function pdqHashFromLuma(
	luma: Float32Array,
	rows: number,
	cols: number,
): PdqHash {
	if (luma.length < rows * cols) {
		throw new Error("PDQ luma buffer is smaller than the image");
	}
	// Like the reference: too small to hash yields all zeros at quality 0.
	if (rows < PDQ_MIN_DIMENSION || cols < PDQ_MIN_DIMENSION) {
		return { hash: "0".repeat(64), quality: 0 };
	}
	const buffer1 = Float32Array.from(luma.subarray(0, rows * cols));
	const buffer2 = new Float32Array(rows * cols);
	jaroszFilter(
		buffer1,
		buffer2,
		rows,
		cols,
		jaroszWindowSize(cols, DOWNSAMPLE_DIMENSION),
		jaroszWindowSize(rows, DOWNSAMPLE_DIMENSION),
	);
	const small = decimate(buffer1, rows, cols);
	return { hash: toHex(dct64To16(small)), quality: quality(small) };
}

/** PDQ of interleaved 8-bit RGB (3 channels) or RGBA (4; alpha ignored) pixels. */
export function pdqHashFromRgb(
	pixels: Uint8Array | Uint8ClampedArray,
	width: number,
	height: number,
	channels: 3 | 4,
): PdqHash {
	const luma = new Float32Array(width * height);
	for (let p = 0, o = 0; p < luma.length; p++, o += channels) {
		luma[p] = f(
			f(f(LUMA_R * pixels[o]!) + f(LUMA_G * pixels[o + 1]!)) +
				f(LUMA_B * pixels[o + 2]!),
		);
	}
	return pdqHashFromLuma(luma, height, width);
}

/** Bits that differ between two PDQ hex hashes. */
export function pdqHammingDistance(a: string, b: string): number {
	if (a.length !== 64 || b.length !== 64) {
		throw new Error("PDQ hashes are 64 hex digits");
	}
	let distance = 0;
	for (let i = 0; i < 64; i += 8) {
		let x =
			Number.parseInt(a.slice(i, i + 8), 16) ^
			Number.parseInt(b.slice(i, i + 8), 16);
		while (x) {
			x &= x - 1;
			distance++;
		}
	}
	return distance;
}
