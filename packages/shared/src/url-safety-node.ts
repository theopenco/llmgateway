/**
 * Node-only SSRF guards for tenant-supplied outbound `fetch()` targets (provider
 * base URLs and user-supplied content URLs). Layers DNS resolution on top of the
 * browser-safe validators so a hostname that resolves to a private/reserved
 * address is also rejected. Kept in a separate entrypoint because it imports
 * `node:dns` and must not leak into the browser barrel.
 */
import { lookup as lookupCallback } from "node:dns";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { Agent, Dispatcher1Wrapper, fetch as undiciFetch } from "undici";

import { postQuantumOnlyTls } from "./post-quantum-tls.js";
import {
	assertSafeUserUrl,
	isPrivateOrReservedIp,
	isProviderUrlGuardEnabled,
	isRefusedUrlError,
	RefusedUrlError,
} from "./url-safety.js";

import type { LookupAddress, LookupAllOptions } from "node:dns";
import type { LookupFunction } from "node:net";
import type { Dispatcher } from "undici";

/** getaddrinfo codes meaning the name has no usable record. */
const NO_DNS_RECORD_CODES = new Set(["ENOTFOUND", "ENODATA"]);

/** Below the connect timeouts, so a slow lookup is refused like any other. */
const LOOKUP_TIMEOUT_MS = 8_000;

const MAX_CAUSE_DEPTH = 5;

function getErrorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * The absolute form of a name, so that the lookup adds no search ending of this
 * machine to it. Only for the lookup: a request keeps the name as it was sent.
 */
function toLookupName(host: string): string {
	const isAddress = isIP(host) !== 0 || host.startsWith("[");
	return isAddress || host.endsWith(".") || !isProviderUrlGuardEnabled()
		? host
		: `${host}.`;
}

/**
 * Resolve a hostname to public addresses only. A missing record, a failed
 * lookup and a private or reserved address (incl. IPv4-mapped IPv6) all throw
 * `RefusedUrlError`. A lookup that fails for a moment is asked once more.
 */
async function resolvePublicAddresses(
	host: string,
	resolve: (name: string) => Promise<LookupAddress[]>,
): Promise<LookupAddress[]> {
	const name = toLookupName(host);
	let expired = false;
	const ask = async () => {
		try {
			return await resolve(name);
		} catch (error) {
			if (expired || NO_DNS_RECORD_CODES.has(getErrorCode(error) ?? "")) {
				throw error;
			}
			return await resolve(name);
		}
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	let addresses: LookupAddress[];
	try {
		addresses = await Promise.race([
			ask(),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					expired = true;
					reject(new Error("DNS lookup timed out"));
				}, LOOKUP_TIMEOUT_MS);
			}),
		]);
	} catch (error) {
		throw refuseFailedLookup(host, getErrorCode(error));
	} finally {
		clearTimeout(timer);
	}
	const blocked = addresses.find(({ address }) =>
		isPrivateOrReservedIp(address),
	);
	if (blocked) {
		throw new RefusedUrlError({
			reason: "disallowed address",
			host,
			address: blocked.address,
		});
	}
	if (addresses.length === 0) {
		throw new RefusedUrlError({ reason: "no DNS record", host });
	}
	return addresses;
}

function refuseFailedLookup(
	host: string | undefined,
	code: string | undefined,
): RefusedUrlError {
	return new RefusedUrlError({
		reason: NO_DNS_RECORD_CODES.has(code ?? "")
			? "no DNS record"
			: "DNS lookup failed",
		host,
		code,
	});
}

/**
 * DNS lookup for sockets to tenant-controlled hosts: rejects private/reserved
 * addresses at connect time, so the address used is the address checked.
 */
export const safeOutboundLookup: LookupFunction = (
	hostname,
	options,
	callback,
) => {
	const lookupOptions: LookupAllOptions = { ...options, all: true };
	void resolvePublicAddresses(
		hostname,
		(name) =>
			new Promise((resolve, reject) => {
				lookupCallback(name, lookupOptions, (error, addresses) => {
					if (error) {
						reject(error);
					} else {
						resolve(addresses);
					}
				});
			}),
	).then(
		(addresses) => {
			if (options.all) {
				callback(null, addresses);
			} else {
				callback(null, addresses[0].address, addresses[0].family);
			}
		},
		(error: Error) => callback(error, []),
	);
};

/**
 * The refusal behind a failed request to a customer's URL: from
 * `safeOutboundLookup`, a failed plain lookup, or a redirect that
 * `redirect: "error"` stopped. Undefined for every other failure.
 */
export function findUrlRefusal(
	error: unknown,
	host?: string,
): RefusedUrlError | undefined {
	let current = error;
	for (
		let depth = 0;
		depth < MAX_CAUSE_DEPTH && current instanceof Error;
		depth++
	) {
		if (isRefusedUrlError(current)) {
			return current;
		}
		if (current.message.endsWith("unexpected redirect")) {
			return new RefusedUrlError({ reason: "redirect", host });
		}
		if ((current as NodeJS.ErrnoException).syscall === "getaddrinfo") {
			return refuseFailedLookup(host, getErrorCode(current));
		}
		current = current.cause;
	}
	return undefined;
}

