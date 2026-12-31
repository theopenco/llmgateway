import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";

import { redisClient } from "@/auth/config.js";
import { authenticateAirsideKey } from "@/lib/airside-api-keys.js";
import { AirsideError, type AirsideErrorCode } from "@/lib/airside-errors.js";
import { errorClass, loggableError } from "@/lib/log-safe.js";
import {
	consumeRateLimitWindow,
	releaseRateLimit,
} from "@/utils/public-rate-limit.js";

import { db, eq, shortid, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	getClientIpFromContext,
	getIpRateLimitBucket,
} from "@llmgateway/shared/client-ip";
import { getRateLimitHeaders } from "@llmgateway/shared/rate-limit-headers";

import type { AirsideActor } from "@/lib/airside-api-keys.js";
import type {
	ServerTypes,
	AirsideFilingPreview,
	AirsidePreviewCheck,
	AirsidePreviewStates,
} from "@/vars.js";
import type { CatalogueTransaction } from "@llmgateway/actions";
import type { AirsideApiWriteChanges } from "@llmgateway/db";
import type { Context } from "hono";

interface AirsideWriteNote {
	resourceId?: string;
	filingId?: string | null;
	changes?: AirsideApiWriteChanges;
}

declare module "hono" {
	interface ContextVariableMap {
		airsideActor?: AirsideActor;
		airsideRequestId?: string;
		airsideWrite?: AirsideWriteNote;
		startAirsideWrite?: (tx: CatalogueTransaction) => Promise<void>;
	}
}

const MINUTE_SECONDS = 60;
const DAY_SECONDS = 86_400;

export const AIRSIDE_API_LIMITS = {
	/** Per key and minute. */
	readsPerMinute: 120,
	writesPerMinute: 30,
	/** Per company and minute: these reads go through request logs. */
	errorDetailsPerMinute: 10,
	/** Per company and day: a preflight sends real requests to the provider. */
	preflightsPerDay: 100,
	/** Per IP address and minute. Keys that work are not affected. */
	wrongKeysPerMinute: 60,
} as const;

const IDEMPOTENCY_TTL_SECONDS = DAY_SECONDS;

/** For refusals that name no reason of their own. */
const STATUS_CODES: Partial<Record<number, AirsideErrorCode>> = {
	400: "invalid_request",
	401: "invalid_api_key",
	403: "permission_denied",
	404: "not_found",
	409: "conflict",
	413: "request_too_large",
	422: "invalid_request",
	429: "rate_limit_exceeded",
	503: "temporarily_unavailable",
};

export function airsideErrorCode(status: number): AirsideErrorCode {
	return STATUS_CODES[status] ?? "internal_error";
}

class RateLimitedError extends HTTPException {
	public readonly retryAfter: number;

	public constructor(retryAfter: number) {
		super(429, {
			message: `Rate limit exceeded. Retry after ${retryAfter} seconds.`,
		});
		this.retryAfter = retryAfter;
	}
}

/** For limits that count over a day without a fixed end, like image tests. */
const DEFAULT_RETRY_AFTER_SECONDS = 3600;

/** The one error shape of the public Airside API. */
export function airsideApiErrorResponse(error: Error, c: Context): Response {
	const requestId = setRequestId(c);
	const known = error instanceof HTTPException;
	const reason = error instanceof AirsideError ? error : undefined;
	const status = known ? error.status : 500;
	if (status >= 500) {
		logger.error("Airside API request failed", loggableError(error), {
			requestId,
		});
	}
	if (status === 429) {
		c.header(
			"Retry-After",
			String(
				error instanceof RateLimitedError
					? error.retryAfter
					: DEFAULT_RETRY_AFTER_SECONDS,
			),
		);
	}
	return c.json(
		{
			error: true,
			status,
			code: reason?.code ?? airsideErrorCode(status),
			message: known
				? (reason?.apiMessage ?? error.message) || "The request failed."
				: "Internal Server Error",
			requestId,
		},
		status,
	);
}

