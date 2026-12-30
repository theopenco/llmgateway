"use client";

import { useQuery } from "@tanstack/react-query";

import { useApi } from "@/lib/fetch-client";

export function useChatPlanStatus(enabled: boolean) {
	const api = useApi();
	const options = api.queryOptions("get", "/chat-plans/status");
	return useQuery({
		...options,
		enabled,
		staleTime: 30_000,
		refetchOnWindowFocus: "always",
		refetchInterval: (query) =>
			query.state.status === "error" ? 5_000 : false,
		queryFn: async (context) => {
			const status = await options.queryFn(context);
			if (
				!status?.chatPlan ||
				typeof status.chatPlanCreditsRemaining !== "string"
			) {
				throw new Error("Missing membership status");
			}
			return status;
		},
	});
}
