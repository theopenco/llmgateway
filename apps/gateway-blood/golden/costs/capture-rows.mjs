// Drives the private TypeScript gateway through scripted upstream answers and records every log row
// it pushes, next to the request that caused it, for golden-rows.mjs.
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const { WT, BENCH_ROOT, GATEWAY_PORT, REDIS_PORT } = process.env;
const Redis = createRequire(`${WT}/packages/cache/package.json`)(
	"ioredis",
).Redis;
const redis = new Redis(Number(REDIS_PORT));
const usage = (p, c, extra = {}) => ({
	prompt_tokens: p,
	completion_tokens: c,
	total_tokens: p + c,
	...extra,
});
const details = (cached, reasoning) => ({
	prompt_tokens_details: { cached_tokens: cached },
	completion_tokens_details: { reasoning_tokens: reasoning },
});
const long = "Lorem ipsum “dolor” 😀\n\t".repeat(300);
const cases = [
	{ name: "plain", s: { usage: usage(27, 16, details(0, 0)) } },
	{ name: "bare-model", model: "gpt-4o-mini", s: { usage: usage(27, 16) } },
	{ name: "cached", s: { usage: usage(2000, 300, details(1536, 0)) } },
	{
		name: "cached-reasoning",
		model: "openai/gpt-4o",
		s: { usage: usage(12345, 678, details(1024, 64)) },
	},
	{
		name: "gpt-4.1",
		model: "openai/gpt-4.1",
		s: { usage: usage(123457, 9999, details(1024, 0)) },
	},
	{
		name: "params",
		body: {
			temperature: 0.7,
			top_p: 0.95,
			max_tokens: 100,
			frequency_penalty: 0.1,
			presence_penalty: -0.5,
		},
		s: { usage: usage(27, 16) },
	},
	{
		name: "params-odd",
		body: {
			temperature: 0,
			top_p: 1,
			max_tokens: 100.5,
			frequency_penalty: 0,
			presence_penalty: 1e-7,
		},
		s: { usage: usage(27, 16) },
	},
	{
		name: "unicode",
		prompt: 'héllo 😀 \u2028 \u0001 "q" \\ /',
		s: {
			parts: ["é", "😀", '"quoted"\\\n', "\u0000\u001f\u007f\u2028"],
			usage: usage(9, 8),
		},
	},
	{ name: "long", s: { parts: [long, long], usage: usage(9, 60000) } },
	{ name: "no-usage", s: {} },
	{ name: "zero-usage", s: { usage: usage(0, 0) } },
	{
		name: "no-completion",
		s: {
			usage: { prompt_tokens: 27, completion_tokens: 0, total_tokens: 27 },
		},
	},
	{
		name: "no-total",
		s: { usage: { prompt_tokens: 27, completion_tokens: 16 } },
	},
	{
		name: "zero-prompt",
		s: { usage: { prompt_tokens: 0, completion_tokens: 5 } },
	},
	{ name: "prompt-only", s: { usage: { prompt_tokens: 27 } } },
	{ name: "completion-only", s: { usage: { completion_tokens: 5 } } },
	{ name: "total-only", s: { usage: { total_tokens: 99 } } },
	{
		name: "cached-only",
		s: { usage: { prompt_tokens: 27, ...details(9, 3) } },
	},
	{
		name: "empty-reasoning",
		s: { parts: [""], usage: { prompt_tokens: 27, ...details(0, 5) } },
	},
	{ name: "length", s: { finish: "length", usage: usage(27, 16) } },
	{ name: "filter", s: { finish: "content_filter", usage: usage(27, 16) } },
	{ name: "odd-finish", s: { finish: "something", usage: usage(27, 16) } },
	{
		name: "agent",
		headers: { "user-agent": 'my "agent"/1.0' },
		s: { usage: usage(27, 16) },
	},
	{ name: "empty", s: { parts: [""], usage: usage(27, 0) } },
	{ name: "error-finish", s: { finish: "error", usage: usage(27, 16) } },
	{ name: "abort-finish", s: { finish: "abort", usage: usage(27, 16) } },
	{ name: "error-no-usage", s: { finish: "error" } },
	{ name: "error-zero-usage", s: { finish: "error", usage: usage(0, 0) } },
	{ name: "abort-empty", s: { finish: "abort", parts: [""] } },
	{ name: "empty-no-usage", s: { parts: [""] } },
	{ name: "killed", s: { kill: true }, streamOnly: true },
	{ name: "killed-empty", s: { kill: true, parts: [""] }, streamOnly: true },
	{
		name: "unfinished-reasoning",
		s: {
			finish: null,
			parts: [""],
			usage: { prompt_tokens: 27, ...details(0, 5) },
		},
		streamOnly: true,
	},
	{
		name: "unfinished-total-only",
		s: { finish: null, usage: { total_tokens: 99 } },
		streamOnly: true,
	},
	{
		name: "no-finish",
		s: { finish: null, usage: usage(27, 16) },
		streamOnly: true,
	},
	{
		name: "no-done",
		s: { noDone: true, usage: usage(27, 16) },
		streamOnly: true,
	},
	{
		name: "canceled",
		s: {
			parts: Array.from({ length: 200 }, (_, i) => ` w${i}`),
			gap: 10,
			usage: usage(27, 16),
		},
		streamOnly: true,
		abortAfter: 250,
	},
	{ name: "status-400", s: { status: 400 } },
	{ name: "status-500", s: { status: 500 } },
];
const out = [];
for (const retention of ["retain", "none"]) {
	for (const stream of [false, true]) {
		for (const c of cases) {
			if (c.streamOnly && !stream) {
				continue;
			}
			await redis.del("log_queue_production");
			const controller = new AbortController();
			const body = {
				model: c.model ?? "openai/gpt-4o-mini",
				messages: [
					{ role: "system", content: "You are concise." },
					{
						role: "user",
						content: `${c.prompt ?? "Say hello."} @@${JSON.stringify(c.s)}`,
					},
				],
				...(stream && { stream: true }),
				...c.body,
			};
			let response = "";
			let status = 0;
			if (c.abortAfter) {
				setTimeout(() => controller.abort(), c.abortAfter);
			}
			try {
				const res = await fetch(
					`http://127.0.0.1:${GATEWAY_PORT}/v1/chat/completions`,
					{
						method: "POST",
						signal: controller.signal,
						headers: {
							"content-type": "application/json",
							authorization: `Bearer ${retention === "retain" ? "test-token" : "test-token-no-retention"}`,
							...c.headers,
						},
						body: JSON.stringify(body),
					},
				);
				status = res.status;
				response = await res.text();
			} catch (error) {
				response = String(error);
			}
			let rows = [];
			for (let i = 0; i < 100 && rows.length === 0; i++) {
				await new Promise((resolve) => setTimeout(resolve, 30));
				rows = await redis.lrange("log_queue_production", 0, -1);
			}
			out.push({
				name: c.name,
				retention,
				stream,
				status,
				scenario: c.s,
				request: body,
				response,
				rows,
			});
		}
	}
}
writeFileSync(
	`${BENCH_ROOT}/golden/costs-capture.json`,
	JSON.stringify(out, null, "\t"),
);
for (const o of out) {
	console.log(
		o.name,
		o.retention,
		o.stream,
		o.status,
		o.rows.length,
		o.rows[0]?.length,
	);
}
redis.disconnect();
