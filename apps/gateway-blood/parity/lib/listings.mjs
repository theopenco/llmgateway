// Listings of carriers for one case: rows that stand in the place of the catalogue's deployments while it runs.
import { ciphertextOf, orgId, upsert } from "./seed.mjs";

const STAMPS = {
	created_at: "2026-01-02 03:04:05.6789",
	updated_at: "2026-01-02 03:04:05.6789",
};
const text = (value) => (value === undefined ? null : String(value));
const json = (value) => (value === undefined ? null : JSON.stringify(value));

/** The row a carrier gets that takes its deployment over from the catalogue. */
export const imported = (model, provider, columns = {}) => {
	const mapping = model.providers.find(
		({ providerId }) => providerId === provider,
	);
	return [
		"model_provider_mapping",
		{
			id: `parity-listing-${provider}-${model.id}-${columns.region ?? ""}`,
			model_id: model.id,
			provider_id: provider,
			external_id: mapping.externalId,
			api_format: mapping.apiFormat ?? "provider-native",
			source: "airside",
			status: "active",
			input_price: text(mapping.inputPrice),
			output_price: text(mapping.outputPrice),
			cached_input_price: text(mapping.cachedInputPrice),
			request_price: text(mapping.requestPrice),
			context_size: mapping.contextSize ?? null,
			max_output: mapping.maxOutput ?? null,
			streaming: true,
			vision: mapping.vision ?? false,
			audio: Boolean(mapping.audio),
			tools: mapping.tools ?? false,
			supported_tool_choices: json(mapping.supportedToolChoices),
			requires_base64_images: mapping.requiresBase64Images ?? false,
			json_output: mapping.jsonOutput ?? false,
			json_output_schema: mapping.jsonOutputSchema ?? false,
			reasoning: mapping.reasoning ?? false,
			reasoning_max_tokens: mapping.reasoningMaxTokens ?? false,
			reasoning_efforts: json(mapping.reasoningEfforts),
			web_search: mapping.webSearch ?? false,
			web_search_format: mapping.webSearchFormat ?? null,
			supported_parameters: json(mapping.supportedParameters),
			stability: mapping.stability ?? "stable",
			...columns,
		},
	];
};

/** A carrier the catalogue does not know, as `parity-cloud-<id>`: a company and what it claims. */
export const carrier = (id, columns = {}) => [
	[
		"provider",
		{ id: `parity-cloud-${id}`, name: `Cloud ${id}`, description: "" },
	],
	[
		"provider_company",
		{ id: `parity-company-${id}`, name: `Parity Cloud ${id}` },
	],
	[
		"provider_claim",
		{
			id: `parity-claim-${id}`,
			provider_company_id: `parity-company-${id}`,
			provider_id: `parity-cloud-${id}`,
			matched_domain: `${id}.example`,
			kind: "custom",
			status: "active",
			custom_name: `Parity Cloud ${id}`,
			custom_base_url: `https://${id}.example/base/`,
			api_training: false,
			...columns,
		},
	],
];

/** A key of the platform's for `provider`. */
export const managed = async (provider, columns = {}) => {
	const id = `parity-managed-${provider}`;
	return [
		"provider_key",
		{
			id,
			provider,
			token_masked: "sk-•••",
			token_hash: `hash-${id}`,
			token_ciphertext: await ciphertextOf(id),
			managed: true,
			...columns,
		},
	];
};

/** A key of the organization behind `tenant`. */
export const owned = async (tenant, provider, columns = {}) => {
	const id = `parity-managed-own-${tenant}-${provider}`;
	return [
		"provider_key",
		{
			id,
			provider,
			organization_id: orgId(tenant),
			token_masked: "sk-•••",
			token_hash: `hash-${id}`,
			token_ciphertext: await ciphertextOf(id, `sk-${id}`, orgId(tenant)),
			...columns,
		},
	];
};

/** What a case needs to have `rows` in the database while it runs. They go in the opposite order, as they refer to each other. */
export const withRows = (rows) => ({
	before: async (_redis, database) => {
		// Nobody asks for an order, so both databases have to have the rows in the same places: behind all others, not
		// where rows of an earlier case were.
		if (rows.length > 1) {
			await database.query('vacuum full "model_provider_mapping"');
		}
		for (const [table, row] of rows) {
			await database.query(upsert(table, { ...STAMPS, ...row }));
		}
		// What Postgres knows of the table decides how it joins, and with that the order as well.
		if (rows.length > 1) {
			await database.query('analyze "model_provider_mapping"');
		}
	},
	after: async (_redis, database) => {
		for (const [table, row] of rows.toReversed()) {
			await database.query(`delete from "${table}" where id = $1`, [row.id]);
		}
	},
});
