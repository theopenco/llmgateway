// Loaded into the TypeScript gateway with `--import`: its exporter hands every batch of spans to the stand-in collector
// at SPAN_COLLECTOR instead of Google's gRPC service. All that made the spans, sampling and batching included, stays as it is.
import { createRequire } from "node:module";
import http from "node:http";

const { TraceExporter } = createRequire(
	`${process.env.PARITY_WORKTREE}/packages/instrumentation/package.json`,
)("@google-cloud/opentelemetry-cloud-trace-exporter");
const target = new URL(process.env.SPAN_COLLECTOR);
const { request } = http;

TraceExporter.prototype._batchWriteSpans = async (batch) =>
	await new Promise((resolve) => {
		const sent = request(
			{
				...{ hostname: target.hostname, port: target.port, method: "POST" },
				path: `/v2/${batch.name}/traces:batchWrite`,
				headers: { "x-opentelemetry-outgoing-request": "1" },
			},
			(res) => {
				res.resume();
				res.on("end", () => resolve({ code: 0 }));
			},
		);
		sent.on("error", (error) => resolve({ code: 1, error }));
		sent.end(JSON.stringify(batch));
	});
