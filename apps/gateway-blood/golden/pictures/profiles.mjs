// Colour profiles of every form Little CMS reads for a picture, and pictures that carry them.
import { crc32, deflateSync } from "node:zlib";

import { random } from "./make.mjs";

const fixed = (value) => {
	const out = Buffer.alloc(4);
	out.writeInt32BE(Math.round(value * 65536));
	return out;
};
const u16 = (value) => {
	const out = Buffer.alloc(2);
	out.writeUInt16BE(Math.max(0, Math.min(65535, Math.round(value))));
	return out;
};
const u32 = (value) => {
	const out = Buffer.alloc(4);
	out.writeUInt32BE(value);
	return out;
};
const four = (text) => Buffer.from(text.padEnd(4), "latin1");
const padded = (part) => Buffer.concat([part, Buffer.alloc(-part.length & 3)]);

export const xyz = (...values) =>
	Buffer.concat([four("XYZ"), u32(0), ...values.map(fixed)]);
export const curve = (values) =>
	Buffer.concat([four("curv"), u32(0), u32(values.length), ...values.map(u16)]);
export const formula = (kind, ...values) =>
	Buffer.concat([
		four("para"),
		u32(0),
		u16(kind),
		u16(0),
		...values.map(fixed),
	]);
const bent = (count, power, lift = 0) =>
	Array.from(
		{ length: count },
		(_, i) => 65535 * (lift + (1 - lift) * (i / (count - 1)) ** power),
	);

/** `mft1` or `mft2`: tables, a lattice, tables. */
export function oldLattice({ wide, inputs, nodes, before, after, colour, m }) {
	const cell = wide
		? (value) => u16(value * 65535)
		: (value) =>
				Buffer.from([Math.max(0, Math.min(255, Math.round(value * 255)))]);
	const cells = [];
	const total = nodes ** inputs;
	for (let i = 0; i < total; i++) {
		const at = [];
		for (let rest = i, t = 0; t < inputs; t++) {
			at.unshift((rest % nodes) / (nodes - 1));
			rest = Math.floor(rest / nodes);
		}
		cells.push(...colour(at).map(cell));
	}
	const tables = (count, channels, power) =>
		Array.from({ length: channels }, (_, c) =>
			bent(count, power + c * 0.1).map((value) => cell(value / 65535)),
		).flat();
	return Buffer.concat([
		four(wide ? "mft2" : "mft1"),
		u32(0),
		Buffer.from([inputs, 3, nodes, 0]),
		...(m ?? [1, 0, 0, 0, 1, 0, 0, 0, 1]).map(fixed),
		...(wide ? [u16(before), u16(after)] : []),
		...tables(wide ? before : 256, inputs, 1.2),
		...cells,
		...tables(wide ? after : 256, 3, 1),
	]);
}

/** `mAB `: curves, a lattice, curves, a matrix, curves. */
export function newLattice({ inputs, nodes, wide, colour, parts = "ACMXB" }) {
	const chunks = [];
	let at = 32;
	const put = (name, chunk) => {
		if (!parts.includes(name)) {
			return 0;
		}
		const whole = padded(chunk);
		chunks.push(whole);
		at += whole.length;
		return at - whole.length;
	};
	const curves = (count, power) =>
		Buffer.concat(
			Array.from({ length: count }, (_, i) =>
				padded(
					i % 2 ? formula(0, power) : curve(bent(33 + i, power + i * 0.05)),
				),
			),
		);
	const values = [];
	for (let i = 0; i < nodes ** inputs; i++) {
		const place = [];
		for (let rest = i, t = 0; t < inputs; t++) {
			place.unshift((rest % nodes) / (nodes - 1));
			rest = Math.floor(rest / nodes);
		}
		values.push(
			...colour(place).map((value) =>
				wide
					? u16(value * 65535)
					: Buffer.from([Math.max(0, Math.min(255, Math.round(value * 255)))]),
			),
		);
	}
	const b = put("B", curves(3, 1));
	const m = put(
		"X",
		Buffer.concat(
			[0.9, 0.05, 0.05, 0.02, 0.96, 0.02, 0, 0.1, 0.9, 0.01, 0, -0.01].map(
				fixed,
			),
		),
	);
	const middle = put("M", curves(3, 1.1));
	const sides = Buffer.alloc(16);
	sides.fill(nodes, 0, inputs);
	const c = put(
		"C",
		Buffer.concat([sides, Buffer.from([wide ? 2 : 1, 0, 0, 0]), ...values]),
	);
	const a = put("A", curves(inputs, 1.3));
	return Buffer.concat([
		four("mAB"),
		u32(0),
		Buffer.from([inputs, 3, 0, 0]),
		...[b, m, middle, c, a].map(u32),
		...chunks,
	]);
}

