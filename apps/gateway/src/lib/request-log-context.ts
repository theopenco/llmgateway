import { AsyncLocalStorage } from "node:async_hooks";

import type { ContentFilterRequestState } from "@/chat/tools/content-filter-request-state.js";

// Trusted internal forwards share their caller's state to avoid duplicate logs.
export const requestLogContext = new AsyncLocalStorage<{
	logged: boolean;
	modelChain?: { finalLogId: string; model: string };
	/** Shared by the request's content filter calls, model fallback included. */
	contentFilter?: ContentFilterRequestState;
}>();

export function markRequestLogged(logId?: string): void {
	const context = requestLogContext.getStore();
	// Retried attempts must not suppress a later admission rejection.
	if (
		context &&
		(!context.modelChain || context.modelChain.finalLogId === logId)
	) {
		context.logged = true;
	}
}
