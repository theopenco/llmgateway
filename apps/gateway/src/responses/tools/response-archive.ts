import { promisify } from "node:util";
import { zstdCompress, zstdDecompress } from "node:zlib";

import {
	getResponsesArchiveSetting,
	type ResponsesArchiveSetting,
} from "@/lib/cached-queries.js";
import { StoredResponsesUnavailableError } from "@/lib/error-response.js";
import { trackPendingWork } from "@/lib/pending-work.js";

import { responsesArchiveTotal } from "@llmgateway/instrumentation/metrics";
import { logger } from "@llmgateway/logger";
import { responsesArchivePrefix } from "@llmgateway/shared";
import {
	deleteGcsObject,
	readGcsObject,
	writeGcsObject,
} from "@llmgateway/shared/gcs";

const compress = promisify(zstdCompress);
const decompress = promisify(zstdDecompress);

/** How long Redis keeps a response once object storage has it. */
export const ARCHIVED_HOT_TTL_SECONDS = 60 * 60;

/** No request waits longer than this for the admin setting. */
const SETTING_TIMEOUT_MS = 100;
const SETTING_WARNING_INTERVAL_MS = 60_000;
let lastSettingWarningAt = 0;
const WRITE_TIMEOUT_MS = 10_000;
// Reads and their retry share one deadline: a customer is waiting.
const READ_DEADLINE_MS = 5_000;
const FIRST_READ_TIMEOUT_MS = 3_000;
const DELETE_TIMEOUT_MS = 5_000;
const ATTEMPTS = 2;

// Uploads hold their response in memory. Past either bound a response is not
// uploaded and stays in Redis for its full retention instead.
const MAX_UPLOADS = 64;
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;

let uploads = 0;
let uploadBytes = 0;

function archiveBucket(): string | undefined {
	return process.env.RESPONSES_STORAGE_GCS_BUCKET?.trim() || undefined;
}

/** Whether this gateway has a bucket for responses. */
export function isResponsesArchiveConfigured(): boolean {
	return archiveBucket() !== undefined;
}

/** The admin setting, or null when it cannot be read in time. */
async function readSetting(): Promise<ResponsesArchiveSetting | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			getResponsesArchiveSetting(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("Responses archive setting timed out")),
					SETTING_TIMEOUT_MS,
				);
			}),
		]);
	} catch (error) {
		const now = Date.now();
		if (now - lastSettingWarningAt >= SETTING_WARNING_INTERVAL_MS) {
			lastSettingWarningAt = now;
			logger.warn("Responses archive setting unavailable", { error });
		}
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/** Whether new responses go to object storage. Off when the setting is unreadable. */
export async function isResponsesArchiveEnabled(): Promise<boolean> {
	return isResponsesArchiveConfigured() && (await readSetting()) === "on";
}

/**
 * Whether the bucket can hold responses: not while the setting was never used,
 * so a bucket fault cannot affect a gateway that archives nothing. Turned off
 * later, or unreadable, it can. The setting is cached for a minute, but a new
 * response stays in Redis for longer than that.
 */
export async function mayHaveArchivedResponses(): Promise<boolean> {
	return isResponsesArchiveConfigured() && (await readSetting()) !== "never";
}

export async function encodeBundle(bundle: unknown): Promise<Buffer> {
	return await compress(Buffer.from(JSON.stringify(bundle)));
}

export async function decodeBundle<T>(data: Buffer): Promise<T> {
	return JSON.parse((await decompress(data)).toString("utf8")) as T;
}

// Response ids in a request are caller input; only ids of our own shape name
// an object.
function objectPath(projectId: string, responseId: string): string | null {
	return /^[\w-]{1,128}$/.test(responseId)
		? `${responsesArchivePrefix(projectId)}${responseId}`
		: null;
}

async function withAttempts<T>(
	work: (attempt: number) => Promise<T>,
): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await work(attempt);
		} catch (error) {
			if (attempt >= ATTEMPTS) {
				throw error;
			}
		}
	}
}

/**
 * Upload a response in the background, then call `onArchived`. Never throws
 * and never delays the caller: a failed or skipped upload only means the
 * response stays in Redis.
 */
export function archiveResponse(
	projectId: string,
	responseId: string,
	data: Buffer,
	onArchived: () => Promise<void>,
): void {
	const bucket = archiveBucket();
	const path = objectPath(projectId, responseId);
	if (!bucket || !path) {
		return;
	}
	if (uploads >= MAX_UPLOADS || uploadBytes + data.length > MAX_UPLOAD_BYTES) {
		responsesArchiveTotal.inc({ operation: "write", result: "skipped" });
		return;
	}
	uploads++;
	uploadBytes += data.length;
	const upload = async () => {
		try {
			await withAttempts(() =>
				writeGcsObject(bucket, path, data, { timeoutMs: WRITE_TIMEOUT_MS }),
			);
			responsesArchiveTotal.inc({ operation: "write", result: "ok" });
		} catch (error) {
			responsesArchiveTotal.inc({ operation: "write", result: "error" });
			logger.warn("Failed to archive a stored response", {
				projectId,
				responseId,
				error,
			});
			return;
		} finally {
			uploads--;
			uploadBytes -= data.length;
		}
		try {
			await onArchived();
		} catch (error) {
			logger.warn("Failed to finish archiving a stored response", {
				projectId,
				responseId,
				error,
			});
		}
	};
	void trackPendingWork(upload());
}

/**
 * An archived response, or null when there is none. Throws
 * StoredResponsesUnavailableError when that cannot be told, so an outage is
 * never answered as "not found".
 */
export async function readArchivedResponse(
	projectId: string,
	responseId: string,
): Promise<Buffer | null> {
	const bucket = archiveBucket();
	const path = objectPath(projectId, responseId);
	if (!bucket || !path) {
		return null;
	}
	try {
		const deadline = Date.now() + READ_DEADLINE_MS;
		const data = await withAttempts((attempt) =>
			readGcsObject(bucket, path, {
				timeoutMs:
					attempt === 1
						? FIRST_READ_TIMEOUT_MS
						: Math.max(deadline - Date.now(), 1),
			}),
		);
		responsesArchiveTotal.inc({
			operation: "read",
			result: data ? "ok" : "missing",
		});
		return data;
	} catch (error) {
		responsesArchiveTotal.inc({ operation: "read", result: "error" });
		logger.warn("Failed to read an archived response", {
			projectId,
			responseId,
			error,
		});
		throw new StoredResponsesUnavailableError();
	}
}

/**
 * Delete an archived response. Throws StoredResponsesUnavailableError when the
 * object may still exist, so a deletion is only confirmed once it is gone.
 */
export async function deleteArchivedResponse(
	projectId: string,
	responseId: string,
): Promise<void> {
	const bucket = archiveBucket();
	const path = objectPath(projectId, responseId);
	if (!bucket || !path) {
		return;
	}
	try {
		await withAttempts(() =>
			deleteGcsObject(bucket, path, { timeoutMs: DELETE_TIMEOUT_MS }),
		);
		responsesArchiveTotal.inc({ operation: "delete", result: "ok" });
	} catch (error) {
		responsesArchiveTotal.inc({ operation: "delete", result: "error" });
		logger.error("Failed to delete an archived response", {
			projectId,
			responseId,
			error,
		});
		throw new StoredResponsesUnavailableError();
	}
}
