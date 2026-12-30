"use server";

import { cookies } from "next/headers";

import {
	ACTIVE_ORG_COOKIE,
	PLAYGROUND_KEY_COOKIE_NAME,
	PLAYGROUND_KEY_COOKIE_NAMES,
} from "@/lib/constants";

const COOKIE_NAME = "llmgateway-last-used-project";

/**
 * Server Action to set the last used project ID in cookies. With
 * `rememberOrg`, the organization also becomes the one Lounge returns to
 * when a page is opened without ?orgId.
 */
export async function setLastUsedProjectAction(
	orgId: string,
	projectId: string,
	rememberOrg = false,
): Promise<void> {
	const cookieStore = await cookies();
	const options = {
		httpOnly: true, // Secure HTTP-only cookie
		secure: process.env.NODE_ENV === "production",
		sameSite: "lax",
		maxAge: 60 * 60 * 24 * 30, // 30 days
		path: "/",
	} as const;
	cookieStore.set(`${COOKIE_NAME}-${orgId}`, projectId, options);
	if (rememberOrg) {
		cookieStore.set(ACTIVE_ORG_COOKIE, orgId, options);
	}
}

/**
 * Server Action to clear cookies that should not persist across users on
 * logout: last-used project and organization cookies and the auto-generated
 * playground API key cookies.
 */
export async function clearLastUsedProjectCookiesAction(): Promise<void> {
	const cookieStore = await cookies();

	const allCookies = cookieStore.getAll();

	for (const cookie of allCookies) {
		if (
			cookie.name.startsWith(COOKIE_NAME) ||
			cookie.name.startsWith(`${PLAYGROUND_KEY_COOKIE_NAME}_`)
		) {
			cookieStore.delete(cookie.name);
		}
	}

	for (const name of PLAYGROUND_KEY_COOKIE_NAMES) {
		cookieStore.delete(name);
	}
	cookieStore.delete(ACTIVE_ORG_COOKIE);
}
