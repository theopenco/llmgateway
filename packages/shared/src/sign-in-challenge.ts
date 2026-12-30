/**
 * Proof-of-work for `POST /auth/sign-in/email` while the API's sign-in brake
 * is engaged. The API answers an unknown client with a 429 carrying
 * `code: SIGN_IN_CHALLENGE_REQUIRED` and a signed challenge; the client finds a
 * counter whose SHA-256 of `<challenge>:<counter>` starts with `difficulty`
 * zero bits and retries with `<challenge>:<counter>` in the header below.
 *
 * Pure TypeScript so it runs in browsers, React Native and Node alike.
 */
export const SIGN_IN_CHALLENGE_HEADER = "x-sign-in-challenge";
export const SIGN_IN_CHALLENGE_REQUIRED_CODE = "SIGN_IN_CHALLENGE_REQUIRED";

export interface SignInChallenge {
	challenge: string;
	difficulty: number;
}

const K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
	0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
	0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
	0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
	0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
	0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
	0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
	0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
	0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const W = new Uint32Array(64);
// Bit offset of each byte within a big-endian 32-bit word.
const BYTE_SHIFTS = [24, 16, 8, 0] as const;

/** SHA-256 of an ASCII string, as eight big-endian 32-bit words. */
export function sha256Words(input: string): Uint32Array {
	const length = input.length;
	const blocks = ((length + 8) >> 6) + 1;
	const wordCount = blocks * 16;
	const words = new Uint32Array(wordCount);
	for (let i = 0; i < length; i++) {
		const code = input.charCodeAt(i);
		if (code > 0x7f) {
			throw new Error("sha256Words only accepts ASCII input");
		}
		words[i >> 2] |= code << BYTE_SHIFTS[i & 3];
	}
	words[length >> 2] |= 0x80 << BYTE_SHIFTS[length & 3];
	const bitLength = length * 8;
	words[wordCount - 1] = bitLength;

	let h0 = 0x6a09e667;
	let h1 = 0xbb67ae85;
	let h2 = 0x3c6ef372;
	let h3 = 0xa54ff53a;
	let h4 = 0x510e527f;
	let h5 = 0x9b05688c;
	let h6 = 0x1f83d9ab;
	let h7 = 0x5be0cd19;

	for (let block = 0; block < blocks; block++) {
		const offset = block * 16;
		for (let t = 0; t < 16; t++) {
			W[t] = words[offset + t];
		}
		for (let t = 16; t < 64; t++) {
			const w15 = W[t - 15];
			const w2 = W[t - 2];
			const s0 =
				((w15 >>> 7) | (w15 << 25)) ^
				((w15 >>> 18) | (w15 << 14)) ^
				(w15 >>> 3);
			const s1 =
				((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
			W[t] = (W[t - 16] + s0 + W[t - 7] + s1) | 0;
		}
		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;
		let f = h5;
		let g = h6;
		let h = h7;
		for (let t = 0; t < 64; t++) {
			const s1 =
				((e >>> 6) | (e << 26)) ^
				((e >>> 11) | (e << 21)) ^
				((e >>> 25) | (e << 7));
			const ch = (e & f) ^ (~e & g);
			const temp1 = (h + s1 + ch + K[t] + W[t]) | 0;
			const s0 =
				((a >>> 2) | (a << 30)) ^
				((a >>> 13) | (a << 19)) ^
				((a >>> 22) | (a << 10));
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (s0 + maj) | 0;
			h = g;
			g = f;
			f = e;
			e = (d + temp1) | 0;
			d = c;
			c = b;
			b = a;
			a = (temp1 + temp2) | 0;
		}
		h0 = (h0 + a) | 0;
		h1 = (h1 + b) | 0;
		h2 = (h2 + c) | 0;
		h3 = (h3 + d) | 0;
		h4 = (h4 + e) | 0;
		h5 = (h5 + f) | 0;
		h6 = (h6 + g) | 0;
		h7 = (h7 + h) | 0;
	}
	return new Uint32Array([h0, h1, h2, h3, h4, h5, h6, h7]);
}

/** Leading zero bits of a digest given as 32-bit words. */
export function leadingZeroBits(words: ArrayLike<number>): number {
	let bits = 0;
	// The package targets ES5, where typed arrays are not iterable.
	// eslint-disable-next-line @typescript-eslint/prefer-for-of
	for (let i = 0; i < words.length; i++) {
		const word = words[i] >>> 0;
		if (word === 0) {
			bits += 32;
			continue;
		}
		return bits + Math.clz32(word);
	}
	return bits;
}

/**
 * Finds the header value that answers `challenge`. Yields to the event loop
 * between batches so a page stays responsive while it works.
 */
export async function solveSignInChallenge({
	challenge,
	difficulty,
}: SignInChallenge): Promise<string> {
	const batch = 4096;
	for (let counter = 0; ; counter++) {
		const candidate = `${challenge}:${counter}`;
		if (leadingZeroBits(sha256Words(candidate)) >= difficulty) {
			return candidate;
		}
		if (counter % batch === batch - 1) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	}
}

/** The challenge a sign-in error carries, or null for any other error. */
export function readSignInChallenge(error: unknown): SignInChallenge | null {
	if (!error || typeof error !== "object") {
		return null;
	}
	const record = error as { code?: unknown; challenge?: unknown };
	if (record.code !== SIGN_IN_CHALLENGE_REQUIRED_CODE) {
		return null;
	}
	const challenge = record.challenge as Partial<SignInChallenge> | undefined;
	if (
		typeof challenge?.challenge !== "string" ||
		typeof challenge.difficulty !== "number"
	) {
		return null;
	}
	return { challenge: challenge.challenge, difficulty: challenge.difficulty };
}

/**
 * Runs a sign-in, and once more with a solved challenge when the API asks for
 * one. `attempt` receives the extra headers to send.
 */
export async function withSignInChallenge<T extends { error?: unknown }>(
	attempt: (headers?: Record<string, string>) => Promise<T>,
): Promise<T> {
	const first = await attempt();
	const challenge = readSignInChallenge(first.error);
	if (!challenge) {
		return first;
	}
	const solution = await solveSignInChallenge(challenge);
	return await attempt({ [SIGN_IN_CHALLENGE_HEADER]: solution });
}
