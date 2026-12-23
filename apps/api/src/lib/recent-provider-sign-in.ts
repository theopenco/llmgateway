import { logger, toError } from "@llmgateway/logger";

import type { Redis } from "ioredis";

/** How long a sign-in with Google or GitHub proves who is at the keyboard. */
export const PROVIDER_SIGN_IN_PROOF_MINUTES = 15;

const proofKey = (sessionId: string) =>
	`email-change:provider-sign-in:${sessionId}`;

/** Whether this auth path just authenticated somebody at Google or GitHub. */
export function isProviderSignInPath(path: string): boolean {
	return path === "/sign-in/social" || path.startsWith("/callback/");
}

/**
 * Remembers that a session came straight from the provider. The session's age
 * is no proof: a stolen session can mint a young one through the device
 * sign-in. Never fatal to the sign-in; without the note the email change asks
 * for another one.
 */
export async function rememberProviderSignIn(
	redis: Redis,
	sessionId: string,
): Promise<void> {
	try {
		await redis.set(
			proofKey(sessionId),
			"1",
			"EX",
			PROVIDER_SIGN_IN_PROOF_MINUTES * 60,
		);
	} catch (error) {
		logger.error("Failed to remember a provider sign-in", toError(error));
	}
}

export async function hasRecentProviderSignIn(
	redis: Redis,
	sessionId: string,
): Promise<boolean> {
	return (await redis.exists(proofKey(sessionId))) === 1;
}
