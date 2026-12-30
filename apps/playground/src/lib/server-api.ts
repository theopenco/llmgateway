import { cookies, headers } from "next/headers";
import createFetchClient from "openapi-fetch";

import { forwardedIpHeaders } from "@llmgateway/shared/client-ip";

import { getConfig } from "./config-server";

import type { paths } from "./api/v1";

// Server-side API client
export async function createServerApiClient() {
	const config = getConfig();
	const cookieStore = await cookies();

	const key = "better-auth.session_token";
	// Get session cookie for authentication
	const sessionCookie = cookieStore.get(`${key}`);
	const secureSessionCookie = cookieStore.get(`__Secure-${key}`);

	return createFetchClient<paths>({
		baseUrl: config.apiBackendUrl,
		credentials: "include",
		headers: {
			// Forward the visitor's address so the API's per-IP limits bucket
			// them individually rather than lumping every visitor of a
			// server-rendered page behind this server's own address.
			...forwardedIpHeaders(await headers()),
			Cookie: secureSessionCookie
				? `__Secure-${key}=${secureSessionCookie.value}`
				: sessionCookie
					? `${key}=${sessionCookie.value}`
					: "",
		},
	});
}

// openapi-fetch's per-path overloads grow with every API route until tsc
// gives up ("type instantiation is excessively deep"). This helper takes any
// path and returns untyped data anyway, so call it through a plain signature.
type LooseFetch = (
	path: string,
	init: unknown,
) => Promise<{ data?: unknown; error?: unknown }>;

// Generic server-side data fetcher with proper typing
export async function fetchServerData<T>(
	method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH",
	path: keyof paths,
	options?: any,
): Promise<T | null> {
	try {
		const client = await createServerApiClient();

		let response: { data?: T; error?: any };
		const requestOptions = options ?? {};

		switch (method) {
			case "GET":
				response = (await (client.GET as unknown as LooseFetch)(
					path,
					requestOptions,
				)) as typeof response;
				break;
			case "POST":
				response = (await (client.POST as unknown as LooseFetch)(
					path,
					requestOptions,
				)) as typeof response;
				break;
			case "PUT":
				response = (await (client.PUT as unknown as LooseFetch)(
					path,
					requestOptions,
				)) as typeof response;
				break;
			case "DELETE":
				response = (await (client.DELETE as unknown as LooseFetch)(
					path,
					requestOptions,
				)) as typeof response;
				break;
			case "PATCH":
				response = (await (client.PATCH as unknown as LooseFetch)(
					path,
					requestOptions,
				)) as typeof response;
				break;
			default:
				throw new Error(`Unsupported HTTP method: ${method}`);
		}

		if (response.error) {
			return null;
		}

		return response.data ?? null;
	} catch {
		console.error(`Server API error for ${method} ${path}`);
		return null;
	}
}
