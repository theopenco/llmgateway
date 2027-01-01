import { Hono } from "hono";

import { captureAccountCreated } from "@/lib/account-created-event.js";
import { getApiBaseUrl } from "@/lib/api-url.js";
import {
	EnterpriseSeatLimitError,
	lockOrganizationMembership,
	withEnterpriseSeatForOrganization,
} from "@/lib/enterprise-seats.js";
import {
	claimRemovalReport,
	endMemberRemoval,
	findMemberRemoval,
	keepMemberRemoval,
	MemberRemovedError,
	readAuditedHistory,
	recordMemberRemoval,
	savePushedAddresses,
	savePushedIdentity,
	type Account,
	type Person,
} from "@/lib/member-removals.js";
import {
	licenseSeatDetail,
	notifyOrgLimit,
	userOrganizationDetail,
} from "@/lib/org-limit-alerts.js";
import {
	evictMemberAccess,
	revokeMemberApiKeys,
} from "@/lib/revoke-member-api-keys.js";
import { resolveDefaultProjectIds } from "@/lib/sso-default-projects.js";
import { mayOrganizationVouchFor } from "@/lib/sso-domain-verification.js";
import { isEmailOnOrganizationDomains } from "@/lib/sso-domains.js";
import { recomputeUserRole as applyUserRole } from "@/lib/sso-roles.js";
import { recomputeUserTeam as applyUserTeam } from "@/lib/sso-teams.js";
import {
	acceptOrganizationInvites,
	acceptPendingInvitesForUser,
} from "@/lib/team-invites.js";
import {
	CANNOT_BE_ADDED_MESSAGE,
	CANNOT_BE_ADDED_REASON,
	UserOrganizationLimitError,
} from "@/lib/user-organization-limit.js";

