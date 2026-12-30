import { useMutation } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
	Image,
	Modal,
	ScrollView,
	Text,
	View,
	useWindowDimensions,
} from "react-native";
import { Pressable } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { GeneratedImageView } from "@/components/GeneratedImageView";
import { ReportSheet } from "@/components/ReportSheet";
import { toast, ToastHost } from "@/components/Toast";
import { ErrorNotice, Icon, Menu, styles } from "@/components/ui";
import { exportImage, inlineImage, isSvg } from "@/lib/export-image";

import type { ReportSubject } from "@/api/reports";
import type { MenuAction } from "@/components/ui";
import type { IconName } from "@/components/ui";
import type { ExportTarget } from "@/lib/export-file";

export interface ViewerImage {
	url: string;
	label: string;
	report?: ReportSubject;
}

function Round({
	icon,
	label,
	onPress,
}: {
	icon: IconName;
	label: string;
	onPress?: () => void;
}) {
	const face = (
		<View
			style={{
				width: 44,
				height: 44,
				borderRadius: 22,
				alignItems: "center",
				justifyContent: "center",
				backgroundColor: "rgba(255,255,255,0.16)",
			}}
		>
			<Icon name={icon} size={19} color="goldFill" weight="semibold" />
		</View>
	);
	return onPress ? (
		<Pressable
			role="button"
			aria-label={label}
			onPress={onPress}
			style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
		>
			{face}
		</Pressable>
	) : (
		face
	);
}

/** Full-screen pictures with pinch to zoom, saving, and sharing. */
export function ImageViewer({
	images,
	index,
	onClose,
	onHidden,
	actions = [],
}: {
	images: ViewerImage[];
	/** The picture to open on, or undefined while closed. */
	index?: number;
	onClose: () => void;
	onHidden?: () => void;
	/** Extra actions for the picture on screen. */
	actions?: ((position: number) => MenuAction | false | undefined)[];
}) {
	const { width, height } = useWindowDimensions();
	const [position, setPosition] = useState<number>();
	const [reporting, setReporting] = useState<ReportSubject>();
	const save = useMutation({
		mutationFn: async (target: ExportTarget) => {
			const image = inlineImage(images[position ?? index ?? 0].url);
			if (!image) {
				throw new Error("This picture cannot be saved.");
			}
			if ((await exportImage(image, target)) && target !== "share") {
				toast(target === "photos" ? "Saved to Photos" : "Saved to Files");
			}
		},
	});
	const close = () => {
		save.reset();
		onClose();
	};
	useEffect(() => {
		if (index === undefined) {
			setPosition(undefined);
		}
	}, [index]);
	const current = Math.min(position ?? index ?? 0, images.length - 1);
	const shown = images[current];
	const stage = height * 0.72;
	return (
		<Modal
			visible={index !== undefined}
			animationType="fade"
			presentationStyle="overFullScreen"
			transparent
			onRequestClose={close}
		>
			{index !== undefined && shown && (
				<SafeAreaProvider>
					<SafeAreaView style={{ flex: 1, backgroundColor: "#0B0A09" }}>
						<View
							style={[
								styles.row,
								{ paddingHorizontal: 14, paddingVertical: 8 },
							]}
						>
							<Round icon="close" label="Close picture" onPress={close} />
							<Text
								numberOfLines={1}
								style={{
									flex: 1,
									textAlign: "center",
									color: "#ABA499",
									fontSize: 14,
									fontWeight: "600",
								}}
							>
								{images.length > 1
									? `${current + 1} of ${images.length}`
									: shown.label}
							</Text>
							<Menu
								label="Picture options"
								actions={[
									!isSvg({
										mediaType: inlineImage(shown.url)?.mediaType ?? "",
									}) && {
										title: "Save to Photos",
										icon: "photos",
										section: "save",
										onPress: () => save.mutate("photos"),
									},
									{
										title: "Save to Files",
										icon: "folder",
										section: "save",
										onPress: () => save.mutate("files"),
									},
									{
										title: "Share",
										icon: "share",
										section: "save",
										onPress: () => save.mutate("share"),
									},
									...actions.map((action) => action(current)),
									shown.report && {
										title: "Report",
										icon: "flag",
										section: "report",
										destructive: true,
										onPress: () => setReporting(shown.report),
									},
								]}
							>
								<Round icon="more" label="Picture options" />
							</Menu>
						</View>
						<ScrollView
							testID="picture-pager"
							horizontal
							pagingEnabled
							showsHorizontalScrollIndicator={false}
							contentOffset={{ x: current * width, y: 0 }}
							onMomentumScrollEnd={({ nativeEvent }) =>
								setPosition(Math.round(nativeEvent.contentOffset.x / width))
							}
							style={{ flex: 1 }}
						>
							{images.map((image, at) => {
								const inline = inlineImage(image.url);
								return (
									<ScrollView
										key={at}
										maximumZoomScale={4}
										minimumZoomScale={1}
										centerContent
										showsHorizontalScrollIndicator={false}
										showsVerticalScrollIndicator={false}
										style={{ width }}
										contentContainerStyle={{
											width,
											minHeight: stage,
											justifyContent: "center",
										}}
									>
										{inline && isSvg(inline) ? (
											<GeneratedImageView image={inline} label={image.label} />
										) : (
											<Image
												accessibilityLabel={image.label}
												source={{ uri: image.url }}
												resizeMode="contain"
												style={{ width, height: stage }}
											/>
										)}
									</ScrollView>
								);
							})}
						</ScrollView>
						<View style={{ paddingHorizontal: 16, paddingBottom: 8 }}>
							<ErrorNotice error={save.error} />
						</View>
					</SafeAreaView>
					<ToastHost />
					<ReportSheet
						subject={reporting}
						onClose={() => setReporting(undefined)}
						onHidden={() => {
							close();
							onHidden?.();
						}}
					/>
				</SafeAreaProvider>
			)}
		</Modal>
	);
}
