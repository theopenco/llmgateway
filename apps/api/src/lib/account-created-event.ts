import { posthog } from "@/posthog.js";

import { logger } from "@llmgateway/logger";

/** Counts a new account. The user already exists, so this must never throw. */
export function captureAccountCreated(
	userId: string,
	properties: { method: string; app: string; country?: string },
) {
	try {
		posthog.capture({
			distinctId: userId,
			event: "account_created",
			properties,
		});
	} catch (error) {
		logger.warn("Failed to capture account_created", { userId, error });
	}
}
