// Log rows of the endpoints that are no chats, as the compiled `createLogEntry` and `insertLog` put them on the
// queue of a private Redis, for src/log_row_tests.blood. Values come from a fixed list with everything a caller or
// a provider can put into them, hostile things included.
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";

import { agents } from "../../scripts/export/agents.mjs";
import { logging } from "../../scripts/export/logging.mjs";

const root = new URL("../../../../", import.meta.url);
const dist = async (path) => await import(new URL(path, root).href);
const { createLogEntry } = await dist(
	"apps/gateway/dist/chat/tools/create-log-entry.js",
);
const {
	calculateDataStorageCost,
	errorFinishReasonDetails,
	insertLog,
	organizationBilledCost,
	rootModelIdFromUsedModel,
} = await dist("apps/gateway/dist/lib/logs.js");
const { customHeadersFrom } = await dist(
	"apps/gateway/dist/chat/tools/extract-custom-headers.js",
);
const { toStorableRow } = await dist("packages/shared/dist/index.js");
const { redisClient, LOG_QUEUE } = await dist("packages/cache/dist/index.js");
const { Decimal } = createRequire(
	new URL("packages/actions/package.json", root),
)("decimal.js");

let state = 0x51ed2701;
const random = () => {
	state = (state + 0x6d2b79f5) | 0;
	let t = Math.imul(state ^ (state >>> 15), 1 | state);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];
/** Mostly the first, which is the usual one. */
const often = (usual, ...others) => (random() < 0.6 ? usual : pick(others));

const HALF = "cut \ud83d";
const NUL = "a\0b";
const EMOJI = "smile \ud83d\ude00 é\u2028";
const TEXTS = ["", "hello", HALF, "\ude00 back", NUL, EMOJI, '"\\\n\u0001'];
const LONG = [
	"x".repeat(511),
	"x".repeat(512),
	"x".repeat(513),
	"x".repeat(511) + EMOJI.slice(6),
	"é".repeat(600),
	"x".repeat(446) + "\ud83d\ude00".repeat(60),
	`x${HALF}`.repeat(90),
];
const HUGE = [
	"e".repeat(10_001),
	"e".repeat(9_999) + "\ud83d\ude00tail",
	"\ud83d".repeat(10_002),
];
const JSON_VALUES = [
	null,
	[],
	{},
	{ 10: "ten", b: 1, 2: "two", a: [HALF, NUL, { [`k${NUL}`]: 1.5e-9 }] },
	[{ role: "user", content: "hi" }],
	[1e21, -0, 0.1, 123456789012345680000, 5e-324],
	true,
	"text",
];
const PROVIDERS = [
	"openai",
	"google-ai-studio",
	"google-vertex",
	"quartz",
	"alibaba",
	"aws-bedrock",
	"mistral",
	"zai",
	"custom",
	"llmgateway",
	"nobody-knows",
	"",
];
const REGIONS = ["", "", ":eu", ":us", ":eu-frankfurt", ":nowhere", ":a:b"];
const REASONS = [
	"stop",
	"length",
	"end_turn",
	"STOP",
	"OTHER",
	"content_filter",
	"llmgateway_content_filter",
	"client_error",
	"gateway_error",
	"upstream_error",
	"abort",
	"refusal",
	"sensitive",
	"canceled",
	"never heard of",
	HALF,
	"",
	null,
	undefined,
	{ type: HALF },
	["stop"],
	7,
	...LONG.slice(2),
];
const NUMBERS = [
	0, 1, 0.1, 0.2, 1e-7, 1.5e-9, 123.456, 1e21, 3, 0.30000000000000004,
];

