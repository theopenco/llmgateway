"use client";

import {
	useQueryClient,
	type QueryClient,
	useQuery,
} from "@tanstack/react-query";
import { useCallback, useEffect } from "react";

import { useApi } from "@/lib/fetch-client";

// Usage is debited about a second after its request ends, and later under
// load, so the balances are read again until the debit has landed.
export const CREDITS_SETTLE_DELAYS_MS = [1_000, 3_000, 8_000];

export function useCreditChanges(
	organizationId: string | null | undefined,
	updatedAt: string | null | undefined,
	path: "/chat-plans/status" | "/orgs",
) {
	const api = useApi();
	const queryClient = useQueryClient();
	const enabled = Boolean(organizationId && updatedAt);
	const options = api.queryOptions("get", "/orgs/{id}/credit-changes", {
		params: {
			path: { id: organizationId ?? "" },
			query: { since: updatedAt ?? "" },
		},
	});
	const { data, dataUpdatedAt, isError, errorUpdatedAt } = useQuery({
		...options,
		enabled,
		gcTime: 0,
		queryFn: async (context) => {
			const update = await options.queryFn(context);
			if (typeof update?.changed !== "boolean") {
				throw new Error("Missing credit change status");
			}
			return update;
		},
		refetchOnWindowFocus: "always",
		refetchInterval: (query) => {
			if (query.state.status === "error") {
				return 30_000;
			}
			return query.state.data?.polling ? 5_000 : 1_000;
		},
	});

	useEffect(() => {
		if (enabled && (isError || data?.changed)) {
			void queryClient.invalidateQueries(
				{ queryKey: api.queryOptions("get", path).queryKey },
				{ cancelRefetch: false },
			);
		}
	}, [
		api,
		queryClient,
		path,
		enabled,
		data,
		dataUpdatedAt,
		isError,
		errorUpdatedAt,
	]);
}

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
						void queryClient.invalidateQueries(
							{ queryKey: api.queryOptions("get", path).queryKey },
							{ cancelRefetch: false },
						);
					}
				}, delay),
			),
		);
	}, [queryClient, api]);
}
