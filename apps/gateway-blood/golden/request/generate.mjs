// What the compiled TypeScript reads from the bodies in cases.mjs, and the body it sends for each of them
// to every native mapping that speaks chat completions. Needs catalogue.json and nothing running.
//
// All bodies would be 40 MB, so every one of them is in the file as six digits of its SHA-256, and
// those that show something new also in full.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

import { handedOver, requests } from "./cases.mjs";
import {
	cacheKeyOf,
	expandAllProviderRegions,
	models,
	read,
	reading,
	sent,
} from "./handler.mjs";

const digest = (body) =>
	body === undefined
		? "------"
		: createHash("sha256").update(body).digest("hex").slice(0, 6);

const catalogue = JSON.parse(
	readFileSync(new URL("../../catalogue.json", import.meta.url), "utf8"),
);
const kinds = [];
const routes = [];
const samples = [];
const shown = new Set();
for (const exported of catalogue.models) {
	const model = models.find(({ id }) => id === exported.id);
	const mappings = expandAllProviderRegions(model.providers);
	const names = new Set();
	for (const [at, found] of exported.providers.entries()) {
		if (!found.native || found.wire !== "openai") {
			continue;
		}
		// Regions differ in the model's name at most.
		const { model: name, ...traits } = found.wireTraits;
		const label = `${found.providerId}/${model.id}`;
		if (names.has(`${label} ${name}`)) {
			continue;
		}
		names.add(`${label} ${name}`);
		const kind = JSON.stringify({
			traits,
			tools: found.tools,
			jsonOutput: found.jsonOutput,
			jsonOutputSchema: found.jsonOutputSchema,
			takesPrefill: found.takesPrefill,
			droppedParameters: found.droppedParameters,
			maxTemperature: found.maxTemperature,
		});
		if (!kinds.includes(kind)) {
			kinds.push(kind);
		}
		let digests = "";
		for (const [index, [title, body]] of requests.entries()) {
			const data = read(body);
			const upstream =
				traits.streamsOnly && !data.stream
					? undefined
					: await sent(model, mappings[at], data);
			digests += digest(upstream);
			// The first body of its kind, whatever the model is called.
			const shape = upstream?.replace(JSON.stringify(name), "");
			const isRich = /everything|thoughts and calls|marked|schema with/.test(
				title,
			);
			if (upstream && isRich && !shown.has(shape)) {
				shown.add(shape);
				samples.push([routes.length, index, upstream]);
			}
		}
		routes.push([label, found.externalId, name, kinds.indexOf(kind), digests]);
	}
}

// One full body for everything that some provider gets in a form of its own.
const seen = new Set();
const kept = samples.filter(([, , upstream]) => {
	const { messages, response_format, tools, ...rest } = JSON.parse(upstream);
	const parts = { messages, response_format, tools, rest: Object.keys(rest) };
	const fresh = Object.entries(parts)
		.map(([part, value]) => `${part} ${JSON.stringify(value)}`)
		.filter((key) => !seen.has(key));
	for (const key of fresh) {
		seen.add(key);
	}
	return fresh.length > 0;
});

const { TESTDATA = new URL("../../testdata", import.meta.url).pathname } =
	process.env;
const save = (name, value) =>
	writeFileSync(
		`${TESTDATA}/request-${name}.json`,
		`${JSON.stringify(value)}\n`,
	);
save("readings", {
	readings: requests.map(([name, body]) => ({
		name,
		body,
		...reading(read(body)),
	})),
	handedOver: handedOver.map(([name, body]) => ({ name, body })),
});
save("bodies", {
	requests: requests.map(([name, body]) => ({
		name,
		body,
		// The Blood path hashes it in `gateway.responses`; for the bodies it is an input.
		cacheKey: cacheKeyOf(read(body)),
	})),
	kinds: kinds.map((kind) => JSON.parse(kind)),
	routes,
});
save("samples", kept);
process.stdout.write(
	`${requests.length} requests, ${handedOver.length} handed over, ${routes.length} routes of ${kinds.length} kinds, ${kept.length} bodies in full\n`,
);
// The packages open a Redis client on import, which would keep the process alive.
process.exit(0);
