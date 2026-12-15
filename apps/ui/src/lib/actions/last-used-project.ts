"use server";

import { cookies } from "next/headers";

import {
	isValidCookieId,
	LAST_USED_PROJECT_COOKIE,
	lastUsedProjectCookieName,
} from "@/lib/last-used-project-cookie";

/**
 * Server Action to set the last used project ID in cookies.
 * Invalid IDs are ignored so malformed input cannot produce an invalid
 * Set-Cookie header (which would surface as a 500).
 */
export async function setLastUsedProjectAction(
	orgId: string,
	projectId: string,
): Promise<void> {
	if (!isValidCookieId(orgId) || !isValidCookieId(projectId)) {
		return;
	}
	const cookieStore = await cookies();
	cookieStore.set(lastUsedProjectCookieName(orgId), projectId, {
		httpOnly: true, // Secure HTTP-only cookie
		secure: process.env.NODE_ENV === "production",
		sameSite: "lax",
		maxAge: 60 * 60 * 24 * 30, // 30 days
		path: "/",
	});
}

/**
 * Server Action to clear all last used project cookies on logout
 */
export async function clearLastUsedProjectCookiesAction(): Promise<void> {
	const cookieStore = await cookies();

	// Get all cookies to find and delete the last-used-project ones
	const allCookies = cookieStore.getAll();

	for (const cookie of allCookies) {
		if (cookie.name.startsWith(LAST_USED_PROJECT_COOKIE)) {
			cookieStore.delete(cookie.name);
		}
	}
}
