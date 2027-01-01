import { Decimal } from "decimal.js";
import { WebSocket } from "ws";

import { checkProviderRateLimit } from "@/lib/provider-rate-limit.js";

import { getEffectiveDiscount, shortid } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import {
	authorizeAccount,
	availableCredits,
	type AuthorizeAccountResult,
} from "./account-gate.js";
import {
	closeRealtimeSessionRecord,
	markRealtimeSessionUpstream,
	recordLiveUsage,
} from "./billing.js";
import { maxMessageBytes } from "./connect-upstream.js";
import {
	LEASE_HEARTBEAT_INTERVAL_MS,
	releaseRealtimeLease,
	renewRealtimeLease,
	type RealtimeLease,
} from "./leases.js";
import {
	buildLivePriceSnapshot,
	liveUsageIncrement,
	normalizeLiveUsage,
	priceLiveUsage,
	type LiveUsage,
	type LiveUsageIncrement,
} from "./live-pricing.js";
import { getRealtimeCreditBalance } from "./preflight.js";
import { logRealtimeTurnDenial } from "./turn-denial-log.js";
import { getRealtimeUpstreamModel } from "./upstream-model.js";

import type { RealtimePreflightResult } from "./preflight.js";
import type { RawData } from "ws";

const maxSessionMs = () =>
	(Number(process.env.REALTIME_MAX_SESSION_SECONDS) || 3600) * 1000;
const maxSessionSpendUsd = () =>
	process.env.REALTIME_MAX_SESSION_SPEND_USD || "10";
/** OpenAI's guide waits up to 15 seconds for session.closed after session.close. */
const closeTimeoutMs = () =>
	Number(process.env.REALTIME_LIVE_CLOSE_TIMEOUT_MS) || 15_000;
const maxBufferedBytes = () =>
	Number(process.env.REALTIME_MAX_BUFFERED_BYTES) || 4 * 1024 * 1024;
const backpressureTimeoutMs = () =>
	Number(process.env.REALTIME_BACKPRESSURE_TIMEOUT_MS) || 30_000;
const pingIntervalMs = () =>
	Number(process.env.REALTIME_PING_INTERVAL_MS) || 15_000;
/** The gates run on their own too: usage reports come at the provider's pace. */
const GATE_INTERVAL_MS = 5000;
/** A session ends once its account could not be read for this long. */
const MAX_UNREAD_ACCOUNT_MS = 30_000;

/**
 * Content waits for a new account check once the last one is this old: usage
 * reports, which also check it, come at the provider's pace.
 */
const REAUTHORIZE_INTERVAL_MS = 5000;

/** What a waiting message counts at least, so empty ones are bounded too. */
const MIN_WAITING_MESSAGE_BYTES = 1024;
/** Client content that may wait for an account check: two of the largest messages. */
const maxWaitingBytes = () =>
	2 * Math.max(maxMessageBytes(), MIN_WAITING_MESSAGE_BYTES);

/**
 * Client events the gateway forwards once the session has started. Anything
 * else is refused: Responses and Decisions commands run backend models on the
 * gateway's credential that this session does not meter.
 */
const FORWARDED_CLIENT_EVENTS = new Set([
	"session.update",
	"session.input_audio.append",
	"session.input_audio.mute",
	"session.input_audio.unmute",
	"session.output_audio.fixture.play",
	"session.instructions.append",
	"session.thinking.append",
	"session.commentary.append",
	"session.close",
]);

/** The same for Qwen-Audio-Live, Alibaba's variant of the protocol. */
const FORWARDED_QWEN_CLIENT_EVENTS = new Set([
	"session.update",
	"session.input_audio.append",
	"session.input_audio.mute",
	"session.input_audio.unmute",
	"session.item.create",
	"session.instruction.append",
	"session.thinking.append",
	"session.commentary.append",
	"session.close",
]);