export function profile({
	space,
	pcs = "XYZ",
	version = 0x02400000,
	kind = "mntr",
	tags,
}) {
	const names = Object.keys(tags);
	let at = 132 + names.length * 12;
	const list = [];
	const data = [];
	for (const name of names) {
		const chunk = padded(tags[name]);
		list.push(four(name), u32(at), u32(tags[name].length));
		data.push(chunk);
		at += chunk.length;
	}
	const head = Buffer.alloc(128);
	head.writeUInt32BE(at, 0);
	head.writeUInt32BE(version, 8);
	four(kind).copy(head, 12);
	four(space).copy(head, 16);
	four(pcs).copy(head, 20);
	four("acsp").copy(head, 36);
	Buffer.concat([0.9642, 1, 0.8249].map(fixed)).copy(head, 68);
	return Buffer.concat([head, u32(names.length), ...list, ...data]);
}

/** The picture with a profile that says what its colours are, unchanged. */
export function withProfile(picture, icc) {
	if (picture[0] === 0x89) {
		const chunk = Buffer.concat([
			Buffer.from("iCCPparity\0\0", "latin1"),
			deflateSync(icc),
		]);
		const size = Buffer.alloc(4);
		size.writeUInt32BE(chunk.length - 4);
		const sum = Buffer.alloc(4);
		sum.writeUInt32BE(crc32(chunk));
		const head = 33;
		return Buffer.concat([
			picture.subarray(0, head),
			...[size, chunk, sum],
			picture.subarray(head),
		]);
	}
	const parts = [];
	const size = 65_000;
	const count = Math.max(1, Math.ceil(icc.length / size));
	for (let i = 0; i < count; i++) {
		const data = icc.subarray(i * size, (i + 1) * size);
		parts.push(
			Buffer.from([0xff, 0xe2]),
			u16(data.length + 16),
			Buffer.from("ICC_PROFILE\0", "latin1"),
			Buffer.from([i + 1, count]),
			data,
		);
	}
	return Buffer.concat([picture.subarray(0, 2), ...parts, picture.subarray(2)]);
}

const primaries = {
	rXYZ: xyz(0.6097, 0.3111, 0.0195),
	gXYZ: xyz(0.2053, 0.6257, 0.0609),
	bXYZ: xyz(0.1492, 0.0632, 0.7446),
};
const srgb = {
	rXYZ: xyz(0.43604, 0.22245, 0.0139),
	gXYZ: xyz(0.3851, 0.71693, 0.09708),
	bXYZ: xyz(0.14307, 0.06062, 0.71393),
};
const same = (tag) => ({ rTRC: tag, gTRC: tag, bTRC: tag });
// Lab as an old profile writes it: grey runs up, colour swings a little.
const lab = (at) => {
	const mean = at.reduce((sum, value) => sum + value, 0) / at.length;
	return [
		mean,
		0.5 + ((at[0] ?? mean) - mean) * 0.4,
		0.5 + ((at[1] ?? mean) - mean) * 0.4,
	];
};
const ink = ([c, m, y, k]) =>
	lab([(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)]);
const light = (at) => {
	const [r, g = r, b = r] = at.map((value) => value ** 2.2 / 2);
	return [
		r * 0.44 + g * 0.38 + b * 0.14,
		r * 0.22 + g * 0.72 + b * 0.06,
		r * 0.01 + g * 0.1 + b * 0.71,
	];
};

