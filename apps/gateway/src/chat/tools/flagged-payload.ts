import { createHash } from "node:crypto";

import { isEuGatewayMode } from "@/lib/eu-mode.js";
import { computeImagePdq, PdqBusyError } from "@/lib/image-pdq.js";
import { trackPendingWork } from "@/lib/pending-work.js";

import { processImageUrl } from "@llmgateway/actions";
import { db, shortid, tables, toIndexedText } from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";
import { CONTENT_FILTER_CSAM_CATEGORY } from "@llmgateway/shared";
import {
	FLAGGED_PAYLOAD_ZDR_GROUPS,
	getFlaggedPayloadExpiry,
	MAX_FLAGGED_PAYLOAD_BYTES,
	MAX_FLAGGED_PAYLOAD_IMAGE_BYTES,
	MAX_FLAGGED_PAYLOAD_IMAGES,
	toFallbackPayloadClassifier,
	type FlaggedPayload,
	type FlaggedPayloadImage,
	type FlaggedPayloadImageHash,
	type FlaggedPayloadImages,
	type FlaggedPayloadMessage,
	type FlaggedPayloadPart,
} from "@llmgateway/shared/flagged-payload";
import {
	encryptFlaggedPayload,
	encryptFlaggedPayloadImages,
} from "@llmgateway/shared/flagged-payload-crypto";

import type { ContentFilterCheckResult } from "./content-filter-classifier.js";
import type { GatewayContentFilterContext } from "./openai-content-filter.js";
import type { TieredContentFilterPlan } from "./tiered-content-filter.js";
import type { GatewayContentFilterEvaluation } from "@llmgateway/db";
import type { BaseMessage, MessageContent } from "@llmgateway/models";
import type { ContentFilterBlockGroup } from "@llmgateway/shared";

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Media blocks nested in tool payloads, recognised by shape whatever their
 * size: OpenAI `image_url` / `input_audio` parts and Anthropic base64 or URL
 * sources.
 */
function describeMediaBlock(
	value: Record<string, unknown>,
): FlaggedPayloadPart | null {
	if (isRecord(value.image_url) && typeof value.image_url.url === "string") {
		return describeImageUrl(value.image_url.url);
	}
	if (
		isRecord(value.input_audio) &&
		typeof value.input_audio.data === "string"
	) {
		return { type: "audio", ...describeBase64(value.input_audio.data) };
	}
	if (
		isRecord(value.source) &&
		value.source.type === "base64" &&
		typeof value.source.data === "string"
	) {
		return {
			type: value.type === "image" ? "image" : "file",
			...(typeof value.source.media_type === "string"
				? { mimeType: value.source.media_type }
				: {}),
			...describeBase64(value.source.data),
		};
	}
	if (
		isRecord(value.source) &&
		value.source.type === "url" &&
		typeof value.source.url === "string"
	) {
		return {
			type: value.type === "image" ? "image" : "file",
			...describeRemoteUrl(value.source.url),
		};
	}
	return null;
}

/**
 * Tool-call arguments and string tool results may be JSON text: scrub the
 * parsed structure when it is one, otherwise scrub the string itself.
 */
function scrubJsonText(text: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		// Plain text or a partial call: scrub it as one string.
		parsed = undefined;
	}
	const scrubbed =
		parsed !== null && typeof parsed === "object"
			? scrubNestedMedia(parsed)
			: scrubNestedMedia(text);
	if (typeof scrubbed === "string") {
		return scrubbed;
	}
	return JSON.stringify(scrubbed);
}

/**
 * A remote media URL without credentials, query or fragment (signed URLs carry
 * tokens there), plus a hash of the full URL to match it against a report.
 */
function describeRemoteUrl(url: string): { url?: string; urlSha256: string } {
	const urlSha256 = sha256(Buffer.from(url, "utf8"));
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		// Not a parseable URL: keep only its hash.
		return { urlSha256 };
	}
	// Other schemes (an unrecognised inline `data:` form, `blob:` …) can carry
	// the media itself in their path.
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
		return { urlSha256 };
	}
	return {
		url: `${parsed.origin}${parsed.pathname}`.slice(0, MAX_URL_LENGTH),
		urlSha256,
	};
}

export type FlaggedPayloadEndpoint =
	"chat" | "speech" | "videos" | "embeddings";

