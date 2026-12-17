import { createHmac } from "node:crypto";

import { logger } from "@llmgateway/logger";
import {
	assertSafeUserUrl,
	isProviderUrlGuardEnabled,
} from "@llmgateway/shared";
import {
	decryptProviderKey,
	encryptProviderKey,
} from "@llmgateway/shared/provider-key-crypto";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

import {
	otlpTraceRequest,
	readOtlpAcknowledgement,
} from "./data-stream-otlp.js";
import { fetchNoRedirect } from "./fetch-no-redirect.js";

import type {
	DataStreamConfig,
	DataStreamDestination,
	DataStreamSource,
} from "@llmgateway/db";

const DELIVERY_TIMEOUT_MS = 15_000;

/** Credentials kept encrypted at rest; never returned by the API. */
export interface DataStreamSecret {
	/** HMAC key for the webhook signature header. */
	signingSecret?: string;
	/** Optional bearer token sent in the Authorization header. */
	token?: string;
}

export interface DataStreamTarget {
	id: string;
	organizationId: string;
	projectId?: string | null;
	source: DataStreamSource;
	destination: DataStreamDestination;
	config: DataStreamConfig;
}

export type DataStreamEvent = Record<string, unknown> & {
	id: string;
	type: "audit_log" | "request_log";
	timestamp: string;
};

// A webhook-only worker must fail closed rather than send an unfiltered batch during rollout.
const SCOPED_STREAM_PREFIX = "stream:v2:";

export function encryptDataStreamSecret(
	secret: DataStreamSecret,
	streamId: string,
	organizationId: string,
	target?: Pick<DataStreamTarget, "destination" | "config">,
): string {
	const encrypted = encryptProviderKey(
		JSON.stringify(secret),
		streamId,
		organizationId,
	);
	return target?.destination === "otlp" ||
		target?.config.apiKeyId !== undefined ||
		target?.config.sampleRate !== undefined
		? SCOPED_STREAM_PREFIX + encrypted
		: encrypted;
}

export function decryptDataStreamSecret(
	ciphertext: string | null,
	streamId: string,
	organizationId: string,
): DataStreamSecret {
	if (!ciphertext) {
		throw new Error("Missing encrypted stream credentials");
	}
	const scoped = ciphertext.startsWith(SCOPED_STREAM_PREFIX);
	const encrypted = scoped
		? ciphertext.slice(SCOPED_STREAM_PREFIX.length)
		: ciphertext;
	const secret = JSON.parse(
		decryptProviderKey(encrypted, streamId, organizationId),
	) as DataStreamSecret;
	if (!scoped && typeof secret.token === "string") {
		secret.token = secret.token.replace(/[ \t]+$/, "");
	}
	return secret;
}

export interface AuditLogRow {
	id: string;
	createdAt: Date;
	organizationId: string;
	userId: string;
	action: string;
	resourceType: string;
	resourceId: string | null;
	metadata: unknown;
}

export function formatAuditEvent(row: AuditLogRow): DataStreamEvent {
	return {
		id: row.id,
		type: "audit_log",
		timestamp: row.createdAt.toISOString(),
		organizationId: row.organizationId,
		userId: row.userId,
		action: row.action,
		resourceType: row.resourceType,
		resourceId: row.resourceId,
		metadata: row.metadata ?? null,
	};
}

/**
 * The request-log columns a stream may read. Prompts, completions, and tool
 * payloads are deliberately absent: exports only ever carry metadata.
 */
export interface RequestLogRow {
	id: string;
	requestId: string;
	createdAt: Date;
	organizationId: string;
	projectId: string;
	apiKeyId: string;
	requestedModel: string;
	requestedProvider: string | null;
	usedModel: string;
	usedProvider: string;
	duration: number;
	timeToFirstToken: number | null;
	promptTokens: string | null;
	completionTokens: string | null;
	totalTokens: string | null;
	reasoningTokens: string | null;
	cachedTokens: string | null;
	cost: number | null;
	finishReason: string | null;
	unifiedFinishReason: string | null;
	hasError: boolean | null;
	errorCategory: string | null;
	cached: boolean | null;
	streamed: boolean | null;
	source: string | null;
	apiOrigin: string | null;
	sessionId: string | null;
}

