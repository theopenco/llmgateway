// Records what the `ws` of the gateway makes of WebSocket frames, sound and broken, whole and in pieces, and the frames
// it writes, into testdata/realtime-frames.json. Needs WT, a checkout with a built gateway.
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { constants, deflateRawSync } from "node:zlib";
import { createHash } from "node:crypto";

const { WT, TESTDATA } = process.env;
const load = createRequire(`${WT}/apps/gateway/package.json`);
const home = load.resolve("ws").replace(/[^/]*$/, "");
const Receiver = load(`${home}lib/receiver.js`);
const Sender = load(`${home}lib/sender.js`);
const PerMessageDeflate = load(`${home}lib/permessage-deflate.js`);

let state = 20_251_225;
const random = () => {
	state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
	return state / 2_147_483_648;
};
const below = (n) => Math.floor(random() * n);
const pick = (list) => list[below(list.length)];
const print = (data) =>
	createHash("sha1").update(data).digest("hex").slice(0, 16);

const frame = (opcode, payload, options = {}) => {
	const data = Buffer.from(payload);
	const { fin = true, rsv = 0, mask, length = data.length, size } = options;
	const head = [(fin ? 0x80 : 0) | (rsv << 4) | opcode];
	const flag = mask ? 0x80 : 0;
	const wide = size ?? (length > 65_535 ? 8 : length > 125 ? 2 : 0);
	if (wide === 0) {
		head.push(flag | length);
	} else {
		head.push(flag | (wide === 2 ? 126 : 127));
		const number = Buffer.alloc(8);
		number.writeBigUInt64BE(BigInt(length));
		head.push(...number.subarray(8 - wide));
	}
	if (!mask) {
		return Buffer.concat([Buffer.from(head), data]);
	}
	const masked = Buffer.from(data.map((byte, i) => byte ^ mask[i & 3]));
	return Buffer.concat([Buffer.from([...head, ...mask]), masked]);
};
const key = () => [below(256), below(256), below(256), below(256)];
const goodbye = (code, reason = "") => {
	const head = Buffer.alloc(2);
	head.writeUInt16BE(code);
	return Buffer.concat([head, Buffer.from(reason)]);
};

const run = async (item) => {
	const extensions = {};
	if (item.deflate) {
		const deflate = new PerMessageDeflate({
			isServer: false,
			maxPayload: item.most,
		});
		deflate.accept([
			item.deflate === "fresh" ? { server_no_context_takeover: [true] } : {},
		]);
		extensions["permessage-deflate"] = deflate;
	}
	const receiver = new Receiver({
		isServer: item.server,
		extensions,
		maxPayload: item.most,
		maxFragments: item.fragments,
		maxBufferedChunks: item.reads,
	});
	const events = [];
	receiver.on("message", (data, isBinary) => {
		events.push(
			`${isBinary ? "binary" : "text"} ${data.length} ${print(data)}`,
		);
	});
	receiver.on("ping", (data) => events.push(`ping ${data.toString("hex")}`));
	receiver.on("pong", () => events.push("pong"));
	receiver.on("conclude", (code, reason) => {
		events.push(`goodbye ${code} ${reason}`);
	});
	let isBroken = false;
	receiver.on("error", (error) => {
		isBroken = true;
		const status = Object.getOwnPropertySymbols(error)
			.filter((symbol) => symbol.description === "status-code")
			.map((symbol) => error[symbol])[0];
		events.push(`broken ${status} ${error.message}`);
	});
	const all = Buffer.concat(
		item.input.map((part) =>
			typeof part === "string"
				? Buffer.from(part, "base64")
				: Buffer.concat(
						Array.from({ length: part[1] }, () =>
							Buffer.from(part[0], "base64"),
						),
					),
		),
	);
	let at = 0;
	const cuts = [...item.cuts];
	while (at < all.length && !isBroken) {
		const size = cuts.length > 0 ? cuts.shift() : all.length - at;
		const chunk = Buffer.from(all.subarray(at, at + size));
		at += size;
		await new Promise((resolve) => {
			if (receiver.writableEnded || receiver.destroyed) {
				resolve();
				return;
			}
			receiver.once("error", resolve);
			receiver.write(chunk, () => {
				receiver.off("error", resolve);
				resolve();
			});
		});
	}
	return { ...item, events };
};

