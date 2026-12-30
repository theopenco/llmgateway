"use client";

import { useUser } from "@/hooks/useUser";
import { usePostHog } from "@/lib/posthog";

import {
	useReportSocialSignup,
	useSocialSignup,
} from "@llmgateway/shared/use-signup-method";

/**
 * Reports social sign-ups in the browser.
 *
 * The email path captures its events inline in the signup form, but a social
 * sign-up redirects to the provider and back, so the signup page is gone by the
 * time the account exists. Better Auth sends brand-new accounts to
 * `newUserCallbackURL` with `?signup_method=<provider>` (see SocialAuthButtons);
 * this reads that param wherever the user lands and strips it so a refresh
 * can't double-count.
 *
 * Mounted at the root, so the `/user/me` lookup stays gated on the param being
 * present — otherwise every marketing pageview would pay for a session fetch.
 */
export function SignupMethodTracker() {
	const posthog = usePostHog();
	const signup = useSocialSignup();
	const lookup = useUser({ enabled: Boolean(signup) });

	// useUser already identifies the person; this only adds the events.
	useReportSocialSignup(signup, lookup, ({ method, carried }, user) => {
		posthog.capture("signup_completed", { method });
		// The home hero layout test counts `user_signed_up`, which sign-ups the
		// server redirects never reached. Keep them out of it until that test
		// ends, then retire `user_signed_up` for `signup_completed`.
		if (!carried) {
			posthog.capture("user_signed_up", {
				email: user.email,
				name: user.name,
				method,
			});
		}
	});

	return null;
}
