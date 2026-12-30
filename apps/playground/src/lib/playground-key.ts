import { cookies } from "next/headers";

import { getConfig } from "@/lib/config-server";
import {
	getPlaygroundKeyForRequest,
	isLoungeId,
	PLAYGROUND_PROJECT_HEADER,
	playgroundKeyCookieName,
} from "@/lib/constants";

import { forwardedIpHeaders } from "@llmgateway/shared/client-ip";
import {
	PLAYGROUND_KEY_COOKIE_MAX_AGE,
	PLAYGROUND_KEY_COOKIE_NAME,
} from "@llmgateway/shared/playground-key-cookie";
import {
	EMAIL_NOT_VERIFIED_CODE,
	EMAIL_NOT_VERIFIED_MESSAGE,
} from "@llmgateway/shared/unverified-accounts";
import { readErrorCode } from "@llmgateway/shared/unverified-accounts-client";

type CookieStore = Awaited<ReturnType<typeof cookies>>;

const SESSION_COOKIE = "better-auth.session_token";

export type EnsuredPlaygroundKey =
	| { ok: true; token: string; maxAge: number }
	| { ok: false; status: number; code?: string };

const ENSURE_TIMEOUT_MS = 10_000;

// Each key the API issues for a project revokes the one before it, so
// concurrent first requests from one session (a studio comparing models)
// share a single ensure instead of revoking each other's keys.
const pendingEnsures = new Map<string, Promise<EnsuredPlaygroundKey>>();

/**
 * Issues the user's Lounge key for one project through the API. The key this
 * browser already holds is offered first, so the API reuses it rather than
 * rotating it.
 */
export async function ensurePlaygroundKey(
	headers: Headers,
	cookieStore: CookieStore,
	projectId: string,
): Promise<EnsuredPlaygroundKey> {
	const secureSession = cookieStore.get(`__Secure-${SESSION_COOKIE}`);
	const session = cookieStore.get(SESSION_COOKIE);
	const authCookie = secureSession
		? `__Secure-${SESSION_COOKIE}=${secureSession.value}`
		: session
			? `${SESSION_COOKIE}=${session.value}`
			: "";
	const heldKey =
		getPlaygroundKeyForRequest(cookieStore, projectId) ??
		getPlaygroundKeyForRequest(cookieStore);

	const pendingKey = `${authCookie}\n${projectId}`;
	const pending = pendingEnsures.get(pendingKey);
	if (pending) {
		return await pending;
	}
	const request = requestPlaygroundKey(
		headers,
		[authCookie, heldKey ? `${PLAYGROUND_KEY_COOKIE_NAME}=${heldKey}` : ""]
			.filter(Boolean)
			.join("; "),
		projectId,
	).finally(() => {
		pendingEnsures.delete(pendingKey);
	});
	pendingEnsures.set(pendingKey, request);
	return await request;
}

async function requestPlaygroundKey(
	headers: Headers,
	cookie: string,
	projectId: string,
): Promise<EnsuredPlaygroundKey> {
	let response: Response;
	try {
		response = await fetch(
			`${getConfig().apiBackendUrl}/playground/ensure-key`,
			{
				method: "POST",
				headers: {
					// Forward the visitor's address so the API's per-IP limits bucket
					// them individually rather than behind this server's own address.
					...forwardedIpHeaders(headers),
					"Content-Type": "application/json",
					Cookie: cookie,
				},
				body: JSON.stringify({ projectId }),
				signal: AbortSignal.timeout(ENSURE_TIMEOUT_MS),
			},
		);
		if (!response.ok) {
			const { status } = response;
			return {
				ok: false,
				status: status >= 400 && status < 500 ? status : 502,
				code: await readErrorCode(response),
			};
		}
	} catch (error) {
		// The request answers "Missing API key" instead of failing outright.
		console.error("Failed to reach the API to issue a Lounge key", error);
		return { ok: false, status: 502 };
	}
	const data = (await response.json()) as {
		token?: string;
		expiresIn?: number;
	};
	if (!data.token) {
		return { ok: false, status: 502 };
	}
	return {
		ok: true,
		token: data.token,
		maxAge: data.expiresIn ?? PLAYGROUND_KEY_COOKIE_MAX_AGE,
	};
}

/**
 * Stores the project's key under its own cookie, and as the shared cookie that
 * requests without a project still read.
 */
export function setPlaygroundKeyCookies(
	cookieStore: CookieStore,
	projectId: string,
	token: string,
	maxAge: number,
): void {
	const options = {
		httpOnly: true,
		secure: process.env.NODE_ENV === "production",
		sameSite: "lax",
		path: "/",
		maxAge,
	} as const;
	cookieStore.set(playgroundKeyCookieName(projectId), token, options);
	cookieStore.set(PLAYGROUND_KEY_COOKIE_NAME, token, options);
}

// Requests whose key the API refused because the email is not verified.
const unverifiedRequests = new WeakSet<Request>();

/** What to answer when {@link resolvePlaygroundKey} found no key. */
export function missingKeyMessage(req: Request): string {
	return unverifiedRequests.has(req)
		? EMAIL_NOT_VERIFIED_MESSAGE
		: "Missing API key";
}

/**
 * The gateway key for a Lounge request. A request naming its project gets
 * that project's key, issued on first use, so another tab working in a
 * different organization can never redirect its billing.
 */
export async function resolvePlaygroundKey(
	req: Request,
): Promise<string | undefined> {
	const cookieStore = await cookies();
	const header = req.headers.get(PLAYGROUND_PROJECT_HEADER);
	const projectId = isLoungeId(header) ? header : undefined;
	const heldKey = getPlaygroundKeyForRequest(cookieStore, projectId)?.trim();
	if (heldKey || !projectId) {
		return heldKey || undefined;
	}
	const ensured = await ensurePlaygroundKey(
		req.headers,
		cookieStore,
		projectId,
	);
	if (!ensured.ok) {
		if (ensured.code === EMAIL_NOT_VERIFIED_CODE) {
			unverifiedRequests.add(req);
		}
		return undefined;
	}
	setPlaygroundKeyCookies(
		cookieStore,
		projectId,
		ensured.token,
		ensured.maxAge,
	);
	return ensured.token;
}