/** By space: names and profiles. */
export function profiles() {
	const next = random(5);
	const wild = curve(
		Array.from({ length: 64 }, (_, i) => i * 1000 + next() * 2000),
	);
	const rgb = (tags, more) => profile({ space: "RGB", tags, ...more });
	return {
		rgb: {
			"gamma-2.2": rgb({ ...primaries, ...same(curve([2.2 * 256])) }),
			"gamma-1": rgb({ ...primaries, ...same(curve([])) }),
			"table-1024": rgb({ ...primaries, ...same(curve(bent(1024, 2.1))) }),
			"table-2": rgb({ ...primaries, ...same(curve([0, 65535])) }),
			"wild-table": rgb({ ...primaries, ...same(wild) }),
			"three-curves": rgb({
				...primaries,
				rTRC: curve(bent(256, 1.8)),
				gTRC: formula(0, 2.2),
				bTRC: curve([1.8 * 256]),
			}),
			"formula-1": rgb({
				...primaries,
				...same(formula(1, 2.2, 0.95, 0.05)),
			}),
			"formula-2": rgb({
				...primaries,
				...same(formula(2, 2.2, 0.9, 0.05, 0.02)),
			}),
			"formula-3": rgb({
				...primaries,
				...same(formula(3, 2.4, 0.9479, 0.0521, 0.0774, 0.0405)),
			}),
			"formula-4": rgb({
				...primaries,
				...same(formula(4, 2.4, 0.9, 0.05, 0.08, 0.04, 0.02, 0.001)),
			}),
			"srgb-primaries": rgb({ ...srgb, ...same(curve(bent(512, 1.8))) }),
			"lifted-black": rgb({
				...primaries,
				...same(curve(bent(256, 2.2, 0.03))),
			}),
			"new-matrix": rgb(
				{ ...primaries, ...same(formula(0, 2)) },
				{ version: 0x04200000 },
			),
			"lab-meeting": rgb(
				{ ...primaries, ...same(curve([2 * 256])) },
				{ pcs: "Lab" },
			),
			"old-lattice-8": rgb(
				{
					A2B0: oldLattice({ wide: false, inputs: 3, nodes: 9, colour: lab }),
				},
				{ pcs: "Lab", kind: "scnr" },
			),
			"old-lattice-16": rgb(
				{
					A2B0: oldLattice({
						wide: true,
						inputs: 3,
						nodes: 7,
						before: 40,
						after: 60,
						colour: lab,
					}),
				},
				{ pcs: "Lab", kind: "prtr" },
			),
			"old-lattice-xyz": rgb({
				A2B0: oldLattice({
					wide: true,
					inputs: 3,
					nodes: 6,
					before: 256,
					after: 2,
					colour: light,
					m: [0.9, 0.1, 0, 0.05, 0.9, 0.05, 0, 0, 1],
				}),
			}),
			"new-lattice": rgb(
				{
					A2B0: newLattice({ inputs: 3, nodes: 9, wide: true, colour: lab }),
				},
				{ pcs: "Lab", version: 0x04200000 },
			),
			"new-lattice-bytes": rgb(
				{
					A2B0: newLattice({
						inputs: 3,
						nodes: 5,
						wide: false,
						colour: lab,
						parts: "ACB",
					}),
				},
				{ pcs: "Lab", version: 0x04200000 },
			),
			"new-lattice-none": rgb(
				{
					A2B0: newLattice({
						inputs: 3,
						nodes: 2,
						wide: false,
						colour: lab,
						parts: "MXB",
					}),
				},
				{ version: 0x04200000 },
			),
			"lattice-and-matrix": rgb(
				{
					...primaries,
					...same(curve([2.2 * 256])),
					A2B0: newLattice({ inputs: 3, nodes: 5, wide: true, colour: light }),
					A2B1: newLattice({
						inputs: 3,
						nodes: 4,
						wide: true,
						colour: light,
						parts: "CB",
					}),
				},
				{ version: 0x04300000 },
			),
			broken: Buffer.from("not a profile at all".repeat(20)),
			"for-grey": profile({
				space: "GRAY",
				tags: { kTRC: curve([2.2 * 256]) },
			}),
			"no-tags": rgb({ cprt: four("text") }),
		},
		grey: {
			"gamma-2.2": profile({
				space: "GRAY",
				tags: { kTRC: curve([2.2 * 256]) },
			}),
			"dot-gain": profile({
				space: "GRAY",
				kind: "prtr",
				tags: { kTRC: curve(bent(256, 1.75)) },
			}),
			lifted: profile({
				space: "GRAY",
				tags: { kTRC: curve(bent(64, 2, 0.05)) },
			}),
			lab: profile({
				space: "GRAY",
				pcs: "Lab",
				tags: { kTRC: curve(bent(256, 0.9)) },
			}),
			lattice: profile({
				space: "GRAY",
				pcs: "Lab",
				tags: {
					A2B0: oldLattice({
						wide: true,
						inputs: 1,
						nodes: 17,
						before: 256,
						after: 256,
						colour: lab,
					}),
				},
			}),
			"for-rgb": rgb({ ...primaries, ...same(curve([2.2 * 256])) }),
			broken: Buffer.from("not a profile at all".repeat(20)),
		},
		cmyk: {
			"old-lattice-16": profile({
				space: "CMYK",
				pcs: "Lab",
				kind: "prtr",
				tags: {
					A2B0: oldLattice({
						wide: true,
						inputs: 4,
						nodes: 6,
						before: 256,
						after: 256,
						colour: ink,
					}),
				},
			}),
			"old-lattice-8": profile({
				space: "CMYK",
				pcs: "Lab",
				kind: "prtr",
				tags: {
					A2B0: oldLattice({ wide: false, inputs: 4, nodes: 9, colour: ink }),
				},
			}),
			"new-lattice": profile({
				space: "CMYK",
				pcs: "Lab",
				kind: "prtr",
				version: 0x04200000,
				tags: {
					A2B0: newLattice({ inputs: 4, nodes: 5, wide: true, colour: ink }),
				},
			}),
			broken: Buffer.from("not a profile at all".repeat(20)),
		},
	};
}
