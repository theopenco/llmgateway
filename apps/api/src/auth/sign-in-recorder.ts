import { createAuthMiddleware, isAPIError } from "better-auth/api";

import { recordSignIn } from "@/lib/sign-in-record.js";

import { getClientIpFromHeaders } from "@llmgateway/shared/client-ip";

import type { BetterAuthPlugin } from "better-auth";

/** An earlier hook refused the sign-in; a social sign-in answers with a 302. */
function isRefused(returned: unknown): boolean {
	if (isAPIError(returned)) {
		return returned.statusCode >= 400;
	}
	return returned instanceof Response && returned.status >= 400;
}

/**
 * Records completed sign-ins (recordSignIn). Register it after every plugin
 * that can refuse one: hooks run in order and see the earlier answer.
 */
export function signInRecorder() {
	return {
		id: "llmgateway-sign-in-recorder",
		hooks: {
			after: [
				{
					matcher: () => true,
					handler: createAuthMiddleware(async (ctx) => {
						const { newSession, returned } = ctx.context;
						if (!newSession?.user || isRefused(returned)) {
							return;
						}
						recordSignIn({
							userId: newSession.user.id,
							ipAddress:
								newSession.session.ipAddress ||
								getClientIpFromHeaders(ctx.headers),
							userAgent: newSession.session.userAgent,
							sessionCreatedAt: new Date(newSession.session.createdAt),
						});
					}),
				},
			],
		},
	} satisfies BetterAuthPlugin;
}