/**
 * Run a request to a customer's URL and throw `RefusedUrlError` for every
 * refusal. `fetch` accepts no login in a URL and quotes it in its error, so
 * that is refused first.
 */
export async function requestCustomerUrl<T>(
	url: URL,
	request: () => Promise<T>,
): Promise<T> {
	const host = url.hostname;
	if (url.username || url.password) {
		throw new RefusedUrlError({ reason: "login in URL", host });
	}
	try {
		return await request();
	} catch (error) {
		throw findUrlRefusal(error, host) ?? error;
	}
}

let safeUserUrlAgent: Agent | undefined;

function getSafeUserUrlAgent(): Agent {
	safeUserUrlAgent ??= new Agent({
		connect: { lookup: safeOutboundLookup, ...postQuantumOnlyTls() },
	});
	return safeUserUrlAgent;
}

let safeProviderDispatcher: Dispatcher | undefined;

/**
 * `fetchSafeUserUrl` for a request to a customer's or a carrier's provider. It
 * uses the built-in `fetch`, which also sends a `FormData` body.
 */
export async function fetchSafeProviderUrl(
	input: string | URL | Request,
	init?: RequestInit,
): Promise<Response> {
	const url = assertSafeUserUrl(
		input instanceof Request ? input.url : input.toString(),
	);
	// The built-in fetch may bundle an undici without v8's handler API.
	safeProviderDispatcher ??= new Dispatcher1Wrapper(getSafeUserUrlAgent());
	const requestInit = {
		...init,
		redirect: "error",
		dispatcher: safeProviderDispatcher,
	} as RequestInit;
	return await requestCustomerUrl(url, () => fetch(input, requestInit));
}

async function assertResolvedHostSafe({ hostname }: URL): Promise<void> {
	await resolvePublicAddresses(hostname, (name) => lookup(name, { all: true }));
}

/**
 * Validate a provider `baseUrl` is safe to store and later use as an outbound
 * `fetch()` target: https, not an internal host/IP literal, and whose hostname
 * does not resolve to a private/reserved address (incl. IPv4-mapped IPv6).
 * No-op when the guard is disabled via `ALLOW_INSECURE_PROVIDER_URLS` (see
 * `isProviderUrlGuardEnabled`). Throws
 * `RefusedUrlError` on an unsafe target.
 *
 * This is the check at provider-key registration. Requests to the stored value
 * are checked again: its text before, its address while connecting.
 */
export async function assertSafeProviderUrl(rawUrl: string): Promise<void> {
	if (!isProviderUrlGuardEnabled()) {
		return;
	}

	await assertResolvedHostSafe(assertSafeUserUrl(rawUrl));
}

/** Validate a user-controlled outbound URL, including all current DNS results. */
export async function assertSafeResolvedUserUrl(rawUrl: string): Promise<URL> {
	const url = assertSafeUserUrl(rawUrl);
	await assertResolvedHostSafe(url);
	return url;
}

/**
 * Fetch a user-controlled URL without redirects. The custom DNS lookup rejects
 * unsafe addresses as part of socket creation, avoiding a validation/fetch DNS
 * race while preserving the original hostname for TLS verification.
 */
export async function fetchSafeUserUrl(
	input: string | URL,
	init?: RequestInit,
): Promise<Response> {
	const url = assertSafeUserUrl(input.toString());
	const requestInit = {
		...init,
		redirect: "error",
		dispatcher: getSafeUserUrlAgent(),
	} as Parameters<typeof undiciFetch>[1];
	return (await requestCustomerUrl(url, () =>
		undiciFetch(url, requestInit),
	)) as unknown as Response;
}

/**
 * Validate a user-supplied content URL (image/video/document URL in a chat,
 * image, or video request) before the gateway fetches it server-side: https, not
 * an internal host/IP literal, and whose hostname does not resolve to a
 * private/reserved address. `data:` URLs are not network fetches and pass
 * through. No-op when the guard is disabled via `ALLOW_INSECURE_PROVIDER_URLS`
 * (which also relaxes outbound content fetches so self-hosted/local-test
 * deployments can reach http/localhost media). Throws `RefusedUrlError` on
 * an unsafe target.
 *
 * Unlike provider base URLs, content URLs are validated per request because they
 * arrive in the request body. Callers must still refuse redirects on the fetch
 * (`redirect: "error"`) so a validated host cannot 3xx onward to an internal one.
 */
export async function assertSafeUserContentUrl(rawUrl: string): Promise<void> {
	if (!isProviderUrlGuardEnabled()) {
		return;
	}

	if (rawUrl.startsWith("data:")) {
		return;
	}

	await assertResolvedHostSafe(assertSafeUserUrl(rawUrl));
}
