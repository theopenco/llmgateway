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
 * Audience of an org-scoped alert: limit, data stream and provider key alerts
 * always go to owners and admins; compliance alerts follow the organization's
 * configured audience.
 */
export function orgAlertAudience(
	type: string,
	complianceAudience: AlertAudience | null | undefined,
): AlertAudience | null {
	return type === "org_limit" ||
		type === "data_stream" ||
		type === "provider_key_errors"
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
