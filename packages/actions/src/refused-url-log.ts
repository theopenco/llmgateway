import { AsyncLocalStorage } from "node:async_hooks";

import { logger } from "@llmgateway/logger";
import { isRefusedUrlError } from "@llmgateway/shared";

interface RefusedUrlContext {
	organizationId?: string;
	/** The route or the job that uses the URL. */
	route?: string;
}

/** An error can pass more than one caller that logs it. */
const logged = new WeakSet<Error>();

const refusedUrlContext = new AsyncLocalStorage<RefusedUrlContext>();

/** Log the refusals inside `run` with this organization and route. */
export function withRefusedUrlContext<T>(
	context: RefusedUrlContext,
	run: () => T,
): T {
	return refusedUrlContext.run({ ...context }, run);
}

/** Add the organization once a request has found it. */
export function setRefusedUrlOrganization(organizationId: string): void {
	const context = refusedUrlContext.getStore();
	if (context) {
		context.organizationId = organizationId;
	}
}

/**
 * Write why a URL was refused to our own log; the caller only gets
 * `REFUSED_URL_MESSAGE`. Does nothing for any other error.
 */
export function logRefusedUrl(
	error: unknown,
	context?: RefusedUrlContext,
): void {
	if (isRefusedUrlError(error) && !logged.has(error)) {
		logged.add(error);
		logger.warn("Refused a URL", {
			...error.refusal,
			...refusedUrlContext.getStore(),
			...context,
		});
	}
}