import { logAuditEvent } from "@llmgateway/audit";
import {
	and,
	count,
	db,
	eq,
	tables,
	type AuditLogAction,
	type AuditLogMetadata,
	type AuditLogResourceType,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { getApiKeyFingerprints } from "@llmgateway/shared/api-key-hash";
import { hasOrganizationEnterpriseFeature } from "@llmgateway/shared/enterprise-license";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

/**
 * Custom SCIM 2.0 provisioning endpoint (RFC 7643/7644).
 *
 * Better Auth's `@better-auth/scim` plugin can't be used here: it is hard-wired
 * to Better Auth's organization plugin (`member`/`organization` models), while
 * this app uses a custom `userOrganization` model. So we implement the minimal
 * SCIM 2.0 surface an IdP (Okta, Microsoft Entra ID, …) needs directly over
 * `user`/`userOrganization`.
 *
 * Auth: the IdP presents `Authorization: Bearer <token>`; we hash it and match the
 * `scimToken` table, which resolves the `organizationId` that scopes every
 * operation. Provisioning creates the global user and toggles that org's
 * membership — it never flips the user's global status (users may belong to
 * multiple orgs). SSO login (via @better-auth/sso) authenticates these users
 * and links their `account` row on first SAML sign-in.
 */
const SCHEMA_USER = "urn:ietf:params:scim:schemas:core:2.0:User";
const SCHEMA_GROUP = "urn:ietf:params:scim:schemas:core:2.0:Group";
const SCHEMA_LIST = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const SCHEMA_ERROR = "urn:ietf:params:scim:api:messages:2.0:Error";
const SCHEMA_PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const SCIM_CONTENT_TYPE = "application/scim+json";

const apiUrl = getApiBaseUrl();

interface ScimVars {
	Variables: Pick<ServerTypes["Variables"], "recheckSignIn"> & {
		scimOrgId: string;
		// The admin who issued the SCIM token; used as the audit-log actor for
		// IdP-initiated syncs. Nullable (the token's `createdBy` is `set null` on
		// user deletion), so audit helpers fall back to the affected member.
		scimActorUserId: string | null;
	};
}

export const scim = new Hono<ScimVars>();

// Record an IdP-initiated SCIM sync as an audit event. The actor is the admin
// who provisioned the SCIM token; when that is unknown (token `createdBy` was
// cleared) we attribute the event to the affected member so it is still
// captured. Group-lifecycle events without an affected member are skipped when
// no actor is known, since `audit_log.userId` is non-null.
async function logScimAudit(
	c: Context<ScimVars>,
	params: {
		action: AuditLogAction;
		resourceType: AuditLogResourceType;
		resourceId?: string;
		targetUser?: { id?: string; email?: string | null };
		metadata?: AuditLogMetadata;
	},
): Promise<void> {
	const userId = c.get("scimActorUserId") ?? params.targetUser?.id;
	if (!userId) {
		return;
	}
	await logAuditEvent({
		organizationId: c.get("scimOrgId"),
		userId,
		action: params.action,
		resourceType: params.resourceType,
		resourceId: params.resourceId,
		metadata: {
			source: "scim",
			actorType: "system",
			...(params.targetUser
				? {
						targetUserId: params.targetUser.id,
						targetUserEmail: params.targetUser.email ?? undefined,
					}
				: {}),
			...params.metadata,
		},
	});
}

function scimError(status: number, detail: string, scimType?: string) {
	return Response.json(
		{
			schemas: [SCHEMA_ERROR],
			status: String(status),
			detail,
			...(scimType ? { scimType } : {}),
		},
		{ status, headers: { "Content-Type": SCIM_CONTENT_TYPE } },
	);
}

// Rejected provisioning otherwise surfaces only in the IdP's own error log, so
// record it on the organization's audit log. Seat counts stay in the server
// log: they span every organization under the deployment license.
async function rejectProvisioning(
	c: Context<ScimVars>,
	user: { id?: string; email: string },
	operation: "create" | "activate",
	error: EnterpriseSeatLimitError | UserOrganizationLimitError | null,
	reason:
		| "seat_limit"
		| "organization_limit"
		| "already_provisioned"
		| "email_unverified"
		| "removed_member" = error instanceof EnterpriseSeatLimitError
		? "seat_limit"
		: error
			? "organization_limit"
			: "already_provisioned",
	audited = true,
): Promise<Response> {
	logger.warn("SCIM: user provisioning rejected", {
		organizationId: c.get("scimOrgId"),
		userId: user.id,
		operation,
		reason,
		...(error instanceof EnterpriseSeatLimitError
			? { maxSeats: error.maxSeats, seatsUsed: error.seatsUsed }
			: {}),
		...(error instanceof UserOrganizationLimitError
			? { limit: error.limit, organizationCount: error.organizationCount }
			: {}),
	});
	if (error instanceof UserOrganizationLimitError) {
		await notifyOrgLimit(c.get("scimOrgId"), {
			limit: "user_organizations",
			source: "scim",
			userId: error.userId,
			email: user.email,
			detail: userOrganizationDetail(error),
		});
	} else if (error) {
		await notifyOrgLimit(c.get("scimOrgId"), {
			limit: "seats",
			source: "scim",
			detail: licenseSeatDetail(error),
		});
	}
	if (audited) {
		await logScimAudit(c, {
			action: "scim.user.provision_failed",
			resourceType: "scim_user",
			resourceId: user.id,
			targetUser: user,
			metadata: {
				resourceName: user.email,
				operation,
				reason:
					reason === "organization_limit" ? CANNOT_BE_ADDED_REASON : reason,
			},
		});
	}
	if (error instanceof UserOrganizationLimitError) {
		// No scimType: "tooMany" would name the reason.
		return scimError(409, CANNOT_BE_ADDED_MESSAGE);
	}
	if (error) {
		return scimError(409, error.message, "tooMany");
	}
	if (reason === "email_unverified") {
		return scimError(409, await unconfirmedAddressAdvice(user.id));
	}
	return scimError(
		409,
		reason === "removed_member"
			? "This person was removed on the Team page. Invite them there to add them again."
			: "User already provisioned in this organization",
	);
}

async function unconfirmedAddressAdvice(
	userId: string | undefined,
): Promise<string> {
	const problem = "The email address of the existing account is not confirmed";
	const isHosted = process.env.HOSTED === "true";
	const user = userId
		? await db.query.user.findFirst({
				where: { id: { eq: userId } },
				columns: { status: true },
			})
		: undefined;
	if (user?.status !== "active") {
		return `${problem}, and a password reset does not confirm it. Contact ${isHosted ? "support" : "the operator"}, then retry.`;
	}
	const operator = isHosted
		? ""
		: " If the address is on an admin list or the deployment sends no email, the operator verifies it instead.";
	return `${problem}. Ask the person to reset their password, then retry.${operator}`;
}

// Someone removed on the Team page is not added again by a directory sync that
// still lists them. Returns the rejection, or null when they may be added.
async function rejectRemovedMember(
	c: Context<ScimVars>,
	person: Person,
	operation: "create" | "activate",
): Promise<Response | null> {
	const organizationId = c.get("scimOrgId");
	if (person.id && (await isMember(person.id, organizationId))) {
		return null;
	}
	const removal = await findMemberRemoval(organizationId, person);
	return removal?.source === "team"
		? await rejectProvisioning(
				c,
				person,
				operation,
				null,
				"removed_member",
				await claimRemovalReport(organizationId, person, removal),
			)
		: null;
}

// Why adding the person failed, as a response; other errors propagate.
async function rejectFailedJoin(
	c: Context<ScimVars>,
	user: Account,
	operation: "create" | "activate",
	error: unknown,
): Promise<Response> {
	if (
		error instanceof EnterpriseSeatLimitError ||
		error instanceof UserOrganizationLimitError
	) {
		return await rejectProvisioning(c, user, operation, error);
	}
	if (error instanceof MemberRemovedError) {
		return (
			(await rejectRemovedMember(c, user, operation)) ??
			(await rejectProvisioning(c, user, operation, null, "removed_member"))
		);
	}
	throw error;
}

// The directory agrees that someone removed on the Team page is out, so its next
// activation is a new decision and adds them again. Repeats the revocation of
// their API keys and the eviction in case an earlier one was interrupted, and
// keeps what the directory sent for them.
async function confirmRemovedMember(
	organizationId: string,
	user: Account,
): Promise<void> {
	await revokeMemberApiKeys(db, user.id, organizationId);
	await evictMemberAccess();
	const history = await readAuditedHistory(organizationId, user);
	await db.transaction(async (tx) => {
		// An invitation may let them back in at the same time.
		await lockOrganizationMembership(tx, organizationId);
		const removal = await findMemberRemoval(organizationId, user, history, tx);
		if (removal?.source === "team") {
			await recordMemberRemoval(tx, organizationId, user.id, "directory", user);
		}
	});
	await keepPushed(organizationId, user);
}

// Lets the removal of someone, if there is one, cover what the directory sends
// for them now.
async function keepPushed(
	organizationId: string,
	user: Account,
): Promise<void> {
	const removal = await findMemberRemoval(organizationId, user);
	if (removal) {
		await keepMemberRemoval(organizationId, user, removal);
	}
}

// Whether someone can use an account whose email was never confirmed. Accounts
// created over SCIM have no sign-in method until their first SSO login. A login
// from this organization's own SSO connection does not count, nor do sessions
// started since; sessions do not record how they started, so older ones do.
async function hasUnconfirmedSignIn(
	userId: string,
	organizationId: string,
): Promise<boolean> {
	const user = await db.query.user.findFirst({
		where: { id: { eq: userId }, emailVerified: { eq: false } },
		columns: { id: true },
	});
	if (!user) {
		return false;
	}
	const [logins, passkey, session, ownProviders] = await Promise.all([
		db.query.account.findMany({
			where: { userId: { eq: userId } },
			columns: { providerId: true, createdAt: true },
		}),
		db.query.passkey.findFirst({
			where: { userId: { eq: userId } },
			columns: { id: true },
		}),
		db.query.session.findFirst({
			where: { userId: { eq: userId }, expiresAt: { gt: new Date() } },
			orderBy: { createdAt: "asc" },
			columns: { createdAt: true },
		}),
		db.query.ssoProvider.findMany({
			where: { organizationId: { eq: organizationId } },
			columns: { providerId: true },
		}),
	]);
	const ownProviderIds = new Set(ownProviders.map((p) => p.providerId));
	if (
		passkey ||
		logins.some((login) => !ownProviderIds.has(login.providerId))
	) {
		return true;
	}
	return (
		session !== undefined &&
		!logins.some((login) => login.createdAt <= session.createdAt)
	);
}

function scimJson(body: unknown, status = 200) {
	return Response.json(body, {
		status,
		headers: { "Content-Type": SCIM_CONTENT_TYPE },
	});
}

// Bearer-token auth: resolve the org (and optional linked SSO provider) that
// scopes every request, or the answer for a token that may not act.
async function signIn(c: Context) {
	const header = c.req.header("Authorization");
	const token = header?.replace(/^Bearer\s+/i, "").trim();

	if (!token) {
		return { refusal: scimError(401, "SCIM token is required") };
	}

	const row = await db.query.scimToken.findFirst({
		where: {
			tokenHash: { in: getApiKeyFingerprints(token) },
			status: { eq: "active" },
		},
		columns: {
			id: true,
			organizationId: true,
			createdBy: true,
		},
	});

	if (!row) {
		return { refusal: scimError(401, "Invalid SCIM token") };
	}

	const organization = await db.query.organization.findFirst({
		where: { id: { eq: row.organizationId } },
		columns: { id: true, plan: true, status: true, enterpriseFeatures: true },
	});
	if (
		!organization ||
		organization.status === "deleted" ||
		!hasOrganizationEnterpriseFeature(organization, "sso")
	) {
		return {
			refusal: scimError(403, "SCIM is not included in your enterprise plan"),
		};
	}
	return { token: row };
}

scim.use("/*", async (c, next) => {
	const { refusal, token } = await signIn(c);
	if (refusal) {
		return refusal;
	}

	c.set("scimOrgId", token.organizationId);
	c.set("scimActorUserId", token.createdBy);
	c.set("recheckSignIn", () => signIn(c));

	// Best-effort last-used tracking; never block the request on it.
	db.update(tables.scimToken)
		.set({ lastUsedAt: new Date() })
		.where(eq(tables.scimToken.id, token.id))
		.catch((error: unknown) => {
			logger.warn("failed to update scim token lastUsedAt", {
				error: error instanceof Error ? error.message : String(error),
			});
		});

	return await next();
});

interface ScimUserRow {
	id: string;
	email: string;
	name: string | null;
}

function toScimUser(
	user: ScimUserRow,
	active: boolean,
	externalId?: string | null,
) {
	const [givenName, ...rest] = (user.name ?? "").split(" ");
	return {
		schemas: [SCHEMA_USER],
		id: user.id,
		...(externalId ? { externalId } : {}),
		userName: user.email,
		name: {
			formatted: user.name ?? user.email,
			givenName: givenName || undefined,
			familyName: rest.length ? rest.join(" ") : undefined,
		},
		emails: [{ value: user.email, primary: true }],
		active,
		meta: {
			resourceType: "User",
			location: `${apiUrl}/scim/v2/Users/${user.id}`,
		},
	};
}

async function getMembership(userId: string, organizationId: string) {
	return await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: userId },
			organizationId: { eq: organizationId },
		},
		columns: { id: true, scimExternalId: true },
	});
}

