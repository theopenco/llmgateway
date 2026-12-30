// Records what the metrics of the TypeScript gateway print after a list of things that happened, and which provider keys
// it says it holds. Run through generate.sh.
import { writeFileSync } from "node:fs";

const importPackage = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);
const {
	metricsRegistry,
	recordChatCompletionMetrics,
	registerDbPoolMetrics,
	registerMemoryMetrics,
	getMetrics,
	getMetricsContentType,
} = await importPackage("instrumentation/dist/index.js");

const pool = { total: 0, idle: 0, waiting: 0, max: 8 };
registerDbPoolMetrics(() => pool);
registerMemoryMetrics();

const events = [];
const texts = [];
const look = async () => {
	const families = (await getMetrics()).split("\n\n");
	// Only the gateway in front of this one counts what it passes on, and only Node.js has a heap and a garbage collector.
	const own = families.filter(
		(family) =>
			!/^# HELP (?:gateway_blood_forwards_total|gateway_request_body_uncollected_bytes|nodejs_\w+) /.test(
				family,
			),
	);
	const text = own
		.join("\n\n")
		.replace(/\nprocess_resident_memory_bytes\{.*/, "");
	texts.push({ after: events.length, text: `${text.trimEnd()}\n` });
};
const chat = (metrics) => {
	recordChatCompletionMetrics(metrics);
	events.push({ kind: "chat", ...metrics });
};
const add = (name, labels = {}, by = 1) => {
	metricsRegistry.getSingleMetric(name).inc(labels, by);
	events.push({ kind: "add", name, values: Object.values(labels), by });
};
const observe = (name, labels, value) => {
	metricsRegistry.getSingleMetric(name).observe(labels, value);
	events.push({ kind: "observe", name, values: Object.values(labels), value });
};
const set = (name, value) => {
	metricsRegistry.getSingleMetric(name).set(value);
	events.push({ kind: "set", name, value });
};

await look();
let seed = 7;
const next = (n) => {
	seed = (seed * 1103515245 + 12345) % 2147483648;
	return Math.floor(seed / 1024) % n;
};
const pick = (list) => list[next(list.length)];
const errors = {
	client_error: "client_error",
	upstream_error: "upstream_error",
	canceled: "canceled",
	content_filter: "content_filter",
};
for (let i = 0; i < 160; i++) {
	const finishReason = pick([
		"stop",
		"length",
		"tool_calls",
		"canceled",
		"client_error",
		"upstream_error",
		"content_filter",
		"llmgateway_content_filter",
		null,
		"",
	]);
	const unified =
		finishReason === "llmgateway_content_filter"
			? "content_filter"
			: finishReason;
	chat({
		model: pick(["a/two:eu", 'odd"\\\nname']),
		provider: pick(["a", "b"]),
		finishReason,
		streaming: next(2) === 1,
		durationMs:
			finishReason === "llmgateway_content_filter"
				? undefined
				: pick([0, 99, 100, 101, 2500, 7777, 123456, 9999999]),
		ttftMs: pick([undefined, 0, 3, 50, 51, 9999, 20000]),
		inputTokens: pick([undefined, 0, 1, 10, 11, 123456, 5000000]),
		outputTokens: pick([undefined, 0, 7, 1000]),
		reasoningTokens: pick([undefined, 0, 90]),
		cachedTokens: pick([undefined, 0, 64.5]),
		errorType: errors[unified],
		unified,
	});
	if (i === 9) {
		await look();
	}
}
for (const [result, sizes] of Object.entries({
	answered: [1, 65_536, 65_537, 1_048_576, 104_857_600],
	canceled: [77_000_000],
	refused: [104_857_601, 0],
})) {
	for (const size of sizes) {
		add("gateway_request_body_inflight_bytes", {}, size);
		observe(
			"gateway_request_body_bytes",
			{ endpoint: pick(["messages", "other"]), result },
			size,
		);
	}
}
add("gateway_request_body_inflight_bytes", {}, -65_537);
add("managed_key_selections_total", {
	strategy: "ordered",
	attempt: "initial",
});
add("managed_key_selections_total", { strategy: "rotated", attempt: "retry" });
add("managed_key_selection_degraded_total");
add(
	"content_filter_moderation_cache_total",
	{ result: "hit", input_type: "text" },
	3,
);
for (const result of ["hit", "miss", "error"]) {
	add("content_filter_moderation_cache_total", { result, input_type: "image" });
}
for (const [outcome, reason] of [
	["cached", "none"],
	["screened", "none"],
	["no_verdict", "rate_limit"],
]) {
	add("content_filter_moderation_outcome_total", {
		input_type: "image",
		outcome,
		reason,
	});
}
add("content_filter_checks_skipped_total", {
	classifier: "x",
	check: "text",
	organization_kind: "default",
});
add("gateway_requests_shed_total", { scope: "pod" });
add("gateway_requests_shed_total", { scope: "org" }, 2);
add("gateway_spend_holds_total", { result: "admitted", reason: "" });
add("gateway_spend_holds_total", { result: "rejected", reason: "balance" });
add("gateway_spend_hold_releases_total", { result: "ok" });
add("gateway_spend_holds_expired_total", {}, 4);
add("client_ip_missing_total", { service: "llmgateway-gateway-lifecycle" });
add("image_hash_images_total", { outcome: "hashed" });
add("video_hash_videos_total", { outcome: "too_large" });
add("image_hash_rows_total", { result: "written" }, 12);
set("gateway_inflight_requests", 17);
set("gateway_spend_holds_active", 3);
set("image_hash_queue_depth", 1);
await look();
Object.assign(pool, { total: 7, idle: 4, waiting: 2 });
events.push({ kind: "pool", ...pool });
await look();

const { TESTDATA } = process.env;
writeFileSync(
	`${TESTDATA}/process-metrics.json`,
	`${JSON.stringify({ contentType: getMetricsContentType(), events, texts })}\n`,
);
