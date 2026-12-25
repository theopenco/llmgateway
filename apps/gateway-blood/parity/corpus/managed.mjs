// managed/*: the platform's keys in the database. One for a provider replaces its variables, and each
// says whom it serves.
import { pathToFileURL } from "node:url";

import { casesWith, fill, nextTenant } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { FOUR, FOUR_PROVIDERS, textRoutes } from "../lib/providers.mjs";
import { orgId, upsert } from "../lib/seed.mjs";
import { WORKTREE } from "../lib/stack.mjs";

const { chat } = casesWith({ env: "all", model: FOUR.id, upstream: speak() });
/** Those of the models `auto` chooses from. */
const AUTO_PROVIDERS = [
	"anthropic",
	"aws-bedrock",
	"azure-anthropic",
	"vertex-anthropic",
];
const firstOf = (provider) =>
	`${provider}/${textRoutes.find((route) => route.provider === provider).model.id}`;

const keyId = (index) => `parity-managed-key-${index + 1}`;
const ciphertexts = new Map();

/** Every encryption is another text, and both gateways have to find the same row. */
async function ciphertextOf(id) {
	if (!ciphertexts.has(id)) {
		const { encryptProviderKey } = await import(
			pathToFileURL(`${WORKTREE}/packages/shared/dist/provider-key-crypto.js`)
				.href
		);
		ciphertexts.set(
			id,
			encryptProviderKey(`sk-${id}`, id, "llmgateway:managed"),
		);
	}
	return ciphertexts.get(id);
}

const remove = async (database) =>
	await database.query(
		"delete from provider_key where id like 'parity-managed-key-%'",
	);

/** One chat while the platform has these keys, in this order. */
function managed(
	name,
	keys,
	body = {},
	{ tenant = nextTenant(), before, ...options } = {},
) {
	chat(`managed/${name}`, body, {
		tenant,
		before: async (redis, database) => {
			await remove(database);
			for (const [index, { config, ...key }] of keys.entries()) {
				const id = keyId(index);
				await database.query(
					upsert("provider_key", {
						id,
						managed: true,
						token_masked: "sk-parity-•••••",
						token_hash: `hash-${id}`,
						token_ciphertext: await ciphertextOf(id),
						config: config ? JSON.stringify(config) : null,
						sort_order: index,
						created_at: "2026-01-02 03:00:00",
						updated_at: "2026-01-02 03:00:00",
						...key,
					}),
				);
			}
			await before?.(redis);
		},
		after: async (_redis, database) => await remove(database),
		...options,
	});
}

/**
 * The same keys, asked for by the provider's name, by the model's and by none. A key names its provider by the
 * place it has among those that serve the model.
 */
function asked(name, keys, options) {
	const of = (providers) =>
		keys.map((key) => ({ ...key, provider: providers[key.provider] }));
	const model = `${FOUR_PROVIDERS[0]}/${FOUR.id}`;
	managed(`${name}/named`, of(FOUR_PROVIDERS), { model }, options);
	managed(`${name}/bare`, of(FOUR_PROVIDERS), {}, options);
	managed(`${name}/auto`, of(AUTO_PROVIDERS), { model: "auto" }, options);
}

const KEY = { provider: 0 };
const everywhere = (columns) =>
	FOUR_PROVIDERS.map((_, provider) => ({ provider, ...columns }));

// Whom a key serves ----------------------------------------------------------------------------

