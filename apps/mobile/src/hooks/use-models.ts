import { api } from "@/api/client";

import { expandVirtualModels, getVirtualAliasName } from "@llmgateway/models";

import type { CatalogModel } from "@/lib/models";

function withAliases(data: { models: CatalogModel[] }) {
	return {
		...data,
		models: expandVirtualModels(data.models, getVirtualAliasName),
	};
}

/** The live catalogue. A "latest" name is listed beside the version it follows. */
export function useModels({ enabled }: { enabled?: boolean } = {}) {
	return api.useQuery(
		"get",
		"/internal/models",
		{},
		{ staleTime: 300_000, enabled, select: withAliases },
	);
}
