// Golden cases for gateway.route, produced by the compiled TypeScript: route-catalogue.json,
// route-decisions.json, route-scores.json and route-credentials.json. Run through generate.sh.
import { readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";

const root = new URL("../../../../", import.meta.url);
const NOW = Date.parse("2026-12-23T22:39:36Z");
const OCTOBER = Date.parse("2026-10-10T00:00:00Z");
const LATER = Date.parse("2027-05-01T00:00:00Z");
const BASE = "http://127.0.0.1:14999";
const KEY = process.env.LLM_OPENAI_API_KEY;
process.env.NODE_ENV = "production";
process.env.GATEWAY_API_KEY_HASH_SECRET = "llmgateway-dev-api-key-hash-secret";
process.env.LLM_OPENAI_BASE_URL = BASE;
process.env.LOG_LEVEL = "error";

// rowToMetrics is module-private; export the compiled function itself instead of copying it.
registerHooks({
	load(url, context, next) {
		const loaded = next(url, context);
		return url.endsWith("/db/dist/provider-metrics-history.js")
			? { ...loaded, source: `${loaded.source}\nexport { rowToMetrics };\n` }
			: loaded;
	},
});
const load = async (path) => await import(new URL(path, root).href);
const { rowToMetrics } = await load(
	"packages/db/dist/provider-metrics-history.js",
);
const { metricsKey } = await load("packages/db/dist/provider-metrics.js");
const { models } = await load("packages/models/dist/index.js");
const { getApiKeyFingerprint } = await load(
	"packages/shared/dist/api-key-hash.js",
);
const { resolveRoutingConfig, buildProviderPriorityDefaults } = await load(
	"packages/shared/dist/routing-config.js",
);
const { getProviderEndpoint } = await load(
	"packages/actions/dist/get-provider-endpoint.js",
);
const { getCheapestFromAvailableProviders } = await load(
	"packages/actions/dist/get-cheapest-from-available-providers.js",
);
const tools = "apps/gateway/dist/chat/tools/";
const { parseModelInput } = await load(`${tools}parse-model-input.js`);
const { resolveModelInfo } = await load(`${tools}resolve-model-info.js`);
const { getProviderEnv } = await load(`${tools}get-provider-env.js`);
const { buildRoutingAttempt } = await load(`${tools}build-routing-attempt.js`);
const { formatUsedModelForDisplay } = await load(
	"apps/gateway/dist/lib/model-response-id.js",
);
const { withRoutingAttempts, getNoFallbackRoutingMetadata } = await load(
	"apps/gateway/dist/lib/routing-metadata.js",
);
const { buildOpenAIErrorBody } = await load(
	"apps/gateway/dist/lib/error-response.js",
);

const catalogue = JSON.parse(
	readFileSync(new URL("apps/gateway-blood/catalogue.json", root), "utf8"),
);
const HASH = getApiKeyFingerprint(KEY);

const RealDate = Date;
function withClock(now, run) {
	globalThis.Date = class extends RealDate {
		constructor(...args) {
			super(...(args.length ? args : [now]));
		}
	};
	try {
		return run();
	} finally {
		globalThis.Date = RealDate;
	}
}

/** What TypeScript resolves `model` to, or the error it answers. */
function resolve(model, now) {
	try {
		return withClock(now, () => {
			const parsed = parseModelInput(model);
			const { modelInfo, requestedProvider } = resolveModelInfo(
				parsed.requestedModel,
				parsed.requestedProvider,
			);
			const mapping = modelInfo.providers.find(
				(p) => p.providerId === requestedProvider,
			);
			return {
				modelId: modelInfo.id,
				provider: requestedProvider ?? null,
				externalId: mapping?.externalId,
				label: formatUsedModelForDisplay(
					requestedProvider,
					modelInfo.id,
					parsed.customProviderName,
					parsed.requestedRegion ?? mapping?.region,
				),
			};
		});
	} catch (error) {
		if (!error.status) {
			throw error;
		}
		const { error: body } = buildOpenAIErrorBody({
			message: error.message,
			status: error.status,
		});
		return {
			status: error.status,
			message: body.message,
			type: body.type,
			code: body.code,
		};
	}
}

const nativeLabels = catalogue.models.flatMap((m) =>
	m.providers.filter((p) => p.native).map((p) => `${p.providerId}/${m.id}`),
);

function endpoint(provider, modelId, externalId, stream) {
	return getProviderEndpoint(
		provider,
		undefined,
		externalId,
		undefined,
		stream,
		false,
		false,
		undefined,
		0,
		false,
		undefined,
		false,
		modelId,
	);
}

/** `why` is the reason the Blood gateway gives when it defers; TypeScript has no equivalent. */
function decision(model, nowMs, why) {
	const typescript = resolve(model, nowMs);
	const result = { model, nowMs };
	if (typescript.status) {
		result.error = typescript;
	} else if (typescript.label === model && nativeLabels.includes(model)) {
		const { provider, modelId, externalId } = typescript;
		result.native = {
			...typescript,
			url: endpoint(provider, modelId, externalId, true),
			hash: HASH,
		};
	}
	if (why && !(typescript.status && why === "BareModel")) {
		result.why = why;
	}
	return result;
}

// Column names in the order the captured SQL selects them.
const metricsSql = JSON.parse(
	readFileSync(
		new URL("apps/gateway-blood/testdata/captured/queries.json", root),
		"utf8",
	),
).find((q) => q.sql.includes('as "n_total"')).sql;
const COLUMNS = [
	"modelId",
	"providerId",
	...Array.from(metricsSql.matchAll(/as "(\w+)"/g), (m) => m[1]),
];
const SUMS = [
	"LogsCount",
	"ClientErrorsCount",
	"GatewayErrorsCount",
	"UpstreamErrorsCount",
	"TotalOutputTokens",
	"TotalDuration",
	"TotalTimeToFirstToken",
	"TotalTimeToFirstReasoningToken",
	"TimeToFirstTokenCount",
	"TimeToFirstReasoningTokenCount",
];
function metricsRow(modelId, providerId, slices) {
	const named = { modelId, providerId, region: null };
	for (const slice of ["total", "flex", "priority"]) {
		const [requests = 0, ...sums] = slices[slice] ?? [];
		named[`n_${slice}`] = String(requests);
		SUMS.forEach((sum, i) => {
			named[`w_${slice}_${sum}`] = String(sums[i] ?? 0);
		});
	}
	return COLUMNS.map((column) => named[column]);
}

const routingConfig = resolveRoutingConfig(
	null,
	buildProviderPriorityDefaults(),
	"default",
);

async function scoreCase(input) {
	const { label, percent, rows, stream, explores, attempts } = input;
	const { noFallback, promptTokens } = input;
	const [provider, modelId] = label.split("/");
	const definition = models.find((m) => m.id === modelId);
	const mapping = definition.providers.find((p) => p.providerId === provider);
	const key = metricsKey(modelId, provider, null);
	const metricsMap = new Map();
	for (const row of rows) {
		const named = Object.fromEntries(COLUMNS.map((name, i) => [name, row[i]]));
		if (named.modelId === modelId && named.providerId === provider) {
			const metrics = rowToMetrics(named, undefined);
			if (metrics) {
				metricsMap.set(key, metrics);
			}
		}
	}
	process.env.EXPLORATION_RATE = explores ? "1" : "0";
	const weighted = await getCheapestFromAvailableProviders(
		[mapping],
		definition,
		{
			metricsMap,
			preferredRoutes: undefined,
			isStreaming: stream,
			promptTokens,
			session: false,
			routingConfig,
			organizationId: "test-org-id",
			providerDiscountResolver: async () => percent,
			providerRoutingScoreMultiplierResolver: async () => "0",
		},
	);
	// Mirrors chat.ts, which builds this object inline.
	const metadata = {
		availableProviders: [provider],
		selectedProvider: provider,
		selectionReason: "direct-provider-specified",
		providerScores: weighted.metadata.providerScores,
		...getNoFallbackRoutingMetadata(noFallback.requested, noFallback.headerSet),
		usedApiKeyHash: HASH,
		usedCredentialSource: "platform",
	};
	const routing = attempts.map((attempt) =>
		buildRoutingAttempt(
			provider,
			modelId,
			attempt.status,
			attempt.errorType,
			attempt.succeeded,
			{
				region: undefined,
				apiKeyHash: HASH,
				credentialSource: "platform",
				logId: attempt.logId,
			},
		),
	);
	const uptime = metricsMap.get(key)?.uptime;
	const isLow =
		uptime !== undefined &&
		uptime < routingConfig.retry.lowUptimeFallbackThreshold;
	return {
		...input,
		uptimeAllows: noFallback.requested || !isLow,
		promptAllows: promptTokens < routingConfig.thresholds.cachePromptTokens,
		metadata: JSON.stringify(withRoutingAttempts(metadata, routing)),
		routing: JSON.stringify(routing),
	};
}

const PERCENTS = [
	"0",
	"0.10",
	"0.25",
	"0.3333",
	"0.055",
	"1",
	"1.5",
	"-0.2",
	"0.123456789",
];
const ok = (logId) => ({
	status: 200,
	errorType: "none",
	succeeded: true,
	logId,
});
const failed = (status, errorType, logId) => ({
	status,
	errorType,
	succeeded: false,
	logId,
});
const ATTEMPTS = [
	[ok("59PuQOjUDbgnNZgKHtni")],
	[failed(500, "upstream_error", "a1"), ok("a2")],
	[failed(400, "client_error", "b1")],
	[
		failed(500, "upstream_error", "c1"),
		failed(503, "upstream_error", "c2"),
		ok("c3"),
	],
	[],
];
const NO_FALLBACK = [
	{ requested: false, headerSet: false },
	{ requested: true, headerSet: true },
	{ requested: false, headerSet: true },
];

function rowSets(modelId, provider) {
	const openai = (total, flex, priority) =>
		metricsRow(modelId, provider, { total, flex, priority });
	const unhealthyAzure = metricsRow(modelId, "azure", {
		total: [100, 400, 0, 0, 200, 40000, 800000],
	});
	return [
		[],
		[openai([100, 400, 0, 0, 0, 40000, 800000, 90000, 0, 200, 0])],
		[openai([100, 400, 0, 0, 0, 40000, 800000])],
		[openai([100, 400, 3, 1, 12, 41234, 812345, 90001, 0, 211, 0])],
		[openai([100, 400, 0, 0, 30, 41234, 812345, 90001, 70001, 211, 33])],
		// Exactly 90% uptime, then just below.
		[openai([100, 1000, 0, 50, 50, 41234, 812345, 90001, 0, 211, 0])],
		[openai([100, 1000, 0, 51, 50, 41234, 812345, 90001, 0, 211, 0])],
		// Nothing but failures, nothing but client errors.
		[openai([10, 10, 0, 0, 10, 0, 5000])],
		[openai([10, 10, 10, 0, 0, 5, 5000])],
		[openai([10, 10, 25, 0, 0, 5, 5000])],
		[openai([0, 0])],
		[openai([3, 3, 0, 0, 0, 0, 1000])],
		[unhealthyAzure],
		[
			unhealthyAzure,
			openai(
				[100, 400, 0, 0, 40, 40000, 800000, 90000, 0, 200, 0],
				[30, 100, 0, 0, 30, 10000, 500000, 40000, 0, 60, 0],
				[10, 40, 0, 0, 5, 3000, 9000, 1000, 0, 30, 0],
			),
		],
		[
			openai(
				[40, 40, 0, 0, 0, 100, 100],
				[30, 30, 0, 0, 0, 300, 90],
				[10, 10, 0, 0, 0, 0, 10],
			),
		],
		[
			metricsRow("other-model", "openai", {
				total: [100, 400, 0, 0, 200, 40000, 800000],
			}),
		],
	];
}

const testdata = (name) => `${process.env.GOLDEN_OUT}/${name}`;
const writeCases = (path, cases) =>
	writeFileSync(
		path,
		`[\n${cases.map((value) => JSON.stringify(value)).join(",\n")}\n]\n`,
	);

function goldenDecisions() {
	const cases = [];
	for (const label of nativeLabels) {
		for (const now of [OCTOBER, NOW, LATER]) {
			cases.push(decision(label, now));
			cases.push(decision(label.split("/")[1], now, "BareModel"));
		}
	}
	const retired = models
		.find((m) => m.id === "gpt-4o-mini")
		.providers[0].deactivatedAt.getTime();
	cases.push(
		decision("openai/gpt-4o-mini", retired),
		decision("openai/gpt-4o-mini", retired + 1),
	);
	const errors = [
		"openai/nope",
		"nope",
		"",
		"nope:eu",
		"openai/",
		"openai/a/b",
		'openai/é"\\',
		"openai/GPT-4o-mini",
		"openai/claude-sonnet-4-6",
		"anthropic/gpt-4o",
		"llmgateway/gpt-4o",
		"openai/auto",
		"openai/gpt-4",
		"gpt-4",
	];
	cases.push(...errors.map((model) => decision(model, NOW)));
	const deferred = {
		"OpenAI/gpt-4o-mini": "CustomProvider",
		" openai/gpt-4o-mini": "CustomProvider",
		"mine/llama": "CustomProvider",
		"custom/mine/llama": "CustomProvider",
		"/gpt-4o": "CustomProvider",
		"openai/gpt-5": "NotNative",
		"azure/gpt-4o-mini": "NotNative",
		"deepinfra/mistral-nemo": "NotNative",
		"alibaba/qwen-max": "NotNative",
		"llmgateway/auto": "NotNative",
		"alibaba/qwen-max:singapore": "Location",
		"openai/gpt-4o-mini:eu": "Location",
		auto: "GatewayModel",
		smart: "GatewayModel",
		custom: "GatewayModel",
		"dynamic/support": "DynamicRoute",
		"dynamic/Not Valid": "DynamicRoute",
		"jev-latest": "Alias",
		"typesafe/jev-latest": "Alias",
		"openai/gpt-realtime-2025-08-28": "Alias",
	};
	for (const [model, why] of Object.entries(deferred)) {
		cases.push(decision(model, NOW, why));
	}
	cases.push(decision("openai/gpt-4", OCTOBER, "NotNative"));
	return cases;
}

function goldenCredentials() {
	const served = [
		{ key: KEY, base: undefined },
		{ key: `  ${KEY}\n`, base: undefined },
		{ key: KEY, base: BASE },
		{ key: KEY, base: `${BASE}/` },
		{ key: KEY, base: " https://one.example , https://two.example" },
		{ key: KEY, base: " , https://two.example" },
		{ key: KEY, base: "," },
		{ key: KEY, base: "" },
	].map(({ key, base }) => {
		process.env.LLM_OPENAI_API_KEY = key;
		if (base === undefined) {
			delete process.env.LLM_OPENAI_BASE_URL;
		} else {
			process.env.LLM_OPENAI_BASE_URL = base;
		}
		const { token } = getProviderEnv("openai", {
			selectionScope: "gpt-4o-mini",
		});
		return {
			env: { LLM_OPENAI_API_KEY: key, LLM_OPENAI_BASE_URL: base },
			token,
			hash: getApiKeyFingerprint(token),
			url: endpoint("openai", "gpt-4o-mini", "gpt-4o-mini", false),
		};
	});
	const deferred = [
		{},
		{ LLM_OPENAI_API_KEY: "" },
		{ LLM_OPENAI_API_KEY: " " },
		{ LLM_OPENAI_API_KEY: "sk-é" },
		{ LLM_OPENAI_API_KEY: `${KEY},second` },
		{ LLM_OPENAI_API_KEY: `${KEY},` },
		{ LLM_OPENAI_API_KEY: KEY, LLM_OPENAI_API_KEY__ENTERPRISE: "sk-other" },
		{ LLM_OPENAI_API_KEY: KEY, LLM_OPENAI_API_KEY__PLANS: "sk-other" },
		{
			LLM_OPENAI_API_KEY: KEY,
			LLM_OPENAI_BASE_URL__PLANS: "https://plans.example",
		},
		{ LLM_OPENAI_API_KEY: KEY, GATEWAY_REGION: "eu" },
	].map((env) => ({ env }));
	return [...served, ...deferred];
}

async function goldenScores() {
	const cases = [];
	const seen = new Set();
	const scored = nativeLabels.filter((label) => {
		const [provider] = label.split("/");
		const first = !seen.has(provider);
		seen.add(provider);
		return first || provider === "openai";
	});
	for (const label of scored) {
		const [provider, modelId] = label.split("/");
		for (const rows of rowSets(modelId, provider)) {
			for (const stream of [false, true]) {
				const i = cases.length;
				cases.push(
					await scoreCase({
						label,
						rows,
						stream,
						percent: PERCENTS[i % PERCENTS.length],
						explores: i % 5 === 4,
						attempts: ATTEMPTS[i % 3 ? 0 : (i / 3) % ATTEMPTS.length],
						noFallback: NO_FALLBACK[i % 4 ? 0 : (i / 4) % NO_FALLBACK.length],
						promptTokens: i % 2 ? 12 : 4999,
					}),
				);
			}
		}
	}
	return cases;
}

const referenced = new Set([
	...nativeLabels.map((label) => label.split("/")[1]),
	"auto",
	"smart",
	"custom",
	"gpt-4",
	"gpt-5",
	"claude-sonnet-4-6",
	"qwen-max",
	"mistral-nemo",
]);
writeFileSync(
	testdata("route-catalogue.json"),
	`${JSON.stringify({ ...catalogue, models: catalogue.models.filter((m) => referenced.has(m.id)) })}\n`,
);
const decisions = goldenDecisions();
const scores = await goldenScores();
const credentials = goldenCredentials();
writeCases(testdata("route-decisions.json"), decisions);
writeCases(testdata("route-scores.json"), scores);
writeCases(testdata("route-credentials.json"), credentials);
console.log(
	`${decisions.length} decisions, ${scores.length} scores, ${credentials.length} credentials`,
);
process.exit(0);
