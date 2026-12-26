// Answers of the platform's API to the tools about usage, by the name of the tool. The comparison of the gateways plays them too.
const scope = { type: "member", projectId: "p1", userId: "u1" };
const metrics = {
	requestCount: 12,
	errorCount: 1,
	cacheCount: 0,
	inputTokens: 1500,
	outputTokens: 2500,
	totalTokens: 4000,
	reasoningTokens: 0,
	cachedTokens: 30,
	costUsd: 0.0123,
	dataStorageCostUsd: 1e-7,
	creditsCostUsd: 0.01,
	byokCostUsd: 0.0023,
	discountSavingsUsd: 0,
};
const report = {
	scope,
	from: "2026-01-01",
	to: "2026-01-31",
	timezone: "UTC",
	currency: "USD",
	updatedAt: null,
};
const coverage = {
	requestCount: 12,
	totalRequestCount: 12,
	complete: true,
	hidden: "left out",
};
const ranked = { name: 'An "é" model', id: "m", ...metrics };

export default {
	"get-account": {
		creditsBalanceUsd: null,
		user: { id: "u1", name: null, email: "left out" },
		organization: { id: "o1", name: "Org", kind: "default" },
		project: { id: "p1", name: "Project" },
		role: "developer",
		usageScope: scope,
		apiKey: {
			id: "k1",
			name: "Key",
			usageUsd: 1.5,
			usageLimitUsd: null,
			periodUsageUsd: 0,
			periodUsageLimitUsd: 100,
			periodStartedAt: null,
			expiresAt: "2027-01-01T00:00:00.000Z",
		},
	},
	"get-usage": {
		...report,
		granularity: "day",
		totals: metrics,
		series: [{ date: "2026-01-01", ...metrics }],
		mostUsedProvider: null,
		mostUsedModel: ranked,
		mostUsedApp: null,
		appUsageCoverage: coverage,
	},
	"get-usage-breakdown": {
		...report,
		groupBy: "model",
		sortBy: "requests",
		rows: [ranked, ranked],
		pagination: { limit: 10, offset: 0, hasMore: false },
		coverage,
	},
};