async function isMember(userId: string, organizationId: string) {
	return !!(await getMembership(userId, organizationId));
}

// --- Discovery documents ---------------------------------------------------

scim.get("/ServiceProviderConfig", (c) => {
	const orgId = c.get("scimOrgId");
	void orgId;
	return scimJson({
		schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
		documentationUri: "https://docs.llmgateway.io",
		patch: { supported: true },
		bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
		filter: { supported: true, maxResults: 200 },
		changePassword: { supported: false },
		sort: { supported: false },
		etag: { supported: false },
		authenticationSchemes: [
			{
				type: "oauthbearertoken",
				name: "OAuth Bearer Token",
				description: "Authentication scheme using the OAuth Bearer Token",
			},
		],
		meta: {
			resourceType: "ServiceProviderConfig",
			location: `${apiUrl}/scim/v2/ServiceProviderConfig`,
		},
	});
});

scim.get("/ResourceTypes", () =>
	scimJson({
		schemas: [SCHEMA_LIST],
		totalResults: 2,
		startIndex: 1,
		itemsPerPage: 2,
		Resources: [
			{
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"],
				id: "User",
				name: "User",
				endpoint: "/Users",
				schema: SCHEMA_USER,
				meta: {
					resourceType: "ResourceType",
					location: `${apiUrl}/scim/v2/ResourceTypes/User`,
				},
			},
			{
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"],
				id: "Group",
				name: "Group",
				endpoint: "/Groups",
				schema: SCHEMA_GROUP,
				meta: {
					resourceType: "ResourceType",
					location: `${apiUrl}/scim/v2/ResourceTypes/Group`,
				},
			},
		],
	}),
);

scim.get("/Schemas", () =>
	scimJson({
		schemas: [SCHEMA_LIST],
		totalResults: 2,
		startIndex: 1,
		itemsPerPage: 2,
		Resources: [
			{ id: SCHEMA_USER, name: "User", attributes: [] },
			{ id: SCHEMA_GROUP, name: "Group", attributes: [] },
		],
	}),
);

// --- Users -----------------------------------------------------------------

// Parse a `<attribute> eq "value"` SCIM filter. IdPs check whether a user
// already exists before creating it; Entra matches on userName by default but
// can be configured to match on externalId, so we support both.
function parseEqFilter(
	filter: string | undefined,
	attribute: string,
): string | null {
	if (!filter) {
		return null;
	}
	const match = filter.match(
		new RegExp(`${attribute}\\s+eq\\s+"([^"]+)"`, "i"),
	);
	return match ? match[1] : null;
}

function parseCount(raw: string | undefined): number {
	const n = Number(raw);
	if (raw === undefined || raw === "" || !Number.isFinite(n)) {
		return 100;
	}
	return Math.min(200, Math.max(0, Math.floor(n)));
}

scim.get("/Users", async (c) => {
	const orgId = c.get("scimOrgId");
	const startIndex = Math.max(1, Number(c.req.query("startIndex")) || 1);
	const perPage = parseCount(c.req.query("count"));
	const filter = c.req.query("filter");
	const emailFilter = parseEqFilter(filter, "userName");
	const externalIdFilter = parseEqFilter(filter, "externalId");

	// IdPs poll with an `eq` filter to check whether a specific user already
	// exists; resolve that with a single targeted lookup instead of scanning the
	// whole directory.
	if (emailFilter) {
		// Resolve the user by email (provisioned emails are stored lowercased),
		// then confirm they belong to this org — filtering must key off the email,
		// not an arbitrary member row.
		const user = await db.query.user.findFirst({
			where: { email: { eq: emailFilter.toLowerCase() } },
			columns: { id: true, email: true, name: true },
		});
		const membership = user ? await getMembership(user.id, orgId) : null;
		const resources =
			user && membership
				? [toScimUser(user, true, membership.scimExternalId)]
				: [];
		const page = perPage > 0 ? resources : [];
		return scimJson({
			schemas: [SCHEMA_LIST],
			totalResults: resources.length,
			startIndex,
			itemsPerPage: page.length,
			Resources: page,
		});
	}

	if (externalIdFilter) {
		const membership = await db.query.userOrganization.findFirst({
			where: {
				organizationId: { eq: orgId },
				scimExternalId: { eq: externalIdFilter },
			},
			columns: { scimExternalId: true },
			with: { user: { columns: { id: true, email: true, name: true } } },
		});
		const resources = membership?.user
			? [toScimUser(membership.user, true, membership.scimExternalId)]
			: [];
		const page = perPage > 0 ? resources : [];
		return scimJson({
			schemas: [SCHEMA_LIST],
			totalResults: resources.length,
			startIndex,
			itemsPerPage: page.length,
			Resources: page,
		});
	}

	const [{ total }] = await db
		.select({ total: count() })
		.from(tables.userOrganization)
		.where(eq(tables.userOrganization.organizationId, orgId));

	const memberships =
		perPage > 0
			? await db.query.userOrganization.findMany({
					where: { organizationId: { eq: orgId } },
					columns: { scimExternalId: true },
					with: { user: { columns: { id: true, email: true, name: true } } },
					orderBy: { createdAt: "asc" },
					limit: perPage,
					offset: startIndex - 1,
				})
			: [];

	const rows = memberships
		.filter((m) => m.user)
		.map((m) => ({
			user: m.user as ScimUserRow,
			externalId: m.scimExternalId,
		}));

	return scimJson({
		schemas: [SCHEMA_LIST],
		totalResults: total,
		startIndex,
		itemsPerPage: rows.length,
		Resources: rows.map((r) => toScimUser(r.user, true, r.externalId)),
	});
});

