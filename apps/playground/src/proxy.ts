import { NextResponse } from "next/server";

import {
	ACTIVE_ORG_COOKIE,
	CHAT_CONTEXT_COOKIE,
	isLoungeId,
} from "@/lib/constants";

import { analyticsProxyHeaders } from "@llmgateway/shared/analytics-proxy";

import type { NextRequest } from "next/server";

/**
 * Lounge pages bill the organization named by ?orgId and fall back to the
 * Chat plan without it, so a direct link or a bookmark dropped a funded user
 * onto a paywall. Send them back to the organization they last used instead,
 * unless they explicitly chose the Chat plan.
 */
export function proxy(request: NextRequest) {
	if (request.nextUrl.pathname.startsWith("/ingest/")) {
		return NextResponse.next({
			request: { headers: analyticsProxyHeaders(request.headers) },
		});
	}
	if (
		request.nextUrl.searchParams.has("orgId") ||
		request.cookies.has(CHAT_CONTEXT_COOKIE)
	) {
		return NextResponse.next();
	}
	const orgId = request.cookies.get(ACTIVE_ORG_COOKIE)?.value;
	if (!isLoungeId(orgId)) {
		return NextResponse.next();
	}
	const url = request.nextUrl.clone();
	url.searchParams.set("orgId", orgId);
	return NextResponse.redirect(url);
}

export const config = {
	// The pages whose billing context comes from ?orgId, and analytics.
	matcher: [
		"/ingest/:path*",
		"/",
		"/audio",
		"/canvas",
		"/decisions",
		"/escape",
		"/group",
		"/image",
		"/realtime",
		"/video",
	],
};
