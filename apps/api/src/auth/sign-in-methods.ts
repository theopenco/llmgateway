import { getCurrentAdapter } from "@better-auth/core/context";
import {
	APIError,
	createAuthEndpoint,
	getOAuthState,
	getSessionFromCtx,
	isAPIError,
} from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";

import { forwardHeaders, withUserTransaction } from "@/auth/password-reset.js";

import { db } from "@llmgateway/db";

import type { passkey } from "@better-auth/passkey";
import type { AuthContext, GenericEndpointContext } from "better-auth";
import type { deviceAuthorization } from "better-auth/plugins";

type NewSession = NonNullable<AuthContext["newSession"]>;

/** The connection that the SSO package recorded when the sign-in started. */
async function connectionFromState(): Promise<string | undefined> {
	const state = await getOAuthState();
	const reference = state?.serverContext?.ssoProviderReference as
		{ providerId?: string } | undefined;
	return reference?.providerId;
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

	let providerId: string | undefined;
	if (ctx.path === "/sign-in/social") {
		providerId = (ctx.body as { provider: string }).provider;
	} else if (ctx.path === "/callback/:id") {
		providerId = ctx.params?.id;
	} else if (ctx.path === "/sso/callback") {
		// The shared callback does not name its connection in the path.
		providerId = await connectionFromState();
	} else if (ctx.path.startsWith("/sso/")) {
		providerId = ctx.params?.providerId;
	} else {
		return true;
	}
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
