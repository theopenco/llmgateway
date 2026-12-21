"use client";

import { useEffect, useRef } from "react";

import { useUser } from "@/hooks/useUser";

import { usePostHog } from "@llmgateway/shared/posthog-lazy";
import {
	clearSignupMethod,
	useSignupMethod,
} from "@llmgateway/shared/use-signup-method";

/**
 * Reports social sign-ups wherever the new account lands: OAuth leaves the
 * signup page before it can capture anything (see SocialAuthButtons).
 */
export function SignupMethodTracker() {
	const posthog = usePostHog();
	const signupMethod = useSignupMethod();
	const { user } = useUser({ enabled: Boolean(signupMethod) });
	const tracked = useRef(false);

	useEffect(() => {
		if (!signupMethod || !user || tracked.current) {
			return;
		}
		tracked.current = true;
		posthog.capture("signup_completed", { method: signupMethod });
		clearSignupMethod();
	}, [signupMethod, user, posthog]);

	return null;
}