/** Where the filtered request came from; recorded with a preserved payload. */
export interface FlaggedPayloadOrigin {
	endpoint: FlaggedPayloadEndpoint;
	model: string | null;
	/** An org or key zero-data-retention policy is active for the request. */
	zeroDataRetention: boolean;
}

const MAX_URL_LENGTH = 2048;
// Room for the payload's JSON envelope around the messages.
const PAYLOAD_ENVELOPE_BYTES = 256;

/**
 * Groups of a deciding verdict whose payload is preserved: the configured
 * groups, narrowed to `csam` under zero data retention, the only
 * legal-preservation case. Blocked or not; the plan already excludes
 * Enterprise organizations.
 */
export function getPreservedFlaggedGroups(
	plan: Pick<
		TieredContentFilterPlan,
		"preserveFlaggedPayloads" | "preserveFlaggedGroups"
	>,
	evaluation: Pick<
		GatewayContentFilterEvaluation,
		"violation" | "matchedGroups"
	>,
	zeroDataRetention: boolean,
): ContentFilterBlockGroup[] {
	if (!plan.preserveFlaggedPayloads || !evaluation.violation) {
		return [];
	}
	const preserved: readonly ContentFilterBlockGroup[] = zeroDataRetention
		? plan.preserveFlaggedGroups.filter((group) =>
				(
					FLAGGED_PAYLOAD_ZDR_GROUPS as readonly ContentFilterBlockGroup[]
				).includes(group),
			)
		: plan.preserveFlaggedGroups;
	return (evaluation.matchedGroups ?? []).filter((group) =>
		preserved.includes(group),
	);
}