export function airsideActor(c: Context): AirsideActor {
	const actor = c.get("airsideActor");
	if (!actor) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	return actor;
}

/** A caller can put any text where an ID belongs. */
const MAX_LOGGED_ID = 100;

/** Adds to the write log entry of this request. */
export function noteWrite(c: Context, note: AirsideWriteNote): void {
	const resourceId = note.resourceId?.slice(0, MAX_LOGGED_ID);
	c.set("airsideWrite", {
		...c.get("airsideWrite"),
		...note,
		...(resourceId ? { resourceId } : {}),
	});
}

/** The request's ID, set once. A request may fail before the router sees it. */
function setRequestId(c: Context): string {
	const requestId = c.get("airsideRequestId") ?? `req_${shortid()}`;
	c.set("airsideRequestId", requestId);
	c.header("X-Request-Id", requestId);
	c.header("Cache-Control", "no-store");
	return requestId;
}

export const airsideRequestId = createMiddleware<ServerTypes>(
	async (c, next) => {
		setRequestId(c);
		await next();
	},
);

/**
 * Refuses a body that is not JSON. Routes whose fields are all optional would
 * otherwise read it as `{}` and answer as if nothing was sent.
 */
export const airsideJsonBody = createMiddleware<ServerTypes>(
	async (c, next) => {
		if (
			!isRead(c) &&
			!/^application\/json\b/i.test(c.req.header("Content-Type") ?? "") &&
			(await c.req.text()).length > 0
		) {
			throw new HTTPException(400, {
				message: "Send the body as JSON with Content-Type: application/json.",
			});
		}
		await next();
	},
);

const WRONG_KEY_CODES = new Set<AirsideErrorCode>([
	"invalid_api_key",
	"api_key_expired",
]);

/**
 * Limits unknown, revoked and expired keys per IP address. The key is looked up
 * first: companies share an address behind a gateway, and a forgotten script
 * with an old key must not lock out one that works.
 */
async function limitWrongKeys(
	c: Context,
	signIn: () => Promise<void>,
): Promise<void> {
	try {
		await signIn();
	} catch (error) {
		const address = getClientIpFromContext(c);
		if (
			address &&
			c.req.header("Authorization") &&
			error instanceof AirsideError &&
			WRONG_KEY_CODES.has(error.code)
		) {
			const { state, reset } = await consumeRateLimitWindow(
				rateLimitKey(`wrong_key:${getIpRateLimitBucket(address)}`),
				AIRSIDE_API_LIMITS.wrongKeysPerMinute,
				MINUTE_SECONDS,
			);
			if (state === "limited") {
				throw new RateLimitedError(reset);
			}
		}
		throw error;
	}
}

/** Signs the key in; anything but a read needs a key with write access. */
export const airsideKeyAuth = createMiddleware<ServerTypes>(async (c, next) => {
	const signIn = async () => {
		const actor = await authenticateAirsideKey(c.req.header("Authorization"));
		if (!isRead(c) && actor.access !== "read_write") {
			throw new AirsideError(
				"read_only_key",
				"This key can only read. Use a key with read and write access.",
			);
		}
		c.set("airsideActor", actor);
	};
	await limitWrongKeys(c, signIn);
	// A slow body: the key may have been revoked while it arrived.
	c.set("recheckSignIn", async () => {
		await signIn();
		return {};
	});
	await next();
});

function isRead(c: Context): boolean {
	return c.req.method === "GET" || c.req.method === "HEAD";
}

const rateLimitKey = (bucket: string) => `airside_api:${bucket}`;

