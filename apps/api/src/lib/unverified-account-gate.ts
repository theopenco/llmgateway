import { HTTPException } from "hono/http-exception";
import { matchedRoutes } from "hono/route";

import { getSignInProtection } from "@/auth/sign-in-protection-settings.js";

import { db, isCompanyAccount, isOrgOwnerEmailVerified } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	EMAIL_NOT_VERIFIED_CODE,
	EMAIL_NOT_VERIFIED_MESSAGE,
	KEY_EMAIL_NOT_VERIFIED_MESSAGE,
	unverifiedActionVerdict,
} from "@llmgateway/shared/unverified-accounts";

import type { Context } from "hono";

interface AccountVerification {
	id: string;
	emailVerified: boolean;
	createdAt: Date | string;
}

/** 403 rendered with the stable `code` clients act on (see `app.onError`). */
export class EmailNotVerifiedError extends HTTPException {
	public readonly code = EMAIL_NOT_VERIFIED_CODE;

	public constructor(message = EMAIL_NOT_VERIFIED_MESSAGE) {
		super(403, { message });
	}
}

/**
 * Whether this deployment can verify an email at all. Without it the gate is
 * inert: nobody could get past it.
 */
export function canVerifyEmails(): boolean {
	return (
		process.env.HOSTED === "true" &&
		(process.env.NODE_ENV !== "production" ||
			Boolean(process.env.RESEND_API_KEY))
	);
}

/** The route's own pattern, so a log line carries no id, token or address. */
function routePattern(c: Context): string {
	const pattern = matchedRoutes(c)
		.map(({ path }) => path)
		.filter((path) => !path.endsWith("*"))
		.at(-1);
	// Better Auth routes below one wildcard; its gated paths carry no ids.
	return pattern ?? new URL(c.req.url).pathname;
}

function organizationIdOf(c: Context, pattern: string): string | undefined {
	const segments = pattern.split("/");
	const index = segments.findIndex(
		(segment, i) =>
			segment === ":organizationId" ||
			(segment === ":id" && segments[i - 1] === "orgs"),
	);
	return index === -1
		? c.req.query("organizationId")
		: c.req.path.split("/")[index];
}

/** A key works for its organization once one of its owners is verified. */
async function isHeldBack(
	userId: string,
	keyOrganizationId?: string,
): Promise<boolean> {
	return !(
		(await isCompanyAccount(userId)) ||
		(keyOrganizationId && (await isOrgOwnerEmailVerified(keyOrganizationId)))
	);
}

/** A slow request is checked twice, but its action is logged once. */
const loggedRequests = new WeakSet<Context>();

/**
 * Refuses an account action (403) while the admin setting holds this account
 * back, or only logs it while the setting monitors. The log names who, where
 * and which route, never an address or the request body. `keyOrganizationId`
 * marks a write through a key of that organization.
 */
export async function assertMayAct(
	c: Context,
	user: AccountVerification,
	{ keyOrganizationId }: { keyOrganizationId?: string } = {},
): Promise<void> {
	if (user.emailVerified || !canVerifyEmails()) {
		return;
	}
	const verdict = unverifiedActionVerdict(await getSignInProtection(), user);
	if (verdict === "allow" || !(await isHeldBack(user.id, keyOrganizationId))) {
		return;
	}
	if (verdict === "monitor" && loggedRequests.has(c)) {
		return;
	}
	loggedRequests.add(c);
	const route = routePattern(c);
	logger.warn("Action of an unverified account", {
		userId: user.id,
		organizationId: keyOrganizationId ?? organizationIdOf(c, route),
		method: c.req.method,
		route,
		refused: verdict === "refuse",
	});
	if (verdict === "refuse") {
		throw new EmailNotVerifiedError(
			keyOrganizationId ? KEY_EMAIL_NOT_VERIFIED_MESSAGE : undefined,
		);
	}
}

type Body = Record<string, unknown>;

interface ExemptRoute {
	method: string;
	path: string;
	reason: string;
	/** Exempt only for a request body that passes this. */
	when?: (body: Body) => boolean;
}

const deactivates = (body: Body) =>
	Object.keys(body).length === 1 && body.status === "inactive";

/**
 * Only switches charges off. The top-up amounts may come along, as the forms
 * send them, but only with a switched-off automatic top-up, which never uses
 * them.
 */
const stopsCharges = (body: Body) => {
	const { autoTopUpEnabled, devPlanPaygEnabled, ...rest } = body;
	const switches = [autoTopUpEnabled, devPlanPaygEnabled].filter(
		(value) => value !== undefined,
	);
	const extras = Object.keys(rest);
	return (
		switches.length > 0 &&
		switches.every((value) => value === false) &&
		extras.every((key) =>
			["autoTopUpThreshold", "autoTopUpAmount"].includes(key),
		) &&
		(extras.length === 0 || autoTopUpEnabled === false)
	);
};

const REVOKES_KEY = "Revokes a key, which may have leaked.";
const STOPS_CHARGE = "Stops a charge.";
const STOPS_SHARING = "Takes back access to the account's data.";

