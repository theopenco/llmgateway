import { domainToUnicode } from "node:url";

import { getCurrentAdapter } from "@better-auth/core/context";
import {
	APIError,
	callbackOAuth,
	createAuthEndpoint,
	getOAuthState,
	getSessionFromCtx,
	isAPIError,
	linkSocialAccount,
	signInSocial,
} from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";

import { confirmAddress } from "@/auth/confirm-address.js";
import { forwardHeaders, withUserTransaction } from "@/auth/password-reset.js";

import { db } from "@llmgateway/db";

import type { passkey } from "@better-auth/passkey";
import type {
	AuthContext,
	BetterAuthPlugin,
	GenericEndpointContext,
} from "better-auth";
import type { deviceAuthorization } from "better-auth/plugins";

type NewSession = NonNullable<AuthContext["newSession"]>;

/** The connection that the SSO package recorded when the sign-in started. */
async function connectionFromState(): Promise<string | undefined> {
	const state = await getOAuthState();
	const reference = state?.serverContext?.ssoProviderReference as
		{ providerId?: string } | undefined;
	return reference?.providerId;
}

/** Whether this path ends a sign-in at a provider or a company's SSO. */
const isLinkedLoginPath = (path: string) =>
	path === "/sign-in/social" ||
	path === "/callback/:id" ||
	path.startsWith("/sso/");

/** The provider or connection whose login a session was started with, if any. */
export async function getSignInProviderId(
	ctx: GenericEndpointContext,
): Promise<string | undefined> {
	if (ctx.path === "/sign-in/social") {
		return (ctx.body as { provider: string }).provider;
	}
	if (ctx.path === "/callback/:id") {
		return ctx.params?.id;
	}
	if (ctx.path === "/sso/callback") {
		// The shared callback does not name its connection in the path.
		return await connectionFromState();
	}
	return ctx.path.startsWith("/sso/") ? ctx.params?.providerId : undefined;
}

/** Whether the request started this session, or came with it. */
export async function startedNewSession(
	ctx: GenericEndpointContext,
	token: string,
): Promise<boolean> {
	const { name } = ctx.context.authCookies.sessionToken;
	return (await ctx.getSignedCookie(name, ctx.context.secret)) !== token;
}

/**
 * Whether the account still has the passkey or linked login that a session was
 * started with. True for sessions started any other way.
 */
async function hasSignInMethod(
	ctx: GenericEndpointContext,
	userId: string,
): Promise<boolean> {
	if (ctx.path === "/passkey/verify-authentication") {
		const { response } = ctx.body as { response: { id: string } };
		const used = await db.query.passkey.findFirst({
			where: { userId, credentialID: response.id },
			columns: { id: true },
		});
		return used !== undefined;
	}

	if (!isLinkedLoginPath(ctx.path)) {
		return true;
	}
	const providerId = await getSignInProviderId(ctx);
	if (!providerId) {
		return false;
	}
	const linked = await db.query.account.findFirst({
		where: { userId, providerId },
		columns: { id: true },
	});
	return linked !== undefined;
}

/**
 * Checks the sign-in method when the session starts, and ends the session if
 * the account no longer has it or the check fails. Reads once the session is
 * stored: a removal that ends sessions then covers it, or shows up here.
 */
export async function requireSignInMethod(
	ctx: GenericEndpointContext,
	newSession: NewSession,
): Promise<void> {
	let present = false;
	try {
		present = await hasSignInMethod(ctx, newSession.user.id);
	} finally {
		if (!present) {
			await ctx.context.internalAdapter.deleteSession(newSession.session.token);
			deleteSessionCookie(ctx);
		}
	}
	if (!present) {
		throw new APIError("UNAUTHORIZED", {
			code: "SIGN_IN_METHOD_REMOVED",
			message:
				"The account no longer has this sign-in method. Sign in with your password.",
		});
	}
}

