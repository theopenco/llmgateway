import type { GatewayApiKey } from "@/lib/cached-queries.js";
import type { tables } from "@llmgateway/db";
import type { Env } from "hono/types";

export interface ServerTypes extends Env {
	Variables: {
		traceId?: string;
		spanId?: string;
		appGrant?: {
			apiKey: GatewayApiKey;
			project: typeof tables.project.$inferSelect;
		};
	};
}
