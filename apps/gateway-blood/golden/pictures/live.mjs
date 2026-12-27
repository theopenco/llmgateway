// Hashes hundreds of made pictures with the compiled TypeScript and with Blood and compares.
//   WT=<worktree with dist/> PROBE=<build of gateway.pixels_probe.main> CATALOGUE=<catalogue.json> node golden/pictures/live.mjs [rounds] [words in the names]
// JPEGS=<n> compares only JPEG other programs write, and n damaged copies of each. FILES=<folder> compares the pictures in it. ICC=<folder> adds the profiles in it. KEEP=<folder> keeps the pictures that differ.
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeJpegs } from "./jpegs.mjs";
import { make, makeBroken, makeWithProfiles } from "./make.mjs";
import { profiles, withProfile } from "./profiles.mjs";

const { WT, PROBE, CATALOGUE, FILES, ICC, JPEGS, KEEP } = process.env;
const { computeImagePdq } = await import(
	`${WT}/apps/gateway/dist/lib/image-pdq.js`
);
const [rounds = "1", only = ""] = process.argv.slice(2);
const folder = mkdtempSync(join(tmpdir(), "pictures-"));
const cases = [];

async function add(name, bytes) {
	if (!name.includes(only)) {
		return;
	}
	const path = join(folder, name.replaceAll(/[^\w.-]/g, "_"));
	writeFileSync(path, bytes);
	const began = performance.now();
	const want = await computeImagePdq(bytes).then(
		({ hash, quality }) => `${hash} ${quality}`,
		() => "unreadable 0",
	);
	cases.push({ name, path, want, ms: performance.now() - began });
}

function fromFolder() {
	const sets = { rgb: {}, grey: {}, cmyk: {} };
	const spaces = { "RGB ": "rgb", GRAY: "grey", CMYK: "cmyk" };
	for (const file of readdirSync(ICC)) {
		const icc = readFileSync(join(ICC, file));
		const space = spaces[icc.toString("latin1", 16, 20)];
		if (space) {
			sets[space][file] = icc;
		}
	}
	return sets;
}

try {
	const wants = (name) => name.includes(only);
	if (FILES) {
		for (const file of readdirSync(FILES).sort()) {
			await add(file, readFileSync(join(FILES, file)));
		}
	} else if (JPEGS) {
		await makeJpegs(add, { changes: Number(JPEGS) });
	} else {
		await make(add, { rounds: Number(rounds), wants });
		const made = profiles();
		await makeWithProfiles(add, { ...made, wide: made.rgb }, withProfile);
		if (ICC) {
			const found = fromFolder();
			await makeWithProfiles(add, { ...found, wide: found.rgb }, withProfile);
		}
		await makeBroken(add);
	}
	const inks = join(folder, "inks");
	writeFileSync(inks, JSON.parse(readFileSync(CATALOGUE)).inks);
	const run = spawnSync(PROBE, {
		input: [inks, ...cases.map(({ path }) => path)].join("\n"),
		maxBuffer: 1 << 28,
	});
	const said = run.stdout.toString().trim().split("\n");
	const kinds = new Map();
	for (const [at, { name, path, want, ms }] of cases.entries()) {
		const [hash = "", quality, took] = (said[at] ?? "").split(" ");
		const kind = name.replace(/-\d+x.*$/, "");
		const sum = kinds.get(kind) ?? {
			pictures: 0,
			same: 0,
			most: 0,
			typescriptMs: 0,
			bloodMs: 0,
			first: "",
		};
		kinds.set(kind, sum);
		sum.pictures++;
		sum.typescriptMs += ms;
		sum.bloodMs += Number(took);
		if (`${hash} ${quality}` === want) {
			sum.same++;
			continue;
		}
		if (KEEP) {
			copyFileSync(path, join(KEEP, path.slice(folder.length + 1)));
		}
		const [wanted, wantedQuality] = want.split(" ");
		sum.first += ` ${name.slice(kind.length + 1)}: ${wanted.slice(0, 10)} ${wantedQuality} / ${hash.slice(0, 10)} ${quality}`;
		if (hash.length === 64 && wanted.length === 64) {
			let bits = BigInt(`0x${hash}`) ^ BigInt(`0x${wanted}`);
			let distance = 0;
			for (; bits; bits &= bits - 1n) {
				distance++;
			}
			sum.most = Math.max(sum.most, distance);
		} else {
			sum.most = 256;
		}
	}
	let pictures = 0;
	let same = 0;
	for (const [kind, sum] of kinds) {
		pictures += sum.pictures;
		same += sum.same;
		console.log(
			`${kind.padEnd(20)} ${sum.same}/${sum.pictures} same, at most ${sum.most} bits apart, ${sum.typescriptMs.toFixed(0)} ms / ${sum.bloodMs} ms${sum.first}`,
		);
	}
	console.log(`${same} of ${pictures} the same`);
} finally {
	rmSync(folder, { recursive: true });
}