/**
 * Runs an endpoint in a transaction that holds the account's lock. The endpoint
 * reads its session again in there. What it wrote before it answered with an
 * error is kept, as without the transaction.
 */
async function runWithUserLock<T>(
	ctx: GenericEndpointContext,
	userId: string | undefined,
	endpoint: (
		context: AuthContext,
	) => Promise<{ headers: Headers; response: T }>,
): Promise<T> {
	const outcome = await withUserTransaction(userId, ctx.context, async () => {
		const context: AuthContext = {
			...ctx.context,
			adapter: {
				...ctx.context.adapter,
				...(await getCurrentAdapter(ctx.context.adapter)),
			},
			setNewSession: (session) => ctx.context.setNewSession(session),
		};
		try {
			return await endpoint(context);
		} catch (error) {
			if (isAPIError(error)) {
				return { error };
			}
			throw error;
		}
	});
	if ("error" in outcome) {
		throw outcome.error;
	}
	forwardHeaders(ctx.responseHeaders, outcome.headers);
	return outcome.response;
}

const native = {
	asResponse: false,
	returnHeaders: true,
	returnStatus: false,
} as const;

/** Adds a login only while the session that asked for it exists. */
function createLinkedAccount(
	context: AuthContext,
	sessionToken: string,
): AuthContext["internalAdapter"]["createAccount"] {
	const { createAccount, findSession } = context.internalAdapter;
	return async (account) =>
		await withUserTransaction(account.userId, context, async () => {
			if (!(await findSession(sessionToken))) {
				throw new APIError("UNAUTHORIZED", {
					code: "INVALID_SESSION",
					message: "The authenticated session is no longer current",
				});
			}
			return await createAccount(account);
		});
}

/**
 * The context of a sign-in with Google or GitHub. When the provider vouches for
 * an address that was not confirmed before, the confirmation removes the
 * earlier sign-ins and keeps the login that was used.
 */
function socialContext(ctx: GenericEndpointContext): AuthContext {
	const { internalAdapter } = ctx.context;
	let owner: Awaited<ReturnType<typeof internalAdapter.findAccountOwnerByKey>>;
	const context: AuthContext = {
		...ctx.context,
		setNewSession: (session) => ctx.context.setNewSession(session),
		internalAdapter: {
			...internalAdapter,
			findAccountOwnerByKey: async (...args) => {
				owner = await internalAdapter.findAccountOwnerByKey(...args);
				return owner;
			},
			// A bound provider already identified its owner. Only a new login
			// needs to check the spelling stored before IDN normalization.
			findUserByEmail: async (email, options) => {
				let current = await internalAdapter.findUserByEmail(email, options);
				const [local, domain] = email.split("@");
				if (!domain?.includes("xn--")) {
					return current;
				}
				const unicode = domainToUnicode(domain);
				if (!unicode || unicode === domain) {
					return current;
				}
				for (const spelling of new Set([unicode, unicode.normalize("NFD")])) {
					const legacy = await internalAdapter.findUserByEmail(
						`${local}@${spelling}`,
						options,
					);
					if (!legacy) {
						continue;
					}
					if (current && current.user.id !== legacy.user.id) {
						throw new APIError("CONFLICT", {
							code: "account_not_linked",
							message: "Please use your original sign-in method.",
						});
					}
					current = legacy;
				}
				return current;
			},
			// Only linking reads a session here: the one that asked for it.
			findSession: async (token) => {
				context.internalAdapter.createAccount = createLinkedAccount(
					ctx.context,
					token,
				);
				return await internalAdapter.findSession(token);
			},
			updateUser: (async (userId, data) => {
				if (!data.emailVerified) {
					return await internalAdapter.updateUser(userId, data);
				}
				if (owner?.kind !== "owned" || owner.user.id !== userId) {
					throw new Error("Only a linked login can confirm an address");
				}
				const { user, account } = owner;
				await withUserTransaction(
					userId,
					ctx.context,
					async (database) =>
						await confirmAddress(database, userId, user.email, account),
				);
				// Nothing reads the answer.
				return user;
			}) as AuthContext["internalAdapter"]["updateUser"],
		},
	};
	return context;
}

