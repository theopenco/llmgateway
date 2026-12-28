import { logger, toError } from "@llmgateway/logger";

import type { Redis } from "ioredis";

/** How long a sign-in with Google or GitHub proves who is at the keyboard. */
export const PROVIDER_SIGN_IN_PROOF_MINUTES = 15;

const proofKey = (sessionId: string) =>
	`email-change:sign-in-provider:${sessionId}`;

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
	providerId: string,
): Promise<void> {
	try {
		await redis.set(
			proofKey(sessionId),
			providerId,
			"EX",
			PROVIDER_SIGN_IN_PROOF_MINUTES * 60,
		);
	} catch (error) {
		logger.error("Failed to remember a provider sign-in", toError(error));
	}
}

/** The provider the session came from in the last minutes, or null. */
export async function getRecentSignInProvider(
	redis: Redis,
	sessionId: string,
): Promise<string | null> {
	return await redis.get(proofKey(sessionId));
}