const reads = [];
const record = async (input, options = {}) => {
	const item = {
		server: true,
		most: 1_000,
		fragments: 16,
		reads: 0,
		deflate: null,
		cuts: [],
		input: Array.isArray(input) ? input : [input.toString("base64")],
		...options,
	};
	const result = await run(item);
	reads.push(result);
	return result;
};
/** The same bytes at once, byte by byte and in random pieces. */
const inEveryWay = async (bytes, options = {}) => {
	await record(bytes, options);
	if (bytes.length < 200) {
		await record(bytes, { ...options, cuts: Array(bytes.length).fill(1) });
	}
	const cuts = [];
	for (let left = bytes.length; left > 0; left -= cuts.at(-1)) {
		cuts.push(Math.min(left, 1 + below(bytes.length)));
	}
	await record(bytes, { ...options, cuts });
};

const zero = [0, 0, 0, 0];
const texts = ["", "a", "héllo €", '{"type":"x"}', "x".repeat(125)];
texts.push("y".repeat(126), "é".repeat(300), "𝄞 music");
for (const text of texts) {
	await inEveryWay(frame(1, text, { mask: key() }));
	await inEveryWay(frame(2, text, { mask: zero }));
	await inEveryWay(frame(1, text), { server: false });
}
// Message fragments, with control frames between them.
await inEveryWay(
	Buffer.concat([
		frame(1, "caf\u00e9 ", { mask: key(), fin: false }),
		frame(9, "are you there", { mask: key() }),
		frame(0, "", { mask: key(), fin: false }),
		frame(10, "yes", { mask: key() }),
		frame(0, "au lait", { mask: key() }),
		frame(2, [0, 255, 128], { mask: key() }),
		frame(8, goodbye(1000, "done"), { mask: key() }),
		frame(1, "ignored", { mask: key() }),
	]),
);
// A character that two fragments share, and one that is never finished.
const euro = Buffer.from("€");
await inEveryWay(
	Buffer.concat([
		frame(1, euro.subarray(0, 1), { fin: false }),
		frame(0, euro.subarray(1)),
		frame(1, euro.subarray(0, 2)),
	]),
	{ server: false },
);
for (const bytes of [
	[0xc0, 0x80],
	[0xed, 0xa0, 0x80],
	[0xf4, 0x90, 0x80, 0x80],
	[0xff],
	[0x61, 0x80],
]) {
	await record(frame(1, bytes), { server: false });
	await record(frame(8, [3, 232, ...bytes]), { server: false });
}
// Everything a header can get wrong.
for (const rsv of [1, 2, 3, 4, 5, 6, 7]) {
	await record(frame(1, "a", { rsv, mask: key() }));
	await record(frame(9, "a", { rsv, mask: key() }), { deflate: "kept" });
}
for (let opcode = 0; opcode < 16; opcode++) {
	await record(frame(opcode, "ab", { mask: key() }));
	await record(frame(opcode, "ab", { mask: key(), fin: false }));
	await record(frame(opcode, "ab", { mask: key() }), { server: false });
	await record(frame(opcode, "ab"));
	await record(
		Buffer.concat([
			frame(1, "ab", { mask: key(), fin: false }),
			frame(opcode, "ab", { mask: key() }),
		]),
	);
	await record(frame(opcode, "x".repeat(126), { mask: key() }));
}
for (const code of [
	...[0, 999, 1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009],
	...[1010, 1011, 1012, 1013, 1014, 1015, 1016, 2999, 3000, 4999, 5000, 65535],
]) {
	await record(frame(8, goodbye(code, "why"), { mask: key() }));
}
await record(frame(8, "", { mask: key() }));
await record(frame(8, "a", { mask: key() }));
await record(frame(8, goodbye(1000, "z".repeat(123)), { mask: key() }));
// Lengths: longer forms than needed, limits, and more than JavaScript can count.
await record(frame(1, "abc", { mask: key(), size: 2 }));
await record(frame(1, "abc", { mask: key(), size: 8 }));
for (const length of [999, 1_000, 1_001]) {
	await inEveryWay(frame(1, "m".repeat(length), { mask: zero }));
	await record(frame(1, "", { mask: key(), length }));
}
await record(
	Buffer.concat([
		frame(1, "m".repeat(600), { mask: zero, fin: false }),
		frame(0, "m".repeat(400), { mask: zero, fin: false }),
		frame(0, "", { mask: zero, fin: false }),
		frame(0, "m", { mask: zero }),
	]),
);
const far = Buffer.from([0x81, 0xff, 0, 0x20, 0, 0, 0, 0, 0, 0]);
await record(far);
await record(far, { most: 0 });
const nearly = Buffer.from([0x81, 0xff, 0, 0x1f, 255, 255, 255, 255, 255, 255]);
await record(nearly);
await record(nearly, { most: 0 });
// A long message, which needs the longest form.
const long = [
	Buffer.from([0x81, 0xff, 0, 0, 0, 0, 0, 1, 0x11, 0x70, 1, 2, 3, 4]).toString(
		"base64",
	),
	[Buffer.from([0x60, 0x60, 0x60, 0x60]).toString("base64"), 17_500],
];
await record(long, { most: 70_000, cuts: [9, 4, 1, 1, 65_536] });
await record(long, { most: 69_999 });
await record(long, { most: 0, cuts: Array(3).fill(20_001) });
// Fragments and reads by the count.
for (const count of [15, 16, 17]) {
	await record(
		Buffer.concat(
			Array.from({ length: count }, (_, i) =>
				Buffer.concat([
					frame(i ? 0 : 1, i % 3 ? "a" : "", {
						mask: key(),
						fin: i === count - 1,
					}),
					frame(9, "", { mask: key() }),
				]),
			),
		),
	);
}
for (const limit of [1, 2, 3, 4, 5, 6]) {
	const bytes = Buffer.concat([
		frame(1, "abcd", { mask: key() }),
		frame(1, "e".repeat(130), { mask: key(), size: 8 }),
	]);
	await record(bytes, { reads: limit, cuts: Array(bytes.length).fill(1) });
	await record(bytes, { reads: limit, cuts: [3, 3, 1, 2, 2, 2, 2, 5, 30, 30] });
	await record(bytes, { reads: limit, cuts: [1, 1, 4, 4, 30, 30, 1, 30, 30] });
}
// Sound streams with a few bits turned over.
for (let round = 0; round < 260; round++) {
	const parts = [];
	const server = random() < 0.7;
	const mask = () => (server ? key() : undefined);
	for (let i = 0; i < 1 + below(4); i++) {
		const text = pick(["", "abc", "€uro", "{}", "q".repeat(below(140))]);
		if (random() < 0.3) {
			parts.push(frame(1, text, { fin: false, mask: mask() }));
			parts.push(frame(9, "p", { mask: mask() }));
			parts.push(frame(0, text, { mask: mask() }));
		} else {
			parts.push(frame(pick([1, 1, 2, 9, 10]), text, { mask: mask() }));
		}
	}
	const bytes = Buffer.concat(parts);
	for (let i = 0; i < below(4); i++) {
		bytes[below(Math.min(bytes.length, 40))] ^= 1 << below(8);
	}
	const cuts = random() < 0.5 ? [1 + below(6), 1 + below(20)] : [];
	await record(bytes, { server, cuts });
}