scim.get("/Users/:id", async (c) => {
	const orgId = c.get("scimOrgId");
	const id = c.req.param("id");

	const user = await db.query.user.findFirst({
		where: { id: { eq: id } },
		columns: { id: true, email: true, name: true },
	});

	// Scope to the token's org: a user outside this org isn't a resource this
	// token can see, so don't leak their email/name.
	const membership = user ? await getMembership(user.id, orgId) : null;
	if (!user || !membership) {
		return scimError(404, "User not found");
	}

	return scimJson(toScimUser(user, true, membership.scimExternalId));
});

interface ScimUserPayload {
	userName?: string;
	externalId?: string | null;
	active?: boolean | string;
	name?: { formatted?: string; givenName?: string; familyName?: string };
	emails?: { value?: string; primary?: boolean }[];
}

type ScimEmail = string | { value?: string; primary?: boolean | string };

/** The primary one of a SCIM `emails` value, or else its first if wanted. */
function findMainEmail(value: unknown, orFirst: boolean): string[] {
	const emails = ([] as (ScimEmail | null | undefined)[]).concat(
		value as ScimEmail[],
	);
	const main =
		emails.find(
			(entry) => typeof entry === "object" && parseScimBoolean(entry?.primary),
		) ?? (orFirst ? emails[0] : undefined);
	return cleanEmail(typeof main === "object" ? main?.value : main);
}

function cleanEmail(value: unknown): string[] {
	return typeof value === "string" && value.includes("@")
		? [value.trim().toLowerCase()]
		: [];
}

/** Some directories send an empty id for people who have none. */
function cleanExternalId(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

/** Who a push is about: the directory's id and the main addresses. */
function resolveIdentity({ externalId, userName, emails }: ScimUserPayload) {
	return {
		externalId: cleanExternalId(externalId),
		pushedEmails: [...cleanEmail(userName), ...findMainEmail(emails, true)],
	};
}

/** The same for a PATCH, whose operations name one attribute or hold several. */
function resolvePatchedIdentity(operations: ScimPatchOp[]) {
	let externalId: string | undefined;
	const pushedEmails: string[] = [];
	for (const { op, path, value } of operations) {
		const operation = (op ?? "").toLowerCase();
		const attributes: [string, unknown][] = path
			? [[path, value]]
			: Object.entries(value ?? {});
		for (const [name, content] of attributes) {
			const attribute = name.toLowerCase().replace(/^urn:.*:user:/, "");
			if (attribute === "externalid") {
				externalId = cleanExternalId(content);
			} else if (attribute === "username") {
				pushedEmails.push(...cleanEmail(content));
			} else if (attribute === "emails") {
				pushedEmails.push(...findMainEmail(content, operation === "replace"));
			} else if (
				// Entra ID names the primary address by its type.
				/^emails\[(primary eq "?true"?|type eq "work")\](\.value)?$/.test(
					attribute,
				)
			) {
				pushedEmails.push(...findMainEmail(content, true));
			}
		}
	}
	return { externalId, pushedEmails };
}

function resolveEmail(payload: ScimUserPayload): string | null {
	const primary = payload.emails?.find((e) => e.primary)?.value;
	const first = payload.emails?.[0]?.value;
	return (primary || first || payload.userName || "").toLowerCase() || null;
}

// Okta sends the `active` flag as a JSON boolean; Microsoft Entra ID sends it as
// the capitalized string "True"/"False". Accept both.
function parseScimBoolean(value: unknown): boolean {
	if (typeof value === "boolean") {
		return value;
	}
	if (typeof value === "string") {
		return value.trim().toLowerCase() === "true";
	}
	return false;
}

function resolveName(payload: ScimUserPayload): string | null {
	if (payload.name?.formatted) {
		return payload.name.formatted;
	}
	const parts = [payload.name?.givenName, payload.name?.familyName].filter(
		Boolean,
	);
	return parts.length ? parts.join(" ") : null;
}

scim.post("/Users", async (c) => {
	const orgId = c.get("scimOrgId");
	const payload = await c.req.json<ScimUserPayload>().catch(() => null);

	if (!payload) {
		return scimError(400, "Invalid request body");
	}

	const email = resolveEmail(payload);
	if (!email) {
		return scimError(400, "userName or a primary email is required");
	}

	let user = await db.query.user.findFirst({
		where: { email: { eq: email } },
		columns: { id: true, email: true, name: true },
	});

	const identity = resolveIdentity(payload);

	if (user && (await savePushedIdentity(orgId, { ...user, ...identity }))) {
		return await rejectProvisioning(c, user, "create", null);
	}

	// Okta can create a user with `active: false` (a staged/suspended
	// assignment). Since deactivation is modeled by removing org membership, an
	// inactive create must not grant membership (and thus SSO eligibility) until
	// a later activation.
	const active =
		payload.active === undefined ? true : parseScimBoolean(payload.active);

	// Before an account is created for them.
	const removed =
		active &&
		(await rejectRemovedMember(
			c,
			{ id: user?.id, email, ...identity },
			"create",
		));
	if (removed) {
		return removed;
	}

	// Decides whether a new account starts out confirmed; an existing one keeps
	// its state and is checked by hasUnconfirmedSignIn below.
	const onDomain = await isEmailOnOrganizationDomains(email, orgId);

	const isNewUser = !user;

	if (!user) {
		const [created] = await db
			.insert(tables.user)
			.values({
				email,
				name: resolveName(payload),
				// Only on-domain emails are vouched for by the org; an off-domain
				// address stays unverified so it can't later be implicitly linked to
				// the real owner's social sign-in.
				emailVerified: onDomain && mayOrganizationVouchFor(email),
			})
			.returning({
				id: tables.user.id,
				email: tables.user.email,
				name: tables.user.name,
			});
		user = created;
		// Inserted directly, so Better Auth's create hook never counts it.
		captureAccountCreated(created.id, { method: "scim", app: "unknown" });

		// No `account` row is created here: SCIM has no way to know the id the
		// IdP will assert at SAML login (the signed NameID, e.g. Entra's UPN, vs
		// SCIM's externalId), so a pre-created link can never match. The SSO
		// provider's domain is verified (see routes/sso.ts), which lets Better
		// Auth implicitly link the correct account on the user's first SAML
		// sign-in instead.
	}

	const pushed = { ...user, ...identity };
	if (active) {
		if (!isNewUser && (await hasUnconfirmedSignIn(user.id, orgId))) {
			return await rejectProvisioning(
				c,
				user,
				"create",
				null,
				"email_unverified",
			);
		}
		try {
			await ensureMembership(pushed, orgId);
		} catch (error) {
			return await rejectFailedJoin(c, pushed, "create", error);
		}

		await logScimAudit(c, {
			action: "scim.user.provision",
			resourceType: "scim_user",
			resourceId: user.id,
			targetUser: user,
			metadata: { resourceName: user.email },
		});

		// Apply any role mapping in case the user is already referenced by a group.
		await recomputeUserAccess(c, user.id, orgId);
	} else {
		await confirmRemovedMember(orgId, pushed);
	}

	// A SCIM-created user may never go through a signup flow, so honor any
	// pending team invites (typically to other organizations) right away. The
	// email is IdP-asserted, so it's only trustworthy on the org's verified
	// domains — otherwise the IdP could claim invites (including owner invites)
	// sent to any address. Independent of `active`, since invites are to other
	// orgs and don't depend on this org's membership state.
	if (isNewUser && onDomain && mayOrganizationVouchFor(email)) {
		await acceptPendingInvitesForUser(user);
	}

	return scimJson(toScimUser(user, active, identity.externalId), 201);
});

// Grant a freshly-created membership the org's default project access. Owners/
// admins have implicit all-project access, so these rows only take effect for
// `developer` members (and are harmless otherwise). Called only on membership
// creation so later manual grant edits are never overwritten.
async function grantDefaultProjects(
	userOrganizationId: string,
	organizationId: string,
) {
	const projectIds = await resolveDefaultProjectIds(organizationId);
	if (projectIds.length === 0) {
		return;
	}
	await db
		.insert(tables.userProject)
		.values(projectIds.map((projectId) => ({ userOrganizationId, projectId })))
		.onConflictDoNothing();
}

// Returns true when the membership was removed, false when it was skipped
// (last owner) so callers don't record a deactivation that didn't happen.
async function removeMembership(
	user: Account,
	organizationId: string,
): Promise<boolean> {
	const userId = user.id;
	// Mirror the team-removal guard: never let SCIM deprovisioning delete the
	// org's last owner, which would leave nobody able to manage billing, SSO or
	// team settings. Skip (rather than error) so the IdP sync doesn't loop.
	const membership = await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: userId },
			organizationId: { eq: organizationId },
		},
		columns: { role: true },
	});
	if (membership?.role === "owner") {
		const owners = await db.query.userOrganization.findMany({
			where: {
				organizationId: { eq: organizationId },
				role: { eq: "owner" },
			},
			columns: { id: true },
		});
		if (owners.length <= 1) {
			logger.warn("SCIM: refusing to remove the last owner", {
				organizationId,
				userId,
			});
			return false;
		}
	}

	await db.transaction(async (tx) => {
		await recordMemberRemoval(tx, organizationId, userId, "directory", user);
		await tx
			.delete(tables.userOrganization)
			.where(
				and(
					eq(tables.userOrganization.userId, userId),
					eq(tables.userOrganization.organizationId, organizationId),
				),
			);
		await revokeMemberApiKeys(tx, userId, organizationId);
	});
	await evictMemberAccess();
	return true;
}

