// Turns log rows a running TypeScript gateway wrote (testdata/captured/*-rows.jsonl) into cases for
// gateway.route.
import { readFileSync, writeFileSync } from "node:fs";

const { WT, GOLDEN_OUT } = process.env;
const captured = `${WT}/apps/gateway-blood/testdata/captured`;
const rows = ["log-rows.jsonl", "route-rows.jsonl"]
	.flatMap((name) => readFileSync(`${captured}/${name}`, "utf8").split("\n"))
	.filter(Boolean)
	.map((line) => JSON.parse(line));
const cases = rows
	.filter((row) => row.routingMetadata)
	.map((row) => {
		const { routingMetadata } = row;
		return {
			label: row.usedModel,
			// The columns behind these requests held no metrics, as the captured cache entry shows.
			rows: [],
			stream: row.streamed,
			percent: String(routingMetadata.providerScores[0].discount),
			explores: "cacheSupported" in routingMetadata.providerScores[0],
			attempts: routingMetadata.routing.map((attempt) => ({
				status: attempt.status_code,
				errorType: attempt.error_type,
				succeeded: attempt.succeeded,
				logId: attempt.logId,
			})),
			noFallback: {
				requested: routingMetadata.noFallback === true,
				headerSet: routingMetadata.xNoFallbackHeaderSet === true,
			},
			promptTokens: 12,
			uptimeAllows: true,
			promptAllows: true,
			metadata: JSON.stringify(routingMetadata),
			routing: JSON.stringify(routingMetadata.routing),
		};
	});
writeFileSync(
	`${GOLDEN_OUT}/route-recorded.json`,
	`[\n${cases.map((value) => JSON.stringify(value)).join(",\n")}\n]\n`,
);
process.stdout.write(`${cases.length} recorded rows\n`);