const NOT_MINE = { variant: "enterprise", audience: ["enterprise"] };
const ALSO_MINE = {
	variant: "enterprise",
	audience: ["enterprise", "default"],
};
for (const [name, keys] of Object.entries({
	one: [KEY],
	"variant-plans": [{ ...KEY, variant: "plans" }],
	"audience-empty": [{ ...KEY, audience: [] }],
	"audience-mine": [{ ...KEY, audience: ["default"] }],
	"audience-also-mine": [{ ...KEY, ...ALSO_MINE }],
	"audience-not-mine": [{ ...KEY, ...NOT_MINE }],
	// Its variant alone would let it serve everybody.
	"audience-against-variant": [{ ...KEY, audience: ["plans"] }],
	"audience-not-mine-anywhere": everywhere(NOT_MINE),
	"audience-one-of-three": [
		{ ...KEY, ...NOT_MINE },
		KEY,
		{ ...KEY, ...ALSO_MINE },
	],
	"audience-across-providers": [
		{ provider: 0, ...NOT_MINE },
		{ provider: 1 },
		{ provider: 2, ...ALSO_MINE },
		{ provider: 3, variant: "enterprise" },
	],
	"other-model": [{ ...KEY, allowed_models: ["gpt-4o-mini"] }],
	internal: [{ ...KEY, traffic_scope: "internal" }],
	inactive: [{ ...KEY, status: "inactive" }],
})) {
	asked(name, keys);
}

const MINE = { ...KEY, dedicated_organization_ids: [orgId("t01")] };
for (const [name, keys] of Object.entries({
	alone: [MINE],
	"before-shared": [KEY, { ...MINE, dedicated_fallback: true }],
	"before-variables": [{ ...MINE, dedicated_fallback: true }],
	"not-my-kind": [KEY, { ...MINE, ...NOT_MINE }],
	"of-another": [{ ...KEY, dedicated_organization_ids: [orgId("t02")] }],
})) {
	asked(`dedicated/${name}`, keys, { tenant: "t01" });
}

for (const [provider, region] of [
	["alibaba", "us-virginia"],
	["aws-bedrock", "us"],
]) {
	const model = firstOf(provider);
	for (const [name, keys] of Object.entries({
		unbound: [{ provider }],
		bound: [{ provider, region }],
		"bound-not-mine": [{ provider, region, ...NOT_MINE }],
		"only-bound-is-mine": [
			{ provider, ...NOT_MINE },
			{ provider, region, ...ALSO_MINE },
		],
	})) {
		const group = `region/${provider}/${name}`;
		managed(`${group}/named`, keys, { model });
		managed(`${group}/region`, keys, { model: `${model}:${region}` });
		managed(`${group}/bare`, keys, { model: model.split("/")[1] });
	}
}

// Which one of several -------------------------------------------------------------------------

const TURNS = { ...KEY, selection_strategy: "round_robin" };
const full = {
	before: fill(`rate_limit:provider_key:rpm:${keyId(0)}`, 1, 5000),
};
asked("turns/two", [TURNS, TURNS]);
asked("turns/after-one-in-order", [KEY, TURNS, TURNS]);
// The first key names the turns in Redis, also when it takes none.
asked(
	"turns/after-one-of-another-variant",
	[{ ...KEY, ...ALSO_MINE, max_rpm: 1 }, TURNS, TURNS],
	full,
);
asked("full/alone", [{ ...KEY, max_rpm: 1 }], full);
asked("full/one-of-two", [{ ...KEY, max_rpm: 1 }, KEY], full);
for (const status of [401, 429, 500]) {
	const failing = { upstream: [fail(status), speak()], poisons: true };
	asked(`fails-${status}/alone`, [KEY], failing);
	asked(`fails-${status}/two`, [KEY, KEY], failing);
	asked(
		`fails-${status}/other-not-mine`,
		[KEY, { ...KEY, ...NOT_MINE }],
		failing,
	);
}

// Settings beside the key, and projects with keys of their own ----------------------------------

for (const [provider, config] of [
	["azure", { resource: "managed-resource" }],
	["cloudflare", { accountId: "e".repeat(32) }],
	["google-vertex", { project: "managed-project" }],
]) {
	const model = firstOf(provider);
	managed(`settings/${provider}`, [{ provider, config }], { model });
	managed(`settings/${provider}/none`, [{ provider }], { model });
}
for (const tenant of ["byok_one", "hybrid_one", "hybrid_none"]) {
	asked(`mode/${tenant}`, everywhere(), { tenant });
	asked(`mode/${tenant}/not-mine`, everywhere(NOT_MINE), { tenant });
}
