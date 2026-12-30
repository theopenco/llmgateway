import { AsyncLocalStorage } from "node:async_hooks";

// Trusted internal forwards share their caller's state to avoid duplicate logs.
export const requestLogContext = new AsyncLocalStorage<{
	logged: boolean;
	openAIModerationFailureLevel?: "warn" | "error";
	modelChain?: { finalLogId: string; model: string };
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
