export type OrganizationRole =
	"owner" | "admin" | "project_admin" | "developer";

export function isOrganizationAdmin(role: string | undefined): boolean {
	return role === "owner" || role === "admin";
}

export function isProjectScopedRole(role: string | undefined): boolean {
	return role === "project_admin" || role === "developer";
}

export function canManageProject(role: string | undefined): boolean {
	return isOrganizationAdmin(role) || role === "project_admin";
}

/**
 * Lowest organization role that receives an alert. Each level implies every
 * higher one: "admin" means owners and admins, "member" means everyone.
 */
export const alertAudiences = ["owner", "admin", "member"] as const;

export type AlertAudience = (typeof alertAudiences)[number];

/**
 * Audience of an org-scoped alert: limit alerts always go to owners and
 * admins; compliance alerts follow the organization's configured audience.
 */
export function orgAlertAudience(
	type: string,
	complianceAudience: AlertAudience | null | undefined,
): AlertAudience | null {
	return type === "org_limit" || type === "data_stream"
		? "admin"
		: (complianceAudience ?? null);
}

export function isInAlertAudience(
	role: string | undefined,
	audience: AlertAudience,
): boolean {
	switch (audience) {
		case "owner":
			return role === "owner";
		case "admin":
			return isOrganizationAdmin(role);
		case "member":
			return isOrganizationAdmin(role) || isProjectScopedRole(role);
	}
}

/** Authority recorded when an API key is deactivated (`api_key.deactivated_by_role`). */
export type ApiKeyDeactivatorRole = "admin" | "project_admin";

const apiKeyDeactivatorRank: Record<ApiKeyDeactivatorRole, number> = {
	project_admin: 1,
	admin: 2,
};

/**
 * Authority a member's deactivation records: organization owners/admins lock
 * the key to their level, project admins to theirs. Developers record none, so
 * any member who can manage the key may undo it.
 */
export function apiKeyDeactivatorRole(
	role: string | undefined,
): ApiKeyDeactivatorRole | null {
	if (isOrganizationAdmin(role)) {
		return "admin";
	}
	return role === "project_admin" ? "project_admin" : null;
}

/** The stronger of two recorded deactivations, so a re-deactivation never weakens the lock. */
export function strongerApiKeyDeactivatorRole(
	current: ApiKeyDeactivatorRole | null,
	next: ApiKeyDeactivatorRole | null,
): ApiKeyDeactivatorRole | null {
	const currentRank = current ? apiKeyDeactivatorRank[current] : 0;
	const nextRank = next ? apiKeyDeactivatorRank[next] : 0;
	return nextRank > currentRank ? next : current;
}

/** Whether a member with `role` may reactivate a key deactivated at `deactivatedByRole`. */
export function canReactivateApiKey(
	role: string | undefined,
	deactivatedByRole: ApiKeyDeactivatorRole | null,
): boolean {
	switch (deactivatedByRole) {
		case "admin":
			return isOrganizationAdmin(role);
		case "project_admin":
			return canManageProject(role);
		case null:
			return true;
	}
}
