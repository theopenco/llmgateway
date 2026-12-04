import { OpenAPIHono } from "@hono/zod-openapi";
import { APIError } from "better-auth/api";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { apiAuth as auth } from "@/auth/config.js";
import {
	MAX_PASSWORD_LENGTH,
	MIN_PASSWORD_LENGTH,
} from "@/auth/password-policy.js";
import {
	anonymizeBillingRecordsForEmail,
	findSoleMemberOrganizations,
	tearDownSoleMemberOrganizations,
} from "@/lib/account-deletion.js";
import {
	buildUserDataExport,
	userDataExportSchema,
} from "@/lib/data-export.js";
import { requestEmailChange } from "@/lib/email-change.js";
import {
	deleteResendContact,
	updateResendContact,
} from "@/lib/resend-contacts.js";
import { getAdminRole } from "@/middleware/admin.js";
import { createRoute } from "@/utils/create-route.js";
import { notifyUserAccountDeleted } from "@/utils/discord.js";
import { computeProfileData, profileSchema } from "@/utils/profile.js";
import { tryConsumeRateLimit } from "@/utils/public-rate-limit.js";

import {
	and,
	db,
	cdb,
	drizzleCache,
	eq,
	getTableName,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { getEnterpriseLicenseStatus } from "@llmgateway/shared/enterprise-license";

import type { AdminRole } from "@/middleware/admin.js";
import type { ServerTypes } from "@/vars.js";

export const user = new OpenAPIHono<ServerTypes>();

const USERNAME_REGEX = /^[a-z0-9_-]{3,30}$/;

const publicUserSchema = z.object({
	id: z.string(),
	email: z.string(),
	name: z.string().nullable(),
	onboardingCompleted: z.boolean(),
	emailVerified: z.boolean(),
	isAdmin: z.boolean(),
	adminRole: z.enum(["admin", "support", "viewer"]).nullable(),
	username: z.string().nullable(),
	profilePublic: z.boolean(),
	profileHidePicture: z.boolean(),
	bio: z.string().nullable(),
	githubUsername: z.string().nullable(),
	xUsername: z.string().nullable(),
	accounts: z.array(
		z.object({
			providerId: z.string(),
		}),
	),
	hasPasskeys: z.boolean(),
	isSsoUser: z.boolean(),
});

const enterpriseLicenseSchema = z.object({
	status: z.enum([
		"missing",
		"invalid",
		"not_yet_valid",
		"active",
		"grace",
		"expired",
		"development",
	]),
	enterpriseEnabled: z.boolean(),
	whiteLabelEnabled: z.boolean(),
	kind: z.enum(["enterprise", "white_label"]).nullable(),
	organizationId: z.string().nullable(),
	expiresAt: z.string().nullable(),
	graceEndsAt: z.string().nullable(),
});

async function getUserAuthInfo(userId: string) {
	const [accounts, passkeys] = await Promise.all([
		db.query.account.findMany({
			where: { userId },
		}),
		db.query.passkey.findMany({
			where: { userId },
		}),
	]);
	// A user authenticated via enterprise SSO/SCIM has an `account` whose
	// providerId matches a registered `ssoProvider` connection slug. Resolving
	// it here lets the frontend treat these users specially without shipping the
	// list of connection slugs to the client.
	const providerIds = accounts.map((a) => a.providerId);
	const ssoAccount =
		providerIds.length > 0
			? await db.query.ssoProvider.findFirst({
					columns: { id: true },
					where: { providerId: { in: providerIds } },
				})
			: null;
	return {
		accounts: accounts.map((a) => ({ providerId: a.providerId })),
		hasPasskeys: passkeys.length > 0,
		hasCredentialAccount: accounts.some((a) => a.providerId === "credential"),
		isSsoUser: !!ssoAccount,
	};
}

function toPublicUser(
	userRecord: typeof tables.user.$inferSelect,
	authInfo: {
		accounts: { providerId: string }[];
		hasPasskeys: boolean;
		isSsoUser: boolean;
	},
	adminRole: AdminRole | null,
): z.infer<typeof publicUserSchema> {
	return {
		id: userRecord.id,
		email: userRecord.email,
		name: userRecord.name,
		onboardingCompleted: userRecord.onboardingCompleted,
		emailVerified: userRecord.emailVerified,
		isAdmin: adminRole === "admin",
		adminRole,
		username: userRecord.username,
		profilePublic: userRecord.profilePublic,
		profileHidePicture: userRecord.profileHidePicture,
		bio: userRecord.bio,
		githubUsername: userRecord.githubUsername,
		xUsername: userRecord.xUsername,
		accounts: authInfo.accounts,
		hasPasskeys: authInfo.hasPasskeys,
		isSsoUser: authInfo.isSsoUser,
	};
}

const get = createRoute({
	method: "get",
	path: "/me",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						user: publicUserSchema.openapi({}),
						enterpriseLicense: enterpriseLicenseSchema.openapi({}),
					}),
				},
			},
			description: "User response object.",
		},
	},
});

