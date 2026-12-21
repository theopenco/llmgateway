"use client";

import { useSearchParams } from "next/navigation";
import { useState } from "react";

import { parseSignupMethod, SIGNUP_METHOD_PARAM } from "./signup-method.js";

import type { SocialSignupMethod } from "./signup-method.js";

/**
 * The provider a social sign-up just came back from. Held in state because a
 * client redirect can drop the parameter before the user has loaded.
 */
export function useSignupMethod(): SocialSignupMethod | null {
	const param = parseSignupMethod(useSearchParams().get(SIGNUP_METHOD_PARAM));
	const [method, setMethod] = useState(param);
	if (param && param !== method) {
		setMethod(param);
	}
	return param ?? method;
}

/** Removes the marker so a reload or a shared link cannot count again. */
export function clearSignupMethod() {
	const url = new URL(window.location.href);
	if (!url.searchParams.has(SIGNUP_METHOD_PARAM)) {
		return;
	}
	url.searchParams.delete(SIGNUP_METHOD_PARAM);
	// null, not history.state: Next only syncs useSearchParams for a state
	// without its own marker.
	window.history.replaceState(
		null,
		"",
		`${url.pathname}${url.search}${url.hash}`,
	);
}