export function sha256(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** MD5 of image bytes, for hash lists that only carry MD5. */
export function md5(bytes: Buffer): string {
	return createHash("md5").update(bytes).digest("hex");
}

/** Hash and size of a base64 payload; the bytes themselves are discarded. */
function describeBase64(data: string): { sha256: string; bytes: number } {
	const bytes = Buffer.from(data, "base64");
	return { sha256: sha256(bytes), bytes: bytes.length };
}

// URL schemes are case-insensitive.
const DATA_URL = /^\s*data:([^;,]*)((?:;[^;,]*)*),/i;

function describeImageUrl(url: string): FlaggedPayloadImage {
	const match = DATA_URL.exec(url);
	if (!match) {
		return { type: "image", ...describeRemoteUrl(url) };
	}
	const body = url.slice(match[0].length);
	// A percent-encoded (non-base64) data URL is hashed as sent.
	const bytes = match[2].toLowerCase().includes(";base64")
		? Buffer.from(body, "base64")
		: Buffer.from(body, "utf8");
	return {
		type: "image",
		sha256: sha256(bytes),
		bytes: bytes.length,
		...(match[1] ? { mimeType: match[1] } : {}),
	};
}

// Long unbroken base64 inside tool payloads (e.g. an Anthropic image block in
// a tool result) is media, not text.
const BASE64_RUN = /^[A-Za-z0-9+/_-]+={0,2}$/;
const MIN_BASE64_MEDIA_LENGTH = 512;
const MAX_SCRUB_DEPTH = 32;

/**
 * Tool inputs, results and call arguments are free-form JSON that can embed
 * media. Replace media blocks, data URLs and long base64 strings, at any
 * depth, with their hash and size.
 */
export function scrubNestedMedia(value: unknown, depth = 0): unknown {
	if (typeof value === "string") {
		if (DATA_URL.test(value)) {
			const { sha256: hash, bytes, mimeType } = describeImageUrl(value);
			return { type: "media", sha256: hash, bytes, mimeType };
		}
		if (value.length >= MIN_BASE64_MEDIA_LENGTH && BASE64_RUN.test(value)) {
			return { type: "media", ...describeBase64(value) };
		}
		return value;
	}
	if (depth >= MAX_SCRUB_DEPTH || value === null || typeof value !== "object") {
		return depth >= MAX_SCRUB_DEPTH ? "[nested too deep]" : value;
	}
	if (Array.isArray(value)) {
		return value.map((entry) => scrubNestedMedia(entry, depth + 1));
	}
	const media = isRecord(value) ? describeMediaBlock(value) : null;
	if (media) {
		return media;
	}
	return Object.fromEntries(
		Object.entries(value).map(([key, entry]) => [
			key,
			scrubNestedMedia(entry, depth + 1),
		]),
	);
}

function describePart(part: MessageContent): FlaggedPayloadPart {
	switch (part.type) {
		case "text":
			return { type: "text", text: part.text };
		case "image_url":
			return describeImageUrl(part.image_url.url);
		case "image":
			return {
				type: "image",
				mimeType: part.source.media_type,
				...describeBase64(part.source.data),
			};
		case "input_audio":
			return {
				type: "audio",
				mimeType: `audio/${part.input_audio.format}`,
				...describeBase64(part.input_audio.data),
			};
		case "file":
			return {
				type: "file",
				...(part.file.filename ? { filename: part.file.filename } : {}),
				...(part.file.file_id ? { fileId: part.file.file_id } : {}),
				...(part.file.file_data
					? describeImageUrlBytes(part.file.file_data)
					: {}),
			};
		case "tool_use":
			return {
				type: "tool_use",
				name: part.name,
				input: scrubNestedMedia(part.input),
			};
		case "tool_result":
			return {
				type: "tool_result",
				content:
					typeof part.content === "string"
						? scrubJsonText(part.content)
						: scrubNestedMedia(part.content),
			};
		default:
			return {
				type: "other",
				originalType: String((part as { type: unknown }).type),
			};
	}
}

/** File data arrives as a data URL or bare base64. */
function describeImageUrlBytes(data: string) {
	const {
		sha256: hash,
		bytes,
		mimeType,
	} = describeImageUrl(DATA_URL.test(data) ? data : `data:;base64,${data}`);
	return { sha256: hash, bytes, ...(mimeType ? { mimeType } : {}) };
}

function describeMessage(message: BaseMessage): FlaggedPayloadMessage {
	return {
		role: message.role,
		...(message.name ? { name: message.name } : {}),
		content:
			typeof message.content === "string"
				? message.role === "tool"
					? scrubJsonText(message.content)
					: message.content
				: (message.content ?? []).map(describePart),
		...(message.tool_calls?.length
			? {
					toolCalls: message.tool_calls.map((call) => ({
						name: call.function.name,
						arguments: scrubJsonText(call.function.arguments),
					})),
				}
			: {}),
	};
}

/** Images in the request as sent, including messages dropped to fit the cap. */
function countImages(messages: BaseMessage[]): number {
	return listRequestImages(messages).length;
}

// Remote images of a preserved request are fetched again, detached from it.
const IMAGE_FETCH_TIMEOUT_MS = 15_000;

export type RequestImage =
	| { index: number; url: string }
	| { index: number; base64: string; mimeType: string };

const MAX_NATIVE_BLOCK_DEPTH = 8;

/**
 * An Anthropic image block (`{ type: "image", source }`) with a base64 or
 * URL source, as carried in a message's `anthropic_native_blocks`.
 */
export function nativeImageSource(
	value: unknown,
): { url: string } | { base64: string; mimeType: string } | null {
	if (!isRecord(value) || value.type !== "image" || !isRecord(value.source)) {
		return null;
	}
	const source = value.source;
	if (source.type === "url" && typeof source.url === "string") {
		return { url: source.url };
	}
	if (source.type === "base64" && typeof source.data === "string") {
		return {
			base64: source.data,
			mimeType:
				typeof source.media_type === "string"
					? source.media_type
					: "application/octet-stream",
		};
	}
	return null;
}

function collectNativeImages(
	value: unknown,
	images: RequestImage[],
	depth = 0,
): void {
	if (depth > MAX_NATIVE_BLOCK_DEPTH) {
		return;
	}
	if (Array.isArray(value)) {
		for (const entry of value) {
			collectNativeImages(entry, images, depth + 1);
		}
		return;
	}
	const source = nativeImageSource(value);
	if (source) {
		images.push({ index: images.length, ...source });
		return;
	}
	if (isRecord(value)) {
		for (const entry of Object.values(value)) {
			collectNativeImages(entry, images, depth + 1);
		}
	}
}

/**
 * Image parts of the request, in message order, including images inside a
 * message's Anthropic native blocks (e.g. a tool result), which reach an
 * Anthropic upstream as sent.
 */
export function listRequestImages(messages: BaseMessage[]): RequestImage[] {
	const images: RequestImage[] = [];
	for (const message of messages) {
		if (Array.isArray(message.content)) {
			for (const part of message.content) {
				if (part.type === "image_url") {
					images.push({ index: images.length, url: part.image_url.url });
				} else if (part.type === "image") {
					images.push({
						index: images.length,
						base64: part.source.data,
						mimeType: part.source.media_type,
					});
				}
			}
		}
		if (message.anthropic_native_blocks?.length) {
			collectNativeImages(message.anthropic_native_blocks, images);
		}
	}
	return images;
}

export async function loadImageBytes(
	image: RequestImage,
	signal: AbortSignal,
): Promise<{ bytes: Buffer; mimeType?: string }> {
	if ("base64" in image) {
		return {
			bytes: Buffer.from(image.base64, "base64"),
			mimeType: image.mimeType,
		};
	}
	// Data URLs are decoded in place, with no network signal (a stalled
	// remote image must not fail them); remote URLs go through the SSRF guard.
	const { data, mimeType } = await processImageUrl(
		image.url,
		process.env.NODE_ENV === "production",
		20,
		null,
		/^data:/i.test(image.url) ? undefined : signal,
	);
	return { bytes: Buffer.from(data, "base64"), mimeType };
}

// Hashing runs detached but shares the gateway's CPU and libuv thread pool:
// a few payloads at a time, one image each. A backlog drops hash-only work
// first; payloads that keep images get a longer, still bounded, queue.
const MAX_IMAGE_HASHING = 2;
const MAX_IMAGE_HASHING_BACKLOG = 16;
const MAX_IMAGE_KEEPING_BACKLOG = 64;
let activeImageHashing = 0;
const imageHashingQueue: (() => void)[] = [];

async function withImageHashingSlot<T>(
	required: boolean,
	work: () => Promise<T>,
): Promise<T | null> {
	if (activeImageHashing >= MAX_IMAGE_HASHING) {
		const backlog = required
			? MAX_IMAGE_KEEPING_BACKLOG
			: MAX_IMAGE_HASHING_BACKLOG;
		if (imageHashingQueue.length >= backlog) {
			return null;
		}
		// The releasing run hands its slot over without decrementing.
		await new Promise<void>((resolve) => imageHashingQueue.push(resolve));
	} else {
		activeImageHashing++;
	}
	try {
		return await work();
	} finally {
		const next = imageHashingQueue.shift();
		if (next) {
			next();
		} else {
			activeImageHashing--;
		}
	}
}

/**
 * With `hash`, SHA-256, MD5 and PDQ of a flagged request's newest images (up to
 * {@link MAX_FLAGGED_PAYLOAD_IMAGES}), and with `keepBytes` the bytes
 * themselves, up to {@link MAX_FLAGGED_PAYLOAD_IMAGE_BYTES} in total. Images
 * are handled one at a time to bound memory.
 */
export async function hashFlaggedImages(
	messages: BaseMessage[],
	keepBytes: boolean,
	context: Pick<GatewayContentFilterContext, "requestId" | "organizationId">,
	hash = true,
	preloaded?: Map<string, { bytes: Buffer; mimeType?: string }>,
	priority: readonly number[] = [],
): Promise<{
	hashes: FlaggedPayloadImageHash[];
	images: FlaggedPayloadImages["images"];
}> {
	// Images that caused the finding first, then newest first, like the
	// payload itself: the latest turn raised the flag.
	const first = new Set(priority);
	const newest = listRequestImages(messages).reverse();
	const requestImages = [
		...newest.filter((image) => first.has(image.index)),
		...newest.filter((image) => !first.has(image.index)),
	].slice(0, MAX_FLAGGED_PAYLOAD_IMAGES);
	const result = await withImageHashingSlot(
		keepBytes,
		async () =>
			await hashImages(
				requestImages,
				keepBytes,
				hash,
				context,
				AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
				preloaded,
			),
	);
	if (result) {
		return result;
	}
	// The payload is still stored, with image hashes marked skipped.
	logger[keepBytes ? "error" : "warn"](
		"Flagged payload image hashing skipped: busy",
		{
			requestId: context.requestId,
			organizationId: context.organizationId,
			images: requestImages.length,
			keepBytes,
		},
	);
	return {
		hashes: requestImages.map((image) => ({
			index: image.index,
			stored: false,
			error: "skipped_busy",
		})),
		images: [],
	};
}

async function hashImages(
	requestImages: RequestImage[],
	keepBytes: boolean,
	hash: boolean,
	context: Pick<GatewayContentFilterContext, "requestId" | "organizationId">,
	signal: AbortSignal,
	preloaded?: Map<string, { bytes: Buffer; mimeType?: string }>,
): Promise<{
	hashes: FlaggedPayloadImageHash[];
	images: FlaggedPayloadImages["images"];
}> {
	const hashes: FlaggedPayloadImageHash[] = [];
	const images: FlaggedPayloadImages["images"] = [];
	let keptBytes = 0;
	for (const image of requestImages) {
		const entry: FlaggedPayloadImageHash = {
			index: image.index,
			stored: false,
			...(hash && "url" in image && !DATA_URL.test(image.url)
				? { urlSha256: sha256(Buffer.from(image.url, "utf8")) }
				: {}),
		};
		hashes.push(entry);
		let loaded: { bytes: Buffer; mimeType?: string };
		try {
			loaded =
				("url" in image ? preloaded?.get(image.url) : undefined) ??
				(await loadImageBytes(image, signal));
		} catch (error) {
			entry.error = "fetch_failed";
			logger.warn("Flagged payload image fetch failed", {
				requestId: context.requestId,
				imageIndex: image.index,
				error: toError(error),
			});
			continue;
		}
		entry.bytes = loaded.bytes.length;
		if (loaded.mimeType) {
			entry.mimeType = loaded.mimeType;
		}
		// Hashing off: the image is never hashed or decoded.
		if (hash) {
			entry.sha256 = sha256(loaded.bytes);
			entry.md5 = md5(loaded.bytes);
			try {
				const pdq = await computeImagePdq(loaded.bytes, { signal });
				entry.pdq = pdq.hash;
				entry.pdqQuality = pdq.quality;
			} catch (error) {
				// No decode slot in time is not a broken image.
				entry.error =
					error instanceof PdqBusyError || signal.aborted
						? "skipped_busy"
						: "decode_failed";
				logger.warn("Flagged payload image decode failed", {
					requestId: context.requestId,
					imageIndex: image.index,
					error: toError(error),
				});
			}
		}
		if (!keepBytes) {
			continue;
		}
		if (keptBytes + loaded.bytes.length > MAX_FLAGGED_PAYLOAD_IMAGE_BYTES) {
			entry.error ??= "over_size_cap";
			continue;
		}
		keptBytes += loaded.bytes.length;
		entry.stored = true;
		images.push({
			index: image.index,
			mimeType: loaded.mimeType ?? "application/octet-stream",
			data: loaded.bytes.toString("base64"),
		});
	}
	return { hashes, images };
}

/**
 * Whether OpenAI moderation scored `sexual/minors` at or above `threshold`
 * on any input, from the deciding check or a shadow. Only OpenAI's scores
 * count: other classifiers either have no calibrated score or fire far too
 * often to bound how many images are kept.
 */
export function detectMinorSignal(
	checks: readonly ContentFilterCheckResult[],
	threshold: number,
): boolean {
	return checks.some((check) =>
		check.results.some((result) => {
			// Text-only classifiers delegate images to OpenAI.
			const fromOpenAI =
				check.classifier === "openai" || result.input_type === "image";
			const score = result.category_scores?.[CONTENT_FILTER_CSAM_CATEGORY];
			return fromOpenAI && typeof score === "number" && score >= threshold;
		}),
	);
}

/**
 * The stored form of a moderated request: text, tool calls and tool results
 * verbatim; images, audio and files as SHA-256, MIME type and size only. Over
 * {@link MAX_FLAGGED_PAYLOAD_BYTES}, the oldest messages are dropped so the
 * latest turn survives; a single oversized message is cut at the byte cap.
 */
export function buildFlaggedPayload(
	messages: BaseMessage[],
	maxBytes = MAX_FLAGGED_PAYLOAD_BYTES,
): { json: string; bytes: number; truncated: boolean; imageCount: number } {
	const budget = maxBytes - PAYLOAD_ENVELOPE_BYTES;
	// Newest first, so media in messages that will be dropped is never decoded.
	const kept: FlaggedPayloadMessage[] = [];
	let total = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const described = describeMessage(messages[i]);
		const size = Buffer.byteLength(JSON.stringify(described)) + 1;
		if (kept.length > 0 && total + size > budget) {
			break;
		}
		total += size;
		kept.unshift(described);
	}
	const payload: FlaggedPayload = {
		version: 1,
		messages: kept,
		droppedMessages: messages.length - kept.length,
	};
	let json = JSON.stringify(payload);
	const truncated = payload.droppedMessages > 0 || total > budget;
	if (total > budget) {
		// Only the newest message is kept and it alone is over the cap: keep its
		// leading bytes as text, shrinking until escaping fits too.
		const serialized = Buffer.from(JSON.stringify(kept[0]));
		for (let cut = budget; ; cut = Math.floor(cut * 0.8)) {
			json = JSON.stringify({
				...payload,
				messages: [
					{
						role: kept[0].role,
						content: serialized.subarray(0, cut).toString("utf8"),
					},
				],
			} satisfies FlaggedPayload);
			if (Buffer.byteLength(json) <= maxBytes || cut === 0) {
				break;
			}
		}
	}
	return {
		json,
		bytes: Buffer.byteLength(json),
		truncated,
		imageCount: countImages(messages),
	};
}

