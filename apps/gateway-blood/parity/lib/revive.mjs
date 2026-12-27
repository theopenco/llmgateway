// Loaded with `--import` into the TypeScript gateway and the catalogue's exporter for the environment `free`:
// every free model of the catalogue is switched off by now, so they are switched on again. One gets the higher
// allowance and one a price per request, which no real one has.
const { models } = await import(
	`${process.env.PARITY_WORKTREE}/packages/models/dist/index.js`
);

const free = models.filter((model) => model.free);
for (const model of free) {
	for (const mapping of model.providers) {
		delete mapping.deactivatedAt;
	}
}

/** Models for videos have one provider each. These get those of others as well, to be chosen between. */
const lends = (name, lender, changes = {}) => {
	const [mapping] = models.find(({ id }) => id === lender).providers;
	models
		.find(({ id }) => id === name)
		.providers.push({ ...mapping, deactivatedAt: undefined, ...changes });
};
lends("muse-video-2.0", "grok-imagine-video-1-5-lite");
lends("muse-video-2.0", "minimax-hailuo-2-3");
lends("muse-video-2.0", "wan-2-6-t2v", { stability: "unstable" });
lends("wan-2-6-t2v", "veo-3.1-generate-preview", {
	perSecondPrice: { default: "0.001" },
});
lends("wan-2-6-t2v", "flux-3-max", { perSecondPrice: { default: "0.002" } });

const [, high, , priced] = free;
high.rateLimitKind = "high";
for (const mapping of priced.providers) {
	mapping.requestPrice = "0.001";
}
