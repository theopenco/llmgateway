import crypto from "crypto";

import { StoredResponsesUnavailableError } from "@/lib/error-response.js";
import { trackPendingWork } from "@/lib/pending-work.js";
import { getGatewayTimeoutMs } from "@/lib/timeout-config.js";

import { swrWrap } from "@llmgateway/cache";
import {
	and,
	cdb,
	desc,
	eq,
	getTableName,
	gte,
	isProjectOnLegalHold,
	log,
	sql,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import { readBilledUsageFromLog, ZERO_BILLED_USAGE } from "./billed-usage.js";
import {
	ARCHIVED_HOT_TTL_SECONDS,
	archiveResponse,
	decodeBundle,
	deleteArchivedResponse,
	encodeBundle,
	isResponsesArchiveConfigured,
	isResponsesArchiveEnabled,
	mayHaveArchivedResponses,
	readArchivedResponse,
} from "./response-archive.js";
import {
	getResponsesStorage,
	type ResponsesStorage,
} from "./response-storage.js";

export type StoredResponseStatus =
	| "completed"
	| "incomplete"
	| "failed"
	// Background responses that have not finished.
	| "queued"
	| "in_progress"
	| "cancelled";

export interface StoredResponseError {
	code: string;
	message: string;
}

export interface StoredResponseData {
	id: string;
	input: unknown[];
	output: unknown[];
	instructions?: string;
	model: string;
	status: StoredResponseStatus;
	error?: StoredResponseError | null;
	incomplete_details?: { reason: string } | null;
	reasoning?: {
		effort: string | null;
		summary: string | null;
		context?: string;
	} | null;
	usage?: Record<string, unknown>;
	created_at?: number;
	/**
	 * The response object as returned to the caller, minus `output` and
	 * `usage` (kept above), so a read echoes its request fields. Absent on
	 * responses stored before it was kept.
	 */
	response?: Record<string, unknown>;
	/** Read-only: stable ids of the `input` items, in the same order. */
	inputItemIds?: string[];
}

// Stored responses (and the items they reference) are kept for 30 days,
// matching OpenAI's own Responses API retention, independent of the
// organization's data-retention policy.
export const RESPONSES_TTL_SECONDS = 30 * 24 * 60 * 60;

// The DB fallback (legacy responses stored in log.responsesApiData before the
// move to dedicated storage) only reads rows within the retention window,
// which also keeps the (un-indexed) JSONB containment query bounded.
const LEGACY_FALLBACK_LOOKBACK_MS = RESPONSES_TTL_SECONDS * 1000;
const DAY_MS = 86_400_000;

// A DELETE tombstone outlives the fallback window's day of slack (below), so a
// deleted legacy response never comes back through it.
const TOMBSTONE_SLACK_SECONDS = 2 * 24 * 60 * 60;
const TOMBSTONE_TTL_SECONDS = RESPONSES_TTL_SECONDS + TOMBSTONE_SLACK_SECONDS;

// Floored to the UTC day so the SQL bind (and with it the Drizzle cache key)
// stays stable instead of rotating every millisecond; legacy rows are
// immutable, so a day of slack changes nothing.
function legacyFallbackCutoff(): Date {
	const flooredNow = Math.floor(Date.now() / DAY_MS) * DAY_MS;
	return new Date(flooredNow - LEGACY_FALLBACK_LOOKBACK_MS);
}

// Pinned cdb/SWR TTL for the legacy log fallback lookups: the underlying rows
// are immutable, so this only bounds Redis memory, not staleness.
const LEGACY_FALLBACK_TTL_SECONDS = 300;

/**
 * A stored response is a small record of metadata plus ordered lists of item
 * refs; each referenced item is stored once under its own key. Chained turns
 * re-write the same item keys (idempotent, refreshes the TTL) instead of
 * duplicating the conversation, so storage grows with unique items rather
 * than O(N²) across an N-turn conversation.
 */
interface StoredResponseRecord {
	model: string;
	instructions?: string;
	status: StoredResponseStatus;
	error?: StoredResponseError | null;
	incomplete_details?: { reason: string } | null;
	reasoning?: {
		effort: string | null;
		summary: string | null;
		context?: string;
	} | null;
	usage?: Record<string, unknown>;
	created_at?: number;
	inputRefs: string[];
	outputRefs: string[];
	// 2 when the refs map to keys through `itemStorageKey`; records stored
	// before the generated-item split have none, and every ref of theirs is
	// a key under `item:` (see `legacyItemStorageKey`).
	refVersion?: 2;
	response?: Record<string, unknown>;
	// Tool lists repeat on every turn of a conversation, so they are stored
	// once per distinct list, like items.
	toolsRef?: string;
}

type StoredResponseMeta = Omit<
	StoredResponseRecord,
	"inputRefs" | "outputRefs" | "refVersion" | "toolsRef"
>;

/**
 * A stored response with its items inline, compressed. This is the form that
 * moves to object storage, where one object per response beats one per item.
 * Redis holds it under one key, so its TTL can drop after the upload without
 * touching items other responses share.
 */
interface ResponseBundle {
	/** Epoch ms; a bundle older than the retention reads as gone. */
	stored_at: number;
	meta: StoredResponseMeta;
	input: unknown[];
	output: unknown[];
	/** Per output item: whether the gateway generated it. */
	generated: boolean[];
	tools?: unknown[];
}

// Written in place of a record by DELETE so the legacy log fallback cannot
// resurrect the response.
interface DeletedResponseRecord {
	deleted: true;
}

// Shared prefix of every key written to the responses storage. Tests use it to
// keep this state out of blanket Redis resets (see clearCache in test-utils).
export const RESPONSES_STORAGE_KEY_PREFIX = "responses:";

// Refs of generated items start with this (see `generatedItemRef`).
const GENERATED_ITEM_REF_PREFIX = "gen:";

/**
 * The key of an item, from its ref in a current record or conversation.
 * Generated items get their own key namespace, which no caller-written key
 * can name: records stored before the split keyed caller items by any id the
 * caller chose (`gen:` ones included) under `item:`.
 */
export function itemStorageKey(projectId: string, itemRef: string): string {
	if (itemRef.startsWith(GENERATED_ITEM_REF_PREFIX)) {
		return `${RESPONSES_STORAGE_KEY_PREFIX}gen-item:${projectId}:${itemRef.slice(GENERATED_ITEM_REF_PREFIX.length)}`;
	}
	return legacyItemStorageKey(projectId, itemRef);
}

/** The key of an item, from its ref in a record stored before the split. */
function legacyItemStorageKey(projectId: string, itemRef: string): string {
	return `${RESPONSES_STORAGE_KEY_PREFIX}item:${projectId}:${itemRef}`;
}

function responseStorageKey(projectId: string, responseId: string): string {
	return `${RESPONSES_STORAGE_KEY_PREFIX}resp:${projectId}:${responseId}`;
}

function toolsStorageKey(projectId: string, toolsRef: string): string {
	return `${RESPONSES_STORAGE_KEY_PREFIX}tools:${projectId}:${toolsRef}`;
}

function bundleStorageKey(projectId: string, responseId: string): string {
	return `${RESPONSES_STORAGE_KEY_PREFIX}bundle:${projectId}:${responseId}`;
}

/** Holds the id of the bundled response whose output has a generated item. */
function bundledItemKey(projectId: string, itemId: string): string {
	return `${RESPONSES_STORAGE_KEY_PREFIX}gen-in:${projectId}:${itemId}`;
}

function isPending(status: StoredResponseStatus | undefined): boolean {
	return status === "queued" || status === "in_progress";
}

// A background response's record is written twice: queued, then the outcome,
// by whichever of the run and a cancel claims `outcome` first. Progress,
// cancellation and deletion live in these keys so no late write can overwrite
// a cancelled or deleted record.
// `usage` is what the run's chat hop was billed, recorded by the run whoever
// claimed the outcome, so a cancelled response reports it too.
type BackgroundField =
	| "started"
	| "outcome"
	| "deleted"
	| "usage"
	// Throttles recovering a dead run's usage from its log row.
	| "recovery";

function backgroundStorageKey(
	field: BackgroundField,
	projectId: string,
	responseId: string,
): string {
	return `${RESPONSES_STORAGE_KEY_PREFIX}bg:${field}:${projectId}:${responseId}`;
}

/**
 * How long a background run may take. A foreground request cannot outlive the
 * gateway timeout (the request ceiling behind the load balancer, which also
 * bounds retries across providers), so a background run gets the same budget;
 * the runner aborts and fails the response at this deadline.
 */
export function backgroundRunTimeoutMs(): number {
	return getGatewayTimeoutMs();
}

// Slack for the runner's final write after its deadline. A record still
// pending past both belongs to a run whose pod died, so it reads as failed.
const BACKGROUND_STALE_SLACK_MS = 60_000;

export const BACKGROUND_TIMEOUT_ERROR: StoredResponseError = {
	code: "server_error",
	message: "The background response did not finish in time.",
};

/** A run stopped by a gateway restart, or one whose pod died. */
export const BACKGROUND_INTERRUPTED_ERROR: StoredResponseError = {
	code: "server_error",
	message:
		"The background response was interrupted before it finished. Retry the request.",
};

export const BACKGROUND_FAILED_ERROR: StoredResponseError = {
	code: "server_error",
	message: "The response failed.",
};

/** How often a running background response refreshes its heartbeat. */
export const BACKGROUND_HEARTBEAT_INTERVAL_MS = 30_000;

// A pending response whose run wrote no heartbeat for this long belongs to a
// pod that died, so it reads as failed instead of pending until its deadline.
const BACKGROUND_HEARTBEAT_STALE_MS = 120_000;

/**
 * A background response's outcome is claimed once, by the first of: its run
 * finishing (`finished:<run id>`), a cancel or delete (`cancelled`), or a read
 * that finds the run dead (`interrupted`, `timed_out`). Whoever claims it
 * decides what the response ends as, so a run that finishes after a cancel, or
 * after it was read as failed, stores nothing.
 */
type BackgroundFailure = "interrupted" | "timed_out";

const BACKGROUND_FAILURE_ERRORS: Record<
	BackgroundFailure,
	StoredResponseError
> = {
	interrupted: BACKGROUND_INTERRUPTED_ERROR,
	timed_out: BACKGROUND_TIMEOUT_ERROR,
};

function isBackgroundFailure(value: string | null): value is BackgroundFailure {
	return value === "interrupted" || value === "timed_out";
}

/** Claim a background response's outcome for a cancel (or delete). */
export async function claimBackgroundOutcome(
	responseId: string,
	projectId: string,
	outcome: "cancelled",
): Promise<boolean> {
	return await getResponsesStorage().setIfAbsent(
		backgroundStorageKey("outcome", projectId, responseId),
		outcome,
		RESPONSES_TTL_SECONDS,
	);
}

/** The value a run claims its response's outcome with. */
export function backgroundRunClaim(runId: string): string {
	return `finished:${runId}`;
}

/**
 * Claim a background response's outcome for the run `runId`. Safe to retry:
 * a claim this run already made (its reply lost) still counts as its own.
 */
export async function claimBackgroundRunOutcome(
	responseId: string,
	projectId: string,
	runId: string,
): Promise<boolean> {
	const storage = getResponsesStorage();
	const key = backgroundStorageKey("outcome", projectId, responseId);
	const claim = backgroundRunClaim(runId);
	if (await storage.setIfAbsent(key, claim, RESPONSES_TTL_SECONDS)) {
		return true;
	}
	return (await storage.get(key)) === claim;
}

/** Who claimed a background response's outcome, or null while nobody has. */
export async function readBackgroundOutcome(
	responseId: string,
	projectId: string,
): Promise<string | null> {
	return await getResponsesStorage().get(
		backgroundStorageKey("outcome", projectId, responseId),
	);
}

/**
 * Mark a background run as started. The run rewrites this while it runs, as a
 * heartbeat: readers fail a pending response whose heartbeat went stale.
 */
export async function markBackgroundStarted(
	responseId: string,
	projectId: string,
): Promise<void> {
	await getResponsesStorage().set(
		backgroundStorageKey("started", projectId, responseId),
		String(Date.now()),
		RESPONSES_TTL_SECONDS,
	);
}

/**
 * Re-delete a background response whose outcome was written after a DELETE
 * that raced the run's claim.
 */
export async function reapplyBackgroundDeletion(
	responseId: string,
	projectId: string,
): Promise<void> {
	const storage = getResponsesStorage();
	if (
		await storage.get(backgroundStorageKey("deleted", projectId, responseId))
	) {
		await writeTombstone(responseId, projectId);
	}
}

/**
 * Record what a background run's chat hop was billed. The run writes it for
 * every outcome, including one a cancel claimed, which stores no record.
 */
export async function storeBackgroundUsage(
	responseId: string,
	projectId: string,
	usage: Record<string, unknown>,
): Promise<void> {
	await getResponsesStorage().set(
		backgroundStorageKey("usage", projectId, responseId),
		JSON.stringify(usage),
		RESPONSES_TTL_SECONDS,
	);
}

/**
 * Billed usage of a cancelled or failed background response whose record has
 * none (a cancel claimed its outcome, or a read found its run dead). Undefined
 * while it is not known: downstream billing reads null as unknown and retries.
 */
async function backgroundUsage(
	storage: ResponsesStorage,
	projectId: string,
	responseId: string,
): Promise<Record<string, unknown> | undefined> {
	const usageKey = backgroundStorageKey("usage", projectId, responseId);
	const [recorded, started] = await storage.getMany([
		usageKey,
		backgroundStorageKey("started", projectId, responseId),
	]);
	if (recorded) {
		return JSON.parse(recorded) as Record<string, unknown>;
	}
	// A run marks its start before it checks for a cancel and sends anything,
	// so a response that never started ran nothing and was billed nothing.
	if (!started) {
		return { ...ZERO_BILLED_USAGE };
	}
	// A live run records the usage once its hop settles, moments after a
	// cancel aborts it.
	const lastBeatMs = Number(started);
	if (
		Number.isFinite(lastBeatMs) &&
		Date.now() - lastBeatMs <= BACKGROUND_HEARTBEAT_STALE_MS
	) {
		return undefined;
	}
	// The run is gone without recording it. Recover it from its hop's log row,
	// if the chat handler logged one before the pod died, off the request
	// path: requests never read the log table, so this read reports it as
	// unknown and a later one finds it recorded.
	scheduleUsageRecovery(storage, projectId, responseId);
	return undefined;
}

// At most one recovery query per response in this window.
const USAGE_RECOVERY_INTERVAL_SECONDS = 60;

function scheduleUsageRecovery(
	storage: ResponsesStorage,
	projectId: string,
	responseId: string,
): void {
	const recover = async () => {
		if (
			!(await storage.setIfAbsent(
				backgroundStorageKey("recovery", projectId, responseId),
				String(Date.now()),
				USAGE_RECOVERY_INTERVAL_SECONDS,
			))
		) {
			return;
		}
		const usage = await readBilledUsageFromLog(responseId, projectId);
		if (!usage) {
			logger.warn("Background response billed usage is unknown", {
				responseId,
				projectId,
				reason: "its run stopped without recording it and no log row was found",
			});
			return;
		}
		await storage.setIfAbsent(
			backgroundStorageKey("usage", projectId, responseId),
			JSON.stringify(usage),
			RESPONSES_TTL_SECONDS,
		);
	};
	void trackPendingWork(
		recover().catch((error: unknown) => {
			logger.warn("Failed to recover background response usage", {
				responseId,
				projectId,
				error,
			});
		}),
	);
}

/** Live status of a background record that was stored as queued. */
async function backgroundStatus(
	storage: ResponsesStorage,
	record: Pick<StoredResponseRecord, "created_at">,
	projectId: string,
	responseId: string,
): Promise<{
	status: StoredResponseStatus;
	error: StoredResponseError | null;
}> {
	const outcomeKey = backgroundStorageKey("outcome", projectId, responseId);
	const [started, outcome] = await storage.getMany([
		backgroundStorageKey("started", projectId, responseId),
		outcomeKey,
	]);
	if (outcome === "cancelled") {
		return { status: "cancelled", error: null };
	}
	if (isBackgroundFailure(outcome)) {
		return { status: "failed", error: BACKGROUND_FAILURE_ERRORS[outcome] };
	}

	const now = Date.now();
	const createdAtMs = (record.created_at ?? 0) * 1000;
	// A run starts right after it is queued and then beats every
	// BACKGROUND_HEARTBEAT_INTERVAL_MS, so silence means its pod is gone.
	const startedAtMs = Number(started);
	const lastBeatMs =
		started && Number.isFinite(startedAtMs) ? startedAtMs : createdAtMs;
	const failure: BackgroundFailure | null =
		now - createdAtMs > backgroundRunTimeoutMs() + BACKGROUND_STALE_SLACK_MS
			? "timed_out"
			: now - lastBeatMs > BACKGROUND_HEARTBEAT_STALE_MS
				? "interrupted"
				: null;
	if (!failure) {
		return { status: started ? "in_progress" : "queued", error: null };
	}
	// Its run claimed the outcome but never stored it.
	if (outcome) {
		return { status: "failed", error: BACKGROUND_FAILURE_ERRORS[failure] };
	}
	// Claim the failure, so the response stays failed: a run that was alive
	// after all cannot store an outcome later, and stops at its next poll.
	let claimed: boolean;
	try {
		claimed = await storage.setIfAbsent(
			outcomeKey,
			failure,
			RESPONSES_TTL_SECONDS,
		);
	} catch (error) {
		// Not a terminal failure until the claim holds; a later read retries it.
		logger.warn("Failed to claim stale background response", {
			responseId,
			projectId,
			error,
		});
		return { status: started ? "in_progress" : "queued", error: null };
	}
	if (claimed) {
		return { status: "failed", error: BACKGROUND_FAILURE_ERRORS[failure] };
	}
	return await backgroundStatus(storage, record, projectId, responseId);
}

function contentHash(value: string): string {
	return crypto.createHash("sha256").update(value).digest("hex").slice(0, 32);
}

/** An item's own id, unless it has none or is an item_reference pointer. */
export function ownItemId(item: unknown): string | null {
	if (item && typeof item === "object") {
		const id = (item as { id?: unknown }).id;
		const type = (item as { type?: unknown }).type;
		if (typeof id === "string" && id && type !== "item_reference") {
			return id;
		}
	}
	return null;
}

/**
 * The id an item is listed under: its own id, else its storage ref (a content
 * hash for an id-less item).
 */
export function publicItemId(item: unknown, ref: string): string {
	return ownItemId(item) ?? ref;
}

/**
 * The storage ref of an item whose content the caller supplied: a hash of its
 * content, never its id. The item store is shared by every client of a
 * project, so an id would let one client overwrite (or read back as its own)
 * another's item by reusing its id; content-addressed entries can only ever
 * hold their own content, and identical items resent across turns dedup.
 */
function contentItemRef(itemJson: string): string {
	return `h_${contentHash(itemJson)}`;
}

/**
 * The storage ref of an item the gateway generated (a response's output
 * item), keyed by its id so `item_reference` can resolve it. Its key is in its
 * own namespace (see `itemStorageKey`): caller-supplied content is never
 * written under it, not even by a record stored before the split.
 *
 * Responses stored before this split ref their items by their own ids (caller
 * input items included). Those records keep reading through their stored
 * refs, but `item_reference` no longer resolves those keys, since they may
 * hold caller-written content.
 */
function generatedItemRef(id: string): string {
	return `${GENERATED_ITEM_REF_PREFIX}${id}`;
}

/** An item to store, and whether the gateway generated it. */
export interface ItemToStore {
	item: unknown;
	generated: boolean;
}

/**
 * Store items and return their refs, in order. Generated items with an id are
 * stored under their id unless that key already holds something else (then,
 * like caller items, under a content hash); an existing entry is never
 * overwritten. Throws when the storage fails.
 */
export async function storeItems(
	projectId: string,
	items: ItemToStore[],
	extraEntries: { key: string; value: string }[] = [],
): Promise<string[]> {
	const storage = getResponsesStorage();
	const json = items.map(({ item }) => JSON.stringify(item));
	const refs: (string | null)[] = items.map(({ item, generated }) => {
		const id = generated ? ownItemId(item) : null;
		return id === null ? null : generatedItemRef(id);
	});

	const generatedIndexes = refs.flatMap((ref, index) =>
		ref === null ? [] : [index],
	);
	const claimed = await storage.setManyUnlessDifferent(
		generatedIndexes.map((index) => ({
			key: itemStorageKey(projectId, refs[index]!),
			value: json[index]!,
		})),
		RESPONSES_TTL_SECONDS,
	);
	generatedIndexes.forEach((index, i) => {
		if (!claimed[i]) {
			logger.warn("Generated item id already holds another item", {
				projectId,
				ref: refs[index],
			});
			refs[index] = null;
		}
	});

	const contentEntries = new Map<string, string>();
	for (const { key, value } of extraEntries) {
		contentEntries.set(key, value);
	}
	const resolved = refs.map((ref, index) => {
		if (ref !== null) {
			return ref;
		}
		const contentRef = contentItemRef(json[index]!);
		contentEntries.set(itemStorageKey(projectId, contentRef), json[index]!);
		return contentRef;
	});
	await storage.setMany(
		[...contentEntries].map(([key, value]) => ({ key, value })),
		RESPONSES_TTL_SECONDS,
	);
	return resolved;
}

/**
 * Resolve an `item_reference` id to the concrete stored item it points at.
 * Only items the gateway generated resolve: from the item store, then (unless
 * `legacyFallback` is false) from the output of legacy responses stored in
 * log.responsesApiData (scoped to the project). Caller-supplied items never
 * do, so a client cannot plant content under an id another client
 * references. Returns null when the item cannot be found.
 */
export async function resolveStoredItem(
	itemId: string,
	projectId: string,
	options: { legacyFallback?: boolean } = {},
): Promise<Record<string, unknown> | null> {
	try {
		const stored = await getResponsesStorage().get(
			itemStorageKey(projectId, generatedItemRef(itemId)),
		);
		if (stored) {
			return JSON.parse(stored) as Record<string, unknown>;
		}
	} catch (error) {
		logger.warn("Failed to read item from responses storage", {
			itemId,
			error,
		});
	}

	if (options.legacyFallback === false) {
		return null;
	}

	// Fallback: scan recently stored legacy responses for an output item with
	// this id (their input items are caller content). Bounded by project and
	// the retention window to keep the un-indexed JSONB containment query
	// cheap. Cached with swrWrap + cdb.
	try {
		const cutoff = legacyFallbackCutoff();
		const match = sql`${log.responsesApiData} -> 'output' @> ${JSON.stringify([{ id: itemId }])}::jsonb`;
		const rows = await swrWrap(
			`respOutputItem:${projectId}:${itemId}`,
			[getTableName(log)],
			async () =>
				await cdb
					.select({ responsesApiData: log.responsesApiData })
					.from(log)
					.where(
						and(
							eq(log.projectId, projectId),
							gte(log.createdAt, cutoff),
							match,
						),
					)
					.orderBy(desc(log.createdAt))
					.limit(1)
					.$withCache({
						tag: `resp-output-item:${projectId}:${itemId}`,
						autoInvalidate: false,
						config: { ex: LEGACY_FALLBACK_TTL_SECONDS },
					}),
		);

		const data = rows[0]?.responsesApiData as
			{ output?: unknown[] } | undefined;
		if (!data) {
			return null;
		}
		const found = (data.output ?? []).find(
			(it) =>
				it &&
				typeof it === "object" &&
				(it as { id?: unknown }).id === itemId &&
				(it as { type?: unknown }).type !== "item_reference",
		);
		return (found as Record<string, unknown>) ?? null;
	} catch (error) {
		logger.warn("Failed to resolve stored item from DB", { itemId, error });
		return null;
	}
}

/**
 * Replace any `item_reference` input items with the concrete stored items they
 * point at. Unresolvable references are dropped (with a warning) rather than
 * failing the whole request. Non-reference items pass through unchanged.
 * `legacyFallback: false` resolves from the item store only, never reading
 * the log table (see `resolveStoredItem`).
 */
export async function resolveItemReferences(
	inputItems: unknown[],
	projectId: string,
	options: { legacyFallback?: boolean } = {},
): Promise<unknown[]> {
	const hasReference = inputItems.some(
		(it) =>
			it &&
			typeof it === "object" &&
			(it as { type?: unknown }).type === "item_reference",
	);
	if (!hasReference) {
		return inputItems;
	}

	const bundled = isResponsesArchiveConfigured()
		? await resolveBundledItems(
				inputItems.flatMap((item) => {
					const { type, id } = (item ?? {}) as { type?: unknown; id?: unknown };
					return type === "item_reference" && typeof id === "string"
						? [id]
						: [];
				}),
				projectId,
			)
		: undefined;

	const resolved: unknown[] = [];
	for (const item of inputItems) {
		if (
			!item ||
			typeof item !== "object" ||
			(item as { type?: unknown }).type !== "item_reference"
		) {
			resolved.push(item);
			continue;
		}
		const id = (item as { id?: unknown }).id;
		if (typeof id !== "string") {
			continue;
		}
		const found =
			bundled?.get(id) ?? (await resolveStoredItem(id, projectId, options));
		if (found) {
			resolved.push(found);
		} else {
			logger.warn("Dropping unresolvable item_reference", { id, projectId });
		}
	}
	return resolved;
}

const BUNDLE_READ_CONCURRENCY = 8;

/**
 * Generated items found in bundled responses, by id. Throws
 * StoredResponsesUnavailableError when that cannot be told: dropping the
 * reference would silently send the model an incomplete conversation.
 */
async function resolveBundledItems(
	itemIds: string[],
	projectId: string,
): Promise<Map<string, unknown>> {
	const found = new Map<string, unknown>();
	const ids = [...new Set(itemIds)];
	const idsByResponse = new Map<string, string[]>();
	try {
		const responseIds = await getResponsesStorage().getMany(
			ids.map((id) => bundledItemKey(projectId, id)),
		);
		responseIds.forEach((responseId, index) => {
			if (responseId) {
				idsByResponse.set(responseId, [
					...(idsByResponse.get(responseId) ?? []),
					ids[index]!,
				]);
			}
		});
	} catch (error) {
		logger.warn("Failed to look up bundled items", { projectId, error });
		if (!(await mayHaveArchivedResponses())) {
			return found;
		}
		throw new StoredResponsesUnavailableError();
	}
	const queue = [...idsByResponse];
	const readNext = async () => {
		for (let next = queue.shift(); next; next = queue.shift()) {
			const [responseId, wanted] = next;
			let bundle: ResponseBundle | null;
			try {
				bundle = await readBundle(responseId, projectId);
			} catch (error) {
				// A conversation may keep its own copy of the same item in Redis.
				const copies = await readStandaloneItems(wanted, projectId);
				if (!copies) {
					throw error;
				}
				copies.forEach((item, id) => found.set(id, item));
				continue;
			}
			bundle?.output.forEach((item, index) => {
				const id = ownItemId(item);
				if (id !== null && bundle.generated[index] && wanted.includes(id)) {
					found.set(id, item);
				}
			});
		}
	};
	await Promise.all(
		Array.from(
			{ length: Math.min(BUNDLE_READ_CONCURRENCY, queue.length) },
			readNext,
		),
	);
	return found;
}

/** Generated items stored on their own, or null unless all of them are. */
async function readStandaloneItems(
	itemIds: string[],
	projectId: string,
): Promise<Map<string, unknown> | null> {
	try {
		const values = await getResponsesStorage().getMany(
			itemIds.map((id) => itemStorageKey(projectId, generatedItemRef(id))),
		);
		const items = new Map<string, unknown>();
		for (const [index, value] of values.entries()) {
			if (!value) {
				return null;
			}
			items.set(itemIds[index]!, JSON.parse(value));
		}
		return items;
	} catch (error) {
		logger.warn("Failed to read items stored on their own", {
			projectId,
			error,
		});
		return null;
	}
}

/** Whether a DELETE hides the response, whatever else is stored for it. */
async function isDeleted(
	storage: ResponsesStorage,
	responseId: string,
	projectId: string,
): Promise<boolean> {
	const [raw, marker] = await storage.getMany([
		responseStorageKey(projectId, responseId),
		backgroundStorageKey("deleted", projectId, responseId),
	]);
	return Boolean(marker) || (raw ? "deleted" in JSON.parse(raw) : false);
}

/**
 * Make a bundle's generated items resolvable by id. An id that already names
 * another item, in a bundle or on its own, keeps naming it. The index must not
 * outlive the bundle, or it would keep an id from a later response.
 */
async function indexBundledItems(
	storage: ResponsesStorage,
	responseId: string,
	projectId: string,
	bundle: Pick<ResponseBundle, "output" | "generated">,
	ttlSeconds: number,
): Promise<void> {
	const items = new Map(
		bundle.output.flatMap((item, index): [string, string][] => {
			const id = bundle.generated[index] ? ownItemId(item) : null;
			return id === null ? [] : [[id, JSON.stringify(item)]];
		}),
	);
	const ids = [...items.keys()];
	const standalone = await storage.getMany(
		ids.map((id) => itemStorageKey(projectId, generatedItemRef(id))),
	);
	await storage.setManyUnlessDifferent(
		ids.flatMap((id, index) => {
			const existing = standalone[index] ?? null;
			return existing === null || existing === items.get(id)
				? [{ key: bundledItemKey(projectId, id), value: responseId }]
				: [];
		}),
		ttlSeconds,
	);
}

/**
 * A bundled response from Redis, else from object storage (which puts it back
 * in Redis for a while, since a chain usually continues). Null when there is
 * none, it was deleted, or it is past its retention.
 */
async function readBundle(
	responseId: string,
	projectId: string,
): Promise<ResponseBundle | null> {
	const storage = getResponsesStorage();
	const key = bundleStorageKey(projectId, responseId);
	const [hot, deleted] = await Promise.all([
		storage.getBuffer(key),
		isDeleted(storage, responseId, projectId),
	]);
	if (deleted) {
		return null;
	}
	const data =
		hot ??
		((await mayHaveArchivedResponses())
			? await readArchivedResponse(projectId, responseId)
			: null);
	if (!data) {
		return null;
	}
	const bundle = await decodeBundle<ResponseBundle>(data);
	const retentionMs = RESPONSES_TTL_SECONDS * 1000;
	const remainingMs = bundle.stored_at + retentionMs - Date.now();
	if (remainingMs <= 0) {
		return null;
	}
	if (!hot) {
		try {
			// Redis may have evicted the index too. Before the bundle: once that is
			// back in Redis, no read gets here to retry a failed index.
			await indexBundledItems(
				storage,
				responseId,
				projectId,
				bundle,
				Math.ceil(remainingMs / 1000),
			);
			await storage.setBufferIfAbsent(key, data, ARCHIVED_HOT_TTL_SECONDS);
			// A DELETE that ran meanwhile must not leave this copy behind.
			if (await isDeleted(storage, responseId, projectId)) {
				await storage.delete([key]);
				return null;
			}
		} catch (error) {
			logger.warn("Failed to cache an archived response", {
				responseId,
				projectId,
				error,
			});
		}
	}
	return bundle;
}

/**
 * Store a response as one bundle: in Redis for the full retention, then in
 * object storage in the background. Only a finished upload shortens the Redis
 * copy, so a failed one leaves the response where it is. Pending background
 * responses are not uploaded; their final bundle replaces them.
 */
async function storeBundle(
	responseId: string,
	projectId: string,
	meta: StoredResponseMeta,
	content: Pick<ResponseBundle, "input" | "output" | "generated" | "tools">,
): Promise<void> {
	const storage = getResponsesStorage();
	const key = bundleStorageKey(projectId, responseId);
	const bundle: ResponseBundle = { stored_at: Date.now(), meta, ...content };
	const data = await encodeBundle(bundle);

	// First, so a readable response always has its items resolvable.
	await indexBundledItems(
		storage,
		responseId,
		projectId,
		bundle,
		RESPONSES_TTL_SECONDS,
	);
	await storage.setBuffer(key, data, RESPONSES_TTL_SECONDS);
	if (isPending(meta.status)) {
		return;
	}
	if (meta.response?.background === true) {
		// Queued before the archive was turned on: that record would outlive the
		// bundle's time in Redis and read as a run that never finished. This can
		// remove a tombstone too; the deletion marker still hides the response,
		// and the run writes the tombstone back (reapplyBackgroundDeletion).
		await storage.delete([responseStorageKey(projectId, responseId)]);
	}
	archiveResponse(projectId, responseId, data, async () => {
		// Deleted while the upload ran.
		if (await isDeleted(storage, responseId, projectId)) {
			await removeArchivedCopies(storage, responseId, projectId);
		}
		await storage.touch([key], ARCHIVED_HOT_TTL_SECONDS);
	});
}

/**
 * Remove what a hidden response still has in Redis and the bucket. Content of
 * an organization on legal hold stays, hidden, until its retention ends. The
 * hold is read from the database, so one placed moments ago applies. Throws
 * StoredResponsesUnavailableError when the hold or the bucket cannot be asked.
 */
async function removeArchivedCopies(
	storage: ResponsesStorage,
	responseId: string,
	projectId: string,
): Promise<void> {
	let held: boolean;
	try {
		held = await isProjectOnLegalHold(projectId);
	} catch (error) {
		logger.error("Failed to check for a legal hold before deleting", {
			responseId,
			projectId,
			error,
		});
		throw new StoredResponsesUnavailableError();
	}
	if (held) {
		return;
	}
	await storage.delete([bundleStorageKey(projectId, responseId)]);
	await deleteArchivedResponse(projectId, responseId);
}

/**
 * Store a completed response for previous_response_id chaining and retrieval
 * via GET /v1/responses/:id. Items are written before the record so a readable
 * record always has its items, and re-writing shared items on chained turns
 * refreshes their TTL alongside the new record.
 *
 * Input items are caller content and are stored by content hash. Output
 * items are stored as generated (by id, see `storeItems`) unless
 * `isGeneratedOutput` says the caller supplied them.
 */
export async function storeResponse(
	responseId: string,
	data: StoredResponseData,
	projectId: string,
	options: { isGeneratedOutput?: (item: unknown) => boolean } = {},
): Promise<boolean> {
	const isGeneratedOutput = options.isGeneratedOutput ?? (() => true);
	const input = data.input ?? [];
	const output = data.output ?? [];
	const extraEntries: { key: string; value: string }[] = [];

	let response: Record<string, unknown> | undefined;
	let toolsRef: string | undefined;
	if (data.response) {
		// Instructions are kept once on the record; output and usage above.
		const {
			tools,
			output: _output,
			usage: _usage,
			instructions: _instructions,
			...rest
		} = data.response;
		response = rest;
		if (Array.isArray(tools) && tools.length > 0) {
			const toolsJson = JSON.stringify(tools);
			toolsRef = contentHash(toolsJson);
			extraEntries.push({
				key: toolsStorageKey(projectId, toolsRef),
				value: toolsJson,
			});
		}
	}

	const meta: StoredResponseMeta = {
		model: data.model,
		instructions: data.instructions,
		status: data.status,
		...(data.error && { error: data.error }),
		incomplete_details: data.incomplete_details ?? null,
		reasoning: data.reasoning ?? null,
		usage: data.usage,
		created_at: data.created_at,
		response,
	};

	try {
		if (await isResponsesArchiveEnabled()) {
			await storeBundle(responseId, projectId, meta, {
				input,
				output,
				generated: output.map(isGeneratedOutput),
				...(toolsRef && { tools: data.response?.tools as unknown[] }),
			});
			return true;
		}
		const refs = await storeItems(
			projectId,
			[
				...input.map((item) => ({ item, generated: false })),
				...output.map((item) => ({ item, generated: isGeneratedOutput(item) })),
			],
			extraEntries,
		);
		const record: StoredResponseRecord = {
			...meta,
			inputRefs: refs.slice(0, input.length),
			outputRefs: refs.slice(input.length),
			refVersion: 2,
			toolsRef,
		};
		const storage = getResponsesStorage();
		await storage.set(
			responseStorageKey(projectId, responseId),
			JSON.stringify(record),
			RESPONSES_TTL_SECONDS,
		);
		return true;
	} catch (error) {
		logger.warn("Failed to store response", { responseId, projectId, error });
		return false;
	}
}

/** A stored response as callers see it, with its live status and usage. */
async function describeStoredResponse(
	storage: ResponsesStorage,
	meta: StoredResponseMeta,
	content: {
		input: unknown[];
		inputItemIds: string[];
		output: unknown[];
		tools: unknown[];
	},
	projectId: string,
	responseId: string,
): Promise<StoredResponseData> {
	const { status, error } = isPending(meta.status)
		? await backgroundStatus(storage, meta, projectId, responseId)
		: { status: meta.status ?? "completed", error: meta.error ?? null };

	let usage = meta.usage;
	if (
		meta.response?.background === true &&
		usage === undefined &&
		(status === "cancelled" || status === "failed")
	) {
		try {
			usage = await backgroundUsage(storage, projectId, responseId);
		} catch (error) {
			logger.warn("Failed to read background response usage", {
				responseId,
				projectId,
				error,
			});
		}
	}

	return {
		id: responseId,
		input: content.input,
		output: content.output,
		instructions: meta.instructions,
		model: meta.model ?? "",
		status,
		error,
		incomplete_details: meta.incomplete_details ?? null,
		reasoning: meta.reasoning ?? null,
		usage,
		created_at: meta.created_at,
		response: meta.response && {
			...meta.response,
			instructions: meta.instructions ?? null,
			tools: content.tools,
		},
		inputItemIds: content.inputItemIds,
	};
}

/**
 * Retrieve stored response data by response ID, scoped to the project. Reads
 * the dedicated storage first and falls back to legacy responses persisted in
 * log.responsesApiData before the storage move.
 */
export async function getStoredResponse(
	responseId: string,
	projectId: string,
): Promise<StoredResponseData | null> {
	try {
		const storage = getResponsesStorage();
		const raw = await storage.get(responseStorageKey(projectId, responseId));
		const parsed = raw
			? (JSON.parse(raw) as StoredResponseRecord | DeletedResponseRecord)
			: null;
		if (parsed && "deleted" in parsed) {
			return null;
		}
		if (!parsed && isResponsesArchiveConfigured()) {
			const bundle = await readBundle(responseId, projectId);
			if (bundle) {
				return await describeStoredResponse(
					storage,
					bundle.meta,
					{
						input: bundle.input,
						inputItemIds: bundle.input.map((item) =>
							publicItemId(item, contentItemRef(JSON.stringify(item))),
						),
						output: bundle.output,
						tools: bundle.tools ?? [],
					},
					projectId,
					responseId,
				);
			}
		}
		if (parsed) {
			const record = parsed;
			const refs = [...new Set([...record.inputRefs, ...record.outputRefs])];
			const keyFor =
				record.refVersion === 2 ? itemStorageKey : legacyItemStorageKey;
			const keys = refs.map((ref) => keyFor(projectId, ref));
			if (record.toolsRef) {
				keys.push(toolsStorageKey(projectId, record.toolsRef));
			}
			// A background run that finishes after a DELETE can still write its
			// record over the tombstone; the deletion marker keeps it deleted.
			const background = record.response?.background === true;
			const deletedIndex = keys.length;
			if (background) {
				keys.push(backgroundStorageKey("deleted", projectId, responseId));
			}
			const values = await storage.getMany(keys);
			if (background && values[deletedIndex]) {
				return null;
			}
			const itemsByRef = new Map<string, unknown>();
			refs.forEach((ref, i) => {
				const value = values[i];
				if (value !== null && value !== undefined) {
					itemsByRef.set(ref, JSON.parse(value));
				}
			});
			const resolveRefs = (refList: string[]) =>
				refList.flatMap((ref) => {
					if (!itemsByRef.has(ref)) {
						// Items are written with (and re-refreshed alongside) every
						// record that references them, but the storage backend may
						// evict least-recently-used keys under memory pressure —
						// degrade by dropping the missing item rather than failing.
						logger.warn("Stored response item missing from storage", {
							responseId,
							projectId,
							ref,
						});
						return [];
					}
					return [ref];
				});

			const inputRefs = resolveRefs(record.inputRefs);
			const input = inputRefs.map((ref) => itemsByRef.get(ref));
			const toolsJson = record.toolsRef ? values[refs.length] : null;
			return await describeStoredResponse(
				storage,
				record,
				{
					input,
					inputItemIds: input.map((item, index) =>
						publicItemId(item, inputRefs[index]!),
					),
					output: resolveRefs(record.outputRefs).map((ref) =>
						itemsByRef.get(ref),
					),
					tools: toolsJson ? (JSON.parse(toolsJson) as unknown[]) : [],
				},
				projectId,
				responseId,
			);
		}
	} catch (error) {
		if (error instanceof StoredResponsesUnavailableError) {
			// Not in Redis and the bucket cannot tell. A legacy response is still
			// readable; without one, the answer is unknown rather than "none".
			const legacy = await getLegacyResponse(responseId, projectId);
			if (legacy) {
				return legacy;
			}
			throw error;
		}
		logger.warn("Failed to read response from responses storage", {
			responseId,
			projectId,
			error,
		});
	}
	return await getLegacyResponse(responseId, projectId);
}

async function getLegacyResponse(
	responseId: string,
	projectId: string,
): Promise<StoredResponseData | null> {
	// Legacy fallback: responses stored in log.responsesApiData before the move
	// to dedicated storage. Cached with swrWrap + a pinned cdb entry — these
	// rows are immutable once written, so a fixed TTL is safe and chained
	// turns that keep resolving the same legacy response skip the DB.
	try {
		const rows = await swrWrap(
			`respLegacy:${projectId}:${responseId}`,
			[getTableName(log)],
			async () =>
				await cdb
					.select({ responsesApiData: log.responsesApiData })
					.from(log)
					.where(
						and(
							eq(log.id, responseId),
							eq(log.projectId, projectId),
							gte(log.createdAt, legacyFallbackCutoff()),
						),
					)
					.limit(1)
					.$withCache({
						tag: `resp-legacy:${projectId}:${responseId}`,
						autoInvalidate: false,
						config: { ex: LEGACY_FALLBACK_TTL_SECONDS },
					}),
		);

		const row = rows[0];
		if (!row?.responsesApiData) {
			return null;
		}

		const data = row.responsesApiData as {
			input: unknown[];
			output: unknown[];
			instructions?: string;
			model?: string;
			status?: "completed" | "incomplete" | "failed";
			incomplete_details?: { reason: string } | null;
			reasoning?: {
				effort: string | null;
				summary: string | null;
				context?: string;
			} | null;
			usage?: Record<string, unknown>;
			created_at?: number;
		};

		return {
			id: responseId,
			input: data.input,
			output: data.output,
			instructions: data.instructions,
			model: data.model ?? "",
			status: data.status ?? "completed",
			incomplete_details: data.incomplete_details ?? null,
			reasoning: data.reasoning ?? null,
			usage: data.usage,
			created_at: data.created_at,
			inputItemIds: data.input.map((item) =>
				publicItemId(item, contentItemRef(JSON.stringify(item))),
			),
		};
	} catch {
		return null;
	}
}

/**
 * Delete a stored response. Returns false when there is none. A bundled
 * response goes with its items, except on legal hold. Items stored on their own stay until they
 * expire, since later turns of the conversation reference them.
 */
export async function deleteStoredResponse(
	responseId: string,
	projectId: string,
	options: {
		/** Cancels a pending background response's run; aborts a local one at once. */
		cancelBackground?: (
			responseId: string,
			projectId: string,
		) => Promise<unknown>;
	} = {},
): Promise<boolean> {
	const storage = getResponsesStorage();
	// A record in Redis was never archived: storing a bundle removes it. The
	// setting is cached, so a bundle in Redis counts even if it says "never".
	const raw = await storage.get(responseStorageKey(projectId, responseId));
	const isRecord = raw !== null && !("deleted" in JSON.parse(raw));
	const archived =
		!isRecord &&
		((await mayHaveArchivedResponses()) ||
			(isResponsesArchiveConfigured() &&
				(await storage.getBuffer(bundleStorageKey(projectId, responseId))) !==
					null));
	const stopBackgroundRun = async () => {
		await (options.cancelBackground ?? cancelBackgroundOutcome)(
			responseId,
			projectId,
		);
		await storage.set(
			backgroundStorageKey("deleted", projectId, responseId),
			"1",
			RESPONSES_TTL_SECONDS,
		);
	};
	let stored: StoredResponseData | null;
	try {
		stored = await getStoredResponse(responseId, projectId);
	} catch (error) {
		if (!(error instanceof StoredResponsesUnavailableError)) {
			throw error;
		}
		// Hide it now, unread. It may be a background response whose run is still
		// going, evicted from Redis, so stop that too; for any other response this
		// changes nothing. The delete throws while the bucket is down.
		await stopBackgroundRun();
		await writeTombstone(responseId, projectId);
		await removeArchivedCopies(storage, responseId, projectId);
		return true;
	}
	if (!stored) {
		// A retry after a failed delete: hidden already, the object maybe not gone.
		if (archived && (await isDeleted(storage, responseId, projectId))) {
			await removeArchivedCopies(storage, responseId, projectId);
		}
		return false;
	}
	// Whatever status it reads as, stop a background run and keep a run still
	// storing its outcome from bringing the record back. A cancel of a finished
	// run claims nothing. The cancel goes first: until the marker hides the
	// response, a DELETE that failed part-way can be retried.
	if (stored.response?.background === true) {
		await stopBackgroundRun();
	}
	// The tombstone first: it hides the response even if a delete below fails.
	await writeTombstone(responseId, projectId);
	if (archived) {
		await removeArchivedCopies(storage, responseId, projectId);
	}
	return true;
}

/** A cancel without a local run to abort; the run polls for it. */
async function cancelBackgroundOutcome(
	responseId: string,
	projectId: string,
): Promise<boolean> {
	return await claimBackgroundOutcome(responseId, projectId, "cancelled");
}

async function writeTombstone(
	responseId: string,
	projectId: string,
): Promise<void> {
	const tombstone: DeletedResponseRecord = { deleted: true };
	await getResponsesStorage().set(
		responseStorageKey(projectId, responseId),
		JSON.stringify(tombstone),
		TOMBSTONE_TTL_SECONDS,
	);
}
