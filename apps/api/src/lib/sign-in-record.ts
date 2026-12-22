import {
	and,
	db,
	eq,
	isNull,
	ne,
	tables,
	upsertSignInRecords,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

/**
 * Admin switch, off by default: flag a sign-up or sign-in from an address a
 * deactivated (blocked) account also used. Flags only, never blocks.
 */
export const BLOCKED_ADDRESS_FLAG_SETTING_ID = "blocked_address_flag";

// A first sign-in this soon after the account was created is its sign-up.
const SIGNUP_WINDOW_MS = 60 * 60 * 1000;

/** Longest a sign-in waits for its record; the write finishes in the background. */
export const SIGN_IN_RECORD_TIMEOUT_MS = 1500;

/** Record writes at once, so a slow database never takes the API's pool. */
export const SIGN_IN_RECORD_CONCURRENCY = 2;

/**
 * Most sign-ins waiting for their record. Beyond it a sign-in is not queued
 * and an error is logged; the worker still copies its address from the
 * session row (copySessionsToSignInRecords).
 */
export const SIGN_IN_RECORD_QUEUE_MAX = 10_000;

interface QueuedRecord {
	input: SignInRecordInput;
	written: () => void;
}

interface SignInRecordInput {
	userId: string;
	ipAddress: string | null | undefined;
	userAgent: string | null | undefined;
}

const queue: QueuedRecord[] = [];
let running = 0;
const idleWaiters: (() => void)[] = [];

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

async function writeSignInRecord(input: SignInRecordInput): Promise<void> {
	try {
		const [record] = await upsertSignInRecords(db, [input]);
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
		running++;
		void writeSignInRecord(next.input).finally(() => {
			running--;
			next.written();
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
 * Queues the retained sign-in record and, when the admin switch is on, the
 * flag of an address shared with a blocked account. Never fails or holds up
 * the sign-in longer than SIGN_IN_RECORD_TIMEOUT_MS: an error is logged, and
 * a write still waiting or running then finishes after the sign-in. At most
 * SIGN_IN_RECORD_CONCURRENCY writes run at once; shutdown drains the queue.
 */
export async function recordSignIn(input: SignInRecordInput): Promise<void> {
	if (queue.length >= SIGN_IN_RECORD_QUEUE_MAX) {
		logger.error(
			"Sign-in record queue is full; the worker copies this sign-in from its session",
			new Error("Sign-in record queue full"),
			{ userId: input.userId, queued: queue.length },
		);
		return;
	}
	const written = new Promise<void>((resolve) => {
		queue.push({ input, written: resolve });
	});
	startWrites();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), SIGN_IN_RECORD_TIMEOUT_MS);
	});
	const result = await Promise.race([written, timedOut]);
	clearTimeout(timer);
	if (result === "timeout") {
		logger.warn("Sign-in record write is slow; it finishes after the sign-in", {
			userId: input.userId,
			queued: queue.length,
		});
	}
}

/** Waits until every queued sign-in record is written; called at shutdown. */
export async function drainSignInRecords(): Promise<void> {
	if (running === 0 && queue.length === 0) {
		return;
	}
	await new Promise<void>((resolve) => {
		idleWaiters.push(resolve);
	});
}
