import { NextResponse } from "next/server";

import { analyticsProxyHeaders } from "@llmgateway/shared/analytics-proxy";

import type { NextRequest } from "next/server";

export function proxy(request: NextRequest) {
	return NextResponse.next({
		request: { headers: analyticsProxyHeaders(request.headers) },
	});
}

export const config = {
	matcher: "/ingest/:path*",
};
