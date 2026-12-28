import { openapi } from "@/lib/source";

import { forwardedIpHeaders } from "@llmgateway/shared/client-ip";
import {
	getGatewayBackendBaseUrl,
	getGatewayPublicBaseUrl,
} from "@llmgateway/shared/gateway-url";

function isValidHeaderValue(value: string): boolean {
	try {
		new Headers().set("cookie", value);
		return true;
	} catch {
		return false;
	}
}

async function proxy(request: Request) {
	const searchParams = new URL(request.url).searchParams;
	const target = URL.parse(searchParams.get("url") ?? "");
	// Fetch rejects URLs with userinfo; answer 400 instead of throwing a 500.
	if (target && (target.username || target.password)) {
		return Response.json(
			"[Proxy] The `url` parameter must not include credentials.",
			{ status: 400 },
		);
	}
	// Fumadocs copies `cookie` into a header; Headers.set throws on CR/LF/NUL.
	const cookie = searchParams.get("cookie");
	if (cookie !== null && !isValidHeaderValue(cookie)) {
		return Response.json(
			"[Proxy] The `cookie` parameter is not a valid header value.",
			{ status: 400 },
		);
	}
	const gatewayBase = new URL(getGatewayPublicBaseUrl());
	const gatewayOrigin = gatewayBase.origin;
	// Skip Fumadocs' buffering path; the override forwards the original stream.
	const proxyHeaders = new Headers(request.headers);
	proxyHeaders.delete("content-length");
	// The docs site shares the auth cookie domain; never forward a visitor's
	// own cookies upstream. An explicit `cookie` parameter still applies.
	proxyHeaders.delete("cookie");
	const proxyRequest = new Request(request.url, {
		method: request.method,
		headers: proxyHeaders,
		signal: request.signal,
	});
	return await openapi
		.createProxy({
			allowedOrigins: [
				"https://docs.llmgateway.io",
				gatewayOrigin,
				...(process.env.NODE_ENV === "production"
					? []
					: ["http://localhost:3005", "http://localhost:3006"]),
			],
			overrides: {
				// Upstream cookies would land on the shared auth cookie domain.
				response(upstream) {
					const headers = new Headers(upstream.headers);
					headers.delete("set-cookie");
					headers.delete("set-auth-token");
					return new Response(upstream.body, {
						status: upstream.status,
						statusText: upstream.statusText,
						headers,
					});
				},
				request(proxied) {
					const withBody = request.body
						? new Request(proxied, request)
						: proxied;
					const headers = new Headers(proxied.headers);
					headers.delete("transfer-encoding");
					const forwarded = new Request(withBody, { headers });
					const target = new URL(forwarded.url);
					// A followed redirect would reach origins outside the allow-list.
					if (target.origin !== gatewayOrigin) {
						return new Request(forwarded, { redirect: "error" });
					}
					const backend = new URL(getGatewayBackendBaseUrl());
					const publicPath = gatewayBase.pathname.replace(/\/+$/, "");
					let targetPath = target.pathname;
					if (
						targetPath === publicPath ||
						targetPath.startsWith(`${publicPath}/`)
					) {
						targetPath = targetPath.slice(publicPath.length) || "/";
					}
					backend.pathname = `${backend.pathname.replace(/\/+$/, "")}${targetPath}`;
					backend.search = target.search;
					return new Request(new Request(backend, forwarded), {
						headers: {
							...Object.fromEntries(forwarded.headers),
							...forwardedIpHeaders(request.headers),
						},
						redirect: "error",
					});
				},
			},
		})
		.handle(proxyRequest);
}

export {
	proxy as GET,
	proxy as HEAD,
	proxy as PUT,
	proxy as POST,
	proxy as PATCH,
	proxy as DELETE,
};