/**
 * Session routes an unverified account keeps. Everything else that is not a
 * read is refused, so a new route is gated unless it is added here. Whatever
 * stops a charge or a leak belongs here. Not listed on purpose: removing a
 * member or a whole organization, which acts on other people.
 */
export const UNVERIFIED_EXEMPT_ROUTES: ExemptRoute[] = [
	{
		method: "PATCH",
		path: "/user/me",
		reason: "Changes the email address; the handler refuses other fields.",
	},
	{
		method: "PUT",
		path: "/user/password",
		reason: "Secures the account.",
	},
	{
		method: "DELETE",
		path: "/user/me",
		reason: "Deletes the caller's own account.",
	},
	{
		method: "DELETE",
		path: "/user/me/passkeys/:id",
		reason: "Removes a sign-in method.",
	},
	{
		method: "POST",
		path: "/user/me/complete-onboarding",
		reason: "Leaves the welcome screen for the dashboard's verify prompt.",
	},
	{
		method: "POST",
		path: "/notifications/read",
		reason: "Marks the caller's own notifications as read.",
	},
	{
		method: "POST",
		path: "/payments/calculate-fees",
		reason: "Reads only: quotes fees.",
	},
	...[
		"/keys/api/:id",
		"/keys/platform/:id",
		"/keys/provider/:id",
		"/master-keys/:id",
		"/sso/scim",
		"/airside/claims/:id/provider-key",
		"/airside/companies/:id/api-keys/:keyId",
	].map((path) => ({ method: "DELETE", path, reason: REVOKES_KEY })),
	...["/keys/api/:id", "/keys/provider/:id", "/master-keys/:id"].map(
		(path) => ({
			method: "PATCH",
			path,
			reason: REVOKES_KEY,
			when: deactivates,
		}),
	),
	{
		method: "POST",
		path: "/keys/api/bulk",
		reason: REVOKES_KEY,
		when: ({ action }) => action === "delete" || action === "deactivate",
	},
	...["/payments/payment-methods/:id", "/dev-plans/payment-method"].map(
		(path) => ({ method: "DELETE", path, reason: STOPS_CHARGE }),
	),
	...[
		"/subscriptions/cancel-pro-subscription",
		"/dev-plans/cancel",
		"/chat-plans/cancel",
	].map((path) => ({ method: "POST", path, reason: STOPS_CHARGE })),
	...["/dev-plans/settings", "/orgs/:id"].map((path) => ({
		method: "PATCH",
		path,
		reason: STOPS_CHARGE,
		when: stopsCharges,
	})),
	...[
		"/chats/:id/share",
		"/chats/org-share/:shareId",
		"/connectors/:connectorId",
		"/data-streams/:id",
		"/projects/:id/shared-sessions",
		"/projects/:id/shared-sessions/:sessionId",
		"/team/:organizationId/invites/:inviteId",
	].map((path) => ({ method: "DELETE", path, reason: STOPS_SHARING })),
	{
		method: "PUT",
		path: "/projects/:id/shared-sessions/settings",
		reason: STOPS_SHARING,
		when: ({ enabled }) => enabled === false,
	},
];

/**
 * The same for writes through a master or platform key. Never with `when`: the
 * repeated check of a slow request cannot read the body.
 */
export const UNVERIFIED_EXEMPT_KEY_ROUTES: Omit<ExemptRoute, "when">[] = [
	...["/v1/master/keys/:id", "/v1/master/custom-providers/:id"].map((path) => ({
		method: "DELETE",
		path,
		reason: REVOKES_KEY,
	})),
	{ method: "DELETE", path: "/v1/webhooks/:id", reason: STOPS_SHARING },
];

const SIGNS_IN = "Signs in or up; the session it creates is gated.";
const VERIFIES = "Verifies the email address.";
const SECURES = "Ends access or secures the account.";
const READS = "Reads the caller's own account.";

/**
 * Better Auth endpoints (below `/auth`) an unverified account keeps. All others
 * are refused, reads included: a GET may start a change here, as the passkey
 * registration options do. A test walks the live endpoints, so a plugin or
 * update that adds one fails until somebody decides.
 */
export const UNVERIFIED_EXEMPT_AUTH_ENDPOINTS: Record<string, string> = {
	"/sign-in/email": SIGNS_IN,
	"/sign-in/social": SIGNS_IN,
	"/sign-in/sso": SIGNS_IN,
	"/sign-up/email": SIGNS_IN,
	"/callback/:id": SIGNS_IN,
	"/passkey/generate-authenticate-options": SIGNS_IN,
	"/passkey/verify-authentication": SIGNS_IN,
	"/sso/callback": SIGNS_IN,
	"/sso/callback/:providerId": SIGNS_IN,
	"/sso/saml2/sp/metadata": SIGNS_IN,
	"/sso/saml2/sp/acs/:providerId": SIGNS_IN,
	"/device/code": SIGNS_IN,
	"/device/token": SIGNS_IN,
	"/send-verification-email": VERIFIES,
	"/verify-email": VERIFIES,
	"/sign-out": SECURES,
	"/sso/saml2/sp/slo/:providerId": SECURES,
	"/sso/saml2/logout/:providerId": SECURES,
	"/request-password-reset": SECURES,
	"/reset-password": SECURES,
	"/reset-password/:token": SECURES,
	"/change-password": SECURES,
	"/verify-password": SECURES,
	"/revoke-session": SECURES,
	"/revoke-sessions": SECURES,
	"/revoke-other-sessions": SECURES,
	"/unlink-account": SECURES,
	"/delete-user": SECURES,
	"/delete-user/callback": SECURES,
	"/passkey/delete-passkey": SECURES,
	"/device/deny": SECURES,
	"/get-session": READS,
	"/list-sessions": READS,
	"/list-accounts": READS,
	"/passkey/list-user-passkeys": READS,
	"/device": "Reads the state of a sign-in code.",
	"/ok": "Health check.",
	"/error": "Error page.",
};

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const toPattern = (path: string) =>
	new RegExp(`^${path.replace(/:[^/]+/g, "[^/]+")}$`);

