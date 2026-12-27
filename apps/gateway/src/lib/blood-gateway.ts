import { isIP } from "node:net";

import { buildConnector, errors, Pool } from "undici";

import { getMaxInflight, isPodFull } from "@/lib/backpressure.js";
import { getBloodGatewayOrganizationIds } from "@/lib/cached-queries.js";
import { isEuGatewayMode } from "@/lib/eu-mode.js";
import { resolveOrganizationIdForToken } from "@/lib/org-rate-limit.js";
import { resolveMcpBearerToken } from "@/mcp/oauth.js";

import { gatewayBloodForwardsTotal } from "@llmgateway/instrumentation/metrics";
import { logger, toError } from "@llmgateway/logger";
import { getApiKeyFingerprint } from "@llmgateway/shared/api-key-hash";
import { getClientIpHeaderName } from "@llmgateway/shared/client-ip";

import { forwardRequest } from "./blood-forward.js";

import type { ForwardResult } from "./blood-forward.js";
import type { IncomingMessage } from "node:http";
import type { ServerResponse } from "node:http";
import type { Socket } from "node:net";

const REFRESH_INTERVAL_MS = 10_000;
/** Nobody is opted in any more once the list could not be read for so long. */
const LIST_TTL_MS = 5 * 60_000;
const CONNECT_TIMEOUT_MS = 2_000;
/** Longer than any request may take. A peer that says nothing until then is stuck. */
const SILENCE_TIMEOUT_MS = 60 * 60_000;
const FAILURES_UNTIL_PAUSE = 3;
const PAUSE_MS = 5_000;
const WARNING_INTERVAL_MS = 60_000;
const MAX_CACHED_TOKENS = 10_000;
/** Keys looked up at the same time. Those beyond are served here meanwhile. */
const MAX_LOOKUPS = 64;
const TOKEN_TTL_MS = 60_000;
/** Short, so a key that did not work a moment ago is looked at again. */
const UNKNOWN_TOKEN_TTL_MS = 10_000;

interface TokenOwner {
	organizationId: string | null;
	expiresAt: number;
}

/**
 * Sends the requests of opted-in organizations to the Blood gateway at `url`,
 * and nobody else's: who is opted in is kept in memory, so that costs the
 * others a check for an empty set, or one lookup of a hash while there are any.
 */
export class BloodGateway {
	readonly #url: URL;
	readonly #hostname: string;
	readonly #servername: string;
	readonly #pool: Pool;
	readonly #connector: buildConnector.connector;
	/** Empty while the master switch is off. */
	#organizationIds: ReadonlySet<string> = new Set();
	#refreshedAt = 0;
	/** By fingerprint, so that a burst with one key is one lookup. */
	readonly #lookups = new Map<string, Promise<string | null>>();
	/** Requests and WebSockets the other gateway has right now. */
	#forwarding = 0;
	/** By fingerprint, never by the token itself. Oldest first. */
	readonly #owners = new Map<string, TokenOwner>();
	#failures = 0;
	#pausedUntil = 0;
	#warnedAt = Number.NEGATIVE_INFINITY;

	public constructor(url: URL, silenceTimeoutMs = SILENCE_TIMEOUT_MS) {
		this.#url = url;
		this.#hostname = url.hostname.replace(/^\[|\]$/g, "");
		// TLS has no names for addresses.
		this.#servername = isIP(this.#hostname) ? "" : this.#hostname;
		const connect = buildConnector({
			timeout: CONNECT_TIMEOUT_MS,
			allowH2: false,
		});
		// undici would take the name from the `Host` header of the request.
		this.#connector = (options, callback) =>
			connect({ ...options, servername: this.#servername }, callback);
		this.#pool = new Pool(url.origin, {
			connect: this.#connector,
			allowH2: false,
			// How long an answer may take is for the gateway that produces it. TCP
			// keep-alive finds a peer that is gone, this one that hangs.
			headersTimeout: silenceTimeoutMs,
			bodyTimeout: silenceTimeoutMs,
		});
	}

	/** Whether any request can be forwarded at all. */
	public get active(): boolean {
		return (
			this.#organizationIds.size > 0 &&
			Date.now() - this.#refreshedAt < LIST_TTL_MS
		);
	}

	/** Keeps the list of organizations fresh until the returned function runs. */
	public start(): () => void {
		let refreshing = false;
		const refresh = async () => {
			if (refreshing) {
				return;
			}
			refreshing = true;
			try {
				await this.refresh();
			} catch (error) {
				// The last known list stays in use for a while.
				logger.warn("Failed to refresh the Blood gateway organizations", {
					err: toError(error),
				});
			} finally {
				refreshing = false;
			}
		};
		void refresh();
		const timer = setInterval(() => void refresh(), REFRESH_INTERVAL_MS);
		timer.unref();
		return () => clearInterval(timer);
	}

	public async refresh(): Promise<void> {
		this.#organizationIds = new Set(await getBloodGatewayOrganizationIds());
		this.#refreshedAt = Date.now();
	}

	public async close(): Promise<void> {
		await this.#pool.close();
	}

