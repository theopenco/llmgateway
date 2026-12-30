import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";

import { hasWhiteLabelAccess } from "@llmgateway/shared/enterprise-license";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

/**
 * Admin panel roles, each keyed on an email allowlist:
 * - `admin` (`ADMIN_FULL_ACCESS_EMAILS`): full access.
 * - `support` (`ADMIN_SUPPORT_EMAILS`): restricted reads plus {@link SUPPORT_WRITE_ROUTES}, without platform financials or gateway margin and profit fields.
 * - `viewer` (`ADMIN_VIEWER_EMAILS`): read-only access, including financials.
 */
export type AdminRole = "admin" | "support" | "viewer";

function emailList(value: string | undefined): string[] {
	return (value ?? "")
		.split(",")
		.map((entry) => entry.trim().toLowerCase())
		.filter(Boolean);
}

function allowlistedRole(email: string): AdminRole | null {
	email = email.toLowerCase();
	if (emailList(process.env.ADMIN_FULL_ACCESS_EMAILS).includes(email)) {
		return "admin";
	}
	if (emailList(process.env.ADMIN_SUPPORT_EMAILS).includes(email)) {
		return "support";
	}
	if (emailList(process.env.ADMIN_VIEWER_EMAILS).includes(email)) {
		return "viewer";
	}
	return null;
}

/**
 * Whether an email is on any admin allowlist. Self-hosted sign-ups skip
 * auto-verification for these, since a verified allowlisted email grants admin.
 */
export function isAdminAllowlistedEmail(email: string): boolean {
	return allowlistedRole(email) !== null;
}

/**
 * The admin panel role for a user. Authority is keyed on the email address, so
 * an unverified one never counts — otherwise changing your email to an
 * allowlisted address would grant access.
 */
export function getAdminRole(user: {
	email: string | null | undefined;
	emailVerified: boolean;
}): AdminRole | null {
	if (!user.emailVerified || !user.email) {
		return null;
	}
	return allowlistedRole(user.email);
}

// Paths are relative to the `/admin` mount.
const SUPPORT_WRITE_ROUTES: { method: string; path: RegExp }[] = [
	{ method: "POST", path: /^\/devpass\/[^/]+\/refund$/ },
];

// Platform-wide revenue, profit and provider-cost views.
const STAFF_HIDDEN_ROUTES: RegExp[] = [
	/^\/metrics(\/.*)?$/,
	/^\/global-stats(\/.*)?$/,
	/^\/devpass\/(kpis|timeseries|payg|usage)$/,
	/^\/chat-plans\/(timeseries|usage)$/,
	/^\/sdk$/,
	/^\/provider-credentials\/spend$/,
	/^\/airside\/payouts(\/.*)?$/,
	/^\/airside\/billing-details(\/.*)?$/,
	// The change log carries landing fees, our margin.
	/^\/airside\/companies\/[^/]+\/api-activity$/,
	// Revenue, plus prospect contact details and internal notes.
	/^\/growth(\/.*)?$/,
];

// Response keys stripped for support. `routingAdjustment` is derived
// from the Airside margin, so it goes with it.
const STAFF_REDACTED_KEY =
	/margin|profit|platformFee|^kpis$|^routingAdjustment$/i;

// A subscriber's plan margin is the plan price minus usage staff already see,
// so hiding it would hide nothing.
const STAFF_VISIBLE_KEYS = new Set(["margin", "marginPct", "allTimeMargin"]);

// Customer-authored log payloads, returned verbatim: their keys are not ours.
const CUSTOMER_PAYLOAD_KEYS = new Set([
	"messages",
	"tools",
	"toolChoice",
	"toolResults",
	"responseFormat",
	"params",
	"customHeaders",
	"pluginResults",
	"errorDetails",
	"internalErrorDetails",
]);

function isStaffRedactedKey(key: string): boolean {
	return STAFF_REDACTED_KEY.test(key) && !STAFF_VISIBLE_KEYS.has(key);
}

