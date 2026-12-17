import type { Env } from "hono/types";

export interface ServerTypes extends Env {
	Bindings: {
		onDecisionUsage?: (model: string, usage: unknown) => void;
	};
	Variables: {
		traceId?: string;
		spanId?: string;
	};
}
