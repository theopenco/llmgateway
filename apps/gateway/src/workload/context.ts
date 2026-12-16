import { AsyncLocalStorage } from "node:async_hooks";

import type { ApiKey, InferSelectModel, tables } from "@llmgateway/db";

export const WORKLOAD_TOKEN_PREFIX = "wi_";

// Never register a workload credential as a normal key. Only an admitted
// inference request can resolve it, including its limiter and rejection logger.
export const workloadContext = new AsyncLocalStorage<{
	token: string;
	key: ApiKey;
	rules: InferSelectModel<typeof tables.apiKeyIamRule>[];
}>();
