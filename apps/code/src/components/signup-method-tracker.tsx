"use client";

import { useUser } from "@/hooks/useUser";

import { usePostHog } from "@llmgateway/shared/posthog-lazy";
import {
	useReportSocialSignup,
	useSocialSignup,
} from "@llmgateway/shared/use-signup-method";

/**
 * Reports social sign-ups wherever the new account lands, inside the dashboard
 * or not. DashboardShell reads the same marker for `user_signed_up` and the ads
 * conversion but leaves removing it to this.
 */
export function SignupMethodTracker() {
	const posthog = usePostHog();
	const signup = useSocialSignup();
	const lookup = useUser({ enabled: Boolean(signup) });

	useReportSocialSignup(signup, lookup, ({ method }) => {
		posthog.capture("signup_completed", { method });
	});

	return null;
}
