import { useQueryClient } from "@tanstack/react-query";

import { useApi } from "./fetch-client";

export function useInvalidateFleet(providerCompanyId: string) {
	const api = useApi();
	const queryClient = useQueryClient();
	const company = { params: { query: { providerCompanyId } } };

	return {
		models: async () => {
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: api.queryOptions("get", "/airside/models", company)
						.queryKey,
				}),
				queryClient.invalidateQueries({
					queryKey: api.queryOptions("get", "/airside/rankings", company)
						.queryKey,
				}),
			]);
		},
		filings: () =>
			queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/airside/filings", company).queryKey,
			}),
	};
}
