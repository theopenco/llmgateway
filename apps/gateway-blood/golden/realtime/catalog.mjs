// Records which mapping `realtime/catalog.ts` finds for a name, now and once mappings are switched off, into
// testdata/realtime-catalog.json. The first argument is an exported catalogue with a `realtime` list.
import { readFileSync, writeFileSync } from "node:fs";

const { WT, TESTDATA } = process.env;
const catalog = await import(`${WT}/apps/gateway/dist/realtime/catalog.js`);
const { formatUsedModelForDisplay } = await import(
	`${WT}/apps/gateway/dist/lib/model-response-id.js`
);
const { realtime } = JSON.parse(readFileSync(process.argv[2], "utf8"));

const providers = [...new Set(realtime.map((entry) => entry.providerId))];
const bare = new Set(["", "/", "nothing", "a/b/c"]);
for (const entry of realtime) {
	for (const name of [entry.model, entry.externalId, ...entry.aliases]) {
		bare.add(name);
	}
}
const names = [...bare].flatMap((name) => [
	name,
	`/${name}`,
	...providers.map((provider) => `${provider}/${name}`),
]);

const place = (match) =>
	match
		? realtime.findIndex(
				(entry) =>
					entry.model === match.modelId &&
					entry.providerId === match.mapping.providerId &&
					entry.externalId === match.mapping.externalId,
			)
		: -1;

const ends = realtime
	.map((entry) => entry.deactivatedAtMs)
	.filter((end) => end !== undefined);
const times = [
	Date.UTC(2025, 11, 25),
	Math.min(...ends),
	Math.max(...ends) + 1,
];
const cases = [];
for (const now of times) {
	const at = new Date(now);
	for (const name of names) {
		const found = [
			place(catalog.findRealtimeMapping(name, at)),
			place(catalog.findRealtimeMapping(name, at, "live")),
			place(catalog.findTranscriptionSessionMapping(name, at)),
			...providers.map((provider) =>
				place(catalog.findRealtimeTranscriptionMapping(name, provider, at)),
			),
		];
		if (found.some((index) => index >= 0) || cases.length < 40) {
			cases.push({ now, name, found });
		}
	}
}
const lists = times.flatMap((now) =>
	providers.map((provider) => ({
		now,
		provider,
		labels: catalog
			.listRealtimeTranscriptionMappings(provider, new Date(now))
			.map(({ mapping, modelId }) =>
				formatUsedModelForDisplay(
					mapping.providerId,
					modelId,
					undefined,
					mapping.region,
				),
			),
	})),
);

writeFileSync(
	`${TESTDATA}/realtime-catalog.json`,
	`${JSON.stringify({ realtime, providers, cases, lists })}\n`,
);
process.exit(0);
