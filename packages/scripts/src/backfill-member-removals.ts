/* eslint-disable no-console */
/**
 * Copy earlier member removals from the audit log to
 * `organization_member_history`. Rows are only written when they are newer than
 * what is stored, so it is safe to run again.
 *
 * Usage:
 *   pnpm --filter @llmgateway/scripts backfill-member-removals          # dry run
 *   pnpm --filter @llmgateway/scripts backfill-member-removals --commit # write
 *
 * Environment:
 *   DATABASE_URL - defaults to local postgres if unset
 *   GATEWAY_API_KEY_HASH_SECRET - the value the API runs with; the stored
 *     hashes do not match with another one
 */

import { backfillMemberRemovals } from "./backfill-member-removals-lib.js";

async function main() {
	const commit = process.argv.includes("--commit");
	if (commit && !process.env.GATEWAY_API_KEY_HASH_SECRET) {
		throw new Error("GATEWAY_API_KEY_HASH_SECRET is required with --commit");
	}
	const { organizations, removals } = await backfillMemberRemovals({
		commit,
		onBatch: (progress) => console.log(JSON.stringify(progress)),
	});
	console.log(
		commit
			? `Done: ${removals} removals of ${organizations} organizations are stored.`
			: `Dry run: ${removals} removals of ${organizations} organizations; pass --commit to write.`,
	);
}

main()
	.then(() => process.exit(0))
	.catch((error: unknown) => {
		console.error(error);
		process.exit(1);
	});
