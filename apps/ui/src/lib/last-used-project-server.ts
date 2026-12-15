import { cookies } from "next/headers";

import {
	isValidCookieId,
	lastUsedProjectCookieName,
} from "@/lib/last-used-project-cookie";

/**
 * Get the last used project ID from cookies (server-side)
 */
export async function getLastUsedProjectId(
	orgId: string,
): Promise<string | null> {
	if (!isValidCookieId(orgId)) {
		return null;
	}
	const cookieStore = await cookies();
	const value = cookieStore.get(lastUsedProjectCookieName(orgId))?.value;
	return isValidCookieId(value) ? value : null;
}