// Returns true when a new org membership was created (the member was
// (re)activated), false when the member was already present.
async function ensureMembership(
	user: Account,
	organizationId: string,
): Promise<boolean> {
	const { id: userId, externalId } = user;
	let existing = await getMembership(userId, organizationId);
	const isNewMember = !existing;
	if (!existing) {
		// An invited person gets the role and projects of the invitation.
		await acceptOrganizationInvites(organizationId, user);
		existing = await getMembership(userId, organizationId);
	}
	if (!existing) {
		const history = await readAuditedHistory(organizationId, user);
		const [membership] = await withEnterpriseSeatForOrganization(
			organizationId,
			userId,
			async (tx) => {
				await endMemberRemoval(tx, organizationId, user, history, "directory");
				await savePushedAddresses(tx, organizationId, user);
				return await tx
					.insert(tables.userOrganization)
					.values({
						userId,
						organizationId,
						role: "developer",
						scimExternalId: externalId ?? null,
					})
					.returning({ id: tables.userOrganization.id });
			},
		);
		await grantDefaultProjects(membership.id, organizationId);
		return true;
	}
	return (await savePushedIdentity(organizationId, user))
		? isNewMember
		: // Removed in the meantime, so they join again or are rejected.
			await ensureMembership(user, organizationId);
}

// Recompute role and team together so group changes cannot leave a privileged
// member in a team. Log each effective transition against the SCIM request.
async function recomputeUserAccess(
	c: Context<ScimVars>,
	userId: string,
	organizationId: string,
) {
	const before = await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: userId },
			organizationId: { eq: organizationId },
		},
		columns: { teamId: true },
	});
	const roleChange = await applyUserRole(
		userId,
		organizationId,
		c.get("scimActorUserId"),
	);
	await applyUserTeam(userId, organizationId);
	const after = await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: userId },
			organizationId: { eq: organizationId },
		},
		columns: { teamId: true },
	});
	const teamChanged = before?.teamId !== after?.teamId;
	if (!roleChange && !teamChanged) {
		return;
	}

	const target = await db.query.user.findFirst({
		where: { id: { eq: userId } },
		columns: { id: true, email: true },
	});
	if (roleChange) {
		await logScimAudit(c, {
			action: "scim.user.role_change",
			resourceType: "scim_user",
			resourceId: userId,
			targetUser: target ?? { id: userId },
			metadata: {
				changes: { role: { old: roleChange.old, new: roleChange.new } },
			},
		});
	}
	if (teamChanged) {
		await logScimAudit(c, {
			action: "scim.user.team_change",
			resourceType: "scim_user",
			resourceId: userId,
			targetUser: target ?? { id: userId },
			metadata: {
				changes: {
					teamId: { old: before?.teamId ?? null, new: after?.teamId ?? null },
				},
			},
		});
	}
}