function toNumber(value: string | number | null): number | null {
	return value === null ? null : Number(value);
}

export function formatRequestLogEvent(row: RequestLogRow): DataStreamEvent {
	return {
		id: row.id,
		type: "request_log",
		timestamp: row.createdAt.toISOString(),
		requestId: row.requestId,
		organizationId: row.organizationId,
		projectId: row.projectId,
		apiKeyId: row.apiKeyId,
		requestedModel: row.requestedModel,
		requestedProvider: row.requestedProvider,
		usedModel: row.usedModel,
		usedProvider: row.usedProvider,
		durationMs: row.duration,
		timeToFirstTokenMs: row.timeToFirstToken,
		promptTokens: toNumber(row.promptTokens),
		completionTokens: toNumber(row.completionTokens),
		totalTokens: toNumber(row.totalTokens),
		reasoningTokens: toNumber(row.reasoningTokens),
		cachedTokens: toNumber(row.cachedTokens),
		cost: row.cost,
		finishReason: row.finishReason,
		unifiedFinishReason: row.unifiedFinishReason,
		hasError: row.hasError ?? false,
		errorCategory: row.errorCategory,
		cached: row.cached ?? false,
		streamed: row.streamed ?? false,
		source: row.source,
		apiOrigin: row.apiOrigin,
		sessionId: row.sessionId,
	};
}

export class DataStreamConfigError extends Error {}

function guardedDestination(destination: DataStreamDestination): boolean {
	return destination === "otlp" || isProviderUrlGuardEnabled();
}
export function validateDataStreamConfig(
	destination: DataStreamDestination,
	config: DataStreamConfig,
	secret: DataStreamSecret,
	scope?: Pick<DataStreamTarget, "source" | "projectId">,
): void {
	if (destination !== "webhook" && destination !== "otlp") {
		throw new DataStreamConfigError("Unsupported destination");
	}
	const { apiKeyId, sampleRate } = config;
	if (
		scope?.source !== "request_logs" &&
		(destination === "otlp" ||
			apiKeyId !== undefined ||
			sampleRate !== undefined)
	) {
		throw new DataStreamConfigError(
			"Tracing, key filters and sampling require request logs",
		);
	}
	if (apiKeyId !== undefined && (!scope?.projectId || !apiKeyId)) {
		throw new DataStreamConfigError(
			"An API key filter requires a project and key",
		);
	}
	if (
		sampleRate !== undefined &&
		(!Number.isFinite(sampleRate) || sampleRate < 0 || sampleRate > 1)
	) {
		throw new DataStreamConfigError("Sample rate must be between 0 and 1");
	}
	if (!config.url) {
		throw new DataStreamConfigError("Destination URL is required");
	}
	let url: URL;
	try {
		url = guardedDestination(destination)
			? assertSafeUserUrl(config.url)
			: new URL(config.url);
	} catch {
		throw new DataStreamConfigError("Destination must use a public https URL");
	}
	if (
		url.username ||
		url.password ||
		(destination === "otlp" && (url.search || url.hash))
	) {
		throw new DataStreamConfigError(
			"Use a credential-free endpoint and put credentials in the bearer token field",
		);
	}
	if (
		secret.token !== undefined &&
		(typeof secret.token !== "string" || !/^[\x21-\x7e]+$/.test(secret.token))
	) {
		throw new DataStreamConfigError("Invalid bearer token");
	}
	if (destination === "otlp") {
		if (secret.signingSecret !== undefined) {
			throw new DataStreamConfigError(
				"Signing secrets are only supported for webhooks",
			);
		}
		return;
	}
	if (!secret.signingSecret || secret.signingSecret.length < 16) {
		throw new DataStreamConfigError(
			"Signing secret must be at least 16 characters",
		);
	}
}