user.openapi(get, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const [user, authInfo] = await Promise.all([
		db.query.user.findFirst({
			where: {
				id: authUser.id,
			},
		}),
		getUserAuthInfo(authUser.id),
	]);
	if (!user) {
		throw new HTTPException(404, {
			message: "User not found",
		});
	}

	const adminRole = getAdminRole(user);
	const license = getEnterpriseLicenseStatus();

	return c.json({
		user: toPublicUser(user, authInfo, adminRole),
		enterpriseLicense: {
			status: license.status,
			enterpriseEnabled: license.enterpriseEnabled,
			whiteLabelEnabled:
				license.enterpriseEnabled && license.kind === "white_label",
			kind: license.kind,
			organizationId: license.organizationId,
			expiresAt: license.expiresAt,
			graceEndsAt: license.graceEndsAt,
		},
	});
});

const updateUserSchema = z.object({
	currentPassword: z.string().min(1).optional(),
	name: z.string().optional(),
	// Lowercased to match better-auth, which stores emails lowercase and looks
	// them up lowercased on sign-in — a mixed-case stored email is unloginable.
	email: z
		.string()
		.transform((v) => v.trim().toLowerCase())
		.pipe(z.string().email("Invalid email address"))
		.optional(),
	username: z
		.string()
		.transform((v) => v.trim().toLowerCase())
		.pipe(
			z
				.string()
				.regex(
					USERNAME_REGEX,
					"Username must be 3-30 characters using lowercase letters, numbers, hyphens or underscores",
				),
		)
		.nullable()
		.optional(),
	profilePublic: z.boolean().optional(),
	profileHidePicture: z.boolean().optional(),
	bio: z.string().max(280).nullable().optional(),
	githubUsername: z.string().max(100).nullable().optional(),
	xUsername: z.string().max(100).nullable().optional(),
});

const completeOnboardingSchema = z.object({});

const updatePasswordSchema = z.object({
	currentPassword: z
		.string({ error: "Current password is required" })
		.min(1, "Current password is required"),
	newPassword: z
		.string()
		.min(
			MIN_PASSWORD_LENGTH,
			`Password must be at least ${MIN_PASSWORD_LENGTH} characters`,
		)
		.max(
			MAX_PASSWORD_LENGTH,
			`Password must be at most ${MAX_PASSWORD_LENGTH} characters`,
		),
});

function handlePasswordChangeError(error: unknown): never {
	if (error instanceof APIError) {
		switch (error.body?.code) {
			case "INVALID_PASSWORD":
			case "CREDENTIAL_ACCOUNT_NOT_FOUND":
				throw new HTTPException(401, {
					message: "Current password is incorrect",
				});
			case "PASSWORD_TOO_SHORT":
			case "PASSWORD_TOO_LONG":
				throw new HTTPException(400, {
					message: `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters`,
				});
		}
	}
	throw error;
}

const deletePasskey = createRoute({
	method: "delete",
	path: "/me/passkeys/{id}",
	request: {
		params: z.object({
			id: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Passkey deleted successfully.",
		},
	},
});

user.openapi(deletePasskey, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();

	await db
		.delete(tables.passkey)
		.where(
			and(eq(tables.passkey.id, id), eq(tables.passkey.userId, authUser.id)),
		);

	return c.json({
		message: "Passkey deleted successfully",
	});
});

const updateUser = createRoute({
	method: "patch",
	path: "/me",
	request: {
		body: {
			content: {
				"application/json": {
					schema: updateUserSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						user: publicUserSchema.openapi({}),
						message: z.string(),
					}),
				},
			},
			description: "User updated successfully.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Bad request.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		429: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Too many email change requests.",
		},
		503: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Email delivery is not configured.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "User not found.",
		},
	},
});