scim.put("/Users/:id", async (c) => {
	const orgId = c.get("scimOrgId");
	const id = c.req.param("id");
	const payload = await c.req.json<ScimUserPayload>().catch(() => null);

	if (!payload) {
		return scimError(400, "Invalid request body");
	}

	const user = await db.query.user.findFirst({
		where: { id: { eq: id } },
		columns: { id: true, email: true, name: true },
	});

	if (!user) {
		return scimError(404, "User not found");
	}

	const active =
		payload.active === undefined ? true : parseScimBoolean(payload.active);

	const pushed = { ...user, ...resolveIdentity(payload) };

	// Deactivation targets an existing member; reject unknown users so a token
	// can't probe or mutate users outside its org.
	if (!active) {
		if (!(await isMember(user.id, orgId))) {
			await confirmRemovedMember(orgId, pushed);
			return scimError(404, "User not found");
		}
		if (await removeMembership(pushed, orgId)) {
			await logScimAudit(c, {
				action: "scim.user.deactivate",
				resourceType: "scim_user",
				resourceId: user.id,
				targetUser: user,
				metadata: { resourceName: user.email },
			});
		}
		return scimJson(toScimUser(user, false));
	}

	// Activation provisions (or keeps) membership in this org — only then is it
	// safe to mutate the shared user row, so a foreign token can't rename users
	// in other orgs.
	const removed = await rejectRemovedMember(c, pushed, "activate");
	if (removed) {
		return removed;
	}
	if (
		!(await isMember(user.id, orgId)) &&
		(await hasUnconfirmedSignIn(user.id, orgId))
	) {
		return await rejectProvisioning(
			c,
			user,
			"activate",
			null,
			"email_unverified",
		);
	}
	let membershipCreated: boolean;
	try {
		membershipCreated = await ensureMembership(pushed, orgId);
	} catch (error) {
		return await rejectFailedJoin(c, pushed, "activate", error);
	}
	if (membershipCreated) {
		await logScimAudit(c, {
			action: "scim.user.activate",
			resourceType: "scim_user",
			resourceId: user.id,
			targetUser: user,
			metadata: { resourceName: user.email },
		});
	}

	const oldName = user.name;
	const name = resolveName(payload);
	if (name && name !== user.name) {
		await db
			.update(tables.user)
			.set({ name })
			.where(eq(tables.user.id, user.id));
		user.name = name;
		await logScimAudit(c, {
			action: "scim.user.update",
			resourceType: "scim_user",
			resourceId: user.id,
			targetUser: user,
			metadata: { changes: { name: { old: oldName, new: name } } },
		});
	}

	// Reactivation via ensureMembership creates a fresh `developer` membership;
	// re-apply group mappings so a user in an admin/owner group isn't downgraded.
	await recomputeUserAccess(c, user.id, orgId);

	const membership = await getMembership(user.id, orgId);
	return scimJson(toScimUser(user, true, membership?.scimExternalId));
});

interface ScimPatchOp {
	op?: string;
	path?: string;
	value?: unknown;
}

scim.patch("/Users/:id", async (c) => {
	const orgId = c.get("scimOrgId");
	const id = c.req.param("id");
	const payload = await c.req
		.json<{ schemas?: string[]; Operations?: ScimPatchOp[] }>()
		.catch(() => null);

	if (!payload?.Operations) {
		return scimError(400, "Invalid PatchOp request");
	}
	void SCHEMA_PATCH;

	const user = await db.query.user.findFirst({
		where: { id: { eq: id } },
		columns: { id: true, email: true, name: true },
	});

	if (!user) {
		return scimError(404, "User not found");
	}

	const pushed = { ...user, ...resolvePatchedIdentity(payload.Operations) };
	const wasMember = await isMember(user.id, orgId);
	let requested: boolean | undefined;

	for (const op of payload.Operations) {
		const operation = (op.op ?? "").toLowerCase();
		if (operation === "remove" && op.path === "active") {
			requested = false;
			continue;
		}

		// Okta/Entra toggle activation with { op: "replace", value: { active } }
		// or { op: "replace", path: "active", value }. Entra sends "True"/"False".
		if (operation === "replace") {
			if (op.path === "active") {
				requested = parseScimBoolean(op.value);
			} else if (
				op.value &&
				typeof op.value === "object" &&
				"active" in op.value
			) {
				requested = parseScimBoolean((op.value as { active: unknown }).active);
			}
		}
	}

	const active = requested ?? wasMember;

	// A PATCH that neither targets a member nor activates one shouldn't reveal
	// the user to a foreign token.
	if (!wasMember && !active) {
		if (requested === false) {
			await confirmRemovedMember(orgId, pushed);
		} else {
			await keepPushed(orgId, pushed);
		}
		return scimError(404, "User not found");
	}

	if (active) {
		const removed = await rejectRemovedMember(c, pushed, "activate");
		if (removed) {
			return removed;
		}
		if (!wasMember && (await hasUnconfirmedSignIn(user.id, orgId))) {
			return await rejectProvisioning(
				c,
				user,
				"activate",
				null,
				"email_unverified",
			);
		}
		let membershipCreated: boolean;
		try {
			membershipCreated = await ensureMembership(pushed, orgId);
		} catch (error) {
			return await rejectFailedJoin(c, pushed, "activate", error);
		}
		if (membershipCreated) {
			await logScimAudit(c, {
				action: "scim.user.activate",
				resourceType: "scim_user",
				resourceId: user.id,
				targetUser: user,
				metadata: { resourceName: user.email },
			});
		}
		// New/reactivated membership defaults to `developer`; re-apply mappings.
		await recomputeUserAccess(c, user.id, orgId);
	} else if (wasMember) {
		if (await removeMembership(pushed, orgId)) {
			await logScimAudit(c, {
				action: "scim.user.deactivate",
				resourceType: "scim_user",
				resourceId: user.id,
				targetUser: user,
				metadata: { resourceName: user.email },
			});
		}
	}

	const membership = active ? await getMembership(user.id, orgId) : null;
	return scimJson(toScimUser(user, active, membership?.scimExternalId));
});

scim.delete("/Users/:id", async (c) => {
	const orgId = c.get("scimOrgId");
	const id = c.req.param("id");

	const user = await db.query.user.findFirst({
		where: { id: { eq: id } },
		columns: { id: true, email: true },
	});

	if (!user) {
		return scimError(404, "User not found");
	}

	if (await isMember(user.id, orgId)) {
		if (await removeMembership(user, orgId)) {
			await logScimAudit(c, {
				action: "scim.user.deprovision",
				resourceType: "scim_user",
				resourceId: user.id,
				targetUser: user,
				metadata: { resourceName: user.email },
			});
		}
	} else {
		await confirmRemovedMember(orgId, user);
	}
	return new Response(null, { status: 204 });
});

// --- Groups ----------------------------------------------------------------
// The IdP pushes groups + membership here. Membership drives each user's role
// and team through the mappings configured by organization admins.

