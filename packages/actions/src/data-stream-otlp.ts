import { createHash } from "node:crypto";

import type { DataStreamEvent, DataStreamTarget } from "./data-streams.js";

const MAX_ACK_BYTES = 64 * 1024;

function spanFor(organizationId: string, event: DataStreamEvent) {
	const digest = createHash("sha256")
		.update(`llmgateway:trace:v1:${organizationId}:${event.id}`)
		.digest("hex");
	const endMs = Date.parse(event.timestamp);
	const duration =
		typeof event.durationMs === "number" ? Math.max(0, event.durationMs) : 0;
	const attributes: {
		key: string;
		value: Record<string, string | number | boolean>;
	}[] = [];
	function attribute(key: string, value: unknown) {
		if (typeof value === "string" && value) {
			attributes.push({ key, value: { stringValue: value.slice(0, 256) } });
		} else if (typeof value === "boolean") {
			attributes.push({ key, value: { boolValue: value } });
		} else if (typeof value === "number" && Number.isFinite(value)) {
			attributes.push({
				key,
				value:
					key === "llmgateway.cost" || !Number.isSafeInteger(value)
						? { doubleValue: value }
						: { intValue: String(value) },
			});
		}
	}
	attribute("llmgateway.log.id", event.id);
	attribute("llmgateway.request.id", event.requestId);
	attribute("llmgateway.project.id", event.projectId);
	attribute("llmgateway.api_key.id", event.apiKeyId);
	attribute("llmgateway.test", event.test);
	attribute("gen_ai.request.model", event.requestedModel);
	attribute("gen_ai.response.model", event.usedModel);
	attribute("gen_ai.provider.name", event.usedProvider);
	attribute("gen_ai.usage.input_tokens", event.promptTokens);
	attribute("gen_ai.usage.output_tokens", event.completionTokens);
	attribute("gen_ai.usage.cache_read.input_tokens", event.cachedTokens);
	attribute("gen_ai.usage.reasoning.output_tokens", event.reasoningTokens);
	attribute("llmgateway.total_tokens", event.totalTokens);
	attribute("llmgateway.cost", event.cost);
	attribute("llmgateway.time_to_first_token_ms", event.timeToFirstTokenMs);
	attribute(
		"llmgateway.finish_reason",
		event.unifiedFinishReason ?? event.finishReason,
	);
	attribute("llmgateway.cached", event.cached);
	attribute("llmgateway.streamed", event.streamed);
	attribute("error.type", event.errorCategory);
	return {
		traceId: digest.slice(0, 32),
		spanId: digest.slice(32, 48),
		flags: 1,
		name: event.test ? "llmgateway.test" : "llmgateway.request",
		kind: 3,
		startTimeUnixNano: String(BigInt(endMs - duration) * 1_000_000n),
		endTimeUnixNano: String(BigInt(endMs) * 1_000_000n),
		status: { code: event.hasError ? 2 : 1 },
		attributes,
	};
}

export function otlpTraceRequest(
	stream: DataStreamTarget,
	events: DataStreamEvent[],
) {
	return {
		resourceSpans: [
			{
				resource: {
					attributes: [
						{ key: "service.name", value: { stringValue: "llmgateway" } },
						{
							key: "llmgateway.organization.id",
							value: { stringValue: stream.organizationId },
						},
					],
				},
				scopeSpans: [
					{
						scope: { name: "llmgateway.data_streams" },
						spans: events.map((event) => spanFor(stream.organizationId, event)),
					},
				],
			},
		],
	};
}

export async function readOtlpAcknowledgement(
	response: Response,
	signal: AbortSignal,
): Promise<"accepted" | "rejected" | "oversized"> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		await response.body?.pipeTo(
			new WritableStream<Uint8Array>({
				write(chunk) {
					size += chunk.byteLength;
					if (size > MAX_ACK_BYTES) {
						throw new Error("Oversized OTLP response");
					}
					chunks.push(chunk);
				},
			}),
			{ signal },
		);
	} catch (error) {
		if (size > MAX_ACK_BYTES) {
			return "oversized";
		}
		throw error;
	}
	const ack: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	if (!ack || typeof ack !== "object" || Array.isArray(ack)) {
		throw new Error("Invalid OTLP response");
	}
	if (!("partialSuccess" in ack)) {
		if (
			Object.keys(ack).length !== 0 &&
			response.headers
				.get("content-type")
				?.split(";")[0]
				.trim()
				.toLowerCase() !== "application/json"
		) {
			throw new Error("Invalid OTLP response");
		}
		return "accepted";
	}
	const partial = ack.partialSuccess;
	if (!partial || typeof partial !== "object" || Array.isArray(partial)) {
		throw new Error("Invalid OTLP response");
	}
	const count = "rejectedSpans" in partial ? partial.rejectedSpans : 0;
	if (
		!(typeof count === "number" || typeof count === "string") ||
		!/^\d+$/.test(String(count))
	) {
		throw new Error("Invalid OTLP response");
	}
	return Number(count) === 0 ? "accepted" : "rejected";
}