user.openapi(updateUser, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { email, currentPassword, ...updateData } = c.req.valid("json");

	const [userRecord, authInfo] = await Promise.all([
		db.query.user.findFirst({
			where: {
				id: authUser.id,
			},
		}),
		getUserAuthInfo(authUser.id),
	]);

	if (!userRecord) {
		throw new HTTPException(404, {
			message: "User not found",
		});
	}

	// Block email changes for users without password authentication
	if (email && !authInfo.hasCredentialAccount) {
		throw new HTTPException(400, {
			message:
				"Email cannot be changed for accounts without password authentication",
		});
	}

	const emailChanged =
		email !== undefined && email !== userRecord.email.toLowerCase();

	// Resolve the final state. `username` is only present in updateData when the
	// client explicitly sends it (including null to clear it); otherwise the
	// existing value is kept.
	const finalUsername =
		"username" in updateData ? updateData.username : userRecord.username;
	const finalProfilePublic =
		updateData.profilePublic ?? userRecord.profilePublic;

	// A username is required before a profile can be public. Validate the final
	// state so clearing the username can't leave a public profile without one.
	if (finalProfilePublic && !finalUsername) {
		throw new HTTPException(400, {
			message: "Choose a username before making your profile public",
		});
	}

	// Enforce username uniqueness (case-insensitive, excluding the current user).
	if (updateData.username) {
		const existing = await db.query.user.findFirst({
			where: {
				username: updateData.username,
				id: { ne: authUser.id },
			},
		});
		if (existing) {
			throw new HTTPException(400, {
				message: "That username is already taken",
			});
		}
	}

	if (emailChanged) {
		await requestEmailChange(
			userRecord,
			email,
			currentPassword,
			c.req.raw.headers,
		);
	}

	const [updatedUser] = await db
		.update(tables.user)
		.set({ ...updateData, updatedAt: new Date() })
		.where(eq(tables.user.id, authUser.id))
		.returning();

	if (updateData.name !== undefined) {
		await updateResendContact(updatedUser, { name: updateData.name });
	}

	const adminRole = getAdminRole(updatedUser);

	return c.json({
		user: toPublicUser(updatedUser, authInfo, adminRole),
		message: emailChanged
			? "Check your new email address to confirm the change. Your current address remains active until then."
			: "User updated successfully",
	});
});

const updatePassword = createRoute({
	method: "put",
	path: "/password",
	request: {
		body: {
			content: {
				"application/json": {
					schema: updatePasswordSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Password updated successfully.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: `Invalid request or new password outside ${MIN_PASSWORD_LENGTH}-${MAX_PASSWORD_LENGTH} characters.`,
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized or incorrect current password.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "User not found.",
		},
	},
});

user.openapi(
	updatePassword,
	async (c) => {
		const authUser = c.get("user");

		if (!authUser) {
			throw new HTTPException(401, {
				message: "Unauthorized",
			});
		}

		const { currentPassword, newPassword } = c.req.valid("json");

		const result = await auth.api
			.changePassword({
				body: {
					currentPassword,
					newPassword,
				},
				headers: c.req.raw.headers,
				returnHeaders: true,
			})
			.catch(handlePasswordChangeError);

		for (const cookie of result.headers.getSetCookie()) {
			c.header("set-cookie", cookie, { append: true });
		}
		const token = result.headers.get("set-auth-token");
		if (token) {
			c.header("set-auth-token", token);
			c.header("Access-Control-Expose-Headers", "set-auth-token", {
				append: true,
			});
		}

		return c.json({
			message: "Password updated successfully",
		});
	},
	(result, c) => {
		if (!result.success) {
			return c.json(
				{
					message:
						result.error.issues[0]?.message ??
						"Invalid password change request",
				},
				400,
			);
		}
		return undefined;
	},
);

const soleMemberOrganizationSchema = z.object({
	id: z.string(),
	name: z.string(),
	kind: z.enum(["default", "chat", "devpass"]),
	plan: z.enum(["free", "pro", "enterprise"]),
	devPlan: z.enum(["none", "lite", "pro", "max"]),
	chatPlan: z.enum(["none", "starter", "plus", "pro"]),
	credits: z.string(),
	hasForfeitableCredits: z.boolean(),
	activeSubscriptions: z.number(),
});

const getDeletionPreview = createRoute({
	method: "get",
	path: "/me/deletion-preview",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						organizations: z.array(soleMemberOrganizationSchema),
						activeSubscriptions: z.number(),
						forfeitedCredits: z.string(),
					}),
				},
			},
			description:
				"Organizations that will be closed, the subscriptions that will be cancelled, and the credits that will be forfeited, if the account is deleted.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
	},
});

