import { isOrganizationAdmin } from "./organization-roles.js";

interface OrganizationMembership {
	id: string;
	role?: string;
	credits?: string | null;
}

/**
 * The organization to use when a personal plan has nothing left: a funded one
 * the member administers, or a membership whose balance is hidden from them.
 */
export function findFallbackOrganization<T extends OrganizationMembership>(
	organizations: readonly T[],
): T | undefined {
	return (
		organizations.find(
			(organization) =>
				isOrganizationAdmin(organization.role) &&
				Number(organization.credits) > 0,
		) ??
		organizations.find(
			(organization) => !isOrganizationAdmin(organization.role),
		)
	);
}