const errorDetails = () =>
	often(
		{
			statusCode: pick([
				0, 200, 400, 401, 402, 403, 410, 429, 499, 500, 502, 599,
			]),
			statusText: pick([...TEXTS, "Bad Request"]),
			responseText: pick([...TEXTS, ...HUGE]),
		},
		null,
		undefined,
		{
			statusCode: 403,
			statusText: "Forbidden",
			responseText: pick(HUGE),
			cause: "guardrail_violation",
		},
		{
			statusCode: 400,
			statusText: "x",
			responseText: "y",
			message: { nested: pick([...HUGE, HALF]) },
			cause: pick(TEXTS),
		},
	);

function options() {
	const usedProvider = pick(PROVIDERS);
	const own = random() < 0.4;
	const name = often("some-model", "org/some-model", ...LONG, HALF, NUL);
	return {
		requestId: "request",
		project: {
			organizationId: "org",
			mode: pick(["credits", "hybrid", "api-keys"]),
		},
		apiKey: {
			id: "key",
			projectId: "project",
			...(random() < 0.2 && {
				endUserSession: { id: "session" },
				endCustomerWalletId: "wallet",
			}),
		},
		organizationProviderKeyId: own ? pick(["own", ""]) : undefined,
		usedProviderKeyId: often(undefined, "stored"),
		usedModel: often(`${usedProvider}/${name}${pick(REGIONS)}`, name, ""),
		usedModelMapping: often(name, undefined, "gemini-3.1-flash-image"),
		usedProvider,
		requestedModel: name,
		requestedProvider: often(usedProvider, undefined, ...LONG),
		messages: pick(JSON_VALUES),
		temperature: often(undefined, 0, 1.5, null),
		max_tokens: often(undefined, 10, 0.5),
		top_p: often(undefined, 0.9),
		frequency_penalty: often(undefined, -2),
		presence_penalty: often(undefined, 1e-9),
		reasoningEffort: often(undefined, "xhigh"),
		reasoningMaxTokens: often(undefined, 1024),
		effort: often(undefined, "low"),
		responseFormat: often(undefined, ...JSON_VALUES),
		tools: often(undefined, ...JSON_VALUES),
		toolChoice: often(undefined, "auto", ...JSON_VALUES),
		source: often(
			undefined,
			"",
			"https://www.llmgateway.io/playground",
			"chatbox",
			"grok-build",
			"cline",
			"nobody",
			"batch",
		),
		apiOrigin: often("embeddings", undefined, "speech"),
		customHeaders: pick([{}, {}, { team: "a", 7: "b" }]),
		debugMode: random() < 0.3,
		userAgent: often("agent/1", undefined, ...TEXTS),
		imageConfig: often(
			undefined,
			{},
			{ image_size: "512", markup: { image_url: "x" } },
			{ image_size: "0.5K", aspect_ratio: "1:1" },
			{
				moderation: "low",
				aspect_ratio: undefined,
				image_quality: null,
				frame_count: 3,
				output_compression: 50,
				image_size: "2K",
			},
			{ image_size: "", complexity: "x", frame_duration_ms: 40 },
		),
		routingMetadata: often(undefined, ...JSON_VALUES),
		rawRequest: often(
			undefined,
			...JSON_VALUES,
			{ user: "somebody" },
			{ safety_identifier: "", user: "somebody" },
			{ safety_identifier: null, user: "\ud83d\ude00".repeat(128) },
			{ safety_identifier: "é".repeat(129), user: "x" },
			{ safety_identifier: HALF },
			{ user: 7 },
		),
		rawResponse: often(undefined, ...JSON_VALUES),
		upstreamRequest: often(undefined, ...JSON_VALUES),
		upstreamResponse: often(undefined, ...JSON_VALUES),
		plugins: often(undefined, [], ["response-healing"]),
		pluginResults: often(undefined, { responseHealing: { healed: true } }),
		gatewayContentFilterResponse: often(undefined, [{ flagged: true }]),
		upstreamClientRequestId: often(undefined, "lgr_1", "", null),
	};
}

