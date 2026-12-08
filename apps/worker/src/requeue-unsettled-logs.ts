// Re-enqueues logs the billing queue lost (for example after the storage Redis
// lost data). Dry run unless --apply:
//   node dist/requeue-unsettled-logs.js --from <ISO time> --to <ISO time> [--apply]
import { parseArgs } from "node:util";

import { closeRedisClient, closeStorageRedisClient } from "@llmgateway/cache";
import { closeDatabase } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import { requeueUnsettledLogs } from "./services/billing-queue.js";

function parseDate(name: string, value: string | undefined): Date {
	const date = new Date(value ?? "");
	if (!value || Number.isNaN(date.getTime())) {
		throw new Error(`--${name} must be an ISO timestamp`);
	}
	return date;
}

const { values } = parseArgs({
	options: {
		from: { type: "string" },
		to: { type: "string" },
		apply: { type: "boolean", default: false },
	},
});

try {
	const result = await requeueUnsettledLogs({
		from: parseDate("from", values.from),
		to: parseDate("to", values.to),
		apply: values.apply,
	});
	logger.info(
		`Unsettled billing-queue logs: ${result.found} found, ${result.requeued} re-enqueued${values.apply ? "" : " (dry run, pass --apply)"}`,
	);
} finally {
	await closeDatabase();
	await closeStorageRedisClient();
	await closeRedisClient();
}
