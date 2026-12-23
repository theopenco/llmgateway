import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { savedError } from "@/api/errors";
import { GeneratedImageView } from "@/components/GeneratedImageView";
import { ImageViewer } from "@/components/ImageViewer";
import { ResultHeading, ResultPlaceholder } from "@/components/studio/Studio";
import { toast } from "@/components/Toast";
import { Chip, ErrorNotice, styles } from "@/components/ui";
import { exportImage, isSvg } from "@/lib/export-image";

import type { GeneratedImage, ImageResult } from "@/api/images";

export interface PictureResult extends ImageResult {
	/** How many pictures are still being drawn. */
	pending?: number;
}

function shape(size?: string) {
	const [width, height] = (size ?? "").split("x").map(Number);
	return width && height ? width / height : 1;
}

/** Pictures by model, with a full-screen viewer behind each one. */
export function PictureResults({
	prompt,
	results,
	reference,
	busy,
	onEdit,
	onReuse,
	onHidden,
}: {
	prompt: string;
	results: PictureResult[];
	/** Identifies the generation when something is reported. */
	reference: string;
	busy: boolean;
	onEdit: (image: GeneratedImage) => void;
	onReuse: () => void;
	/** The picture was reported and should leave the screen. */
	onHidden: () => void;
}) {
	const [open, setOpen] = useState<number>();
	const all = results.flatMap((result) =>
		result.images.map((image) => ({ image, model: result.modelName })),
	);
	const drawing = results.some((result) => result.pending);
	const pictures = all.filter(({ image }) => !isSvg(image));
	const save = useMutation({
		mutationFn: async () => {
			for (const { image } of pictures) {
				await exportImage(image, "photos");
			}
		},
		onSuccess: () => toast("Saved to Photos"),
	});
	let position = 0;
	return (
		<View style={{ gap: 18 }}>
			{results.map((result, modelIndex) => {
				const total = result.pending ?? result.images.length;
				const first = position;
				position += result.images.length;
				return (
					<View key={modelIndex} style={{ gap: 10 }}>
						<ResultHeading model={result.modelId} />
						<ErrorNotice error={savedError(result.error)} />
						<View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
							{result.pending
								? Array.from({ length: result.pending }, (_, index) => (
										<View
											key={index}
											style={{ width: total > 1 ? "48.7%" : "100%" }}
										>
											<ResultPlaceholder
												label="Creating your picture"
												aspectRatio={shape(result.imageSize)}
											/>
										</View>
									))
								: result.images.map((image, index) => (
										<Pressable
											key={index}
											role="button"
											aria-label={`Open picture ${modelIndex + 1}.${index + 1}`}
											onPress={() => setOpen(first + index)}
											style={({ pressed }) => ({
												width: total > 1 ? "48.7%" : "100%",
												opacity: pressed ? 0.8 : 1,
											})}
										>
											<GeneratedImageView
												image={image}
												label={`Picture ${modelIndex + 1}.${index + 1}`}
												aspectRatio={shape(result.imageSize)}
											/>
										</Pressable>
									))}
						</View>
					</View>
				);
			})}
			{!drawing && (
				<View style={styles.wrap}>
					{pictures.length > 0 && (
						<Chip
							icon="download"
							title={pictures.length > 1 ? "Save all" : "Save to Photos"}
							disabled={save.isPending}
							onPress={() => save.mutate()}
						/>
					)}
					{pictures.length === 1 && (
						<Chip
							icon="edit"
							title="Edit this picture"
							disabled={busy}
							onPress={() => onEdit(pictures[0].image)}
						/>
					)}
					<Chip
						icon="retry"
						title="Use these words again"
						disabled={busy}
						onPress={onReuse}
					/>
				</View>
			)}
			<ErrorNotice error={save.error} />
			<ImageViewer
				index={open}
				images={all.map(({ image, model }, index) => ({
					url: `data:${image.mediaType};base64,${image.base64}`,
					label: prompt,
					report: {
						kind: "image",
						name: model,
						reference,
						excerpt: `Picture ${index + 1}. Prompt: ${prompt}`,
					},
				}))}
				onClose={() => setOpen(undefined)}
				onHidden={onHidden}
				actions={[
					(index) =>
						!busy &&
						!isSvg(all[index].image) && {
							title: "Edit this picture",
							icon: "edit",
							onPress: () => {
								setOpen(undefined);
								onEdit(all[index].image);
							},
						},
				]}
			/>
		</View>
	);
}