export interface FlaggedVideo extends Pick<
	FlaggedPayloadImageHash,
	"sha256" | "md5" | "urlSha256" | "mimeType" | "bytes" | "error"
> {
	/** Position among the request's videos, as in the finding's categories. */
	index: number;
	/** The file, when it is kept; the caller applies the size cap. */
	data?: Buffer;
}

export interface StoreFlaggedPayloadOptions {
	/** What flagged it: a tiered plan, or another detector in its shape. */
	plan: Pick<
		TieredContentFilterPlan,
		"provider" | "tier" | "level" | "hashFlaggedPayloadImages"
	> & {
		classifier: string;
	};
	evaluation: Pick<
		GatewayContentFilterEvaluation,
		| "action"
		| "matchedCategories"
		| "categoryScores"
		| "matchedInputTypes"
		| "categoryInputTypes"
	>;
	messages: BaseMessage[];
	context: GatewayContentFilterContext;
	origin: FlaggedPayloadOrigin;
	groups: ContentFilterBlockGroup[];
	/** Keep the image bytes, encrypted, not only their hashes. */
	keepImages?: boolean;
	/** Remote images already downloaded, by URL; used instead of a refetch. */
	preloadedImages?: Map<string, { bytes: Buffer; mimeType?: string }>;
	/** Image indices that caused the finding; kept before the newest others. */
	priorityImageIndices?: readonly number[];
	/** Videos that caused the finding, listed after the images. */
	videos?: readonly FlaggedVideo[];
	now?: Date;
}