	/** Whether the request with this key belongs on the other gateway. */
	public async wants(token: string): Promise<boolean> {
		if (!this.active) {
			return false;
		}
		const fingerprint = getApiKeyFingerprint(token);
		const known = this.#owners.get(fingerprint);
		if (known && known.expiresAt > Date.now()) {
			return this.#has(known.organizationId);
		}
		let lookup = this.#lookups.get(fingerprint);
		if (!lookup) {
			// This comes before the protection against overload, which has to cost no
			// lookups: a full pod refuses the request right after this.
			if (isPodFull() || this.#lookups.size >= MAX_LOOKUPS) {
				return false;
			}
			lookup = this.#lookUp(token, fingerprint);
			this.#lookups.set(fingerprint, lookup);
			void lookup.finally(() => this.#lookups.delete(fingerprint));
		}
		return this.#has(await lookup);
	}

	async #lookUp(token: string, fingerprint: string): Promise<string | null> {
		try {
			const apiKey = await resolveMcpBearerToken(token);
			const organizationId =
				apiKey && (await resolveOrganizationIdForToken(apiKey));
			this.#remember(fingerprint, organizationId);
			return organizationId;
		} catch (error) {
			logger.warn("Blood gateway key lookup failed", { err: toError(error) });
			return null;
		}
	}

	public async forward(
		incoming: IncomingMessage,
		outgoing: ServerResponse,
	): Promise<ForwardResult | { outcome: "paused" }> {
		// As many as this pod would serve itself. More would pile up in front of a
		// peer that hangs, and take the sockets of everybody else.
		const result =
			this.#forwarding < getMaxInflight() && this.#takeTurn()
				? await this.#forward(incoming, outgoing)
				: { outcome: "paused" as const };
		gatewayBloodForwardsTotal.inc({
			transport: "http",
			outcome: result.outcome,
		});
		return result;
	}

	async #forward(
		incoming: IncomingMessage,
		outgoing: ServerResponse,
	): Promise<ForwardResult> {
		this.#forwarding++;
		try {
			return await forwardRequest(this.#pool, {
				incoming,
				outgoing,
				clientIpHeader: getClientIpHeaderName(),
				servername: this.#servername,
				onConnected: () => this.#onConnected(),
				onUnreachable: (error) => this.#onUnreachable(error),
			});
		} finally {
			this.#forwarding--;
		}
	}

	/** A connection of its own for a WebSocket, or null to serve it here. */
	public async connect(): Promise<Socket | null> {
		if (this.#forwarding >= getMaxInflight() || !this.#takeTurn()) {
			gatewayBloodForwardsTotal.inc({
				transport: "websocket",
				outcome: "paused",
			});
			return null;
		}
		this.#forwarding++;
		try {
			const socket = await new Promise<Socket>((resolve, reject) => {
				this.#connector(
					{
						hostname: this.#hostname,
						host: this.#url.host,
						protocol: this.#url.protocol,
						port: this.#url.port,
					},
					(error, connected) =>
						error ? reject(error) : resolve(connected as Socket),
				);
			});
			socket.once("close", () => this.#forwarding--);
			this.#onConnected();
			return socket;
		} catch (error) {
			this.#forwarding--;
			this.#onUnreachable(toError(error));
			gatewayBloodForwardsTotal.inc({
				transport: "websocket",
				outcome: "unreachable",
			});
			return null;
		}
	}

	#has(organizationId: string | null): boolean {
		return organizationId !== null && this.#organizationIds.has(organizationId);
	}

	#remember(fingerprint: string, organizationId: string | null): void {
		this.#owners.delete(fingerprint);
		if (this.#owners.size >= MAX_CACHED_TOKENS) {
			this.#owners.delete(this.#owners.keys().next().value!);
		}
		const ttl = organizationId ? TOKEN_TTL_MS : UNKNOWN_TOKEN_TTL_MS;
		this.#owners.set(fingerprint, {
			organizationId,
			expiresAt: Date.now() + ttl,
		});
	}

	/** False while the breaker is open. Once the pause is over, one request tries. */
	#takeTurn(): boolean {
		if (this.#failures < FAILURES_UNTIL_PAUSE) {
			return true;
		}
		const now = Date.now();
		if (now < this.#pausedUntil) {
			return false;
		}
		this.#pausedUntil = now + PAUSE_MS;
		return true;
	}

	#onConnected(): void {
		this.#failures = 0;
	}

	#onUnreachable(error: Error): void {
		const now = Date.now();
		// undici refuses a few odd requests itself; that says nothing about the
		// other gateway.
		if (!(error instanceof errors.InvalidArgumentError)) {
			this.#failures++;
			this.#pausedUntil = now + PAUSE_MS;
		}
		if (now - this.#warnedAt >= WARNING_INTERVAL_MS) {
			this.#warnedAt = now;
			logger.warn("Blood gateway unreachable, serving its requests here", {
				error: error.message,
				code: "code" in error ? error.code : undefined,
			});
		}
	}
}

/** The gateway at `BLOOD_GATEWAY_URL`; null when it is not set or no URL. */
export function createBloodGateway(
	value: string | undefined,
): BloodGateway | null {
	if (!value?.trim()) {
		return null;
	}
	if (isEuGatewayMode()) {
		logger.error("The EU gateway forwards nothing; ignoring BLOOD_GATEWAY_URL");
		return null;
	}
	const url = URL.parse(value.trim());
	if (url?.protocol !== "http:" && url?.protocol !== "https:") {
		logger.error("BLOOD_GATEWAY_URL is not an http(s) URL; not forwarding");
		return null;
	}
	return new BloodGateway(url);
}

export const bloodGateway = createBloodGateway(process.env.BLOOD_GATEWAY_URL);
