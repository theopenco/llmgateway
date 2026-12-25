import { logger, toError } from "@llmgateway/logger";

import type { ServerTypes } from "@/vars.js";
import type { Context, Next } from "hono";
import type { ServerResponse } from "node:http";

/**
 * Cancels the body of a response whose client is already gone, so that its
 * writer finishes instead of waiting for a reader.
 */
export async function abandonedResponseMiddleware(
	c: Context<ServerTypes>,
	next: Next,
): Promise<void> {
	await next();
	const { outgoing } = (c.env ?? {}) as { outgoing?: ServerResponse };
	// Checked first: touching the body of a served response slows it down.
	if (!outgoing?.destroyed && !outgoing?.closed) {
		return;
	}
	const body = c.res.body;
	if (body && !body.locked) {
		body.cancel().catch((error: unknown) => {
			logger.warn("Failed to cancel an abandoned response", toError(error));
		});
	}
}
