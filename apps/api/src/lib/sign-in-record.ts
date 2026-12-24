import {
	and,
	db,
	eq,
	isNull,
	ne,
	SIGN_IN_RECORDS_SETTING_ID,
	signInRecordsEnabledSince,
	tables,
	upsertSignInRecords,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

/**
 * Admin switch, off by default: flag a sign-up or sign-in from an address a
 * deactivated (blocked) account also used. Flags only, never blocks. Needs the
 * sign-in records switch too.
 */
export const BLOCKED_ADDRESS_FLAG_SETTING_ID = "blocked_address_flag";

// A first sign-in this soon after the account was created is its sign-up.
const SIGNUP_WINDOW_MS = 60 * 60 * 1000;

/** Record writes at once, so a slow database never takes the API's pool. */
export const SIGN_IN_RECORD_CONCURRENCY = 2;

/**
 * Most sign-ins waiting for their record. Beyond it a sign-in is not queued
 * and an error is logged; the worker still copies its address from the
 * session row (copyNewSessionsToSignInRecords).
 */
export const SIGN_IN_RECORD_QUEUE_MAX = 10_000;

/** One account's share of the queue, so it cannot use it up for everyone. */
export const SIGN_IN_RECORD_QUEUE_MAX_PER_USER = 100;

interface SignInRecordInput {
	userId: string;
	ipAddress: string | null | undefined;
	userAgent: string | null | undefined;
	/** The session's creation; a refresh keeps it. */
	sessionCreatedAt: Date;
}

const queue: (SignInRecordInput & { seenAt: Date })[] = [];
/** Queued records per account; an entry goes once none waits. */
const waitingByUser = new Map<string, number>();
let running = 0;
const idleWaiters: (() => void)[] = [];

/** Turns the record of sign-in addresses on or off; off is the default. */
export async function setSignInRecordsEnabled(enabled: boolean): Promise<void> {
	const now = new Date();
	const value = enabled
		? ((await signInRecordsEnabledSince(db)) ?? now).toISOString()
		: null;
	await db
		.insert(tables.systemSetting)
		.values({ id: SIGN_IN_RECORDS_SETTING_ID, enabled, value })
		.onConflictDoUpdate({
			target: tables.systemSetting.id,
			set: { enabled, value, updatedAt: now },
		});
}

export async function isBlockedAddressFlagEnabled(): Promise<boolean> {
	const setting = await db.query.systemSetting.findFirst({
		where: { id: { eq: BLOCKED_ADDRESS_FLAG_SETTING_ID } },
		columns: { enabled: true },
	});
	return setting?.enabled ?? false;
}

export async function setBlockedAddressFlagEnabled(
	enabled: boolean,
): Promise<void> {
	await db
		.insert(tables.systemSetting)
		.values({ id: BLOCKED_ADDRESS_FLAG_SETTING_ID, enabled })
		.onConflictDoUpdate({
			target: tables.systemSetting.id,
			set: { enabled, updatedAt: new Date() },
		});
}

async function flagIfBlockedAddress(record: {
	id: string;
	userId: string;
	ipAddress: string;
}): Promise<void> {
	const r = tables.signInRecord;
	const [match] = await db
		.select({ userId: r.userId })
		.from(r)
		.innerJoin(tables.user, eq(tables.user.id, r.userId))
		.where(
			and(
				eq(r.ipAddress, record.ipAddress),
				ne(r.userId, record.userId),
				eq(tables.user.status, "deactivated"),
			),
		)
		.limit(1);
	if (!match) {
		return;
	}
	const user = await db.query.user.findFirst({
		where: { id: { eq: record.userId } },
		columns: { createdAt: true },
	});
	const source =
		user && Date.now() - user.createdAt.getTime() < SIGNUP_WINDOW_MS
			? "signup"
			: "signin";
	const flagged = await db
		.update(r)
		.set({
			flaggedAt: new Date(),
			flagSource: source,
			flagMatchedUserId: match.userId,
		})
		.where(and(eq(r.id, record.id), isNull(r.flaggedAt)))
		.returning({ id: r.id });
	if (flagged.length > 0) {
		logger.warn("Sign-in from an address of a blocked account", {
			userId: record.userId,
			matchedUserId: match.userId,
			source,
		});
	}
}

async function writeSignInRecord({
	sessionCreatedAt,
	seenAt,
	...input
}: SignInRecordInput & { seenAt: Date }): Promise<void> {
	try {
		// Not a session from before the switch, refreshed or still queued.
		const enabledSince = await signInRecordsEnabledSince(db);
		if (!enabledSince || sessionCreatedAt < enabledSince) {
			return;
		}
		const [record] = await upsertSignInRecords(db, [
			{ ...input, firstSeenAt: sessionCreatedAt, lastSeenAt: seenAt },
		]);
		if (record && (await isBlockedAddressFlagEnabled())) {
			await flagIfBlockedAddress(record);
		}
	} catch (error) {
		logger.error(
			"Failed to record sign-in",
			error instanceof Error ? error : new Error(String(error)),
			{ userId: input.userId },
		);
	}
}

function startWrites(): void {
	while (running < SIGN_IN_RECORD_CONCURRENCY && queue.length > 0) {
		const next = queue.shift()!;
		const waiting = (waitingByUser.get(next.userId) ?? 1) - 1;
		if (waiting > 0) {
			waitingByUser.set(next.userId, waiting);
		} else {
			waitingByUser.delete(next.userId);
		}
		running++;
		void writeSignInRecord(next).finally(() => {
			running--;
			startWrites();
			if (running === 0 && queue.length === 0) {
				for (const resolve of idleWaiters.splice(0)) {
					resolve();
				}
			}
		});
	}
}

/**
 * Queues the record of a sign-in and, when that switch is on, the flag of an
 * address shared with a blocked account. The sign-in never waits for it, and
 * an error is only logged. At most SIGN_IN_RECORD_CONCURRENCY writes run at
 * once.
 */
export function recordSignIn(input: SignInRecordInput): void {
	const { userId } = input;
	const waiting = waitingByUser.get(userId) ?? 0;
	if (waiting >= SIGN_IN_RECORD_QUEUE_MAX_PER_USER) {
		logger.warn(
			"One account's sign-in records fill their share of the queue; the worker copies this sign-in from its session",
			{ userId, waiting },
		);
		return;
	}
	if (queue.length >= SIGN_IN_RECORD_QUEUE_MAX) {
		logger.error(
			"Sign-in record queue is full; the worker copies this sign-in from its session",
			new Error("Sign-in record queue full"),
			{ userId, queued: queue.length },
		);
		return;
	}
	waitingByUser.set(userId, waiting + 1);
	queue.push({ ...input, seenAt: new Date() });
	startWrites();
}

/**
 * Waits up to capMs for the queued records. The worker copies what shutdown
 * cuts from the sessions.
 */
export async function drainSignInRecords(capMs: number): Promise<void> {
	if (running === 0 && queue.length === 0) {
		return;
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	const cut = await Promise.race([
		new Promise<false>((resolve) => {
			idleWaiters.push(() => resolve(false));
		}),
		new Promise<true>((resolve) => {
			timer = setTimeout(() => resolve(true), capMs);
		}),
	]);
	clearTimeout(timer);
	if (cut) {
		logger.warn("Sign-in records still queued at shutdown", {
			queued: queue.length + running,
		});
	}
}