export async function storeFlaggedPayload(
	options: StoreFlaggedPayloadOptions,
): Promise<string> {
	const { plan, evaluation, context, origin } = options;
	const now = options.now ?? new Date();
	const id = shortid();
	const payload = buildFlaggedPayload(options.messages);
	const keepImages = options.keepImages === true;
	const hashPayloadImages = plan.hashFlaggedPayloadImages === true;
	// With hashing and image keeping both off, no image is fetched at all.
	const { hashes, images } =
		payload.imageCount > 0 && (keepImages || hashPayloadImages)
			? await hashFlaggedImages(
					options.messages,
					keepImages,
					context,
					hashPayloadImages,
					options.preloadedImages,
					options.priorityImageIndices,
				)
			: { hashes: [], images: [] };
	for (const { index: videoIndex, data, ...video } of options.videos ?? []) {
		const index = payload.imageCount + videoIndex;
		hashes.push({ index, media: "video", ...video, stored: Boolean(data) });
		if (data) {
			images.push({
				index,
				mimeType: video.mimeType ?? "application/octet-stream",
				data: data.toString("base64"),
			});
		}
	}
	await db.insert(tables.contentFilterFlaggedPayload).values({
		id,
		createdAt: now,
		requestId: toIndexedText(context.requestId),
		organizationId: context.organizationId,
		projectId: context.projectId,
		apiKeyId: context.apiKeyId,
		endpoint: origin.endpoint,
		provider: plan.provider,
		model: origin.model,
		classifier: plan.classifier,
		tier: plan.tier,
		level: plan.level,
		action: evaluation.action === "blocked" ? "blocked" : "logged",
		matchedGroups: options.groups,
		matchedCategories: evaluation.matchedCategories ?? [],
		categoryScores: evaluation.categoryScores ?? {},
		matchedInputTypes: evaluation.matchedInputTypes ?? null,
		categoryInputTypes: evaluation.categoryInputTypes ?? null,
		payloadCiphertext: encryptFlaggedPayload(
			payload.json,
			id,
			context.organizationId,
		),
		payloadBytes: payload.bytes,
		payloadTruncated: payload.truncated,
		imageCount: payload.imageCount,
		imageHashes: hashes.length > 0 ? hashes : null,
		imagesCiphertext:
			images.length > 0
				? encryptFlaggedPayloadImages(
						JSON.stringify({
							version: 1,
							images,
						} satisfies FlaggedPayloadImages),
						id,
						context.organizationId,
					)
				: null,
		expiresAt: getFlaggedPayloadExpiry(now),
	});
	return id;
}

