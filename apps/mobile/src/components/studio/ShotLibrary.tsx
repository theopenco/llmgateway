import { useMutation } from "@tanstack/react-query";
import { Image, ScrollView, StyleSheet, Text, View } from "react-native";

import {
	Chip,
	colors,
	ErrorNotice,
	SectionTitle,
	styles,
} from "@/components/ui";
import { blobBase64 } from "@/lib/blob";
import { usePalette } from "@/lib/colors";
import { radius } from "@/lib/theme";

import { animeShots } from "@llmgateway/shared/video-generation-config";

import type { Attachment } from "@/api/chat-messages";
import type { AnimeShot } from "@llmgateway/shared/video-generation-config";

const artwork: Record<AnimeShot["id"], number> = {
	coast: require("../../assets/shots/coast.jpg") as number,
	signal: require("../../assets/shots/signal.jpg") as number,
	lanterns: require("../../assets/shots/lanterns.jpg") as number,
};

async function firstFrame(shot: AnimeShot): Promise<Attachment> {
	const source = Image.resolveAssetSource(artwork[shot.id]);
	if (!source) {
		throw new Error("Could not load this frame. Use the script instead.");
	}
	const response = await fetch(source.uri);
	return {
		id: `shot-${shot.id}`,
		name: `${shot.title}.jpg`,
		mediaType: "image/jpeg",
		url: `data:image/jpeg;base64,${await blobBase64(await response.blob())}`,
	};
}

/** Drawn scenes with a ready script, and a first frame where it fits. */
export function ShotLibrary({
	chosen,
	canAddFrame,
	disabled,
	onUse,
}: {
	chosen?: string;
	canAddFrame: boolean;
	disabled?: boolean;
	onUse: (shot: AnimeShot, frame?: Attachment) => void;
}) {
	const palette = usePalette();
	const useFrame = useMutation({
		mutationFn: async (shot: AnimeShot) => onUse(shot, await firstFrame(shot)),
	});
	return (
		<View style={{ gap: 12 }}>
			<SectionTitle title="Shot library" />
			<ErrorNotice error={useFrame.error} />
			<ScrollView
				horizontal
				showsHorizontalScrollIndicator={false}
				decelerationRate="fast"
				snapToInterval={272}
				style={{ marginHorizontal: -18 }}
				contentContainerStyle={{ gap: 12, paddingHorizontal: 18 }}
			>
				{animeShots.map((shot) => (
					<View
						key={shot.id}
						style={{
							width: 260,
							borderRadius: radius.large,
							borderCurve: "continuous",
							overflow: "hidden",
							backgroundColor: colors.panel,
							borderWidth: StyleSheet.hairlineWidth,
							borderColor:
								chosen === shot.id ? palette.goldFill : palette.subtle,
						}}
					>
						<Image
							source={artwork[shot.id]}
							accessible={false}
							style={{ width: "100%", height: 146 }}
						/>
						<View style={{ padding: 14, gap: 4 }}>
							<Text style={styles.label}>{shot.title}</Text>
							<Text style={styles.caption}>{shot.camera}</Text>
							<Text
								numberOfLines={3}
								style={[styles.muted, { marginTop: 4, minHeight: 60 }]}
							>
								{shot.setting}
							</Text>
							<View style={[styles.wrap, { marginTop: 8 }]}>
								<Chip
									title="Use script"
									accessibilityLabel={`Use the script of ${shot.title}`}
									selected={chosen === shot.id}
									disabled={disabled}
									onPress={() => onUse(shot)}
								/>
								{canAddFrame && (
									<Chip
										icon="image"
										title="With frame"
										accessibilityLabel={`Use ${shot.title} with its first frame`}
										disabled={disabled || useFrame.isPending}
										onPress={() => useFrame.mutate(shot)}
									/>
								)}
							</View>
						</View>
					</View>
				))}
			</ScrollView>
		</View>
	);
}