user.openapi(getDeletionPreview, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const organizations = await findSoleMemberOrganizations(authUser.id);

	return c.json(
		{
			organizations: organizations.map((org) => ({
				id: org.id,
				name: org.name,
				kind: org.kind,
				plan: org.plan,
				devPlan: org.devPlan,
				chatPlan: org.chatPlan,
				credits: org.credits,
				hasForfeitableCredits: org.hasForfeitableCredits,
				activeSubscriptions: org.subscriptionIds.length,
			})),
			activeSubscriptions: organizations.reduce(
				(total, org) => total + org.subscriptionIds.length,
				0,
			),
			forfeitedCredits: organizations
				.reduce(
					(total, org) => total.plus(new Decimal(org.credits)),
					new Decimal(0),
				)
				.toString(),
		},
		200,
	);
});

const exportUserData = createRoute({
	method: "get",
	path: "/me/export",
	summary: "Export my personal data",
	description:
		"Returns a bounded JSON download of account-scoped records. Notes identify truncation and a contact for authorized access review; this download alone is not a complete response to every access or portability request. Credentials, organization-owned request logs and security audit records are excluded; the payload documents each exclusion and why.",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: userDataExportSchema,
				},
			},
			description: "The user's personal data as a JSON download.",
		},
	},
});

// One export fans out into ~20 queries and serializes a whole chat history,
// including base64 attachments, so a loop on it is a cheap way for a single
// account to exhaust the database pool. The window is far above what exercising
// Art. 15 needs, and bounds that.
const EXPORT_RATE_LIMIT_MAX = 5;
const EXPORT_RATE_LIMIT_WINDOW_SECONDS = 60 * 60;

// Only the 200 is declared: the 401/404/429/503 paths throw `HTTPException` and are
// rendered by the global error handler, matching the other download routes here.
user.openapi(exportUserData, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	// Keyed by user, not IP: the cost is per account's data, and the session is
	// the only identity that can reach this route.
	// Fails closed: an export is expensive and must not bypass the limit.
	const rateLimitState = await tryConsumeRateLimit(
		`user_data_export:${authUser.id}`,
		EXPORT_RATE_LIMIT_MAX,
		EXPORT_RATE_LIMIT_WINDOW_SECONDS,
	);

	if (rateLimitState === "unavailable") {
		throw new HTTPException(503, {
			message:
				"Data export is temporarily unavailable. Please try again later.",
		});
	}

	if (rateLimitState === "limited") {
		throw new HTTPException(429, {
			message:
				"Too many data export requests. Please try again in an hour, or email contact@llmgateway.io.",
		});
	}

	const data = await buildUserDataExport(authUser.id);

	if (!data) {
		throw new HTTPException(404, {
			message: "User not found",
		});
	}

	// Content-Disposition makes the browser write the file to disk under a
	// sensible name instead of rendering a wall of JSON.
	c.header(
		"Content-Disposition",
		`attachment; filename="llmgateway-data-export-${authUser.id}.json"`,
	);
	// Personal data — never let a shared cache hold a copy.
	c.header("Cache-Control", "no-store");

	return c.json(data, 200);
});

const deleteUser = createRoute({
	method: "delete",
	path: "/me",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
						cancelledSubscriptions: z.number(),
						closedOrganizations: z.number(),
						forfeitedCredits: z.string(),
					}),
				},
			},
			description: "User deleted successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "User not found.",
		},
	},
});