// Compressed messages of a provider.
const squeeze = (data, options = {}) =>
	deflateRawSync(data, { finishFlush: constants.Z_SYNC_FLUSH, ...options });
const words = ["session", "delta", "audio", "{", "}", '"', ":", "€", "\n"];
const prose = (n) => Array.from({ length: n }, () => pick(words)).join(" ");
const noise = (n) => Buffer.from(Array.from({ length: n }, () => below(256)));
const styles = [
	{},
	{ level: 1 },
	{ level: 0 },
	{ level: 9, memLevel: 9 },
	{ strategy: constants.Z_HUFFMAN_ONLY },
	{ strategy: constants.Z_RLE },
	{ strategy: constants.Z_FIXED },
];
const bodies = [
	...["", "a", "aaaaaaaaaaaaaaaaaaaaaaaaaaaa", prose(3), prose(40)],
	...[prose(300), noise(300).toString("base64"), "é".repeat(400)],
];
for (const style of styles) {
	for (const body of bodies) {
		const data = squeeze(body, style).subarray(0, -4);
		await record(frame(1, data, { rsv: 4 }), {
			server: false,
			most: 5_000,
			deflate: "kept",
		});
	}
}
const bytes = noise(700);
for (const style of styles) {
	const data = squeeze(bytes, style).subarray(0, -4);
	const half = below(data.length);
	await record(
		Buffer.concat([
			frame(2, data.subarray(0, half), { rsv: 4, fin: false }),
			frame(0, data.subarray(half)),
		]),
		{ server: false, deflate: "kept" },
	);
}
// Messages that lean on those before them, which only works while the window is kept.
for (const deflate of ["kept", "fresh"]) {
	let past = Buffer.alloc(0);
	const frames = [];
	const first = prose(20);
	for (const body of [first, first, "plain", `${first}!`, first]) {
		if (body === "plain") {
			frames.push(frame(1, body));
			continue;
		}
		const data = squeeze(body, past.length ? { dictionary: past } : {});
		frames.push(frame(1, data.subarray(0, -4), { rsv: 4 }));
		past = Buffer.concat([past, Buffer.from(body)]);
	}
	await inEveryWay(Buffer.concat(frames), { server: false, deflate });
}
// References across the whole window: a message of 40000 bytes that compresses well, then its start and its end again.
{
	const wide = Buffer.concat([
		Buffer.from(prose(30)),
		Buffer.alloc(33_000, "-="),
		noise(40),
	]);
	const again = Buffer.concat([wide.subarray(0, 60), wide.subarray(-60)]);
	const frames = [
		frame(2, squeeze(wide).subarray(0, -4), { rsv: 4 }),
		frame(2, squeeze(again, { dictionary: wide }).subarray(0, -4), { rsv: 4 }),
	];
	await record(Buffer.concat(frames), {
		server: false,
		deflate: "kept",
		most: 50_000,
	});
}
// Too much in too little, a stream that ends and another behind it, and broken ones.
const bomb = squeeze(Buffer.alloc(100_000)).subarray(0, -4);
await record(frame(1, bomb, { rsv: 4 }), { server: false, deflate: "kept" });
await record(frame(1, bomb, { rsv: 4 }), {
	server: false,
	deflate: "kept",
	most: 100_000,
});
const ended = deflateRawSync("the end");
await record(
	Buffer.concat([
		frame(1, ended, { rsv: 4 }),
		frame(1, squeeze("a new start").subarray(0, -4), { rsv: 4 }),
	]),
	{ server: false, deflate: "kept" },
);
const sound = squeeze(prose(60)).subarray(0, -4);
for (let round = 0; round < 160; round++) {
	const data = round % 2 ? Buffer.from(sound) : noise(1 + below(30));
	data[below(Math.min(data.length, 90))] ^= 1 << below(8);
	const result = await record(frame(2, data, { rsv: 4 }), {
		server: false,
		deflate: "kept",
		most: 3_000,
	});
	// zlib waits for the rest of a stream that stops in the middle, and hands out what it has until then.
	result.may_stop = result.events.every((event) => event.startsWith("binary"));
}

// What the gateway writes.
const written = [];
for (const length of [0, 1, 125, 126, 65_535, 65_536, 70_000]) {
	for (const mask of [null, [1, 2, 3, 4], [0, 0, 0, 0]]) {
		const data = Buffer.alloc(length, "abcdefg");
		const list = Sender.frame(data, {
			fin: true,
			rsv1: false,
			opcode: 1,
			mask: mask !== null,
			readOnly: false,
			generateMask: (into) => into.set(mask),
		});
		const out = Buffer.concat(list);
		written.push({
			length,
			mask,
			size: out.length,
			print: print(out),
			head: out.subarray(0, 14).toString("hex"),
		});
	}
}

writeFileSync(
	`${TESTDATA}/realtime-frames.json`,
	JSON.stringify({ reads, written }),
);