async function consume(
	c: Context,
	bucket: string,
	limit: number,
	window: number,
	{ failClosed = false }: { failClosed?: boolean } = {},
): Promise<void> {
	const { state, remaining, reset } = await consumeRateLimitWindow(
		rateLimitKey(bucket),
		limit,
		window,
	);
	if (state === "unavailable") {
		if (failClosed) {
			throw new HTTPException(503, {
				message: "Your limit cannot be checked now. Retry shortly.",
			});
		}
		return;
	}
	for (const [name, value] of Object.entries(
		getRateLimitHeaders({ limit, remaining, reset, window }),
	)) {
		c.header(name, value);
	}
	if (state === "limited") {
		throw new RateLimitedError(reset);
	}
}

export const airsideKeyRateLimit = createMiddleware<ServerTypes>(
	async (c, next) => {
		const { keyId } = airsideActor(c);
		const read = isRead(c);
		await consume(
			c,
			`${read ? "read" : "write"}:${keyId}`,
			read
				? AIRSIDE_API_LIMITS.readsPerMinute
				: AIRSIDE_API_LIMITS.writesPerMinute,
			MINUTE_SECONDS,
			{ failClosed: !read },
		);
		await next();
	},
);

export async function limitErrorDetails(c: Context): Promise<void> {
	await consume(
		c,
		`errors:${airsideActor(c).providerCompanyId}`,
		AIRSIDE_API_LIMITS.errorDetailsPerMinute,
		MINUTE_SECONDS,
		{ failClosed: true },
	);
}

/** Queues a preflight within the daily limit; a refused one does not count. */
export async function withPreflightLimit<T>(
	c: Context,
	queue: () => Promise<T>,
): Promise<T> {
	const bucket = `preflights:${airsideActor(c).providerCompanyId}`;
	await consume(c, bucket, AIRSIDE_API_LIMITS.preflightsPerDay, DAY_SECONDS, {
		failClosed: true,
	});
	try {
		return await queue();
	} catch (error) {
		await releaseRateLimit(rateLimitKey(bucket));
		throw error;
	}
}

const IDEMPOTENT_METHODS = new Set(["POST", "PATCH"]);

interface StoredAnswer {
	request: string;
	/** Missing while the first request is still running. */
	answer?: { status: number; body: string };
}

const sha256 = (value: string) =>
	createHash("sha256").update(value).digest("hex");

/**
 * Answers a repeated POST or PATCH with the first answer, so a retry after a lost
 * response cannot file twice. Only successes are kept: a refused request
 * changed nothing and may be sent again.
 */
export const airsideIdempotency = createMiddleware<ServerTypes>(
	async (c, next) => {
		const idempotencyKey = c.req.header("Idempotency-Key");
		if (!IDEMPOTENT_METHODS.has(c.req.method) || idempotencyKey === undefined) {
			return await next();
		}
		if (idempotencyKey.length === 0 || idempotencyKey.length > 255) {
			throw new HTTPException(400, {
				message: "Idempotency-Key must be 1 to 255 characters.",
			});
		}
		const slot = `airside_api:idempotency:${airsideActor(c).keyId}:${sha256(idempotencyKey)}`;
		const request = sha256(
			`${c.req.method} ${c.req.path}\n${await c.req.text()}`,
		);
		const pending: StoredAnswer = { request };
		let claimed: "OK" | null;
		let stored: string | null = null;
		try {
			claimed = await redisClient.set(
				slot,
				JSON.stringify(pending),
				"EX",
				// As long as an answer: if ours is lost, a repeat must not run.
				IDEMPOTENCY_TTL_SECONDS,
				"NX",
			);
			if (!claimed) {
				stored = await redisClient.get(slot);
			}
		} catch (error) {
			logger.error("Airside API idempotency check failed", {
				error: errorClass(error),
			});
			// Without the check this could file twice, which the caller asked us
			// to rule out.
			throw new HTTPException(503, {
				message: "The Idempotency-Key cannot be checked now. Retry shortly.",
			});
		}
		if (!claimed) {
			const earlier = stored ? (JSON.parse(stored) as StoredAnswer) : pending;
			if (earlier.request !== request) {
				throw new AirsideError(
					"idempotency_key_reused",
					"This Idempotency-Key was used for a different request.",
				);
			}
			if (!earlier.answer) {
				throw new AirsideError(
					"idempotency_in_progress",
					"The first request with this Idempotency-Key is still running, or its answer was lost. If this lasts over two minutes, check if the change was made, and send it with a new value if not.",
				);
			}
			c.header("Idempotency-Replayed", "true");
			c.header("Content-Type", "application/json");
			return c.body(earlier.answer.body, earlier.answer.status as 200);
		}
		await next();
		try {
			if (c.res.ok) {
				const answer: StoredAnswer = {
					request,
					answer: { status: c.res.status, body: await c.res.clone().text() },
				};
				await redisClient.set(
					slot,
					JSON.stringify(answer),
					"EX",
					IDEMPOTENCY_TTL_SECONDS,
				);
			} else {
				await redisClient.del(slot);
			}
		} catch (error) {
			logger.error("Airside API answer was not kept for a repeat", {
				error: errorClass(error),
			});
		}
	},
);