// Full-access admins only, reads included: preserved customer payloads flagged
// by the content filter, public abuse reports, internal block notes, and the
// confidential audit reports carriers attach.
const ADMIN_ONLY_ROUTES: RegExp[] = [
	/^\/content-filter\/flagged-payloads(\/.*)?$/,
	/^\/content-filter\/child-safety-review(\/.*)?$/,
	/^\/abuse-reports(\/.*)?$/,
	/^\/organizations\/[^/]+\/(notes|unblock-preview)$/,
	/^\/sign-in-flags(\/.*)?$/,
	/^\/settings\/(blocked-address-flag|sign-in-records)$/,
	/^\/airside\/audit-reports(\/.*)?$/,
];

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function isAdminRequestAllowed(
	role: AdminRole,
	method: string,
	path: string,
): boolean {
	if (role === "admin") {
		return true;
	}
	if (ADMIN_ONLY_ROUTES.some((pattern) => pattern.test(path))) {
		return false;
	}
	const upperMethod = method.toUpperCase();
	if (READ_METHODS.has(upperMethod)) {
		return (
			role === "viewer" ||
			!STAFF_HIDDEN_ROUTES.some((pattern) => pattern.test(path))
		);
	}
	return (
		role === "support" &&
		SUPPORT_WRITE_ROUTES.some(
			(route) => route.method === upperMethod && route.path.test(path),
		)
	);
}

export function redactStaffFields(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(redactStaffFields);
	}
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value)
				.filter(([key]) => !isStaffRedactedKey(key))
				.map(([key, entry]) => [
					key,
					CUSTOMER_PAYLOAD_KEYS.has(key) ? entry : redactStaffFields(entry),
				]),
		);
	}
	return value;
}

function adminRelativePath(path: string): string {
	return path.replace(/^.*?\/admin(?=\/|$)/, "") || "/";
}

// Every sub-app mounted at `/admin` registers this middleware on `/*`, so one
// request passes through it once per sub-app; only the outermost pass acts.
const checkedRequests = new WeakSet<Request>();

function createAdminMiddleware(requireWhiteLabel: boolean) {
	return createMiddleware<ServerTypes>(async (c, next) => {
		const authUser = c.get("user");

		if (!authUser) {
			throw new HTTPException(401, { message: "Unauthorized" });
		}

		const role = getAdminRole(authUser);
		if (!role) {
			throw new HTTPException(403, { message: "Admin access required" });
		}

		if (requireWhiteLabel && !hasWhiteLabelAccess()) {
			throw new HTTPException(403, {
				message: "A valid white-label license is required",
			});
		}

		if (checkedRequests.has(c.req.raw)) {
			return await next();
		}
		checkedRequests.add(c.req.raw);

		if (
			!isAdminRequestAllowed(role, c.req.method, adminRelativePath(c.req.path))
		) {
			throw new HTTPException(403, {
				message: `The ${role} role cannot access this resource`,
			});
		}

		await next();

		if (role === "support") {
			await redactResponse(c);
		}
	});
}

async function redactResponse(c: Context<ServerTypes>) {
	const original = c.res;
	if (!original.headers.get("content-type")?.includes("application/json")) {
		return;
	}
	const text = await original.clone().text();
	if (!text) {
		return;
	}
	// Unparseable JSON throws: it cannot be redacted, so it is not sent.
	const body: unknown = JSON.parse(text);
	const headers = new Headers(original.headers);
	headers.delete("content-length");
	// Clear first: the setter would otherwise copy the stale content-length back.
	c.res = undefined;
	c.res = new Response(JSON.stringify(redactStaffFields(body)), {
		status: original.status,
		headers,
	});
}

/** Admin access without the white-label license check. */
export const adminAuthMiddleware = createAdminMiddleware(false);

export const adminMiddleware = createAdminMiddleware(true);