user.openapi(deleteUser, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const userRecord = await db.query.user.findFirst({
		where: {
			id: authUser.id,
		},
	});

	if (!userRecord) {
		throw new HTTPException(404, {
			message: "User not found",
		});
	}

	// Cancel billing before touching anything else. Deleting the user only
	// cascades away their membership rows, so an organization they were the last
	// member of would otherwise survive with a live Stripe subscription and no
	// way to reach it — DevPass and Chat orgs are personal, so that is always the
	// case for them. Doing this first means a Stripe failure aborts the deletion
	// with the account still intact and retryable, rather than deleting the
	// account while the card keeps being charged.
	const closedOrganizations = await tearDownSoleMemberOrganizations(
		authUser.id,
	);
	const cancelledSubscriptions = closedOrganizations.reduce(
		(total, org) => total + org.subscriptionIds.length,
		0,
	);
	const forfeitedCredits = closedOrganizations
		.reduce(
			(total, org) => total.plus(new Decimal(org.credits)),
			new Decimal(0),
		)
		.toString();

	// Strip the account email out of the billing tables that outlive the user
	// row. `payment_failure` cascades from `organization`, and organizations are
	// kept (marked deleted) for the 10-year accounting period, so the address
	// would otherwise survive the erasure indefinitely.
	const anonymizedBillingRecords = await anonymizeBillingRecordsForEmail(
		userRecord.email,
		closedOrganizations.map((org) => org.id),
	);

	if (anonymizedBillingRecords > 0) {
		logger.info(
			`Anonymized ${anonymizedBillingRecords} payment failure record(s) on account deletion of user ${authUser.id}`,
		);
	}

	// Sign out before deleting the user: the delete cascades the session rows
	// away, after which better-auth can no longer resolve the session to revoke
	// it or emit the cookie-clearing headers.
	const signOutResult = await auth.api.signOut({
		headers: c.req.raw.headers,
		returnHeaders: true,
	});

	await cdb.delete(tables.user).where(eq(tables.user.id, authUser.id));
	// FK cascades bypass child-table mutation hooks; evict after the cascade.
	await drizzleCache.onMutate({ tables: [getTableName(tables.apiKey)] });

	// The delete cascades the user's API keys and memberships without touching
	// the query cache; evict the gateway's copies so they stop authorizing now.
	await drizzleCache.onMutate({
		tables: [
			getTableName(tables.apiKey),
			getTableName(tables.userOrganization),
			getTableName(tables.userProject),
		],
	});

	await notifyUserAccountDeleted(userRecord.email, userRecord.name, {
		closedOrganizations: closedOrganizations.length,
		cancelledSubscriptions,
		forfeitedCredits,
	});

	await deleteResendContact(userRecord);

	for (const cookie of signOutResult.headers.getSetCookie()) {
		c.header("set-cookie", cookie, { append: true });
	}

	return c.json({
		message: "Account deleted successfully",
		cancelledSubscriptions,
		closedOrganizations: closedOrganizations.length,
		forfeitedCredits,
	});
});

const completeOnboarding = createRoute({
	method: "post",
	path: "/me/complete-onboarding",
	request: {
		body: {
			content: {
				"application/json": {
					schema: completeOnboardingSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						user: publicUserSchema.openapi({}),
						message: z.string(),
					}),
				},
			},
			description: "Onboarding completed successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "User not found.",
		},
	},
});

user.openapi(completeOnboarding, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const userRecord = await db.query.user.findFirst({
		where: {
			id: authUser.id,
		},
	});

	if (!userRecord) {
		throw new HTTPException(404, {
			message: "User not found",
		});
	}

	const [updatedUser] = await db
		.update(tables.user)
		.set({
			onboardingCompleted: true,
		})
		.where(eq(tables.user.id, authUser.id))
		.returning();

	const authInfo = await getUserAuthInfo(authUser.id);

	await updateResendContact(updatedUser, {
		attributes: { onboarding_completed: true },
	});

	const adminRole = getAdminRole(updatedUser);

	return c.json({
		user: toPublicUser(updatedUser, authInfo, adminRole),
		message: "Onboarding completed successfully",
	});
});

const getProfile = createRoute({
	method: "get",
	path: "/profile",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ profile: profileSchema }),
				},
			},
			description: "The authenticated user's DevPass profile data.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Unauthorized.",
		},
	},
});

user.openapi(getProfile, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const profile = await computeProfileData(authUser.id);

	if (!profile) {
		throw new HTTPException(404, { message: "User not found" });
	}

	return c.json({ profile }, 200);
});

const getFavorites = createRoute({
	method: "get",
	path: "/favorites",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ favorites: z.array(z.string()) }),
				},
			},
			description: "List of favorite model IDs.",
		},
	},
});

user.openapi(getFavorites, async (c) => {
	const authUser = c.get("user");
	if (!authUser) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const rows = await db.query.userFavoriteModel.findMany({
		where: { userId: authUser.id },
	});
	return c.json({ favorites: rows.map((r) => r.modelId) });
});

const addFavorite = createRoute({
	method: "post",
	path: "/favorites",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({ modelId: z.string() }),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Favorite added.",
		},
	},
});

user.openapi(addFavorite, async (c) => {
	const authUser = c.get("user");
	if (!authUser) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { modelId } = c.req.valid("json");
	await db
		.insert(tables.userFavoriteModel)
		.values({ userId: authUser.id, modelId })
		.onConflictDoNothing();
	return c.json({ message: "ok" });
});

const removeFavorite = createRoute({
	method: "delete",
	path: "/favorites",
	request: {
		query: z.object({ modelId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Favorite removed.",
		},
	},
});

user.openapi(removeFavorite, async (c) => {
	const authUser = c.get("user");
	if (!authUser) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { modelId } = c.req.valid("query");
	await db
		.delete(tables.userFavoriteModel)
		.where(
			and(
				eq(tables.userFavoriteModel.userId, authUser.id),
				eq(tables.userFavoriteModel.modelId, modelId),
			),
		);
	return c.json({ message: "ok" });
});