interface ScimGroupRow {
	id: string;
	displayName: string;
	externalId: string | null;
}

async function groupMemberUserIds(groupId: string): Promise<string[]> {
	const rows = await db.query.scimGroupMember.findMany({
		where: { scimGroupId: { eq: groupId } },
		columns: { userId: true },
	});
	return rows.map((r) => r.userId);
}

async function findUsersByIds(userIds: string[]) {
	return userIds.length
		? await db.query.user.findMany({
				where: { id: { in: userIds } },
				columns: { id: true, email: true },
			})
		: [];
}

async function toScimGroup(group: ScimGroupRow) {
	const users = await findUsersByIds(await groupMemberUserIds(group.id));
	return formatScimGroup(group, users);
}

function formatScimGroup(
	group: ScimGroupRow,
	users: { id: string; email: string }[],
) {
	return {
		schemas: [SCHEMA_GROUP],
		id: group.id,
		displayName: group.displayName,
		...(group.externalId ? { externalId: group.externalId } : {}),
		members: users.map((u) => ({ value: u.id, display: u.email })),
		meta: {
			resourceType: "Group",
			location: `${apiUrl}/scim/v2/Groups/${group.id}`,
		},
	};
}

// Add users to a group (creating membership rows for users that exist) and
// recompute each affected user's role.
async function addGroupMembers(
	c: Context<ScimVars>,
	groupId: string,
	orgId: string,
	userIds: string[],
) {
	for (const userId of userIds) {
		// Only add users who belong to this org: a token for one org must not add
		// another org's user to a group (which would then leak their email via
		// toScimGroup).
		if (!(await isMember(userId, orgId))) {
			continue;
		}
		const present = await db.query.scimGroupMember.findFirst({
			where: {
				scimGroupId: { eq: groupId },
				userId: { eq: userId },
			},
			columns: { id: true },
		});
		if (!present) {
			await db
				.insert(tables.scimGroupMember)
				.values({ scimGroupId: groupId, userId });
		}
		await recomputeUserAccess(c, userId, orgId);
	}
}

// Role mappings match on group displayName, so renaming a group changes which
// mapping (if any) its members resolve to. Recompute every current member.
async function recomputeGroupMembers(
	c: Context<ScimVars>,
	groupId: string,
	orgId: string,
) {
	for (const userId of await groupMemberUserIds(groupId)) {
		await recomputeUserAccess(c, userId, orgId);
	}
}

// displayName must stay unique within an org: role mappings key off it, so a
// duplicate would make the mapped role for that name ambiguous. `excludeId`
// skips the group being renamed.
async function displayNameTaken(
	orgId: string,
	displayName: string,
	excludeId?: string,
): Promise<boolean> {
	const existing = await db.query.scimGroup.findFirst({
		where: {
			organizationId: { eq: orgId },
			displayName: { eq: displayName },
		},
		columns: { id: true },
	});
	return !!existing && existing.id !== excludeId;
}

async function removeGroupMembers(
	c: Context<ScimVars>,
	groupId: string,
	orgId: string,
	userIds: string[],
) {
	for (const userId of userIds) {
		await db
			.delete(tables.scimGroupMember)
			.where(
				and(
					eq(tables.scimGroupMember.scimGroupId, groupId),
					eq(tables.scimGroupMember.userId, userId),
				),
			);
		await recomputeUserAccess(c, userId, orgId);
	}
}

// Replace a group's membership with exactly `targetUserIds`.
async function replaceGroupMembers(
	c: Context<ScimVars>,
	groupId: string,
	orgId: string,
	targetUserIds: string[],
) {
	const current = await groupMemberUserIds(groupId);
	const target = new Set(targetUserIds);
	const toRemove = current.filter((id) => !target.has(id));
	const toAdd = targetUserIds.filter((id) => !current.includes(id));
	await removeGroupMembers(c, groupId, orgId, toRemove);
	await addGroupMembers(c, groupId, orgId, toAdd);
}

interface ScimGroupPayload {
	displayName?: string;
	externalId?: string;
	members?: { value?: string }[];
}

function memberValues(members: { value?: string }[] | undefined): string[] {
	return (members ?? []).map((m) => m.value).filter((v): v is string => !!v);
}

scim.get("/Groups", async (c) => {
	const orgId = c.get("scimOrgId");
	const startIndex = Math.max(1, Number(c.req.query("startIndex")) || 1);
	const perPage = parseCount(c.req.query("count"));
	const filter = c.req.query("filter");
	const nameMatch = filter?.match(/displayName\s+eq\s+"([^"]+)"/i);

	// Okta resolves a group by displayName before pushing membership; answer that
	// with a single targeted lookup rather than scanning every group.
	if (nameMatch) {
		const group = await db.query.scimGroup.findFirst({
			where: {
				organizationId: { eq: orgId },
				displayName: { eq: nameMatch[1] },
			},
			columns: { id: true, displayName: true, externalId: true },
		});
		const page = group && perPage > 0 ? [await toScimGroup(group)] : [];
		return scimJson({
			schemas: [SCHEMA_LIST],
			totalResults: group ? 1 : 0,
			startIndex,
			itemsPerPage: page.length,
			Resources: page,
		});
	}

	const [{ total }] = await db
		.select({ total: count() })
		.from(tables.scimGroup)
		.where(eq(tables.scimGroup.organizationId, orgId));

	const groups =
		perPage > 0
			? await db.query.scimGroup.findMany({
					where: { organizationId: { eq: orgId } },
					columns: { id: true, displayName: true, externalId: true },
					orderBy: { createdAt: "desc" },
					limit: perPage,
					offset: startIndex - 1,
				})
			: [];

	const memberships = groups.length
		? await db.query.scimGroupMember.findMany({
				where: { scimGroupId: { in: groups.map((g) => g.id) } },
				columns: { scimGroupId: true, userId: true },
			})
		: [];
	const users = await findUsersByIds([
		...new Set(memberships.map((m) => m.userId)),
	]);
	const usersById = new Map(users.map((u) => [u.id, u]));
	const membersByGroup = new Map<string, { id: string; email: string }[]>();
	for (const m of memberships) {
		const member = usersById.get(m.userId);
		if (!member) {
			continue;
		}
		const list = membersByGroup.get(m.scimGroupId) ?? [];
		list.push(member);
		membersByGroup.set(m.scimGroupId, list);
	}

	return scimJson({
		schemas: [SCHEMA_LIST],
		totalResults: total,
		startIndex,
		itemsPerPage: groups.length,
		Resources: groups.map((g) =>
			formatScimGroup(g, membersByGroup.get(g.id) ?? []),
		),
	});
});

