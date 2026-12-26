// What Node.js makes of packed bodies, whole, damaged and cut off, flushed as undici does it: testdata/unpacker.json.
import { writeFileSync } from "node:fs";
import { promisify } from "node:util";
import {
	constants,
	deflateRaw,
	deflateRawSync,
	deflateSync,
	gunzip,
	gzipSync,
	inflate,
	inflateRaw,
} from "node:zlib";

let state = Number(process.env.GOLDEN_SEED ?? 1);
const below = (n) => {
	state = (Math.imul(state, 1103515245) + 12345) >>> 0;
	return Math.floor((state / 2 ** 32) * n);
};
const pick = (list) => list[below(list.length)];

const flushed = {
	flush: constants.Z_SYNC_FLUSH,
	finishFlush: constants.Z_SYNC_FLUSH,
};
const ways = { gzip: gunzip, deflate: inflate, bare: inflateRaw };
const cases = [];
async function add(coding, packed) {
	const way = coding === "deflate" && (packed[0] & 15) !== 8 ? "bare" : coding;
	const got = await promisify(ways[way])(packed, flushed).catch((error) => ({
		error: `Error: ${error.message} (code: ${error.code})`,
	}));
	cases.push({
		coding,
		packed: packed.toString("base64"),
		...(got.error ? got : { plain: got.toString("base64") }),
	});
}

const words = [
	'data: {"a":',
	"hello ",
	"}\n\n",
	"\u00e9",
	"0",
	"abcdefgh",
	"xyz",
];
function plain() {
	let text = "";
	for (let left = below(80); left > 0; left--) {
		text += pick(words);
	}
	const noise = Buffer.from(
		Array.from({ length: below(3) * 30 }, () => below(256)),
	);
	return Buffer.concat([Buffer.from(text), noise, Buffer.from(text)]);
}
function pack(coding, bytes) {
	const options = {
		level: below(10),
		strategy: pick([
			constants.Z_DEFAULT_STRATEGY,
			constants.Z_FIXED,
			constants.Z_HUFFMAN_ONLY,
			constants.Z_RLE,
		]),
	};
	if (coding === "gzip") {
		return gzipSync(bytes, options);
	}
	return pick([deflateSync, deflateRawSync])(bytes, options);
}

const abc = gzipSync("abc");
const def = gzipSync("def");
const joined = (...parts) =>
	Buffer.concat(parts.map((part) => Buffer.from(part)));
const changed = (bytes, at, value) => {
	const out = Buffer.from(bytes);
	out[at] = value;
	return out;
};
for (const packed of [
	abc,
	joined(abc, def),
	joined(abc, "x"),
	joined(abc, "xyz"),
	joined(abc, [0x1f, 0x8b, 0xff, 0xff]),
	joined(abc, [0x1f, 0, 1]),
	joined(abc, Buffer.alloc(10)),
	joined(abc, Buffer.alloc(3), def),
	joined(abc, def.subarray(0, 5)),
	changed(abc, 0, 0x1e),
	changed(abc, 2, 7),
	changed(abc, 3, 0xe0),
	joined(changed(abc, 3, 2).subarray(0, 10), [1, 2], abc.subarray(10)),
	joined(
		changed(abc, 3, 0x1c).subarray(0, 10),
		[2, 0, 7, 7],
		"name\0words\0",
		abc.subarray(10),
	),
]) {
	await add("gzip", packed);
}
const zlibbed = deflateSync("abc");
for (const packed of [
	zlibbed,
	joined(zlibbed, "xyz"),
	joined([0x88, 0x1c], zlibbed.subarray(2)),
	joined([0x78, 0xbb], zlibbed.subarray(2)),
	changed(zlibbed, 1, 0x9d),
]) {
	await add("deflate", packed);
}
const count = Number(process.env.GOLDEN_COUNT ?? 700);
while (cases.length < count) {
	const coding = pick(["gzip", "deflate"]);
	let packed = pack(coding, plain());
	const kind = below(5);
	if (kind === 0) {
		packed = packed.subarray(0, below(packed.length + 1));
	} else if (kind < 4) {
		for (let left = 1 + below(3); left > 0; left--) {
			// The codes of a block are at its start, and there is most to go wrong.
			const at = below(2) ? below(packed.length) : below(40) % packed.length;
			packed = changed(packed, at, packed[at] ^ (1 << below(8)));
		}
	}
	if (packed.length > 0) {
		await add(coding, packed);
	}
}
writeFileSync(
	`${process.env.TESTDATA}/unpacker.json`,
	`[\n${cases.map((one) => JSON.stringify(one)).join(",\n")}\n]\n`,
);