/** Serializes what a login at Google or GitHub changes on an account. */
export function serializedSocialSignIn(): BetterAuthPlugin {
	const nativeSignInSocial = signInSocial();
	return {
		id: "serialized-social-sign-in",
		endpoints: {
			signInSocial: createAuthEndpoint(
				nativeSignInSocial.path,
				nativeSignInSocial.options,
				async (ctx) => {
					const { headers, response } = await nativeSignInSocial({
						...ctx,
						context: socialContext(ctx),
						...native,
					});
					forwardHeaders(ctx.responseHeaders, headers);
					return response;
				},
			),
			callbackOAuth: createAuthEndpoint(
				callbackOAuth.path,
				callbackOAuth.options,
				async (ctx) => {
					const { headers, response } = await callbackOAuth({
						...ctx,
						context: socialContext(ctx),
						...native,
					});
					forwardHeaders(ctx.responseHeaders, headers);
					return response;
				},
			),
			linkSocialAccount: createAuthEndpoint(
				linkSocialAccount.path,
				linkSocialAccount.options,
				async (ctx) => {
					const { headers, response } = await linkSocialAccount({
						...ctx,
						context: {
							...ctx.context,
							internalAdapter: {
								...ctx.context.internalAdapter,
								createAccount: createLinkedAccount(
									ctx.context,
									ctx.context.session.session.token,
								),
							},
						},
						...native,
					});
					forwardHeaders(ctx.responseHeaders, headers);
					return response;
				},
			),
		},
	};
}

/** Adds a passkey only while the session that asked for it exists. */
export function serializedPasskey(
	plugin: ReturnType<typeof passkey>,
): ReturnType<typeof passkey> {
	const { verifyPasskeyRegistration } = plugin.endpoints;
	return {
		...plugin,
		endpoints: {
			...plugin.endpoints,
			verifyPasskeyRegistration: createAuthEndpoint(
				verifyPasskeyRegistration.path,
				verifyPasskeyRegistration.options,
				async (ctx) =>
					await runWithUserLock(
						ctx,
						ctx.context.session?.user.id,
						async (context) =>
							await verifyPasskeyRegistration({ ...ctx, context, ...native }),
					),
			),
		},
	};
}

/** Approves and redeems device codes under the lock of the account. */
export function serializedDeviceAuthorization(
	plugin: ReturnType<typeof deviceAuthorization>,
): ReturnType<typeof deviceAuthorization> {
	const { deviceApprove, deviceToken } = plugin.endpoints;
	return {
		...plugin,
		endpoints: {
			...plugin.endpoints,
			deviceApprove: createAuthEndpoint(
				deviceApprove.path,
				deviceApprove.options,
				async (ctx) => {
					const session = await getSessionFromCtx(ctx);
					return await runWithUserLock(
						ctx,
						session?.user.id,
						async (context) =>
							await deviceApprove({ ...ctx, context, ...native }),
					);
				},
			),
			deviceToken: createAuthEndpoint(
				deviceToken.path,
				deviceToken.options,
				async (ctx) => {
					const code = await db.query.deviceCode.findFirst({
						where: { deviceCode: ctx.body.device_code },
						columns: { userId: true },
					});
					const userId = code?.userId ?? undefined;
					return await runWithUserLock(ctx, userId, async (context) => {
						if (!userId) {
							// Redeeming needs the account's lock: the next poll takes it.
							context.adapter.consumeOne = async () => {
								throw new APIError("BAD_REQUEST", {
									error: "authorization_pending",
									error_description: "Authorization pending",
								});
							};
						}
						return await deviceToken({ ...ctx, context, ...native });
					});
				},
			),
		},
	};
}