/** Values `session.model` takes on Qwen-Audio-Live; the URL names the model. */
const QWEN_SESSION_MODELS = new Set(["beta", "alpha"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rawDataText(data: RawData): string {
	return Buffer.isBuffer(data)
		? data.toString()
		: Array.isArray(data)
			? Buffer.concat(data).toString()
			: Buffer.from(data).toString();
}

function isSessionClose(text: string): boolean {
	// Spares parsing audio twice; an escaped type has a backslash.
	if (!text.includes("session.close") && !text.includes("\\u")) {
		return false;
	}
	try {
		const event = JSON.parse(text) as unknown;
		return isPlainObject(event) && event.type === "session.close";
	} catch {
		// Answered as invalid JSON when its turn comes.
		return false;
	}
}

/**
 * Why a session config would run unmetered work, or null when it is allowed.
 * Only client delegation is metered: Responses and Decisions delegation, and
 * Decisions triggers, call backend models billed separately upstream. Stored
 * sessions keep recordings the caller cannot reach through the gateway.
 */
export function unsupportedLiveSessionConfig(
	session: Record<string, unknown>,
): { code: string; message: string; param: string } | null {
	const delegation = session.delegation;
	if (
		delegation !== undefined &&
		delegation !== null &&
		!(isPlainObject(delegation) && delegation.type === "client")
	) {
		return {
			code: "unsupported_delegation",
			message:
				"Only client delegation is supported through LLM Gateway. Handle delegated tasks in your application.",
			param: "session.delegation",
		};
	}
	const triggers = session.triggers;
	if (
		triggers !== undefined &&
		triggers !== null &&
		!(Array.isArray(triggers) && triggers.length === 0)
	) {
		return {
			code: "unsupported_triggers",
			message: "Decisions triggers are not supported through LLM Gateway.",
			param: "session.triggers",
		};
	}
	if (session.store !== undefined && session.store !== false) {
		return {
			code: "unsupported_store",
			message: "Stored Live sessions are not supported through LLM Gateway.",
			param: "session.store",
		};
	}
	return null;
}

/**
 * The same for Qwen-Audio-Live: Responses delegation runs a backend model
 * billed separately, and other transports carry audio past the gateway.
 */
function unsupportedQwenSessionConfig(
	session: Record<string, unknown>,
): { code: string; message: string; param: string } | null {
	const { delegation, transport } = session;
	if (
		delegation !== undefined &&
		!(
			isPlainObject(delegation) &&
			(delegation.type === "client" || delegation.type === "none") &&
			delegation.responses === undefined
		)
	) {
		return {
			code: "unsupported_delegation",
			message:
				"Only client delegation or none is supported through LLM Gateway. Handle delegated tasks in your application.",
			param: "session.delegation",
		};
	}
	if (
		transport !== undefined &&
		!(
			isPlainObject(transport) &&
			(transport.type === undefined || transport.type === "websocket") &&
			transport.aoq === undefined &&
			transport.sdp === undefined
		)
	) {
		return {
			code: "unsupported_transport",
			message: "Only the WebSocket transport is supported through LLM Gateway.",
			param: "session.transport",
		};
	}
	return null;
}

export interface LiveProxySessionOptions {
	clientSocket: WebSocket;
	upstreamSocket: WebSocket;
	preflight: RealtimePreflightResult;
	/** When preflight began to read the account. */
	authorizedAt: number;
	gatewayToken: string;
	requestedModel: string;
	sessionRecordId: string;
	lease: RealtimeLease;
	source: string | null;
	userAgent: string | undefined;
	onClosed: (session: LiveProxySession) => void;
}

/**
 * One OpenAI Live (GPT-Live) or Qwen-Audio-Live session: a client WebSocket
 * bridged to the provider's. The wire protocol passes through unchanged,
 * except that the first event is pinned to the connection's model and to
 * client delegation. That event is session.start on OpenAI; Alibaba starts,
 * and bills, a session with its first session.update. Live bills session time,
 * reported as cumulative seconds; each increase is charged before the event
 * carrying it reaches the caller. The account gates re-run after every charge,
 * and the account itself is also rechecked before content is forwarded.
 */
export class LiveProxySession {
	private readonly client: WebSocket;
	private readonly upstream: WebSocket;
	private readonly preflight: RealtimePreflightResult;
	private readonly gatewayToken: string;
	private readonly requestedModel: string;
	public readonly sessionRecordId: string;
	private readonly lease: RealtimeLease;
	private readonly source: string | null;
	private readonly userAgent: string | undefined;
	private readonly onClosed: (session: LiveProxySession) => void;
	/** Whether the provider speaks Alibaba's variant of the protocol. */
	private readonly isQwen: boolean;
	/**
	 * Sent with each Qwen-Audio-Live update that names no delegation until the
	 * provider has accepted one, which it does only with a delegation.
	 */
	private pendingDelegation: unknown = { type: "none" };

	private bytesIn = 0;
	private bytesOut = 0;
	private sessionSpend = new Decimal(0);
	/** Charges not checked against the rate limit yet. */
	private uncheckedCharges = 0;
	/** When the gates last read the account. */
	private accountReadAt = Date.now();

	private startSent = false;
	/** Wall-clock time the provider bills from; null until the session runs. */
	private startedAt: number | null = null;
	private billed: LiveUsage = {
		seconds: 0,
		activeSeconds: 0,
		pausedSeconds: 0,
	};
	private closedEventSeen = false;
	/**
	 * Close code and reason to apply once session.closed has been billed. Nothing
	 * more from the client is forwarded from then on.
	 */
	private pendingClose: { code: number; reason: string } | null = null;
	private closeTimer: NodeJS.Timeout | null = null;
	private gateRunning = false;
	/** When the last check that could read the account began. */
	private authorizedAt: number;
	/** The account itself may not go on: it gets no more model output. */
	private cutOff = false;
	/** Whether the client queue waits for an account check. */
	private authorizing = false;
	private clientGone = false;
	private queuedCloses = 0;
	/** Size of the client messages in the queue. */
	private waitingBytes = 0;

	private finalized = false;
	private clientAlive = true;
	private upstreamAlive = true;
	private readonly timers: NodeJS.Timeout[] = [];
	private backpressurePoller: NodeJS.Timeout | null = null;
	private clientQueue: Promise<void> = Promise.resolve();
	private upstreamQueue: Promise<void> = Promise.resolve();

	public constructor(options: LiveProxySessionOptions) {
		this.client = options.clientSocket;
		this.upstream = options.upstreamSocket;
		this.preflight = options.preflight;
		this.authorizedAt = options.authorizedAt;
		this.gatewayToken = options.gatewayToken;
		this.requestedModel = options.requestedModel;
		this.sessionRecordId = options.sessionRecordId;
		this.lease = options.lease;
		this.source = options.source;
		this.userAgent = options.userAgent;
		this.onClosed = options.onClosed;
		this.isQwen = this.preflight.match.mapping.providerId === "alibaba";

		this.client.on("message", (data, isBinary) => {
			const text = rawDataText(data);
			const bytes = Buffer.byteLength(text);
			this.bytesIn += bytes;
			if (this.finalized || this.pendingClose) {
				return;
			}
			// A stalled check must not keep a billed session open: a close overtakes
			// the content that waits for it, which is then dropped.
			const isClose = !isBinary && isSessionClose(text);
			if (isClose && this.authorizing) {
				this.endSession(1000, "client_closed", text);
				return;
			}
			const waiting = Math.max(bytes, MIN_WAITING_MESSAGE_BYTES);
			this.waitingBytes += waiting;
			if (this.authorizing && this.waitingBytes > maxWaitingBytes()) {
				this.endSession(1011, "backpressure_limit");
				return;
			}
			if (isClose) {
				this.queuedCloses++;
			}
			this.clientQueue = this.clientQueue
				.then(() => this.handleClientMessage(text, isBinary))
				.catch((error: unknown) => {
					logger.error(
						"Failed to handle live client message; closing session",
						error as Error,
					);
					this.endSession(1011, "internal_error");
				})
				.finally(() => {
					this.waitingBytes -= waiting;
					if (isClose) {
						this.queuedCloses--;
					}
				});
		});
		this.upstream.on("message", (data) => {
			this.upstreamQueue = this.upstreamQueue
				.then(() => this.handleUpstreamMessage(data))
				.catch((error: unknown) => {
					logger.error(
						"Failed to handle live upstream message; closing session",
						error as Error,
					);
					this.shutdown(1011, "internal_error");
				});
		});
		this.client.on("close", () => {
			this.clientGone = true;
			if (this.authorizing) {
				this.endSession(1000, "client_disconnected");
				return;
			}
			this.clientQueue = this.clientQueue.then(() =>
				this.endSession(1000, "client_disconnected"),
			);
		});
		this.upstream.on("close", (code, reason) => {
			const upstreamReason = reason.toString();
			this.upstreamQueue = this.upstreamQueue
				.then(() => this.handleUpstreamClose(code, upstreamReason))
				.catch((error: unknown) => {
					logger.error("Failed to handle live upstream close", error as Error);
					this.shutdown(1011, "internal_error");
				});
		});
		this.client.on("error", (error) => {
			logger.warn("Live client socket error", {
				sessionId: this.sessionRecordId,
				error: error.message,
			});
		});
		this.upstream.on("error", (error) => {
			logger.warn("Live upstream socket error", {
				sessionId: this.sessionRecordId,
				error: error.message,
			});
		});
		this.client.on("pong", () => {
			this.clientAlive = true;
		});
		this.upstream.on("pong", () => {
			this.upstreamAlive = true;
		});

		this.timers.push(
			setTimeout(() => {
				this.sendError(
					"session_duration_limit",
					"Maximum realtime session duration reached. Reconnect to continue.",
				);
				this.endSession(1000, "session_duration_limit");
			}, maxSessionMs()),
		);
		this.timers.push(
			setInterval(() => {
				if (!this.clientAlive || !this.upstreamAlive) {
					this.endSession(1011, "ping_timeout");
					return;
				}
				this.clientAlive = false;
				this.upstreamAlive = false;
				try {
					if (this.client.readyState === WebSocket.OPEN) {
						this.client.ping();
					} else {
						this.clientAlive = true;
					}
					if (this.upstream.readyState === WebSocket.OPEN) {
						this.upstream.ping();
					} else {
						this.upstreamAlive = true;
					}
				} catch {
					// Socket already closing; the close handlers finalize the session.
				}
			}, pingIntervalMs()),
		);
		this.timers.push(
			setInterval(() => {
				void renewRealtimeLease(this.lease);
			}, LEASE_HEARTBEAT_INTERVAL_MS),
		);
		this.timers.push(
			setInterval(() => {
				// Here, because a check that hangs never gets to its end.
				if (Date.now() - this.accountReadAt > MAX_UNREAD_ACCOUNT_MS) {
					this.refuse(
						"gate_unavailable",
						"Unable to verify account state. Reconnect to start a new session.",
					);
					return;
				}
				this.runGates();
			}, GATE_INTERVAL_MS),
		);
	}

	// --- Client → upstream ---

	private async handleClientMessage(
		text: string,
		isBinary: boolean,
	): Promise<void> {
		if (this.finalized || this.pendingClose) {
			return;
		}
		if (isBinary) {
			this.sendError(
				"invalid_frame",
				"Binary frames are not supported; send JSON events.",
			);
			return;
		}
		let event: Record<string, unknown>;
		try {
			const parsed = JSON.parse(text) as unknown;
			if (!isPlainObject(parsed)) {
				throw new Error("not an object");
			}
			event = parsed;
		} catch {
			this.sendError("invalid_json", "Client event is not a JSON object.");
			return;
		}
		const clientEventId =
			typeof event.event_id === "string" ? event.event_id : undefined;
		const type = event.type;
		if (type === "session.close") {
			this.endSession(1000, "client_closed", text);
			return;
		}
		if (!this.startSent && this.closeIsQueued()) {
			return;
		}
		const starts = this.isQwen
			? type === "session.update"
			: type === "session.start";
		const forwarded = starts
			? this.isQwen
				? this.validQwenUpdate(event, clientEventId)
				: this.validSessionStart(event, clientEventId)
			: this.validSessionEvent(event, clientEventId, text);
		if (
			forwarded === null ||
			(Date.now() - this.authorizedAt >= REAUTHORIZE_INTERVAL_MS &&
				!(await this.mayForward(clientEventId)))
		) {
			return;
		}
		// A usage report's own check may have ended the session meanwhile.
		if (this.finalized || this.pendingClose) {
			return;
		}
		this.startSent = true;
		if (starts && this.pendingDelegation !== undefined) {
			const { session } = event;
			this.pendingDelegation =
				(isPlainObject(session) ? session.delegation : undefined) ??
				this.pendingDelegation;
		}
		if (this.isQwen && this.upstream.readyState === WebSocket.OPEN) {
			this.startedAt ??= Date.now();
		}
		this.forwardToUpstream(forwarded);
	}

	/** The event as it goes to the provider, or null once it was rejected. */
	private validSessionEvent(
		event: Record<string, unknown>,
		clientEventId: string | undefined,
		text: string,
	): string | null {
		const type = event.type;
		if (!this.startSent) {
			this.sendError(
				"session_not_started",
				`Send ${this.isQwen ? "session.update" : "session.start"} as the first event.`,
				clientEventId,
			);
			return null;
		}
		const forwardable = this.isQwen
			? FORWARDED_QWEN_CLIENT_EVENTS
			: FORWARDED_CLIENT_EVENTS;
		if (typeof type !== "string" || !forwardable.has(type)) {
			this.sendError(
				"unsupported_event",
				`Client event ${typeof type === "string" ? type : "(missing type)"} is not supported through LLM Gateway.`,
				clientEventId,
			);
			return null;
		}
		if (type === "session.update" && isPlainObject(event.session)) {
			const rejection = unsupportedLiveSessionConfig(event.session);
			if (rejection) {
				this.sendError(
					rejection.code,
					rejection.message,
					clientEventId,
					rejection.param,
				);
				return null;
			}
		}
		return text;
	}

	/** Whether a close waits behind the current event, which is then dropped. */
	private closeIsQueued(): boolean {
		return this.clientGone || this.queuedCloses > 0;
	}

	/** Recheck the account for an event that is about to be forwarded. */
	private async mayForward(
		clientEventId: string | undefined,
	): Promise<boolean> {
		if (this.closeIsQueued()) {
			return false;
		}
		if (this.waitingBytes > maxWaitingBytes()) {
			this.endSession(1011, "backpressure_limit");
			return false;
		}
		this.authorizing = true;
		let authorization: AuthorizeAccountResult;
		try {
			authorization = await this.authorize();
		} catch (error) {
			// Any other read of the check failed: hold the event back as well.
			logger.error("Live account recheck failed", error as Error);
			authorization = {
				ok: false,
				code: "gate_unavailable",
				message: "Unable to verify account state; try again.",
				severity: "transient",
			};
		} finally {
			this.authorizing = false;
		}
		if (this.finalized || this.pendingClose) {
			return false;
		}
		if (!authorization.ok) {
			// The account could not be read. The next event checks again.
			this.sendError(authorization.code, authorization.message, clientEventId);
			return false;
		}
		return true;
	}

	/** The start as it goes to the provider, or null once it was rejected. */
	private validSessionStart(
		event: Record<string, unknown>,
		clientEventId: string | undefined,
	): string | null {
		if (this.startSent) {
			this.sendError(
				"session_already_started",
				"session.start may only be sent once.",
				clientEventId,
			);
			return null;
		}
		const session = event.session ?? {};
		if (!isPlainObject(session)) {
			this.sendError(
				"invalid_session",
				"session.start requires a session object.",
				clientEventId,
				"session",
			);
			return null;
		}
		if (session.model !== undefined && !this.isPinnedModel(session.model)) {
			this.sendError(
				"model_mismatch",
				`session.model must match the connection's model (${this.requestedModel}).`,
				clientEventId,
				"session.model",
			);
			return null;
		}
		const rejection = unsupportedLiveSessionConfig(session);
		if (rejection) {
			this.sendError(
				rejection.code,
				rejection.message,
				clientEventId,
				rejection.param,
			);
			return null;
		}
		return JSON.stringify({
			...event,
			session: {
				...session,
				model: getRealtimeUpstreamModel(this.preflight),
			},
		});
	}

	/**
	 * A Qwen-Audio-Live session.update as it goes to the provider, or null once
	 * it was rejected. The first one starts the session.
	 */
	private validQwenUpdate(
		event: Record<string, unknown>,
		clientEventId: string | undefined,
	): string | null {
		const { session } = event;
		if (!isPlainObject(session)) {
			this.sendError(
				"invalid_session",
				"session.update requires a session object.",
				clientEventId,
				"session",
			);
			return null;
		}
		const { model, ...config } = session;
		const variant =
			typeof model === "string" && QWEN_SESSION_MODELS.has(model)
				? model
				: undefined;
		if (model !== undefined && !variant && !this.isPinnedModel(model)) {
			this.sendError(
				"model_mismatch",
				`session.model must match the connection's model (${this.requestedModel}).`,
				clientEventId,
				"session.model",
			);
			return null;
		}
		const rejection = unsupportedQwenSessionConfig(config);
		if (rejection) {
			this.sendError(
				rejection.code,
				rejection.message,
				clientEventId,
				rejection.param,
			);
			return null;
		}
		if (this.pendingDelegation !== undefined) {
			config.delegation ??= this.pendingDelegation;
		}
		return JSON.stringify({
			...event,
			session: {
				...config,
				...(variant && { model: variant }),
			},
		});
	}

	private isPinnedModel(model: unknown): boolean {
		if (typeof model !== "string") {
			return false;
		}
		const { match } = this.preflight;
		const bare = model.startsWith(`${match.mapping.providerId}/`)
			? model.slice(match.mapping.providerId.length + 1)
			: model;
		return (
			model === this.requestedModel ||
			bare === match.modelId ||
			bare === match.mapping.externalId ||
			match.modelDef.aliases?.includes(bare) === true
		);
	}

	// --- Upstream → client ---

	private async handleUpstreamMessage(data: RawData): Promise<void> {
		if (this.finalized) {
			return;
		}
		const text = data.toString();
		this.bytesOut += Buffer.byteLength(text);
		let event: Record<string, unknown> | null = null;
		try {
			const parsed = JSON.parse(text) as unknown;
			event = isPlainObject(parsed) ? parsed : null;
		} catch {
			event = null;
		}
		if (!event) {
			logger.error("Live upstream sent a non-JSON event", {
				sessionId: this.sessionRecordId,
			});
			this.shutdown(1011, "upstream_protocol_error");
			return;
		}

		switch (event.type) {
			case "session.created":
			case "session.started": {
				if (!this.isQwen) {
					this.startedAt ??= Date.now();
				}
				const upstreamSessionId = isPlainObject(event.session)
					? event.session.id
					: undefined;
				if (typeof upstreamSessionId === "string") {
					void markRealtimeSessionUpstream(
						this.sessionRecordId,
						upstreamSessionId,
					).catch((error: unknown) => {
						logger.error(
							"Failed to record live upstream session id",
							error as Error,
						);
					});
				}
				break;
			}
			case "session.updated":
				this.pendingDelegation = undefined;
				break;
			case "session.usage.updated":
			case "session.closed": {
				const normalized = normalizeLiveUsage(event.usage, this.isQwen);
				if (!normalized.ok) {
					logger.error(`Unpriceable live usage: ${normalized.reason}`, {
						sessionId: this.sessionRecordId,
						usage: event.usage,
					});
					this.shutdown(1011, `unpriceable_usage:${normalized.reason}`);
					return;
				}
				if (!(await this.bill(normalized.usage, "reported"))) {
					return;
				}
				if (event.type === "session.closed") {
					this.closedEventSeen = true;
				}
				break;
			}
		}

		if (
			!this.cutOff ||
			event.type === "session.usage.updated" ||
			event.type === "session.closed"
		) {
			this.sendToClientRaw(text);
		}

		if (event.type === "session.closed") {
			const pending = this.pendingClose ?? {
				code: 1000,
				reason: "upstream_closed",
			};
			this.shutdown(pending.code, pending.reason);
			return;
		}
		if (event.type === "session.usage.updated") {
			this.uncheckedCharges++;
			this.runGates();
		}
	}

	/** Off the upstream queue, so the account reads never stall audio. */
	private runGates(): void {
		if (this.gateRunning) {
			return;
		}
		this.gateRunning = true;
		void this.enforceLimits()
			.catch((error: unknown) => {
				logger.error(
					"Live account gate failed; closing session",
					error as Error,
				);
				this.endSession(1011, "internal_error");
			})
			.finally(() => {
				this.gateRunning = false;
			});
	}

	/**
	 * Charge the increase of a cumulative usage snapshot over what has already
	 * been billed. Returns false when the session was closed for a billing
	 * failure, in which case the event carrying the usage must not be forwarded.
	 */
	private async bill(
		usage: LiveUsage,
		status: "reported" | "estimated",
	): Promise<boolean> {
		const increment: LiveUsageIncrement = liveUsageIncrement(
			usage,
			this.billed,
		);
		if (increment.activeSeconds + increment.pausedSeconds === 0) {
			return true;
		}
		const snapshot = buildLivePriceSnapshot(this.preflight.match.mapping);
		const priced = priceLiveUsage(increment, snapshot);
		if (!priced.ok) {
			logger.error(`Unpriceable live usage: ${priced.reason}`, {
				sessionId: this.sessionRecordId,
			});
			this.shutdown(1011, `unpriceable_usage:${priced.reason}`);
			return false;
		}
		let discount: Decimal;
		let totalCost: Decimal;
		try {
			const effectiveDiscount = await getEffectiveDiscount(
				this.preflight.project.organizationId,
				this.preflight.match.mapping.providerId,
				this.preflight.match.modelId,
			);
			discount = new Decimal(effectiveDiscount.discount);
			totalCost = priced.totalCost.times(new Decimal(1).minus(discount));
			const { inserted } = await recordLiveUsage({
				preflight: this.preflight,
				sessionId: this.sessionRecordId,
				requestedModel: this.requestedModel,
				usage,
				increment,
				totalCost,
				pricingSnapshot: snapshot,
				discount: discount.toNumber(),
				status,
				source: this.source,
				userAgent: this.userAgent,
			});
			if (inserted) {
				this.sessionSpend = this.sessionSpend.plus(totalCost);
			}
		} catch (error) {
			logger.error(
				"Failed to persist live billing event; closing session",
				error as Error,
			);
			this.shutdown(1011, "billing_unavailable");
			return false;
		}
		this.billed = {
			seconds: Math.max(this.billed.seconds, usage.seconds),
			activeSeconds: this.billed.activeSeconds + increment.activeSeconds,
			pausedSeconds: this.billed.pausedSeconds + increment.pausedSeconds,
		};
		return true;
	}

	/**
	 * Check the account again and end the session when it may not go on. A key,
	 * organization or project that cannot be read ends nothing and is not a check.
	 */
	private async authorize(): Promise<AuthorizeAccountResult> {
		const checkedAt = Date.now();
		const authorization = await authorizeAccount({
			preflight: this.preflight,
			gatewayToken: this.gatewayToken,
			requestedModel: this.requestedModel,
			match: this.preflight.match,
		});
		if (authorization.ok || authorization.severity !== "transient") {
			this.authorizedAt = Math.max(this.authorizedAt, checkedAt);
		}
		if (
			!authorization.ok &&
			(authorization.severity === "close" || authorization.keyExpired)
		) {
			this.cutOff = true;
		}
		if (!authorization.ok && authorization.severity !== "transient") {
			this.refuse(authorization.code, authorization.message);
		}
		return authorization;
	}

	/**
	 * Re-run the account gates after each charge. Live bills for as long as
	 * the session is open, so every failure ends it. A timer runs them too.
	 */
	private async enforceLimits(): Promise<void> {
		if (this.finalized || this.pendingClose) {
			return;
		}
		if (this.sessionSpend.greaterThanOrEqualTo(maxSessionSpendUsd())) {
			this.refuse(
				"session_spend_limit",
				`This session has reached its spend limit ($${maxSessionSpendUsd()}). Reconnect to start a new session.`,
			);
			return;
		}
		const authorization = await this.authorize();
		if (!authorization.ok) {
			return;
		}
		if (this.preflight.usedMode === "credits") {
			// Between charges the balance is enough: it follows within seconds, and
			// what is not settled yet takes a read of the log.
			const available = this.uncheckedCharges
				? await availableCredits(
						this.preflight.project.organizationId,
						authorization.organization,
					)
				: getRealtimeCreditBalance(authorization.organization);
			if (available === null) {
				return;
			}
			if (available.lessThanOrEqualTo(0)) {
				this.refuse(
					"insufficient_credits",
					"Organization has insufficient credits to continue this session.",
				);
				return;
			}
		}
		this.accountReadAt = Date.now();
		// Each charge counts as one request. Between charges a session makes none.
		while (this.uncheckedCharges > 0 && !this.finalized && !this.pendingClose) {
			this.uncheckedCharges--;
			const rateLimit = await checkProviderRateLimit(
				this.preflight.project.organizationId,
				this.preflight.match.mapping.providerId,
				this.preflight.match.modelId,
			);
			if (!rateLimit.allowed) {
				this.refuse(
					"rate_limit_exceeded",
					`Provider rate limit exceeded${rateLimit.retryAfter ? `; retry after ${rateLimit.retryAfter}s` : ""}.`,
				);
				return;
			}
		}
	}

	private refuse(code: string, message: string): void {
		if (this.finalized || this.pendingClose) {
			return;
		}
		this.sendError(code, message);
		void logRealtimeTurnDenial({
			gatewayToken: this.gatewayToken,
			sessionRecordId: this.sessionRecordId,
			requestedModel: this.requestedModel,
			source: this.source,
			userAgent: this.userAgent,
			clientSafetyIdentifier: this.preflight.clientSafetyIdentifier,
			code,
			message,
		});
		this.endSession(1008, code);
	}

	// --- Lifecycle ---

	/**
	 * End the session gracefully: ask the upstream to close and wait for
	 * session.closed, which carries the final usage, then shut down. Without a
	 * running session there is nothing left to bill.
	 */
	private endSession(code: number, reason: string, closeEvent?: string): void {
		if (this.finalized || this.pendingClose) {
			return;
		}
		this.pendingClose = { code, reason };
		if (
			!this.startSent ||
			this.closedEventSeen ||
			this.upstream.readyState !== WebSocket.OPEN
		) {
			this.settleAndShutdown(code, reason);
			return;
		}
		this.upstream.send(
			closeEvent ??
				JSON.stringify({
					type: "session.close",
					event_id: `llmgw_${shortid(16)}`,
				}),
		);
		this.closeTimer = setTimeout(() => {
			logger.warn("Live session.closed did not arrive in time", {
				sessionId: this.sessionRecordId,
			});
			this.settleAndShutdown(code, `${reason}_close_timeout`);
		}, closeTimeoutMs());
	}

	/**
	 * Shut down after charging time the provider bills but never reported: the
	 * wall clock since session.started, at the active rate, beyond what was
	 * already billed. Serialized behind the upstream queue so a usage event
	 * racing this cannot be charged twice.
	 */
	private settleAndShutdown(code: number, reason: string): void {
		this.upstreamQueue = this.upstreamQueue
			.then(async () => {
				if (
					!this.finalized &&
					this.startedAt !== null &&
					!this.closedEventSeen
				) {
					const elapsed = Math.ceil((Date.now() - this.startedAt) / 1000);
					if (elapsed > this.billed.seconds) {
						const billed = await this.bill(
							{
								seconds: elapsed,
								activeSeconds: elapsed - this.billed.pausedSeconds,
								pausedSeconds: this.billed.pausedSeconds,
							},
							"estimated",
						);
						if (!billed) {
							return;
						}
					}
				}
				this.shutdown(code, reason);
			})
			.catch((error: unknown) => {
				logger.error("Failed to settle live session", error as Error);
				this.shutdown(code, reason);
			});
	}

	/** Force-close from outside (server drain). */
	public close(code: number, reason: string): void {
		this.endSession(code, reason);
	}

	private async handleUpstreamClose(
		code: number,
		upstreamReason: string,
	): Promise<void> {
		if (this.finalized) {
			return;
		}
		if (code !== 1000 && !this.closedEventSeen) {
			logger.error("Live upstream closed the session", {
				sessionId: this.sessionRecordId,
				code,
				reason: upstreamReason,
			});
		}
		const detail = upstreamReason.trim().slice(0, 90);
		this.settleAndShutdown(
			this.pendingClose?.code ?? (code === 1000 ? 1000 : 1011),
			this.pendingClose?.reason ??
				(code === 1000
					? "upstream_closed"
					: detail
						? `upstream_closed_${code}: ${detail}`
						: `upstream_closed_${code}`),
		);
	}

	/** Close both sockets and finalize the session record. Idempotent. */
	public shutdown(code: number, reason: string): void {
		if (this.finalized) {
			return;
		}
		this.finalized = true;
		for (const timer of this.timers) {
			clearInterval(timer);
			clearTimeout(timer);
		}
		if (this.backpressurePoller) {
			clearInterval(this.backpressurePoller);
		}
		if (this.closeTimer) {
			clearTimeout(this.closeTimer);
		}
		try {
			if (
				this.client.readyState === WebSocket.OPEN ||
				this.client.readyState === WebSocket.CONNECTING
			) {
				this.client.close(code, reason.slice(0, 120));
			}
		} catch {
			this.client.terminate();
		}
		try {
			if (
				this.upstream.readyState === WebSocket.OPEN ||
				this.upstream.readyState === WebSocket.CONNECTING
			) {
				this.upstream.close(1000);
			}
		} catch {
			this.upstream.terminate();
		}
		void releaseRealtimeLease(this.lease);
		void closeRealtimeSessionRecord(
			this.sessionRecordId,
			reason.startsWith("unpriceable_usage") ||
				reason === "billing_unavailable" ||
				reason === "upstream_protocol_error"
				? "error"
				: "closed",
			reason,
			{ bytesIn: this.bytesIn, bytesOut: this.bytesOut },
		).catch((error: unknown) => {
			logger.error("Failed to finalize live session record", error as Error);
		});
		this.onClosed(this);
	}

	// --- Socket plumbing ---

	private sendError(
		code: string,
		message: string,
		clientEventId?: string,
		param?: string,
	): void {
		this.sendToClientRaw(
			JSON.stringify({
				type: "error",
				event_id: `llmgw_${shortid(16)}`,
				...(clientEventId !== undefined && { client_event_id: clientEventId }),
				error: {
					type: "invalid_request_error",
					code,
					message,
					...(param !== undefined && { param }),
					...(clientEventId !== undefined && {
						client_event_id: clientEventId,
					}),
				},
			}),
		);
	}

	private sendToClientRaw(text: string): void {
		if (this.client.readyState !== WebSocket.OPEN) {
			return;
		}
		this.client.send(text);
		this.applyBackpressure(this.client, this.upstream);
	}

	private forwardToUpstream(text: string): void {
		if (this.upstream.readyState !== WebSocket.OPEN) {
			this.sendError(
				"upstream_unavailable",
				"The upstream Live connection is no longer available.",
			);
			return;
		}
		this.upstream.send(text);
		this.applyBackpressure(this.upstream, this.client);
	}

	private applyBackpressure(destination: WebSocket, source: WebSocket): void {
		if (
			this.backpressurePoller ||
			destination.bufferedAmount <= maxBufferedBytes()
		) {
			return;
		}
		source.pause();
		const startedAt = Date.now();
		this.backpressurePoller = setInterval(() => {
			const stop = () => {
				if (this.backpressurePoller) {
					clearInterval(this.backpressurePoller);
					this.backpressurePoller = null;
				}
			};
			if (this.finalized) {
				stop();
				return;
			}
			if (destination.bufferedAmount <= maxBufferedBytes() / 4) {
				source.resume();
				stop();
				return;
			}
			if (Date.now() - startedAt > backpressureTimeoutMs()) {
				stop();
				this.endSession(1011, "backpressure_timeout");
			}
		}, 100);
	}
}
