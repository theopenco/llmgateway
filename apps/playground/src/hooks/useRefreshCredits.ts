"use client";

import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import { useApi } from "@/lib/fetch-client";

// Usage is debited about a second after its request ends, and later under
// load, so the balances are read again until the debit has landed.
export const CREDITS_SETTLE_DELAYS_MS = [1_000, 3_000, 8_000];

const scheduled = new WeakMap<QueryClient, ReturnType<typeof setTimeout>[]>();

/** Call the returned function after billed usage to refresh sidebar balances. */
export function useRefreshCredits() {
	const queryClient = useQueryClient();
	const api = useApi();

	return useCallback(() => {
		scheduled.get(queryClient)?.forEach(clearTimeout);
		scheduled.set(
			queryClient,
			CREDITS_SETTLE_DELAYS_MS.map((delay) =>
				setTimeout(() => {
					for (const path of ["/orgs", "/chat-plans/status"] as const) {
						void queryClient.invalidateQueries({
							queryKey: api.queryOptions("get", path).queryKey,
						});
					}
				}, delay),
			),
		);
	}, [queryClient, api]);
}
