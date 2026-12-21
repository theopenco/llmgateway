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

/**
 * At most this many writes in flight. Beyond it a sign-in skips its record:
 * the address stays in the session row, which a block copies.
 */
export const MAX_PENDING_SIGN_IN_RECORDS = 50;

let pendingWrites = 0;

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

async function writeSignInRecord(input: {
	userId: string;
	ipAddress: string | null | undefined;
	userAgent: string | null | undefined;
}): Promise<void> {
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

/**
 * Writes the retained sign-in record and, when the admin switch is on, flags
 * an address shared with a blocked account. Never fails or holds up the
 * sign-in: an error is logged, and after SIGN_IN_RECORD_TIMEOUT_MS the
 * sign-in proceeds while the write finishes. A write still running at
 * shutdown is lost.
 */
export async function recordSignIn(input: {
	userId: string;
	ipAddress: string | null | undefined;
	userAgent: string | null | undefined;
}): Promise<void> {
	if (pendingWrites >= MAX_PENDING_SIGN_IN_RECORDS) {
		logger.warn("Too many sign-in record writes in flight; skipping one", {
			userId: input.userId,
		});
		return;
	}
	pendingWrites += 1;
	const write = writeSignInRecord(input).finally(() => {
		pendingWrites -= 1;
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), SIGN_IN_RECORD_TIMEOUT_MS);
	});
	const result = await Promise.race([write, timedOut]);
	clearTimeout(timer);
	if (result === "timeout") {
		logger.warn("Sign-in record write is slow; sign-in proceeds without it", {
			userId: input.userId,
		});
	}
}
