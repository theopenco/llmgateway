import type { ContentFilterBlockGroup } from "./content-filter.js";

/** Groups still preserved while a zero-data-retention policy is active. */
export const FLAGGED_PAYLOAD_ZDR_GROUPS = [
	"csam",
] as const satisfies readonly ContentFilterBlockGroup[];

/** How long a flagged payload is kept when it is not reported. */
export const FLAGGED_PAYLOAD_RETENTION_DAYS = 90;

/** 18 U.S.C. 2258A(h): report contents are preserved for one year after a report. */
export const FLAGGED_PAYLOAD_REPORTED_RETENTION_DAYS = 365;

const FALLBACK_CLASSIFIER_PREFIX = "fallback:";

/** Stored `classifier` of a payload that a fallback verdict flagged. */
export function toFallbackPayloadClassifier(classifier: string): string {
	return `${FALLBACK_CLASSIFIER_PREFIX}${classifier}`;
}

/** Split a stored `classifier` into its name and whether it was the fallback. */
export function parsePayloadClassifier(stored: string): {
	classifier: string;
	decidedByFallback: boolean;
} {
	const decidedByFallback = stored.startsWith(FALLBACK_CLASSIFIER_PREFIX);
	return {
		classifier: decidedByFallback
			? stored.slice(FALLBACK_CLASSIFIER_PREFIX.length)
			: stored,
		decidedByFallback,
	};
}

/** Cap on the stored plaintext; the oldest messages are dropped first. */
export const MAX_FLAGGED_PAYLOAD_BYTES = 1024 * 1024;

const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_MS = FLAGGED_PAYLOAD_RETENTION_DAYS * DAY_MS;
const REPORTED_RETENTION_MS = FLAGGED_PAYLOAD_REPORTED_RETENTION_DAYS * DAY_MS;

export function getFlaggedPayloadExpiry(createdAt: Date): Date {
	return new Date(createdAt.getTime() + RETENTION_MS);
}

/** Expiry once reported; never earlier than the current one. */
export function getReportedFlaggedPayloadExpiry(
	reportedAt: Date,
	currentExpiresAt: Date,
): Date {
	const reported = new Date(reportedAt.getTime() + REPORTED_RETENTION_MS);
	return reported > currentExpiresAt ? reported : currentExpiresAt;
}

/**
 * End of the legal hold a report places on the reporting organization; never
 * earlier than the current hold.
 */
export function getReportedLegalHoldUntil(
	reportedAt: Date,
	currentHoldUntil: Date | null,
): Date {
	const hold = new Date(reportedAt.getTime() + REPORTED_RETENTION_MS);
	return currentHoldUntil && currentHoldUntil > hold ? currentHoldUntil : hold;
}

export function isOnLegalHold(
	legalHoldUntil: Date | null | undefined,
	now = new Date(),
): boolean {
	return !!legalHoldUntil && legalHoldUntil > now;
}

export interface FlaggedPayloadImage {
	type: "image";
	/** Remote URL without credentials, query or fragment; unset for inline images. */
	url?: string;
	/** SHA-256 of the full remote URL as sent. */
	urlSha256?: string;
	/** SHA-256 of the decoded inline bytes; the bytes are never stored. */
	sha256?: string;
	mimeType?: string;
	bytes?: number;
}

export interface FlaggedPayloadBinary {
	type: "audio" | "file";
	/** Remote URL without credentials, query or fragment. */
	url?: string;
	/** SHA-256 of the full remote URL as sent. */
	urlSha256?: string;
	sha256?: string;
	mimeType?: string;
	bytes?: number;
	filename?: string;
	fileId?: string;
}

export type FlaggedPayloadPart =
	| { type: "text"; text: string }
	| FlaggedPayloadImage
	| FlaggedPayloadBinary
	| { type: "tool_use"; name: string; input: unknown }
	| { type: "tool_result"; content: unknown }
	| { type: "other"; originalType: string };

export interface FlaggedPayloadMessage {
	role: string;
	name?: string;
	content: string | FlaggedPayloadPart[];
	toolCalls?: { name: string; arguments: string }[];
}

/** Newest images whose hashes one flagged payload records; older ones are only counted. */
export const MAX_FLAGGED_PAYLOAD_IMAGES = 8;

/** Cap on the image bytes one flagged payload keeps; older images keep only hashes. */
export const MAX_FLAGGED_PAYLOAD_IMAGE_BYTES = 10 * 1024 * 1024;

/** Cap on the video bytes a video finding keeps; a larger video keeps only hashes. */
export const MAX_FLAGGED_PAYLOAD_VIDEO_BYTES = 10 * 1024 * 1024;

/** Why a flagged image has no PDQ hash or kept bytes. */
export type FlaggedPayloadImageError =
	"fetch_failed" | "decode_failed" | "over_size_cap" | "skipped_busy";

/** One entry of `content_filter_flagged_payload.image_hashes`; never content. */
export interface FlaggedPayloadImageHash {
	/** Position among the request's images, in message order; videos follow. */
	index: number;
	/** Set for a video; absent for an image. */
	media?: "video";
	/** SHA-256 of the image bytes. */
	sha256?: string;
	/** MD5 of the image bytes; unset on rows stored before it was recorded. */
	md5?: string;
	/** SHA-256 of the remote URL as sent; unset for inline images. */
	urlSha256?: string;
	mimeType?: string;
	bytes?: number;
	/** PDQ perceptual hash (64 hex digits) and its quality (0-100). */
	pdq?: string;
	pdqQuality?: number;
	/** The bytes are kept in `images_ciphertext`. */
	stored: boolean;
	error?: FlaggedPayloadImageError;
}

/** Decrypted shape of `content_filter_flagged_payload.images_ciphertext`. */
export interface FlaggedPayloadImages {
	version: 1;
	images: { index: number; mimeType: string; data: string }[];
}

/** Decrypted shape of `content_filter_flagged_payload.payload_ciphertext`. */
export interface FlaggedPayload {
	version: 1;
	messages: FlaggedPayloadMessage[];
	/** Messages dropped from the start to fit {@link MAX_FLAGGED_PAYLOAD_BYTES}. */
	droppedMessages: number;
}