/** What an endpoint adds, in the order of the keys. */
function additions() {
	const list = [
		["id", "log"],
		["duration", pick([0, 12, 1234.5])],
		["content", pick([...TEXTS, null, undefined])],
		["reasoningContent", null],
		["finishReason", pick(REASONS)],
		["totalTokens", pick([null, "12", "0", 7, "x", undefined])],
		["promptTokens", pick([null, "5", 5, ""])],
		["completionTokens", pick([null, "6", undefined])],
		["hasError", pick([true, false, undefined])],
		["canceled", pick([false, false, false, true])],
		["errorDetails", errorDetails()],
		["cost", pick([...NUMBERS, null])],
		["dataStorageCost", pick(["0", "0.00000043", "0.1", undefined])],
		["cached", pick([false, false, false, true])],
	];
	if (random() < 0.2) {
		list.push(["billingCost", pick([...NUMBERS, null, undefined])]);
	}
	if (random() < 0.2) {
		list.push([
			"unifiedFinishReason",
			pick(["completed", "content_filter", "client_error"]),
		]);
	}
	if (random() < 0.15) {
		list.push(["errorCategory", pick([null, "billing", undefined])]);
	}
	if (random() < 0.15) {
		list.push(["inferenceLocation", pick([null, "eu"])]);
	}
	if (random() < 0.15) {
		list.push(["endCustomerWalletId", null], ["usedMode", "credits"]);
	}
	return list;
}

/** `undefined` survives JSON as a field that is missing from its pair. */
const written = (entries) =>
	entries.map(([key, value]) => (value === undefined ? [key] : [key, value]));

async function queued(row, retentionLevel) {
	const now = Date.now;
	Date.now = () => 1_798_065_577_276;
	try {
		await insertLog(row, { retentionLevel });
	} finally {
		Date.now = now;
	}
	return await redisClient.rpop(LOG_QUEUE);
}

/** Writes long runs of the same few characters as `<x*600>`, which keeps the file small. */
const packed = (text) =>
	text.replace(
		/([\s\S]{1,13}?)\1{24,}/g,
		(run, unit) => `<${unit}*${run.length / unit.length}>`,
	);

const rows = [];
for (let i = 0; i < Number(process.env.ROWS ?? 150); i++) {
	const given = options();
	const added = additions();
	const storable = random() < 0.25;
	const eu = random() < 0.15;
	const retention = pick(["retain", "retain", "none", null, undefined]);
	const build = () => {
		const row = {
			...createLogEntry(given),
			...Object.fromEntries(added),
			// The rows of the carrier, which would be read from Postgres.
			providerMarginPercent: null,
			providerDiscountPercent: null,
		};
		return storable ? toStorableRow(row) : row;
	};
	process.env.GATEWAY_REGION = eu ? "eu" : "";
	const text = await queued(build(), retention);
	rows.push({
		given: packed(
			JSON.stringify({
				options: Object.fromEntries(
					Object.entries(given).filter(([, value]) => value !== undefined),
				),
				added: written(added),
			}),
		),
		storable,
		eu,
		retains: retention === "retain",
		row: packed(text),
		cost: organizationBilledCost(JSON.parse(text)),
	});
}
process.env.GATEWAY_REGION = "";