/** Without the fields a request sent unchanged. */
function onlyChanged(changes: AirsideApiWriteChanges): AirsideApiWriteChanges {
	return Object.fromEntries(
		Object.entries(changes).filter(
			([, change]) => JSON.stringify(change.old) !== JSON.stringify(change.new),
		),
	);
}

/**
 * Logs every write: the entry exists before the write runs, so none can happen
 * without one, and gets its outcome afterwards.
 */
export function airsideWriteLog(actionOf: (c: Context) => string | undefined) {
	return createMiddleware<ServerTypes>(async (c, next) => {
		const action = isRead(c) ? undefined : actionOf(c);
		if (!action) {
			return await next();
		}
		const actor = airsideActor(c);
		const requestId = c.get("airsideRequestId") ?? "";
		let entry: { id: string } | undefined;
		const start = async (target: Pick<CatalogueTransaction, "insert">) => {
			[entry] = await target
				.insert(tables.providerCompanyApiWrite)
				.values({
					providerCompanyId: actor.providerCompanyId,
					apiKeyId: actor.keyId,
					userId: actor.userId,
					requestId,
					action,
				})
				.returning({ id: tables.providerCompanyApiWrite.id });
		};
		if (c.env?.airsideFilingPreview) {
			c.set("startAirsideWrite", start);
		} else {
			await start(db);
		}
		await next();
		if (!entry) {
			return;
		}
		const { changes, ...note } = c.get("airsideWrite") ?? {};
		try {
			await db
				.update(tables.providerCompanyApiWrite)
				.set({
					...note,
					changes: changes && onlyChanged(changes),
					statusCode: c.res.status,
				})
				.where(eq(tables.providerCompanyApiWrite.id, entry.id));
		} catch (error) {
			logger.error("Airside API write kept no outcome", {
				requestId,
				error: errorClass(error),
			});
		}
	});
}
export async function checkFilingPreview(
	c: Context<ServerTypes>,
	tx: CatalogueTransaction,
	current: AirsideFilingPreview,
) {
	if (!isDeepStrictEqual(c.env?.airsideFilingPreview, current)) {
		throw new AirsideError(
			"conflict",
			"The filing state changed. Preview again before filing.",
		);
	}
	const start = c.get("startAirsideWrite");
	if (!start) {
		throw new Error("Missing Airside filing audit.");
	}
	await start(tx);
}
export function filingPreviewCheck<K extends keyof AirsidePreviewStates>(
	c: Context<ServerTypes>,
	type: K,
): AirsidePreviewCheck<K> | undefined {
	if (c.env?.airsideFilingPreview?.type === type) {
		return (tx, current) =>
			checkFilingPreview(c, tx, { type, ...current } as AirsideFilingPreview);
	}
	return undefined;
}