const compile = (routes: ExemptRoute[]) =>
	routes.map((route) => ({ ...route, pattern: toPattern(route.path) }));

const exemptRoutes = compile(UNVERIFIED_EXEMPT_ROUTES);
const exemptKeyRoutes = compile(UNVERIFIED_EXEMPT_KEY_ROUTES);
const exemptAuthPatterns = Object.keys(UNVERIFIED_EXEMPT_AUTH_ENDPOINTS).map(
	toPattern,
);

/** Hono keeps the parsed body, so the route's validator still reads it. */
async function readJsonObject(c: Context): Promise<Body> {
	try {
		const body: unknown = await c.req.json();
		return body && typeof body === "object" ? (body as Body) : {};
	} catch (error) {
		// Malformed JSON switches nothing off, so it earns no exemption.
		if (error instanceof SyntaxError) {
			return {};
		}
		throw error;
	}
}

async function isExempt(
	c: Context,
	routes: ReturnType<typeof compile>,
	atBodyEnd = false,
): Promise<boolean> {
	if (READ_METHODS.has(c.req.method)) {
		return true;
	}
	const route = routes.find(
		({ method, pattern }) =>
			method === c.req.method && pattern.test(c.req.path),
	);
	if (!route?.when) {
		return route !== undefined;
	}
	// Reading the body from its own end would wait forever. No account loses its
	// verification, so the check at the start waits for this body and decides.
	return atBodyEnd || route.when(await readJsonObject(c));
}

/**
 * The gate in front of every session route. `atBodyEnd` marks the repeated check
 * of a slow request, which cannot read the body.
 */
export async function assertMayCallRoute(
	c: Context,
	user: AccountVerification,
	{ atBodyEnd = false } = {},
): Promise<void> {
	if (!user.emailVerified && !(await isExempt(c, exemptRoutes, atBodyEnd))) {
		await assertMayAct(c, user);
	}
}

async function findAccount(userId: string) {
	return await db.query.user.findFirst({
		where: { id: { eq: userId } },
		columns: { id: true, emailVerified: true, createdAt: true },
	});
}

/** The gate in front of Better Auth, however the session was presented. */
export async function assertMayCallAuthEndpoint(
	c: Context,
	sessionUser: { id: string; emailVerified: boolean },
	endpoint: string,
): Promise<void> {
	if (
		sessionUser.emailVerified ||
		exemptAuthPatterns.some((pattern) => pattern.test(endpoint))
	) {
		return;
	}
	const user = await findAccount(sessionUser.id);
	if (user) {
		await assertMayAct(c, user);
	}
}

/** A write through a master or platform key acts for the account that created the key. */
export async function assertKeyCreatorMayAct(
	c: Context,
	key: { createdBy: string; organizationId: string },
): Promise<void> {
	if (await isExempt(c, exemptKeyRoutes)) {
		return;
	}
	const creator = await findAccount(key.createdBy);
	if (creator) {
		await assertMayAct(c, creator, { keyOrganizationId: key.organizationId });
	}
}

/**
 * Minting end-user sessions and crediting wallets is live traffic of an app
 * built on the platform, so it follows `unverifiedKeys` like the model requests
 * those sessions make.
 */
export async function assertPlatformKeyMayServe(
	c: Context,
	key: { apiKeyId: string; createdBy: string; organizationId: string },
): Promise<void> {
	if (READ_METHODS.has(c.req.method) || !canVerifyEmails()) {
		return;
	}
	const { unverifiedKeys } = await getSignInProtection();
	if (unverifiedKeys === "off") {
		return;
	}
	const creator = await findAccount(key.createdBy);
	if (
		!creator ||
		creator.emailVerified ||
		!(await isHeldBack(creator.id, key.organizationId)) ||
		(unverifiedKeys === "monitor" && loggedRequests.has(c))
	) {
		return;
	}
	loggedRequests.add(c);
	logger.warn("API key of an unverified account used", {
		apiKeyId: key.apiKeyId,
		organizationId: key.organizationId,
		mode: unverifiedKeys,
		path: c.req.path,
	});
	if (unverifiedKeys === "enforce") {
		throw new EmailNotVerifiedError(KEY_EMAIL_NOT_VERIFIED_MESSAGE);
	}
}
