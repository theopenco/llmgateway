/**
 * Admin panel role from `/user/me`. The API enforces every restriction; these
 * helpers only keep the UI from offering what a role cannot do.
 */
export type AdminRole = "admin" | "support" | "viewer";

// Pages unavailable to support: financials, and growth with its revenue and
// prospect contact details.
const STAFF_HIDDEN_PAGES = ["/", "/global-stats", "/sdk", "/growth"];

export function isStaffHiddenPage(pathname: string): boolean {
	return STAFF_HIDDEN_PAGES.some((page) =>
		page === "/"
			? pathname === "/" || pathname === ""
			: pathname === page || pathname.startsWith(`${page}/`),
	);
}

export function canWrite(role: AdminRole | null): boolean {
	return role === "admin";
}

export function canRefund(role: AdminRole | null): boolean {
	return role === "admin" || role === "support";
}
export function canReadFinancials(role: AdminRole | null): boolean {
	return role === "admin" || role === "viewer";
}
