import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import { useUser } from "@/hooks/useUser";
import { useApi } from "@/lib/fetch-client";

import {
	EMAIL_NOT_VERIFIED_MESSAGE,
	KEY_EMAIL_NOT_VERIFIED_MESSAGE,
} from "@llmgateway/shared/unverified-accounts";

/**
 * Words the gateway's refusal of an unverified member's key for the Lounge,
 * where nobody creates one. A verified account keeps the gateway's words, as in
 * `EmailVerificationDialog`: verifying its own address would not help. So does
 * an account that is not known yet.
 *
 * A request can outlast the render that started it, so its handler reads the
 * account as it is when the refusal arrives.
 */
export function useRefusalText(): (message: string) => string {
	const { data } = useUser();
	const queryClient = useQueryClient();
	const api = useApi();
	return useCallback(
		(message) => {
			const { queryKey } = api.queryOptions("get", "/user/me", {});
			const latest = queryClient.getQueryData<typeof data>(queryKey) ?? data;
			return message === KEY_EMAIL_NOT_VERIFIED_MESSAGE &&
				latest?.user.emailVerified === false
				? EMAIL_NOT_VERIFIED_MESSAGE
				: message;
		},
		[api, data, queryClient],
	);
}
