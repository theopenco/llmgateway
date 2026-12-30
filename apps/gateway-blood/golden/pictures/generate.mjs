// What the compiled TypeScript hashes small pictures to. `live.mjs` compares many more, and large ones.
import { writeFileSync } from "node:fs";

import { makeJpegs } from "./jpegs.mjs";
import { make, makeBroken, makeUnhashed, makeWithProfiles } from "./make.mjs";
import { profiles, withProfile } from "./profiles.mjs";

const { WT, GOLDEN_OUT } = process.env;
if (!GOLDEN_OUT) {
	throw new Error("run through generate.sh");
}
const { computeImagePdq } = await import(
	`${WT}/apps/gateway/dist/lib/image-pdq.js`
);

let cases = [];
async function add(name, bytes) {
	const found = await computeImagePdq(bytes).then(
		({ hash, quality }) => `${hash} ${quality}`,
		() => "nothing",
	);
	cases.push({ name, bytes: bytes.toString("base64"), found });
}

function write(name) {
	writeFileSync(`${GOLDEN_OUT}/${name}.json`, `${JSON.stringify(cases)}\n`);
	cases = [];
}

await make(add, {
	sizes: [
		[40, 40],
		[7, 13],
		[4, 9],
	],
	// The test has no catalogue, and with it no profile for ink without one.
	wants: (name) => !name.includes("cmyk"),
});
await make(add, {
	sizes: [[600, 30]],
	wants: (name) =>
		name.startsWith("jpeg-420-low") || name.startsWith("png-palette-2"),
});
const small = Object.fromEntries(
	Object.entries(profiles()).map(([space, set]) => [
		space,
		Object.fromEntries(
			Object.entries(set).filter(([name, icc]) =>
				space === "cmyk"
					? name !== "broken" && icc.length < 25_000
					: icc.length < 3_000,
			),
		),
	]),
);
await makeWithProfiles(add, small, withProfile, [[40, 30]]);
await makeBroken(
	async (name, bytes) => {
		if (name.startsWith("cut-") && !name.includes("cmyk")) {
			await add(name, bytes);
		}
	},
	[24, 16],
);
write("pictures");
await makeJpegs(
	async (name, bytes) => {
		if (!name.includes("cmyk")) {
			await add(name, bytes);
		}
	},
	{
		sizes: [[23, 17]],
		samplings: ["1x1", "2x1", "1x2", "2x2", "4x1", "2x2,1x1,2x1"],
		changes: 5,
	},
);
write("jpegs");
// Profiles with straight curves come out one step apart in places, which turns up to two bits of a hash.
const { "gamma-1": _, "table-2": __, ...wide } = small.rgb;
await makeWithProfiles(add, { wide }, withProfile, [[30, 20]]);
write("pngs-wide");
// What TypeScript says of these does not count: it hashes TIFF.
await makeUnhashed(async (name, bytes) => {
	cases.push({ name, bytes: bytes.toString("base64") });
});
write("pictures-unhashed");
