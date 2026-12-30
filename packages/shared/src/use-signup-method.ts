"use client";

import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import {
	parseSignupMethod,
	SIGNUP_CARRIED_PARAM,
	SIGNUP_METHOD_PARAM,
} from "./signup-method.js";

import type { SocialSignupMethod } from "./signup-method.js";

export interface SocialSignup {
	method: SocialSignupMethod;
	/** A server redirect passed the marker on; see `carrySignupMethod`. */
	carried: boolean;
}

/**
 * The social sign-up the visitor just came back from, or null. Held in state
 * because a client redirect can drop the marker before the user has loaded.
 */
export function useSocialSignup(): SocialSignup | null {
	const searchParams = useSearchParams();
	const method = parseSignupMethod(searchParams.get(SIGNUP_METHOD_PARAM));
	const carried = searchParams.has(SIGNUP_CARRIED_PARAM);
	const [signup, setSignup] = useState<SocialSignup | null>(
		method && { method, carried },
	);
	if (method && !signup) {
		setSignup({ method, carried });
	}
	return signup;
}

/**
 * Calls `report` once with the social sign-up and its user, then removes the
 * marker so a reload or a shared link cannot count again. It goes for a signed
 * out visitor too, or a login that returns to this URL would count as a sign-up.
 */
export function useReportSocialSignup<User>(
	signup: SocialSignup | null,
	{
		user,
		isLoading,
		error,
	}: { user: User | null; isLoading: boolean; error: unknown },
	report: (signup: SocialSignup, user: User) => void,
) {
	const settled = useRef(false);

	useEffect(() => {
		if (!signup || isLoading || settled.current) {
			return;
		}
		// Any other failed lookup says nothing about the visitor: keep the marker
		// for the next lookup or a reload.
		if (!user && !isSignedOut(error)) {
			return;
		}
		settled.current = true;
		if (user) {
			report(signup, user);
		}
		clearMarker();
	}, [signup, user, isLoading, error, report]);
}

/** The typed client throws the response body, and the API's 401 has only this. */
function isSignedOut(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"message" in error &&
		error.message === "Unauthorized"
	);
}

function clearMarker() {
	const url = new URL(window.location.href);
	if (!url.searchParams.has(SIGNUP_METHOD_PARAM)) {
		return;
	}
	url.searchParams.delete(SIGNUP_METHOD_PARAM);
	url.searchParams.delete(SIGNUP_CARRIED_PARAM);
	// null, not history.state: Next only syncs useSearchParams for a state
	// without its own marker.
	window.history.replaceState(
		null,
		"",
		`${url.pathname}${url.search}${url.hash}`,
	);
}
