import { createHmac } from "node:crypto";

import {
	getCurrentAdapter,
	runWithTransaction,
} from "@better-auth/core/context";
import {
	APIError,
	changePassword,
	createAuthEndpoint,
	requestPasswordReset,
	resetPassword,
	signInEmail,
	verifyEmail,
} from "better-auth/api";

import { confirmAddress, removeDeviceCodes } from "@/auth/confirm-address.js";
import { createAuthDatabase, type AuthDatabase } from "@/auth/database.js";
import { isConfirmedByPasswordReset } from "@/lib/email-confirmed.js";

import { and, db, eq, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { getApiKeyHashSecrets } from "@llmgateway/shared/api-key-hash";

import type { Account, AuthContext, BetterAuthPlugin, User } from "better-auth";

/** Runs the callback in a transaction that holds the account's lock. */
export async function withUserTransaction<T>(
	userId: string | undefined,
	context: AuthContext,
	callback: (database: AuthDatabase) => Promise<T>,
): Promise<T> {
	if (!userId) {
		return await callback(db);
	}
	let database: AuthDatabase = db;
	// Serialize credential and session writes with email confirmation.
	return await runWithTransaction(
		{
			...context.adapter,
			transaction: async (run) =>
				await db.transaction(async (tx) => {
					database = tx;
					await tx
						.select({ id: tables.user.id })
						.from(tables.user)
						.where(eq(tables.user.id, userId))
						.for("update");
					await tx
						.select({ id: tables.account.id })
						.from(tables.account)
						.where(
							and(
								eq(tables.account.userId, userId),
								eq(tables.account.providerId, "credential"),
							),
						)
						.for("update");
					return await run(createAuthDatabase(tx)(context.options));
				}),
		},
		() => callback(database),
	);
}

/**
 * The ids a reset link's row can have, one per keyring secret, the current one
 * first. They name the address the link was mailed to, so the row shows whether
 * that is still the address of the account.
 */
function resetLinkIds(token: string, email: string): string[] {
	return getApiKeyHashSecrets().map((secret) =>
		createHmac("sha256", secret)
			.update(`password-reset-link:v1:${token}:${email}`)
			.digest("base64url"),
	);
}

/**
 * Confirms the account's address if the reset link was mailed to it, and
 * removes the sign-in methods added before that, in the transaction that holds
 * the user lock. Returns the user when this call confirmed the address.
 */
async function confirmMailedAddress(
	database: AuthDatabase,
	link: { id: string; userId: string; token: string },
): Promise<User | undefined> {
	const [user] = await database
		.select({
			email: tables.user.email,
			emailVerified: tables.user.emailVerified,
			status: tables.user.status,
		})
		.from(tables.user)
		.where(eq(tables.user.id, link.userId));
	if (
		!user ||
		!isConfirmedByPasswordReset(user) ||
		!resetLinkIds(link.token, user.email).includes(link.id)
	) {
		return undefined;
	}
	return await confirmAddress(database, link.userId, user.email);
}

/** Runs what follows a confirmed address, once that is committed. */
async function followUpConfirmation(
	ctx: { context: AuthContext; request?: Request },
	confirmed: User,
): Promise<void> {
	try {
		await ctx.context.options.emailVerification?.afterEmailVerification?.(
			confirmed,
			ctx.request,
		);
	} catch (error) {
		// The address is confirmed; the next sign-in accepts invites.
		logger.error(
			"Follow-up of a confirmed address failed",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

async function createPasswordSession(
	context: AuthContext,
	proof: { email: string; passwordHash: string | undefined },
	args: Parameters<AuthContext["internalAdapter"]["createSession"]>,
) {
	return await withUserTransaction(args[0], context, async () => {
		const adapter = await getCurrentAdapter(context.adapter);
		const user = await adapter.findOne<User>({
			model: "user",
			where: [{ field: "id", value: args[0] }],
		});
		const account = await adapter.findOne<Account>({
			model: "account",
			where: [
				{ field: "userId", value: args[0] },
				{ field: "providerId", value: "credential" },
			],
		});
		if (
			user?.email !== proof.email.toLowerCase() ||
			!proof.passwordHash ||
			account?.password !== proof.passwordHash
		) {
			throw new APIError("UNAUTHORIZED", {
				code: "INVALID_EMAIL_OR_PASSWORD",
				message: "Invalid email or password",
			});
		}
		return await context.internalAdapter.createSession(...args);
	});
}

// The credential password hash an endpoint call signed in with (matched when
// its session was created) or wrote (change, reset), for sign-in protection.
// Keyed by the call's own result, which its after hooks get as
// `ctx.context.returned`: that holds for a direct `auth.api` call without a
// request (PUT /user/password) and keeps nested calls apart.
// An earlier after hook that replaces the result makes this miss silently.
const credentialHashes = new WeakMap<object, string>();

/** The password hash the endpoint call that returned this signed in with or set. */
export function credentialHashOf(returned: unknown): string | undefined {
	return returned && typeof returned === "object"
		? credentialHashes.get(returned)
		: undefined;
}

function recordCredentialHash(returned: unknown, hash: string | undefined) {
	if (hash && returned && typeof returned === "object") {
		credentialHashes.set(returned, hash);
	}
}

/** The context's password hasher, handing each hash it makes to `capture`. */
function capturingHash(
	password: AuthContext["password"],
	capture: (hash: string) => void,
): AuthContext["password"] {
	return {
		...password,
		hash: async (value: string) => {
			const hash = await password.hash(value);
			capture(hash);
			return hash;
		},
	};
}

export function forwardHeaders(target: Headers, source: Headers) {
	for (const [name, value] of source) {
		if (name !== "set-cookie") {
			target.set(name, value);
		}
	}
	for (const cookie of source.getSetCookie()) {
		target.append("set-cookie", cookie);
	}
}

/** Thrown when another request confirmed the address while a link was opened. */
class ConfirmedMeanwhileError extends Error {}

type VerifyEmailContext = Parameters<typeof verifyEmail>[0] & {
	context: AuthContext;
};

/**
 * Opens a confirmation link. The first one confirms the address, removes the
 * earlier sign-ins and starts the session of this browser, all or nothing. A
 * link opened on a confirmed account changes nothing.
 */
async function openConfirmationLink(ctx: VerifyEmailContext) {
	const { internalAdapter, options } = ctx.context;
	let holder: User | undefined;
	let started: Awaited<ReturnType<typeof internalAdapter.createSession>>;
	const open = async () =>
		await verifyEmail({
			...ctx,
			context: {
				...ctx.context,
				// Read again below, where an earlier one has ended.
				session: null,
				options: {
					...options,
					emailVerification: {
						...options.emailVerification,
						afterEmailVerification: async (user: User) =>
							await followUpConfirmation(ctx, user),
					},
				},
				setNewSession: (session: Parameters<AuthContext["setNewSession"]>[0]) =>
					ctx.context.setNewSession(session),
				internalAdapter: {
					...internalAdapter,
					findUserByEmail: async (
						...args: Parameters<typeof internalAdapter.findUserByEmail>
					) => {
						const found = await internalAdapter.findUserByEmail(...args);
						holder = found?.user;
						return found;
					},
					updateUserByEmail: async () => {
						const { id, email } = holder!;
						const confirmed = await withUserTransaction(
							id,
							ctx.context,
							async (database) => {
								const user = await confirmAddress(database, id, email);
								if (
									user &&
									options.emailVerification?.autoSignInAfterVerification
								) {
									started = await internalAdapter.createSession(id);
								}
								return user;
							},
						);
						if (!confirmed) {
							throw new ConfirmedMeanwhileError();
						}
						return confirmed;
					},
					createSession: async () => {
						// An address change during the follow-up has ended it.
						if (!(await internalAdapter.findSession(started.token))) {
							throw new APIError("UNAUTHORIZED", {
								code: "INVALID_USER",
								message: "Invalid user",
							});
						}
						return started;
					},
				},
			},
			asResponse: false,
			returnHeaders: true,
			returnStatus: false,
		});
	try {
		return await open();
	} catch (error) {
		if (error instanceof ConfirmedMeanwhileError) {
			return await open();
		}
		throw error;
	}
}

export interface SerializedPasswordResetOptions {
	/** Returns false when the recipient may not get another reset email yet. */
	consumeEmailQuota?: (email: string) => Promise<boolean>;
}

export function serializedPasswordReset({
	consumeEmailQuota,
}: SerializedPasswordResetOptions = {}): BetterAuthPlugin {
	const nativeSignInEmail = signInEmail();
	return {
		id: "serialized-password-reset",
		endpoints: {
			changePassword: createAuthEndpoint(
				changePassword.path,
				changePassword.options,
				async (ctx) => {
					let newSession:
						Parameters<AuthContext["setNewSession"]>[0] | undefined;
					let written: string | undefined;
					const context = {
						...ctx.context,
						password: capturingHash(ctx.context.password, (hash) => {
							written = hash;
						}),
						setNewSession: (
							session: Parameters<AuthContext["setNewSession"]>[0],
						) => {
							newSession = session;
						},
					};
					const result = await withUserTransaction(
						ctx.context.session.user.id,
						context,
						async (database) => {
							const session = await ctx.context.internalAdapter.findSession(
								ctx.context.session.session.token,
							);
							if (
								!session ||
								session.user.email !== ctx.context.session.user.email
							) {
								throw new APIError("UNAUTHORIZED", {
									code: "INVALID_SESSION",
									message: "The authenticated session is no longer current",
								});
							}
							const changed = await changePassword({
								...ctx,
								context,
								asResponse: false,
								returnHeaders: true,
								returnStatus: false,
							});
							// It revokes the other sessions, and with them their device codes.
							await removeDeviceCodes(database, session.user.id);
							return changed;
						},
					);
					if (newSession) {
						ctx.context.setNewSession(newSession);
					}
					recordCredentialHash(result.response, written);
					forwardHeaders(ctx.responseHeaders, result.headers);
					return result.response;
				},
			),
			verifyEmail: createAuthEndpoint(
				verifyEmail.path,
				verifyEmail.options,
				async (ctx) => {
					const result = await openConfirmationLink(ctx);
					forwardHeaders(ctx.responseHeaders, result.headers);
					return result.response;
				},
			),
			signInEmail: createAuthEndpoint(
				nativeSignInEmail.path,
				nativeSignInEmail.options,
				async (ctx) => {
					let verifiedPassword: string | undefined;
					const result = await nativeSignInEmail({
						...ctx,
						context: {
							...ctx.context,
							setNewSession: (
								session: Parameters<AuthContext["setNewSession"]>[0],
							) => ctx.context.setNewSession(session),
							password: {
								...ctx.context.password,
								verify: async (
									input: Parameters<AuthContext["password"]["verify"]>[0],
								) => {
									const valid = await ctx.context.password.verify(input);
									if (valid) {
										verifiedPassword = input.hash;
									}
									return valid;
								},
							},
							internalAdapter: {
								...ctx.context.internalAdapter,
								createSession: async (
									...args: Parameters<
										AuthContext["internalAdapter"]["createSession"]
									>
								) =>
									await createPasswordSession(
										ctx.context,
										{ email: ctx.body.email, passwordHash: verifiedPassword },
										args,
									),
							},
						},
						asResponse: false,
						returnHeaders: true,
						returnStatus: false,
					});
					recordCredentialHash(result.response, verifiedPassword);
					forwardHeaders(ctx.responseHeaders, result.headers);
					return result.response;
				},
			),
			resetPassword: createAuthEndpoint(
				resetPassword.path,
				resetPassword.options,
				async (ctx) => {
					const token = ctx.body.token || ctx.query?.token;
					const verification = token
						? await db.query.verification.findFirst({
								where: { identifier: `reset-password:${token}` },
							})
						: undefined;
					let written: string | undefined;
					const context = {
						...ctx.context,
						password: capturingHash(ctx.context.password, (hash) => {
							written = hash;
						}),
					};
					let confirmed: User | undefined;
					const result = await withUserTransaction(
						verification?.value,
						context,
						async (database) => {
							const response = await resetPassword({
								...ctx,
								context,
								asResponse: false,
								returnHeaders: false,
								returnStatus: false,
							});
							if (token && verification) {
								// The reset revokes every session, and with them their device codes.
								await removeDeviceCodes(database, verification.value);
								confirmed = await confirmMailedAddress(database, {
									id: verification.id,
									userId: verification.value,
									token,
								});
							}
							return response;
						},
					);
					if (confirmed) {
						await followUpConfirmation(ctx, confirmed);
					}
					recordCredentialHash(result, written);
					return result;
				},
			),
			requestPasswordReset: createAuthEndpoint(
				requestPasswordReset.path,
				requestPasswordReset.options,
				async (ctx) => {
					if (consumeEmailQuota && !(await consumeEmailQuota(ctx.body.email))) {
						logger.warn("Password reset email throttled for recipient");
						// Same body as an accepted request: the limit must not reveal
						// whether the account exists.
						return {
							status: true,
							message:
								"If this email exists in our system, check your email for the reset link",
						};
					}
					const user = await db.query.user.findFirst({
						where: { email: ctx.body.email.toLowerCase() },
					});
					const emailAndPassword = ctx.context.options.emailAndPassword;
					const sendResetPassword = emailAndPassword?.sendResetPassword;
					let delivery:
						Parameters<NonNullable<typeof sendResetPassword>> | undefined;
					const context = {
						...ctx.context,
						options: { ...ctx.context.options },
					};
					if (emailAndPassword && sendResetPassword) {
						context.options.emailAndPassword = {
							...emailAndPassword,
							sendResetPassword: async (
								...args: Parameters<typeof sendResetPassword>
							) => {
								delivery = args;
							},
						};
					}
					const result = await withUserTransaction(
						user?.id,
						context,
						async (database) => {
							const response = await requestPasswordReset({
								...ctx,
								context,
								asResponse: false,
								returnHeaders: false,
								returnStatus: false,
							});
							if (delivery) {
								const [{ token, user: recipient }] = delivery;
								const [id] = resetLinkIds(token, recipient.email);
								await database
									.update(tables.verification)
									.set({ id })
									.where(
										eq(
											tables.verification.identifier,
											`reset-password:${token}`,
										),
									);
							}
							return response;
						},
					);
					// Mail delivery must not hold the user lock or a database connection.
					if (delivery && sendResetPassword) {
						try {
							await sendResetPassword(...delivery);
						} catch (error) {
							await ctx.context.internalAdapter.deleteVerificationByIdentifier(
								`reset-password:${delivery[0].token}`,
							);
							logger.error(
								"Password reset delivery failed",
								error instanceof Error ? error : new Error(String(error)),
							);
						}
					}
					return result;
				},
			),
		},
	} satisfies BetterAuthPlugin;
}
