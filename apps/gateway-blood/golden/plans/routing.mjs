// Goldens for gateway.routing: what the compiled TypeScript makes of a project's routing settings, whole, partly set or odd.
//   WT=… TESTDATA=… node golden/plans/routing.mjs
import { writeFileSync } from "node:fs";

const { TESTDATA, WT } = process.env;
const { resolveRoutingConfig, routingHistoryCacheKey } = await import(
	`${WT}/packages/shared/dist/routing-config.js`
);

let state = 41;
const below = (n) => {
	state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
	return Math.floor((state / 2_147_483_648) * n);
};
const pick = (list) => list[below(list.length)];
const AMOUNTS = [0, 0.075, 0.5, 1, 7, 95, 100, 250, null];
const WHOLE = [0, 1, 2, 5, 30, 90, 120, 121, 5_000, 90.7, -3, null];
const TIMES = [0, -5, 999, 1_000, 600_000, 600_001, 1_300_000, 1_500_001, null];
const FLAGS = [true, false, null];
const GROUPS = {
	weights: Object.fromEntries(
		["price", "imagePrice", "uptime", "throughput", "latency", "cache"].map(
			(name) => [name, AMOUNTS],
		),
	),
	thresholds: Object.fromEntries(
		[
			"cachePromptTokens",
			"cacheHitRate",
			"cacheOutputRatio",
			"uptimePenalty",
			"defaultUptime",
			"defaultLatency",
			"defaultThroughput",
			"explorationRate",
		].map((name) => [name, AMOUNTS]),
	),
	retry: {
		maxRetries: [0, 1, 2, 10, null],
		lowUptimeFallbackThreshold: AMOUNTS,
	},
	timeouts: { gatewayMs: TIMES, streamingMs: TIMES, plainMs: TIMES },
	history: {
		...{ windowMinutes: WHOLE, tier1Minutes: WHOLE, tier2Minutes: WHOLE },
		...{ tier1Weight: AMOUNTS, tier2Weight: AMOUNTS, tier3Weight: WHOLE },
	},
	sticky: {
		enabled: FLAGS,
		ttlSeconds: WHOLE,
		uptimeThreshold: AMOUNTS,
		scoreMargin: WHOLE,
	},
	session: { enabled: FLAGS, ttlSeconds: WHOLE, uptimeThreshold: WHOLE },
	providerPriorities: { openai: AMOUNTS, unheard: AMOUNTS },
};
const cases = Array.from({ length: 300 }, (_, index) => {
	const overrides = { enabled: index % 17 !== 5 };
	for (const [name, fields] of Object.entries(GROUPS)) {
		overrides[name] =
			below(3) === 0
				? null
				: Object.fromEntries(
						Object.entries(fields)
							.filter(() => below(3) > 0)
							.map(([key, values]) => [key, pick(values)]),
					);
	}
	const found = resolveRoutingConfig(overrides, { openai: 1 });
	const { weights, thresholds, retry, timeouts, sticky, session } = found;
	const row = [
		...[
			"id",
			"project",
			overrides.enabled,
			overrides.weights,
			overrides.thresholds,
			overrides.retry,
		],
		...[
			overrides.timeouts,
			overrides.history,
			overrides.sticky,
			overrides.session,
			overrides.providerPriorities,
		],
		...["2026-01-01 00:00:00", "2026-01-01 00:00:00"],
	];
	return {
		row,
		says: [
			...[
				weights.price,
				weights.imagePrice,
				weights.uptime,
				weights.throughput,
				weights.latency,
				weights.cache,
			],
			...[
				thresholds.cachePromptTokens,
				thresholds.cacheHitRate,
				thresholds.cacheOutputRatio,
				thresholds.uptimePenalty,
			],
			...[
				thresholds.defaultUptime,
				thresholds.defaultLatency,
				thresholds.defaultThroughput,
				thresholds.explorationRate,
			],
			...[retry.maxRetries, retry.lowUptimeFallbackThreshold],
			...[
				timeouts.gatewayMs ?? 0,
				timeouts.streamingMs ?? 0,
				timeouts.plainMs ?? 0,
			],
			...[
				Number(sticky.enabled),
				sticky.ttlSeconds,
				sticky.uptimeThreshold,
				sticky.scoreMargin,
			],
			...[Number(session.enabled), session.ttlSeconds, session.uptimeThreshold],
			...[
				found.providerPriorities.openai,
				found.providerPriorities.unheard ?? 1,
			],
			...[
				found.cachePricingOverrides.cacheHitRate,
				found.cachePricingOverrides.cacheOutputRatio,
			].map((fixed) => Number(fixed !== undefined)),
		],
		history: routingHistoryCacheKey(found.history),
	};
});
writeFileSync(`${TESTDATA}/routing-settings.json`, JSON.stringify(cases));
console.log(`plans: ${cases.length} routing settings`);
