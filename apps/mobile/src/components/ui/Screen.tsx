import { ScrollView, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { readingWidth } from "@/lib/theme";

import { styles } from "./styles";

import type { PropsWithChildren, ReactNode } from "react";
import type { StyleProp, ViewStyle } from "react-native";

export function Screen({
	children,
	fullScreen = false,
	contentStyle,
	footer,
	width = readingWidth,
}: PropsWithChildren<{
	fullScreen?: boolean;
	contentStyle?: StyleProp<ViewStyle>;
	/** Stays in view under the scrolling content. */
	footer?: ReactNode;
	width?: number;
}>) {
	return (
		<SafeAreaView
			style={styles.screen}
			edges={[
				...(fullScreen ? (["top"] as const) : []),
				...(footer ? (["bottom"] as const) : []),
			]}
		>
			<ScrollView
				keyboardDismissMode="interactive"
				automaticallyAdjustKeyboardInsets
				contentInsetAdjustmentBehavior="automatic"
				keyboardShouldPersistTaps="handled"
				contentContainerStyle={[
					styles.content,
					{
						width: "100%",
						maxWidth: width,
						alignSelf: "center",
						paddingBottom: 32,
					},
					contentStyle,
				]}
			>
				{children}
			</ScrollView>
			{!!footer && (
				<View
					style={{
						gap: 6,
						paddingHorizontal: 20,
						paddingTop: 10,
						paddingBottom: 6,
						width: "100%",
						maxWidth: width,
						alignSelf: "center",
					}}
				>
					{footer}
				</View>
			)}
		</SafeAreaView>
	);
}

export function Card({
	children,
	style,
}: PropsWithChildren<{ style?: StyleProp<ViewStyle> }>) {
	return <View style={[styles.card, style]}>{children}</View>;
}
