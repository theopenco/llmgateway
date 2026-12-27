// Records what the metrics of the TypeScript gateway print after a list of things that happened, and which provider keys
// it says it holds. Run through generate.sh.
import { writeFileSync } from "node:fs";

const importPackage = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);
const {
	metricsRegistry,
	recordChatCompletionMetrics,
	registerDbPoolMetrics,
	getMetrics,
	getMetricsContentType,
} = await importPackage("instrumentation/dist/index.js");

const pool = { total: 0, idle: 0, waiting: 0, max: 8 };
registerDbPoolMetrics(() => pool);

const events = [];
const texts = [];
const look = async () => {
	const families = (await getMetrics()).split("\n\n");
	// Only the gateway in front of this one counts what it passes on.
	const own = families.filter(
		(family) => !family.startsWith("# HELP gateway_blood_forwards_total "),
	);
	texts.push({ after: events.length, text: own.join("\n\n") });
};
const chat = (metrics) => {
	recordChatCompletionMetrics(metrics);
	events.push({ kind: "chat", ...metrics });
};
const add = (name, labels = {}, by = 1) => {
	metricsRegistry.getSingleMetric(name).inc(labels, by);
	events.push({ kind: "add", name, values: Object.values(labels), by });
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
add("managed_key_selections_total", {
	strategy: "ordered",
	attempt: "initial",
});
add("managed_key_selections_total", { strategy: "rotated", attempt: "retry" });
add("managed_key_selection_degraded_total");
add("content_filter_moderation_cache_total", { result: "hit" }, 3);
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
