// Goldens for src/strays.blood: what the exporter writes down of a provider without a mapping, and what it says of it in single
// regions, some of which nobody has heard of. Blood makes the second out of the first.
import { writeFileSync } from "node:fs";

const { WT, TESTDATA } = process.env;
const { models } = await import(`${WT}/packages/models/dist/index.js`);
const { exportStray, exportStrays } = await import(
	new URL("../../scripts/export-catalogue.mjs", import.meta.url).href
);

const REGIONS = [
	...["mars", "eu", "us", "europe-west1"],
	...["ap-southeast-1", "eu-frankfurt", 'a"b\\c'],
];
/** The first models of each provider and API, which are enough to have every kind. */
const picked = [];
const seen = new Set();
for (const model of models) {
	const isText = (model.output ?? ["text"]).join() === "text";
	const kinds = model.providers
		.filter(({ deactivatedAt }) => !deactivatedAt)
		.map(({ providerId, apiFormat }) => `${providerId} ${apiFormat}`);
	if (isText && kinds.some((kind) => !seen.has(kind))) {
		kinds.forEach((kind) => seen.add(kind));
		picked.push(model);
	}
}
const zoned = ["alibaba", "aws-bedrock", "aws-mantle"].concat(
	...["google-vertex", "vertex-anthropic", "vertex-openai"],
);
const strays = [];
const cases = [];
const counted = {};
for (const model of picked) {
	const found = (await exportStrays(model)).filter(([provider]) => {
		counted[provider] = (counted[provider] ?? 0) + 1;
		return counted[provider] <= (zoned.includes(provider) ? 2 : 1);
	});
	strays.push([model.id, found]);
	for (const [provider] of found) {
		const own = model.providers.filter((one) => one.providerId === provider);
		const has = (region) =>
			own.some((one) => one.regions?.some(({ id }) => id === region));
		for (const region of zoned.includes(provider) ? REGIONS : ["mars"]) {
			if (!has(region)) {
				// The endpoints of Vertex AI refuse such a name, which no carrier can file either.
				const isOdd = /[^a-z0-9-]/.test(region);
				if (!isOdd || !provider.includes("vertex")) {
					cases.push({
						model: model.id,
						provider,
						region,
						mapping: await exportStray(model, provider, region),
					});
				}
			}
		}
	}
}
writeFileSync(`${TESTDATA}/strays.json`, JSON.stringify({ strays, cases }));
console.log(`${cases.length} strays of ${strays.length} models`);
process.exit(0);
