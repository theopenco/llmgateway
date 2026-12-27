import { useCallback } from "react";

import { useUser } from "@/hooks/useUser";

import {
	EMAIL_NOT_VERIFIED_MESSAGE,
	KEY_EMAIL_NOT_VERIFIED_MESSAGE,
} from "@llmgateway/shared/unverified-accounts";

/**
 * Words the gateway's refusal of an unverified member's key for the Lounge,
 * where nobody creates one. A verified account keeps the gateway's words, as in
 * `EmailVerificationDialog`: verifying its own address would not help.
 */
export function useRefusalText(): (message: string) => string {
	const verified = !!useUser().user?.emailVerified;
	return useCallback(
		(message) =>
			message === KEY_EMAIL_NOT_VERIFIED_MESSAGE && !verified
				? EMAIL_NOT_VERIFIED_MESSAGE
				: message,
		[verified],
	);
}
