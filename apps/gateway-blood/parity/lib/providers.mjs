// The catalogue as the harness sees it: a made-up credential for every provider, read from the
// provider definitions, and the text routes the cases are generated from.
import { generateKeyPairSync } from "node:crypto";
import { pathToFileURL } from "node:url";

import { WORKTREE } from "./stack.mjs";

export const {
	models,
	providers,
	expandAllProviderRegions,
	getModelAliases,
	getSupportedServiceTiers,
} = await import(
	pathToFileURL(`${WORKTREE}/packages/models/dist/index.js`).href
);

/** What TypeScript says about models and plans. */
export const shared = await import(
	pathToFileURL(`${WORKTREE}/packages/shared/dist/index.js`).href
);

/** One key pair per run: both gateways sign with it and the harness checks what they signed. */
export const SERVICE_ACCOUNT_KEYS = generateKeyPairSync("rsa", {
	modulusLength: 2048,
	publicKeyEncoding: { type: "spki", format: "pem" },
	privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
export const SERVICE_ACCOUNT = JSON.stringify({
	type: "service_account",
	project_id: "parity-project",
	private_key_id: "parity",
	private_key: SERVICE_ACCOUNT_KEYS.privateKey,
	client_email: "gateway@parity-project.iam.gserviceaccount.com",
	client_id: "100000000000000000001",
	token_uri: "https://oauth2.googleapis.com/token",
});

/** Optional settings a provider needs before it can build a URL. The rest keeps its default. */
const SETTINGS = {
	project: "parity-project",
	resource: "parity-resource",
	accountId: "0123456789abcdef0123456789abcdef",
};

/**
 * The environment with every provider configured. No provider gets a base URL it can do without, so
 * the gateways have to know the real hosts. `keys` is the number of keys per provider.
 */
export function providerEnvironment({ keys = 1 } = {}) {
	const environment = {};
	for (const { id, env } of providers) {
		const named = { ...env?.required, ...env?.optional };
		for (const [setting, name] of Object.entries(named)) {
			if (setting === "apiKey") {
				environment[name] ??= name.endsWith("_SERVICE_ACCOUNT_JSON")
					? SERVICE_ACCOUNT
					: Array.from({ length: keys }, (_, index) =>
							index ? `sk-parity-${id}-${index + 1}` : `sk-parity-${id}`,
						).join(",");
			} else if (SETTINGS[setting]) {
				environment[name] = SETTINGS[setting];
			} else if (setting === "baseUrl" && env.required.baseUrl) {
				environment[name] = `https://${id}.parity.test`;
			}
		}
	}
	return environment;
}

const now = new Date();
const isActive = ({ deactivatedAt }) =>
	!deactivatedAt || new Date(deactivatedAt) > now;

/** Models that answer with text only, with their active mappings. */
export const textModels = models
	.filter(({ output }) => (output ?? ["text"]).join() === "text")
	.map((model) => ({ ...model, providers: model.providers.filter(isActive) }))
	.filter(
		({ id, providers: active }) =>
			active.length > 0 && !["auto", "custom", "smart"].includes(id),
	);

/** Every active text route: { provider, model, mapping }. */
export const textRoutes = textModels.flatMap((model) =>
	model.providers.map((mapping) => ({
		provider: mapping.providerId,
		model,
		mapping,
	})),
);

/** Every active text route with a processing tier: { provider, model, region, tiers }. */
export const tierRoutes = textModels.flatMap((model) =>
	expandAllProviderRegions(model.providers).flatMap(
		({ providerId: provider, region }) => {
			const tiers = getSupportedServiceTiers(model.id, provider, region).map(
				({ id }) => id,
			);
			return tiers.length ? [{ provider, model, region, tiers }] : [];
		},
	),
);

/** Every active text route a provider serves in several regions: { provider, model, regions }. */
export const regionalRoutes = textRoutes
	.filter(({ mapping }) => mapping.regions?.length > 1)
	.map(({ provider, model, mapping }) => ({
		provider,
		model,
		regions: expandAllProviderRegions([mapping]).filter(({ region }) => region),
	}));

/** The model with the most providers. */
export const MANY = textModels.reduce((most, model) =>
	model.providers.length > most.providers.length ? model : most,
);

/** The first model with exactly four interchangeable providers: no regions, nothing experimental. */
export const FOUR = textModels.find(
	(model) =>
		model.providers.length === 4 &&
		!model.stability &&
		model.providers.every(
			({ regions, stability, tools, reasoning }) =>
				!regions && !stability && tools && reasoning,
		),
);

/** Its providers, cheapest first: the order in which the gateways try them. */
export const FOUR_PROVIDERS = FOUR.providers
	.toSorted((a, b) => Number(a.inputPrice) - Number(b.inputPrice))
	.map(({ providerId }) => providerId);

export const aliases = textModels.flatMap(({ id }) =>
	getModelAliases(id).map((alias) => ({ alias, model: id })),
);

/** A model that callers know by several names, and two of them. */
export const NICKNAMED = textModels
	.map(({ id }) => ({ id, names: getModelAliases(id) }))
	.find(({ names }) => names.length > 1);

/** Models whose every mapping has been switched off. */
export const deadModels = models.filter(
	({ id, providers: all }) =>
		all.length > 0 && !all.some(isActive) && !id.includes("image"),
);
