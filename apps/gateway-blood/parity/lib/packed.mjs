// Stored responses are packed with zstd on their way to a bucket, by each gateway in its own way.
import { zstdDecompressSync } from "node:zlib";

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const MARK = Buffer.from("zstd ");

/** What is in there, behind a word that says it was packed. */
export function unpacked(bytes) {
	return bytes.subarray(0, 4).equals(MAGIC)
		? Buffer.concat([MARK, zstdDecompressSync(bytes)])
		: bytes;
}
