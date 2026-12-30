// Rows of the metrics table the gateways score providers with.
import { textModels } from "./providers.mjs";

const REQUESTS = 200;
const TOKENS = 500;
/** Rows count more in their first minute and again in their first five; these are safely older. */
const AGE_MS = 20 * 60_000;

const TIER_COLUMNS = [
	...["logs_count", "upstream_errors_count", "total_output_tokens"],
	...["total_duration", "total_time_to_first_token"],
	"time_to_first_token_count",
];

async function forget(_, database) {
	await database.query("delete from model_provider_mapping_history");
}

/**
 * The part of a case that says how the providers of a model have been doing. `figures` is a list of
 * { uptime, latencyMs, tokensPerSecond } in the order of its mappings, or with the name of a `provider` each; the rest
 * has no history. With `tier` all of it was at that processing tier.
 */
export const measured = (modelId, figures, tier) => ({
	before: async (redis, database) => {
		const names =
			textModels
				.find(({ id }) => id === modelId)
				?.providers.map(({ providerId }) => providerId) ??
			figures.map(({ provider }) => provider);
		const minute = new Date(
			Math.floor((Date.now() - AGE_MS) / 60_000) * 60_000,
		);
		await forget(redis, database);
		for (const [index, figure] of figures.slice(0, names.length).entries()) {
			const providerId = names[index];
			const failed = Math.round((REQUESTS * (100 - figure.uptime)) / 100);
			const answered = REQUESTS - failed;
			await database.query(
				`insert into model_provider_mapping_history
					(id, model_id, provider_id, model_provider_mapping_id, used_mode, minute_timestamp,
					 logs_count, errors_count, upstream_errors_count, completed_count, total_output_tokens,
					 total_duration, total_time_to_first_token, time_to_first_token_count)
				values ($1, $2, $3, $4, 'credits', $5, $6, $7, $7, $8, $9, $10, $11, $8)`,
				[
					`parity-metric-${index}`,
					modelId,
					providerId,
					`${modelId}::${providerId}`,
					minute.toISOString().replace("T", " ").replace("Z", ""),
					REQUESTS,
					failed,
					answered,
					answered * TOKENS,
					Math.round((answered * TOKENS * 1000) / figure.tokensPerSecond),
					answered * figure.latencyMs,
				],
			);
			if (tier) {
				await database.query(
					`update model_provider_mapping_history set ${TIER_COLUMNS.map(
						(column) => `${tier}_${column} = ${column}`,
					).join(", ")} where id = $1`,
					[`parity-metric-${index}`],
				);
			}
		}
	},
	// Otherwise the figures of one case would decide the next.
	after: forget,
});