scim.get("/Groups/:id", async (c) => {
	const orgId = c.get("scimOrgId");
	const group = await db.query.scimGroup.findFirst({
		where: {
			id: { eq: c.req.param("id") },
			organizationId: { eq: orgId },
		},
		columns: { id: true, displayName: true, externalId: true },
	});
	if (!group) {
		return scimError(404, "Group not found");
	}
	return scimJson(await toScimGroup(group));
});

scim.post("/Groups", async (c) => {
	const orgId = c.get("scimOrgId");
	const payload = await c.req.json<ScimGroupPayload>().catch(() => null);

	if (!payload?.displayName) {
		return scimError(400, "displayName is required");
	}

	if (await displayNameTaken(orgId, payload.displayName)) {
		return scimError(409, "Group already exists");
	}

	const [group] = await db
		.insert(tables.scimGroup)
		.values({
			organizationId: orgId,
			displayName: payload.displayName,
			externalId: payload.externalId ?? null,
		})
		.returning({
			id: tables.scimGroup.id,
			displayName: tables.scimGroup.displayName,
			externalId: tables.scimGroup.externalId,
		});

	await logScimAudit(c, {
		action: "scim.group.create",
		resourceType: "scim_group",
		resourceId: group.id,
		metadata: { resourceName: group.displayName },
	});

	await addGroupMembers(c, group.id, orgId, memberValues(payload.members));

	return scimJson(await toScimGroup(group), 201);
});

scim.put("/Groups/:id", async (c) => {
	const orgId = c.get("scimOrgId");
	const payload = await c.req.json<ScimGroupPayload>().catch(() => null);

	if (!payload) {
		return scimError(400, "Invalid request body");
	}

	const group = await db.query.scimGroup.findFirst({
		where: {
			id: { eq: c.req.param("id") },
			organizationId: { eq: orgId },
		},
		columns: { id: true, displayName: true, externalId: true },
	});
	if (!group) {
		return scimError(404, "Group not found");
	}

	if (payload.displayName) {
		const conflict = await renameGroup(c, group, payload.displayName);
		if (conflict) {
			return conflict;
		}
	}

	await replaceGroupMembers(c, group.id, orgId, memberValues(payload.members));

	return scimJson(await toScimGroup(group));
});

interface ScimGroupPatchOp {
	op?: string;
	path?: string;
	value?: unknown;
}

function patchMemberValues(value: unknown): string[] {
	const entries = Array.isArray(value) ? value : [value];
	return entries
		.map((v) =>
			v && typeof v === "object" && "value" in v
				? (v as { value?: unknown }).value
				: v,
		)
		.filter((v): v is string => typeof v === "string" && v.length > 0);
}

// Renames a group after checking displayName uniqueness. Returns a 409 SCIM
// error Response when the target name is taken, otherwise null.
async function renameGroup(
	c: Context<ScimVars>,
	group: ScimGroupRow,
	displayName: string,
): Promise<Response | null> {
	if (displayName === group.displayName) {
		return null;
	}
	const orgId = c.get("scimOrgId");
	if (await displayNameTaken(orgId, displayName, group.id)) {
		return scimError(409, "A group with this displayName already exists");
	}
	const oldName = group.displayName;
	await db
		.update(tables.scimGroup)
		.set({ displayName })
		.where(eq(tables.scimGroup.id, group.id));
	group.displayName = displayName;
	await logScimAudit(c, {
		action: "scim.group.update",
		resourceType: "scim_group",
		resourceId: group.id,
		metadata: {
			resourceName: displayName,
			changes: { displayName: { old: oldName, new: displayName } },
		},
	});
	// A rename changes which mapping current members resolve to; recompute them.
	await recomputeGroupMembers(c, group.id, orgId);
	return null;
}

scim.patch("/Groups/:id", async (c) => {
	const orgId = c.get("scimOrgId");
	const payload = await c.req
		.json<{ Operations?: ScimGroupPatchOp[] }>()
		.catch(() => null);

	if (!payload?.Operations) {
		return scimError(400, "Invalid PatchOp request");
	}

	const group = await db.query.scimGroup.findFirst({
		where: {
			id: { eq: c.req.param("id") },
			organizationId: { eq: orgId },
		},
		columns: { id: true, displayName: true, externalId: true },
	});
	if (!group) {
		return scimError(404, "Group not found");
	}

	for (const op of payload.Operations) {
		const operation = (op.op ?? "").toLowerCase();
		const path = op.path ?? "";

		if (operation === "add" && path === "members") {
			await addGroupMembers(c, group.id, orgId, patchMemberValues(op.value));
			continue;
		}

		if (operation === "remove") {
			// Remove a specific member: path `members[value eq "userId"]`.
			const single = path.match(/members\[value eq "([^"]+)"\]/i);
			if (single) {
				await removeGroupMembers(c, group.id, orgId, [single[1]]);
			} else if (path === "members") {
				// Entra removes specific members via a value list; only a valueless
				// remove clears the whole group.
				const ids = patchMemberValues(op.value);
				if (ids.length > 0) {
					await removeGroupMembers(c, group.id, orgId, ids);
				} else if (op.value === undefined || op.value === null) {
					await replaceGroupMembers(c, group.id, orgId, []);
				}
			}
			continue;
		}

		if (operation === "replace") {
			if (path === "members") {
				await replaceGroupMembers(
					c,
					group.id,
					orgId,
					patchMemberValues(op.value),
				);
			} else if (path === "displayName" && typeof op.value === "string") {
				const conflict = await renameGroup(c, group, op.value);
				if (conflict) {
					return conflict;
				}
			} else if (
				op.value &&
				typeof op.value === "object" &&
				"displayName" in op.value &&
				typeof (op.value as { displayName: unknown }).displayName === "string"
			) {
				const conflict = await renameGroup(
					c,
					group,
					(op.value as { displayName: string }).displayName,
				);
				if (conflict) {
					return conflict;
				}
			}
		}
	}

	return scimJson(await toScimGroup(group));
});

scim.delete("/Groups/:id", async (c) => {
	const orgId = c.get("scimOrgId");
	const group = await db.query.scimGroup.findFirst({
		where: {
			id: { eq: c.req.param("id") },
			organizationId: { eq: orgId },
		},
		columns: { id: true, displayName: true },
	});
	if (!group) {
		return scimError(404, "Group not found");
	}

	const formerMembers = await groupMemberUserIds(group.id);
	await db.delete(tables.scimGroup).where(eq(tables.scimGroup.id, group.id));

	await logScimAudit(c, {
		action: "scim.group.delete",
		resourceType: "scim_group",
		resourceId: group.id,
		metadata: { resourceName: group.displayName },
	});

	// Cascade removed the membership rows; recompute the former members' roles.
	for (const userId of formerMembers) {
		await recomputeUserAccess(c, userId, orgId);
	}

	return new Response(null, { status: 204 });
});

export default scim;