/** The keys and their order are those of apps/gateway/src/embeddings/embeddings.ts. */
const uniform = [];
for (const [failed, retried] of [
	[false, undefined],
	[true, true],
	[true, false],
]) {
	uniform.push({
		failed,
		retried,
		row: JSON.stringify({
			usedProvider: "openai",
			routingMetadata: null,
			id: "log",
			...(!failed && { upstreamRequestId: "up" }),
			routingMetadata: { a: 1 },
			duration: 12,
			timeToFirstToken: null,
			timeToFirstReasoningToken: null,
			responseSize: 34,
			content: failed ? null : "answer",
			reasoningContent: null,
			finishReason: failed ? "upstream_error" : "stop",
			promptTokens: failed ? null : "7",
			completionTokens: null,
			totalTokens: failed ? null : "7",
			reasoningTokens: null,
			cachedTokens: null,
			hasError: failed,
			streamed: false,
			canceled: false,
			errorDetails: failed
				? {
						statusCode: 0,
						statusText: "TypeError",
						responseText: "fetch failed",
					}
				: null,
			inputCost: failed ? 0 : 1.4e-7,
			outputCost: 0,
			cachedInputCost: 0,
			requestCost: 0,
			webSearchCost: 0,
			imageInputTokens: null,
			imageOutputTokens: null,
			imageInputCost: null,
			imageOutputCost: null,
			cost: failed ? 0 : 1.4e-7,
			estimatedCost: false,
			discount: null,
			pricingTier: null,
			dataStorageCost: failed ? "0" : "0.00000007",
			cached: false,
			toolResults: null,
			...(retried !== undefined && {
				retried,
				retriedByLogId: retried ? "next" : null,
			}),
		}),
	});
}

const storage = [];
for (const retention of ["retain", "none", undefined]) {
	for (const [prompt, completion] of [
		[null, null],
		[1, null],
		[999_999, 1],
		[1_000_000, 2_000_000],
		[123_456_789, 7],
		[0.5, 0.25],
		[1e21, 3],
	]) {
		storage.push([
			prompt,
			completion,
			retention ?? null,
			calculateDataStorageCost(prompt, null, completion, null, retention),
		]);
	}
}

const reasons = [];
for (const reason of [
	"stop",
	"abort",
	"error",
	"upstream_error",
	"",
	"client_error",
]) {
	reasons.push([
		reason,
		JSON.stringify(
			errorFinishReasonDetails(reason, "openai", 200, `raw ${reason}`),
		),
	]);
}

const models = ["a/b", "a/b:c", "b", "b:c", "a/b/c:d:e", "", "a/"].map(
	(name) => [name, rootModelIdFromUsedModel(name)],
);

const headers = [
	[
		["X-LLMGateway-Team", "a"],
		["x-other", "b"],
		["x-llmgateway-app", "c"],
	],
	[
		["x-llmgateway-b", "1"],
		["x-llmgateway-a", "2"],
		["X-LLMGATEWAY-b", "3"],
	],
	[
		["x-llmgateway-", "empty"],
		["x-llmgateway-9", "nine"],
		["x-llmgateway-10", "ten"],
	],
	[],
].map((list) => [
	list,
	JSON.stringify(customHeadersFrom(new Headers(list).entries())),
]);

/** Prices, amounts and counts, and what decimal.js makes of two of them. */
const decimals = [];
const amounts = [
	"0",
	"1",
	"-1",
	"0.1",
	"0.00000043",
	"1e-7",
	"2.5e-6",
	"0.30000000000000004",
	"123456789.123456789123456789",
	"99999999999999999999",
	"99999999999999999999.5",
	"1e21",
	"5e-324",
	"-0.0050",
	"3",
	"7",
	"1000000",
	"12345678901234567890123",
];
for (let i = 0; i < 260; i++) {
	const text = () =>
		random() < 0.5
			? pick(amounts)
			: String(random() * 10 ** Math.floor(random() * 14 - 9));
	const [a, b] = [text(), text()];
	const [x, y] = [new Decimal(a), new Decimal(b)];
	const quotient = y.isZero() ? null : x.div(y);
	decimals.push([
		a,
		b,
		x.plus(y).toFixed(),
		x.minus(y).toFixed(),
		x.times(y).toFixed(),
		quotient?.toFixed() ?? null,
		x.toNumber(),
		x.comparedTo(y),
		x.toFixed(2),
		x.toDecimalPlaces(6).toFixed(),
	]);
}

writeFileSync(
	`${process.env.TESTDATA}/services-log-rows.json`,
	`${JSON.stringify({ agents, logging, rows, uniform, storage, reasons, models, headers, decimals })}\n`,
);
process.exit(0);
