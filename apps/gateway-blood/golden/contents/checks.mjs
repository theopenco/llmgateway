// Who may get pictures, recordings and documents: what `validateModelCapabilities` refuses and why
// `getProviderFilterReasons` leaves a mapping out. Needs nothing running.
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const { WT } = process.env;
const root = WT
	? pathToFileURL(`${WT}/`)
	: new URL("../../../../", import.meta.url);
const dist = async (path) => await import(new URL(path, root).href);
const { models } = await dist("packages/models/dist/index.js");
const tool = async (name) =>
	await dist(`apps/gateway/dist/chat/tools/${name}.js`);
const { validateModelCapabilities } = await tool("validate-model-capabilities");
const { getProviderFilterReasons } = await tool("provider-filter-reasons");

const asks = [
	{ hasImages: true, inputImageCount: 0 },
	{ hasImages: true, inputImageCount: 1 },
	{ hasImages: true, inputImageCount: 7 },
	{ hasImages: true, inputImageCount: 5_000 },
	{ hasDocuments: true, inputImageCount: 0 },
	{ hasImages: true, hasDocuments: true, inputImageCount: 5_000 },
	{ hasAudio: true, audioFormats: ["wav"], inputImageCount: 0 },
	{ hasAudio: true, audioFormats: ["wav", "aiff"], inputImageCount: 0 },
	{ hasAudio: true, audioFormats: ["m4a"], inputImageCount: 0 },
];

const active = ({ deactivatedAt }) =>
	!deactivatedAt || deactivatedAt > new Date();
const cases = [];
const seen = new Set();
for (const model of models) {
	const providers = model.providers.filter(active);
	if (model.output && !model.output.includes("text")) {
		continue;
	}
	for (const provider of [
		undefined,
		...new Set(providers.map((p) => p.providerId)),
	]) {
		const pinned = providers.filter(
			(p) => !provider || p.providerId === provider,
		);
		if (pinned.length === 0) {
			continue;
		}
		const facts = pinned.map((mapping) => ({
			provider: mapping.providerId,
			vision: mapping.vision === true,
			mostImages: mapping.maxChatInputImages,
			audio: mapping.audio === true,
			documents: mapping.document === true,
		}));
		const answers = asks.map((ask) => {
			let refusal = "";
			try {
				validateModelCapabilities(
					{ ...model, providers },
					model.id,
					provider,
					ask,
				);
			} catch (error) {
				refusal = error.message;
			}
			return {
				refusal,
				reasons: pinned.map((mapping) =>
					getProviderFilterReasons(mapping, ask)
						.map(({ code }) => code)
						.join(" "),
				),
			};
		});
		const google = facts.map(({ provider: id }) =>
			/google|quartz/.test(id) ? id : "",
		);
		const key = JSON.stringify([
			!provider,
			facts.map(({ provider: _, ...fact }) => fact),
			google,
		]);
		if (!seen.has(key)) {
			seen.add(key);
			cases.push({ model: model.id, provider, facts, answers });
		}
	}
}

const { TESTDATA = new URL("../../testdata", import.meta.url).pathname } =
	process.env;
writeFileSync(
	`${TESTDATA}/contents-checks.json`,
	`${JSON.stringify({ asks, cases })}\n`,
);
process.stdout.write(`${cases.length} sets of mappings\n`);
// The packages open a Redis client on import, which would keep the process alive.
process.exit(0);
