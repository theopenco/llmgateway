import { createServerApiClient } from "@/lib/server-api";
import { inspectShareImage } from "@/lib/share-image";
import { isStoredImagePart } from "@/lib/stored-parts";

import { isProviderUrlGuardEnabled } from "@llmgateway/shared";
import {
	socialCard,
	ogSize,
	ogContentType,
} from "@llmgateway/shared/social-card";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

import type { paths } from "@/lib/api/v1";

export const size = ogSize;
export const contentType = ogContentType;
export const alt = "A shared chat in Lounge";

const SHARE_IMAGE_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
]);
const INLINE_IMAGE_RE = /^data:image\/(png|jpeg|webp|gif);base64,/;
const MAX_SHARE_IMAGE_BYTES = 8 * 1024 * 1024;
const SHARE_IMAGE_TIMEOUT_MS = 5_000;

type SharedChatResponse =
	paths["/public/chats/share/{shareId}"]["get"]["responses"]["200"]["content"]["application/json"];
type SharedMessage = SharedChatResponse["share"]["messages"][number];

interface OgImageProps {
	params: Promise<{ shareId: string }>;
}

interface SharePreview {
	title: string;
	prompt: string;
	response: string;
	model: string;
	imageUrl: string | null;
}

function flatten(text: string | null | undefined): string {
	if (!text) {
		return "";
	}
	return text.replace(/\s+/g, " ").trim();
}

function clip(text: string, max: number): string {
	if (text.length <= max) {
		return text;
	}
	return `${text.slice(0, max - 1).trimEnd()}…`;
}

function pickPromptAndResponse(messages: SharedMessage[]): {
	prompt: string;
	response: string;
} {
	const userMessage = messages.find((m) => m.role === "user");
	const assistantMessage = messages.find((m) => m.role === "assistant");
	return {
		prompt: flatten(userMessage?.content),
		response: flatten(assistantMessage?.content),
	};
}

function extractImageUrl(images: string | null): string | null {
	if (!images) {
		return null;
	}

	try {
		const parsedImages = JSON.parse(images) as unknown;
		if (!Array.isArray(parsedImages)) {
			return null;
		}

		for (const image of parsedImages.filter(isStoredImagePart)) {
			const url = image.image_url?.url;
			if (url) {
				return url;
			}
		}
	} catch {
		return null;
	}

	return null;
}

function pickShareImage(messages: SharedMessage[]): string | null {
	const assistantImage = messages
		.filter((message) => message.role === "assistant")
		.map((message) => extractImageUrl(message.images))
		.find((url): url is string => Boolean(url));

	if (assistantImage) {
		return assistantImage;
	}

	return (
		messages
			.map((message) => extractImageUrl(message.images))
			.find((url): url is string => Boolean(url)) ?? null
	);
}

function getPreview(data: SharedChatResponse | null): SharePreview {
	const title = clip(flatten(data?.share.title) || "Shared chat", 72);
	const { prompt, response } = data
		? pickPromptAndResponse(data.share.messages)
		: { prompt: "", response: "" };
	const imageUrl = data ? pickShareImage(data.share.messages) : null;

	return {
		title,
		prompt: clip(prompt || title, imageUrl ? 112 : 136),
		response: clip(response, imageUrl ? 118 : 170),
		model: clip(flatten(data?.share.model), 34),
		imageUrl,
	};
}

export default async function ShareOgImage({ params }: OgImageProps) {
	const headers = {
		"Content-Type": contentType,
		"Cache-Control": "no-store",
		"X-Robots-Tag": "noindex, nofollow",
	};
	try {
		const { shareId } = await params;
		const client = await createServerApiClient();
		const { data } = await client.GET("/public/chats/share/{shareId}", {
			params: { path: { shareId } },
			cache: "no-store",
		});
		const preview = getPreview(data ?? null);
		const imageUrl = preview.imageUrl
			? await loadShareImage(preview.imageUrl)
			: null;

		return new Response(await renderPreview(preview, imageUrl), { headers });
	} catch (error) {
		console.error("Error generating share OpenGraph image:", error);
		const fallback = await socialCard({
			brand: "lounge",
			title: "Shared chat",
			eyebrow: "Lounge",
		});
		return new Response(fallback.body, { headers });
	}
}
// Re-encodes the bytes under the type they actually are, or drops them when
// their header is malformed or too large to decode (see inspectShareImage).
function toSafeDataUrl(bytes: Buffer): string | null {
	const info = inspectShareImage(bytes);
	return info
		? `data:${info.mediaType};base64,${bytes.toString("base64")}`
		: null;
}

// Rendering is awaited so a failure falls back instead of resetting the
// connection mid-stream. An image the renderer still rejects degrades to the
// text card rather than the generic error card.
async function renderPreview(
	preview: SharePreview,
	imageUrl: string | null,
): Promise<ArrayBuffer> {
	const render = async (src?: string) => {
		const card = await socialCard({
			brand: "lounge",
			title: preview.prompt,
			eyebrow: preview.model || "Shared chat",
			detail: preview.response ? (
				<div
					style={{
						display: "block",
						lineClamp: 2,
						wordBreak: "break-word",
						fontSize: 26,
						lineHeight: 1.28,
					}}
				>
					{preview.response}
				</div>
			) : undefined,
			visual: src ? (
				<div
					style={{
						display: "flex",
						borderRadius: 36,
						overflow: "hidden",
						width: 468,
						height: 468,
					}}
				>
					<img
						src={src}
						style={{ objectFit: "cover" }}
						width={468}
						height={468}
						alt=""
					/>
				</div>
			) : undefined,
		});
		return await card.arrayBuffer();
	};
	if (imageUrl) {
		try {
			return await render(imageUrl);
		} catch (error) {
			console.warn(
				"Share OpenGraph image rejected the shared image:",
				error instanceof Error ? error.message : String(error),
			);
		}
	}
	return await render();
}
// Share snapshots carry client-supplied image URLs, and the renderer would
// fetch an <img src> from this server. Only an inline image or a guarded
// download reaches it; anything else falls back to the text card.
async function loadShareImage(url: string): Promise<string | null> {
	if (url.startsWith("data:")) {
		const prefix = INLINE_IMAGE_RE.exec(url)?.[0];
		if (!prefix || url.length > MAX_SHARE_IMAGE_BYTES * 2) {
			return null;
		}
		return toSafeDataUrl(Buffer.from(url.slice(prefix.length), "base64"));
	}

	try {
		const init = {
			redirect: "error" as const,
			signal: AbortSignal.timeout(SHARE_IMAGE_TIMEOUT_MS),
		};
		const response = isProviderUrlGuardEnabled()
			? await fetchSafeUserUrl(url, init)
			: await fetch(url, init);
		const mediaType = response.headers
			.get("content-type")
			?.split(";")[0]
			.trim()
			.toLowerCase();
		if (!response.ok || !mediaType || !SHARE_IMAGE_TYPES.has(mediaType)) {
			await response.body?.cancel();
			return null;
		}

		const reader = response.body?.getReader();
		if (!reader) {
			return null;
		}
		const chunks: Uint8Array[] = [];
		let total = 0;
		while (true) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			total += value.byteLength;
			if (total > MAX_SHARE_IMAGE_BYTES) {
				await reader.cancel();
				return null;
			}
			chunks.push(value);
		}
		return toSafeDataUrl(Buffer.concat(chunks));
	} catch {
		return null;
	}
}
