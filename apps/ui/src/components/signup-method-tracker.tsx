"use client";

import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";

import { useUser } from "@/hooks/useUser";
import { usePostHog } from "@/lib/posthog";

import {
	clearSignupMethod,
	useSignupMethod,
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
	const pathname = usePathname();
	const signupMethod = useSignupMethod();
	const { user } = useUser({ enabled: Boolean(signupMethod) });
	const tracked = useRef(false);

	useEffect(() => {
		if (!signupMethod || !user || tracked.current) {
			return;
		}
		tracked.current = true;

		// useUser already identifies the person; this only adds the events.
		posthog.capture("signup_completed", { method: signupMethod });
		// The home hero layout test counts `user_signed_up`, which sign-ups sent
		// through /dashboard never reached. Keep them out of it until that test
		// ends, then retire `user_signed_up` for `signup_completed`.
		if (!/^\/(?:dashboard|onboarding)(?:\/|$)/.test(pathname)) {
			posthog.capture("user_signed_up", {
				email: user.email,
				name: user.name,
				method: signupMethod,
			});
		}
		clearSignupMethod();
	}, [signupMethod, user, posthog, pathname]);

	return null;
}
