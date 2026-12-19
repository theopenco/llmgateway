"use client";

import { useQuery } from "@tanstack/react-query";

import { useApi } from "@/lib/fetch-client";

import { isOrganizationAdmin } from "@llmgateway/shared/organization-roles";

import type { Organization } from "@/lib/types";

export function useOrganizations({ enabled = true, live = false } = {}) {
	const api = useApi();
	const options = api.queryOptions("get", "/orgs", {
		params: { query: { includeChat: "true" } },
	});
	return useQuery({
		...options,
		enabled,
		...(live
			? {
					retryOnMount: false,
					staleTime: 30_000,
					refetchOnWindowFocus: "always" as const,
				}
			: {}),
		refetchInterval: (query) =>
			live && query.state.status === "error" ? 5_000 : false,
		queryFn: async (context) => {
			const data = await options.queryFn(context);
			if (!Array.isArray(data?.organizations)) {
				throw new Error("Missing organization balances");
			}
			return data;
		},
	});
}

export function useLiveOrganization(initial: Organization | null) {
	const enabled = isOrganizationAdmin(initial?.role);
	const { data } = useOrganizations({ enabled, live: true });
	if (!enabled || !data) {
		return initial;
	}
	return data.organizations.find((org) => org.id === initial?.id) ?? null;
}

export function useOrganization() {
	const { data, isLoading, isError, error } = useOrganizations();
	const organizations = data?.organizations ?? [];
	const organization: Organization | null =
		organizations.find((o) => o.kind === "chat") ?? organizations[0] ?? null;
	return { organization, isLoading, isError, error };
}
