import { useCallback } from "react";

import { useUser } from "@/hooks/useUser";

import {
	EMAIL_NOT_VERIFIED_MESSAGE,
	KEY_EMAIL_NOT_VERIFIED_MESSAGE,
} from "@llmgateway/shared/unverified-accounts";

/**
 * Words the gateway's refusal of an unverified member's key for the Lounge,
 * where nobody creates one. A verified account keeps the gateway's words, as in
 * `EmailVerificationDialog`: verifying its own address would not help. So does
 * an account that is not known yet.
 */
export function useRefusalText(): (message: string) => string {
	const unverified = useUser().user?.emailVerified === false;
	return useCallback(
		(message) =>
			message === KEY_EMAIL_NOT_VERIFIED_MESSAGE && unverified
				? EMAIL_NOT_VERIFIED_MESSAGE
				: message,
		[unverified],
	);
}