/** `t=<unix>,v1=<hex HMAC-SHA256 of "t.body">`, same as platform webhooks. */
export function signDataStreamPayload(
	body: string,
	signingSecret: string,
	timestamp: number,
): string {
	const v1 = createHmac("sha256", signingSecret)
		.update(`${timestamp}.${body}`)
		.digest("hex");
	return `t=${timestamp},v1=${v1}`;
}

/** Response statuses a destination uses to reject a batch for good. */
export function isPermanentDeliveryStatus(status: number): boolean {
	return (
		status === 400 ||
		status === 401 ||
		status === 403 ||
		status === 404 ||
		status === 405 ||
		status === 410 ||
		status === 413 ||
		status === 422
	);
}

export class DataStreamDeliveryError extends Error {
	public constructor(
		message: string,
		public readonly status: number | null,
		public readonly pauseImmediately = false,
	) {
		super(message);
	}

	public get permanent(): boolean {
		return this.status !== null && isPermanentDeliveryStatus(this.status);
	}
}

/** Only an accepted batch lets the caller advance its cursor. */
export async function deliverDataStreamBatch(
	stream: DataStreamTarget,
	secret: DataStreamSecret,
	events: DataStreamEvent[],
	now: Date = new Date(),
): Promise<void> {
	if (events.length === 0) {
		return;
	}
	validateDataStreamConfig(stream.destination, stream.config, secret, stream);
	const otlp = stream.destination === "otlp";
	const body = JSON.stringify(
		otlp
			? otlpTraceRequest(stream, events)
			: { stream: stream.id, source: stream.source, events },
	);
	const signal = AbortSignal.timeout(DELIVERY_TIMEOUT_MS);
	const init: RequestInit = {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...(!otlp && {
				"X-LLMGateway-Signature": signDataStreamPayload(
					body,
					secret.signingSecret!,
					Math.floor(now.getTime() / 1000),
				),
			}),
			...(secret.token && { Authorization: `Bearer ${secret.token}` }),
		},
		body,
		signal,
	};
	const url = stream.config.url!;
	try {
		const res = guardedDestination(stream.destination)
			? await fetchSafeUserUrl(url, init)
			: await fetchNoRedirect(url, init);
		if (!otlp || res.status !== 200) {
			void res.body?.cancel().catch(() => {
				logger.warn("Failed to discard data stream response body", {
					dataStreamId: stream.id,
					status: res.status,
				});
			});
			if (otlp || !res.ok) {
				throw new DataStreamDeliveryError(
					`Destination responded ${res.status}`,
					res.status,
				);
			}
			return;
		}
		const ack = await readOtlpAcknowledgement(res, signal);
		if (ack !== "accepted") {
			throw new DataStreamDeliveryError(
				ack === "oversized"
					? "OTLP acknowledgement exceeds 64 KiB; acceptance unknown"
					: "OTLP receiver rejected spans",
				res.status,
				true,
			);
		}
	} catch (error) {
		if (error instanceof DataStreamDeliveryError) {
			throw error;
		}
		throw new DataStreamDeliveryError(
			signal.aborted
				? "Destination timed out"
				: "Destination failed or returned an invalid response",
			null,
		);
	}
}

/** A synthetic event used by the dashboard's "Send test event" action. */
export function buildDataStreamTestEvent(
	stream: DataStreamTarget,
): DataStreamEvent {
	return {
		id: `test-${Date.now()}`,
		type: stream.source === "audit_logs" ? "audit_log" : "request_log",
		timestamp: new Date().toISOString(),
		organizationId: stream.organizationId,
		test: true,
		message: "LLM Gateway data stream test event",
	};
}
