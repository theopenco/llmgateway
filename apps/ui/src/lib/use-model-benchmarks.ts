"use client";

import { useApi } from "@/lib/fetch-client";
import { gateProviderStats } from "@/lib/provider-stats";

export function useModelBenchmarks(modelId: string) {
	const api = useApi();

	return api.useQuery(
		"get",
		"/internal/models/{modelId}/benchmarks",
		{ params: { path: { modelId } } },
		{
			staleTime: 30_000,
			refetchInterval: 60_000,
			select: (data) => ({
				...data,
				providers: data.providers.map((p) => {
					const gated = gateProviderStats({
						logsCount: p.requestCount,
						uptime: p.uptime,
						throughput: p.tokensPerSecond,
						avgTimeToFirstToken: p.avgTimeToFirstToken,
						timeToFirstTokenCount: p.ttftCount,
					});
					return {
						...p,
						uptime: gated.uptime,
						errorRate: gated.uptime === null ? null : p.errorRate,
						tokensPerSecond: gated.throughput,
						avgTimeToFirstToken: gated.avgTimeToFirstToken,
					};
				}),
			}),
		},
	);
}
