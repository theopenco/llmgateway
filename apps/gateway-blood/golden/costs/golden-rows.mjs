// Turns log rows (capture-rows.mjs and testdata/captured/log-rows.jsonl) into golden cases for
// gateway.log_entry: the inputs the Blood gateway has, and the exact row TypeScript pushed.
// Ids, times and the failure text are read back from the row; counts, costs and sizes are not.
import { readFileSync, writeFileSync } from "node:fs";

const { WT, BENCH_ROOT, GOLDEN_OUT } = process.env;
const { estimateChatMessageTokens } = await import(
	`${WT}/packages/shared/dist/token-estimate.js`
);
const { getUnifiedFinishReason } = await import(
	`${WT}/apps/gateway/dist/lib/logs.js`
);
const { models, providers } = await import(
	`${WT}/packages/models/dist/index.js`
);

const quote = (model) => {
	const m = models
		.find((x) => x.id === model)
		.providers.find((p) => p.providerId === "openai");
	return [
		m.inputPrice,
		m.outputPrice,
		m.cachedInputPrice ?? null,
		m.requestPrice ?? null,
		m.maxOutput ?? null,
		m.contextSize ?? null,
	];
};
const cases = [];
const add = (name, { request, content, usage, finish, text }) => {
	const row = JSON.parse(text);
	cases.push({
		name,
		streamed: row.streamed,
		canceled: row.canceled,
		retain: row.organizationId === "test-org-id",
		messages: JSON.stringify(request.messages),
		promptText: request.messages.map((m) => m.content).join("\n"),
		promptEstimate: estimateChatMessageTokens(request.messages),
		content,
		quote: quote(row.usedModelMapping),
		usage: [
			usage?.prompt_tokens ?? null,
			usage?.completion_tokens ?? null,
			usage?.total_tokens ?? null,
			usage?.completion_tokens_details?.reasoning_tokens ?? null,
			usage?.prompt_tokens_details?.cached_tokens ?? null,
		],
		// `[DONE]` without a finish reason counts as "stop".
		finish: finish ?? "stop",
		ending: !row.streamed
			? "whole"
			: !finish
				? "unfinished"
				: ["error", "abort"].includes(finish)
					? "failed"
					: "finished",
		params: [
			request.temperature ?? null,
			request.max_tokens ?? null,
			request.top_p ?? null,
			request.frequency_penalty ?? null,
			request.presence_penalty ?? null,
		],
		requestedModel: request.model,
		requestedProvider: request.model.includes("/")
			? request.model.split("/")[0]
			: null,
		routing: JSON.stringify(row.routingMetadata),
		failure: row.errorDetails,
		row: text,
	});
};

for (const o of JSON.parse(
	readFileSync(`${BENCH_ROOT}/golden/costs-capture.json`, "utf8"),
)) {
	// An upstream error status leaves a row of another shape.
	if (o.scenario.status) {
		continue;
	}
	const row = JSON.parse(o.rows[0]);
	const parts = o.scenario.parts ?? ["Hello", " world"];
	const content =
		o.name === "canceled"
			? parts.join("").slice(0, row.responseSize)
			: parts.join("");
	add(`${o.name} ${o.retention}`, {
		request: o.request,
		content,
		usage: row.canceled || o.scenario.kill ? undefined : o.scenario.usage,
		finish:
			row.canceled || o.scenario.kill
				? null
				: o.scenario.finish === undefined
					? "stop"
					: o.scenario.finish,
		text: o.rows[0],
	});
	if (!o.stream) {
		const sent = o.response && JSON.parse(o.response);
		console.assert(sent, o.name);
	}
}
for (const [index, text] of readFileSync(
	`${WT}/apps/gateway-blood/testdata/captured/log-rows.jsonl`,
	"utf8",
)
	.split("\n")
	.filter(Boolean)
	.entries()) {
	const row = JSON.parse(text);
	add(`fixture ${index}`, {
		request: { model: "openai/gpt-4o-mini", messages: row.messages },
		content:
			"The quick brown fox jumps over the lazy dog while the gateway counts every single token",
		usage: {
			prompt_tokens: 27,
			completion_tokens: 16,
			total_tokens: 43,
			prompt_tokens_details: { cached_tokens: 0 },
			completion_tokens_details: { reasoning_tokens: 0 },
		},
		finish: "stop",
		text,
	});
}

const reasons = [
	"",
	"canceled",
	"abort",
	"error",
	"network_error",
	"timeout",
	"upstream_error",
	"gateway_error",
	"client_error",
	"llmgateway_content_filter",
	"refusal",
	"model_context_window_exceeded",
	"schema_enforcement_failed",
	"stop",
	"STOP",
	"stop_sequence",
	"end_turn",
	"max_tokens",
	"MAX_TOKENS",
	"length",
	"model_length",
	"incomplete",
	"tool_use",
	"tool_calls",
	"content_filter",
	"sensitive",
	"SAFETY",
	"PROHIBITED_CONTENT",
	"RECITATION",
	"BLOCKLIST",
	"SPII",
	"LANGUAGE",
	"IMAGE_SAFETY",
	"IMAGE_PROHIBITED_CONTENT",
	"IMAGE_RECITATION",
	"MALFORMED_FUNCTION_CALL",
	"UNEXPECTED_TOOL_CALL",
	"MALFORMED_RESPONSE",
	"OTHER",
	"NO_IMAGE",
	"IMAGE_OTHER",
	"eos",
];
const unified = providers.flatMap((p) =>
	reasons.map((reason) => [p.id, reason, getUnifiedFinishReason(reason, p.id)]),
);
writeFileSync(
	`${GOLDEN_OUT}/costs-rows.json`,
	`{"rows":[\n${cases.map((c) => JSON.stringify(c)).join(",\n")}\n],"reasons":${JSON.stringify(unified)}}\n`,
);
console.log({ rows: cases.length, reasons: unified.length });
process.exit(0);
