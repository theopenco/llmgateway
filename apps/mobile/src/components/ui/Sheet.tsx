import { Modal, ScrollView, Text, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { ToastHost } from "@/components/Toast";
import { readingWidth } from "@/lib/theme";

import { IconButton } from "./Button";
import { styles } from "./styles";

import type { PropsWithChildren, ReactNode } from "react";

/** A page sheet with a serif title and a close button. */
export function Sheet({
	visible,
	title,
	subtitle,
	onClose,
	closeLabel = "Close",
	closeDisabled,
	actions,
	footer,
	scroll = true,
	children,
}: PropsWithChildren<{
	visible: boolean;
	title: string;
	subtitle?: string;
	onClose: () => void;
	closeLabel?: string;
	closeDisabled?: boolean;
	actions?: ReactNode;
	/** Stays pinned under the scrolling content. */
	footer?: ReactNode;
	scroll?: boolean;
}>) {
	return (
		<Modal
			visible={visible}
			animationType="slide"
			presentationStyle="pageSheet"
			allowSwipeDismissal={!closeDisabled}
			onRequestClose={onClose}
		>
			{visible && (
				<SafeAreaProvider>
					<SafeAreaView style={styles.screen} edges={footer ? ["bottom"] : []}>
						<View
							style={[
								styles.row,
								{
									paddingHorizontal: 20,
									paddingTop: 20,
									paddingBottom: 12,
								},
							]}
						>
							<View style={{ flex: 1, gap: 2 }}>
								<Text role="heading" numberOfLines={2} style={styles.title}>
									{title}
								</Text>
								{!!subtitle && <Text style={styles.muted}>{subtitle}</Text>}
							</View>
							{actions}
							<IconButton
								name="close"
								variant="soft"
								size={36}
								iconSize={15}
								disabled={closeDisabled}
								accessibilityLabel={closeLabel}
								onPress={onClose}
							/>
						</View>
						{scroll ? (
							<ScrollView
								keyboardDismissMode="interactive"
								contentInsetAdjustmentBehavior="automatic"
								automaticallyAdjustKeyboardInsets
								keyboardShouldPersistTaps="handled"
								contentContainerStyle={{
									paddingHorizontal: 20,
									paddingTop: 4,
									paddingBottom: 24,
									gap: 18,
									width: "100%",
									maxWidth: readingWidth,
									alignSelf: "center",
								}}
							>
								{children}
							</ScrollView>
						) : (
							children
						)}
						{footer && (
							<View
								style={{
									paddingHorizontal: 20,
									paddingTop: 10,
									paddingBottom: 12,
									gap: 10,
									width: "100%",
									maxWidth: readingWidth,
									alignSelf: "center",
								}}
							>
								{footer}
							</View>
						)}
					</SafeAreaView>
					<ToastHost />
				</SafeAreaProvider>
			)}
		</Modal>
	);
}
