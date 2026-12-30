import { ActivityIndicator, StyleSheet, Text, View } from "react-native";

import { colors, usePalette } from "@/lib/colors";
import { radius } from "@/lib/theme";

import { Button } from "./Button";
import { Icon } from "./Icon";
import { styles } from "./styles";

import type { IconName } from "./Icon";
import type { ReactNode } from "react";

export function ErrorNotice({
	error,
	onRetry,
	retryLabel = "Try again",
}: {
	error: unknown;
	onRetry?: () => void;
	retryLabel?: string;
}) {
	const palette = usePalette();
	if (!error) {
		return null;
	}
	return (
		<View
			style={{
				flexDirection: "row",
				alignItems: "center",
				flexWrap: "wrap",
				gap: 10,
				paddingHorizontal: 14,
				paddingVertical: 12,
				borderRadius: radius.medium,
				borderCurve: "continuous",
				borderWidth: StyleSheet.hairlineWidth,
				borderColor: palette.error,
				backgroundColor: colors.panel,
			}}
		>
			<Icon name="warning" size={18} color="error" weight="medium" />
			<Text role="alert" selectable style={[styles.error, { flex: 1 }]}>
				{error instanceof Error
					? error.message
					: "Something went wrong. Please try again."}
			</Text>
			{onRetry && (
				<Button title={retryLabel} secondary compact onPress={onRetry} />
			)}
		</View>
	);
}

export function Loading({ label = "Loading" }: { label?: string }) {
	return (
		<ActivityIndicator
			style={{ padding: 24 }}
			color={colors.gold}
			accessibilityLabel={label}
		/>
	);
}

export function EmptyState({
	icon,
	title,
	message,
	action,
}: {
	icon: IconName;
	title: string;
	message: string;
	action?: ReactNode;
}) {
	return (
		<View
			style={{
				alignItems: "center",
				gap: 10,
				paddingVertical: 36,
				paddingHorizontal: 24,
			}}
		>
			<View
				style={{
					width: 60,
					height: 60,
					borderRadius: 30,
					alignItems: "center",
					justifyContent: "center",
					backgroundColor: colors.goldSoft,
					marginBottom: 4,
				}}
			>
				<Icon name={icon} size={26} color="gold" weight="medium" />
			</View>
			<Text style={[styles.heading, { textAlign: "center" }]}>{title}</Text>
			<Text
				style={[
					styles.muted,
					{ textAlign: "center", fontSize: 15, lineHeight: 21, maxWidth: 320 },
				]}
			>
				{message}
			</Text>
			{action && <View style={{ marginTop: 8 }}>{action}</View>}
		</View>
	);
}
