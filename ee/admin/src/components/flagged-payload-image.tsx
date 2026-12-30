"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";

// Only raster formats are rendered; anything else (e.g. SVG) stays hidden.
const RENDERABLE_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
]);
const PLAYABLE_TYPES = new Set(["video/mp4", "video/webm", "video/quicktime"]);

/**
 * One preserved image or video, fetched only on an explicit click: every fetch is a
 * separate audited request, and nothing is cached.
 */
export function FlaggedPayloadImage({
	id,
	index,
	media = "image",
}: {
	id: string;
	index: number;
	media?: "image" | "video";
}) {
	const $api = useApi();
	const [visible, setVisible] = useState(false);
	const mutation = $api.useMutation(
		"get",
		"/admin/content-filter/flagged-payloads/{id}/images/{index}",
		{ meta: { inlineError: true } },
	);
	const image = visible ? mutation.data : undefined;

	if (image) {
		return (
			<div className="flex flex-col items-start gap-2 font-sans">
				{RENDERABLE_TYPES.has(image.mimeType) ? (
					<img
						src={`data:${image.mimeType};base64,${image.data}`}
						alt={`Preserved image ${index}`}
						className="max-h-[480px] max-w-full rounded-md border"
						referrerPolicy="no-referrer"
					/>
				) : PLAYABLE_TYPES.has(image.mimeType) ? (
					<video
						src={`data:${image.mimeType};base64,${image.data}`}
						aria-label={`Preserved video ${index}`}
						className="max-h-[480px] max-w-full rounded-md border"
						controls
						muted
						preload="metadata"
					/>
				) : (
					<p className="text-xs text-muted-foreground">
						{image.mimeType} is not rendered.
					</p>
				)}
				<Button
					type="button"
					variant="outline"
					size="sm"
					onClick={() => setVisible(false)}
				>
					Hide
				</Button>
			</div>
		);
	}
	return (
		<div className="flex flex-col items-start gap-1 font-sans">
			<Button
				type="button"
				variant="destructive"
				size="sm"
				disabled={mutation.isPending}
				onClick={() => {
					setVisible(true);
					mutation.mutate({ params: { path: { id, index } } });
				}}
			>
				{mutation.isPending ? "Loading…" : `Reveal ${media} (audited)`}
			</Button>
			{mutation.isError ? (
				<p className="text-xs text-destructive">
					{apiErrorMessage(mutation.error, `Failed to load the ${media}`)}
				</p>
			) : null}
		</div>
	);
}