/**
 * Preserve the request when the deciding verdict matched a preserved group,
 * or, with its images, when it carries images and OpenAI scored it at the
 * minor-signal threshold. A fallback verdict is preserved under the same rules,
 * marked in `classifier`. Runs detached from the request (tracked for graceful
 * shutdown); a failure is logged and never affects the response.
 */
export function preserveFlaggedContentFilterPayload(
	options: Omit<
		StoreFlaggedPayloadOptions,
		"plan" | "evaluation" | "groups" | "keepImages"
	> & {
		plan: TieredContentFilterPlan;
		evaluation: GatewayContentFilterEvaluation;
		/** Every classifier result of the request, shadows included. */
		checks: readonly ContentFilterCheckResult[];
	},
): void {
	// EU mode never stores content, flagged or not.
	if (isEuGatewayMode()) {
		return;
	}
	const { plan, checks, ...storeOptions } = options;
	const groups = getPreservedFlaggedGroups(
		plan,
		options.evaluation,
		options.origin.zeroDataRetention,
	);
	// A request with images that OpenAI scores at the minor-signal threshold
	// keeps its images: a benign image with a sexualizing prompt about a minor
	// is reportable, and only the bytes show what was asked of it. It counts as `csam`, so it is
	// kept under zero data retention too; Enterprise stays excluded.
	const keepImages =
		plan.preserveFlaggedPayloads &&
		plan.preserveFlaggedImages &&
		countImages(options.messages) > 0 &&
		detectMinorSignal(checks, plan.preserveImagesMinorsThreshold);
	if (keepImages && !groups.includes("csam")) {
		groups.push("csam");
	}
	const store = (payload: PreservedPayload) =>
		storeInBackground({ ...storeOptions, ...payload });
	const { fallback } = options.evaluation;
	const fallbackGroups =
		fallback?.classifier === undefined
			? []
			: getPreservedFlaggedGroups(
					plan,
					fallback,
					options.origin.zeroDataRetention,
				);
	if (fallback?.classifier === undefined || fallbackGroups.length === 0) {
		if (groups.length > 0) {
			store({ plan, evaluation: options.evaluation, groups, keepImages });
		}
		return;
	}
	const fallbackPayload = {
		plan: {
			...plan,
			classifier: toFallbackPayloadClassifier(fallback.classifier),
		},
		evaluation: {
			action: fallback.action,
			matchedCategories: fallback.matchedCategories,
			categoryScores: fallback.categoryScores,
			// The fallback only ever reads the text verdict.
			matchedInputTypes: ["text" as const],
			categoryInputTypes: Object.fromEntries(
				fallback.matchedCategories.map((category) => [
					category,
					["text" as const],
				]),
			),
		},
	};
	if (!options.evaluation.violation) {
		// One row: the deciding verdict flagged nothing of its own.
		store({
			...fallbackPayload,
			groups: [...new Set([...fallbackGroups, ...groups])],
			keepImages,
		});
		return;
	}
	// The deciding classifier flagged an image: its row stays as it is.
	if (groups.length > 0) {
		store({ plan, evaluation: options.evaluation, groups, keepImages });
	}
	store({ ...fallbackPayload, groups: fallbackGroups, keepImages: false });
}

type PreservedPayload = Pick<
	StoreFlaggedPayloadOptions,
	"plan" | "evaluation" | "groups"
> & { keepImages: boolean };

function storeInBackground(
	options: Omit<StoreFlaggedPayloadOptions, "keepImages"> & PreservedPayload,
): void {
	const { groups, keepImages } = options;
	void trackPendingWork(
		Promise.resolve()
			.then(async () => await storeFlaggedPayload(options))
			.then((id) => {
				logger.info("gateway_content_filter_payload_preserved", {
					requestId: options.context.requestId,
					organizationId: options.context.organizationId,
					flaggedPayloadId: id,
					groups,
					keepImages,
				});
			})
			.catch((error: unknown) => {
				logger.error(
					"Failed to preserve flagged content filter payload",
					toError(error),
					{
						requestId: options.context.requestId,
						organizationId: options.context.organizationId,
						groups,
					},
				);
			}),
	);
}
