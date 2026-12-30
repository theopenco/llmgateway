import { ActivityIndicator, Pressable, StyleSheet, Text } from "react-native";

import { colors, usePalette } from "@/lib/colors";
import { radius } from "@/lib/theme";

import { Icon } from "./Icon";

import type { IconName } from "./Icon";
import type { ColorName } from "@/lib/colors";
import type { StyleProp, ViewStyle } from "react-native";

export function IconButton({
	name,
	accessibilityLabel,
	onPress,
	size = 44,
	iconSize = 22,
	variant = "plain",
	color,
	selected,
	disabled = false,
	busy = false,
	style,
}: {
	name: IconName;
	accessibilityLabel: string;
	onPress: () => void;
	size?: number;
	iconSize?: number;
	variant?: "plain" | "filled" | "soft" | "gold";
	color?: ColorName;
	selected?: boolean;
	disabled?: boolean;
	busy?: boolean;
	style?: StyleProp<ViewStyle>;
}) {
	const tint =
		color ??
		(variant === "filled" ? "ink" : variant === "gold" ? "onGold" : "text");
	return (
		<Pressable
			role="button"
			aria-label={accessibilityLabel}
			aria-disabled={disabled || busy}
			aria-selected={selected}
			disabled={disabled || busy}
			onPress={onPress}
			hitSlop={Math.max(0, (44 - size) / 2)}
			style={({ pressed }) => [
				{
					width: size,
					height: size,
					borderRadius: size / 2,
					alignItems: "center",
					justifyContent: "center",
					backgroundColor:
						variant === "filled"
							? colors.accent
							: variant === "gold"
								? colors.goldFill
								: variant === "soft" || pressed
									? colors.surface
									: "transparent",
					opacity: disabled || busy ? 0.4 : pressed ? 0.7 : 1,
				},
				style,
			]}
		>
			{busy ? (
				<ActivityIndicator color={colors[tint]} />
			) : (
				<Icon
					name={name}
					size={iconSize}
					color={tint}
					weight={variant === "plain" ? "regular" : "semibold"}
				/>
			)}
		</Pressable>
	);
}

export function Button({
	title,
	accessibilityLabel,
	onPress,
	icon,
	secondary = false,
	quiet = false,
	gold = false,
	destructive = false,
	compact = false,
	busy = false,
	disabled = false,
	style,
}: {
	title: string;
	accessibilityLabel?: string;
	onPress: () => void;
	icon?: IconName;
	secondary?: boolean;
	quiet?: boolean;
	gold?: boolean;
	destructive?: boolean;
	compact?: boolean;
	busy?: boolean;
	disabled?: boolean;
	style?: StyleProp<ViewStyle>;
}) {
	const palette = usePalette();
	const tint: ColorName = destructive
		? "error"
		: secondary || quiet
			? "text"
			: gold
				? "onGold"
				: "ink";
	return (
		<Pressable
			role="button"
			aria-label={accessibilityLabel ?? title}
			aria-disabled={disabled || busy}
			disabled={disabled || busy}
			onPress={onPress}
			style={({ pressed }) => [
				{
					flexDirection: "row",
					gap: 8,
					minHeight: compact ? 38 : 50,
					paddingHorizontal: compact ? 14 : 20,
					paddingVertical: compact ? 8 : 13,
					borderRadius: radius.pill,
					alignItems: "center",
					justifyContent: "center",
					backgroundColor: quiet
						? pressed
							? colors.surface
							: "transparent"
						: secondary || destructive
							? colors.panel
							: gold
								? colors.goldFill
								: colors.accent,
					borderWidth:
						(secondary || destructive) && !quiet ? StyleSheet.hairlineWidth : 0,
					borderColor: palette.subtle,
					opacity: disabled || busy ? 0.45 : pressed ? 0.75 : 1,
				},
				style,
			]}
		>
			{busy ? (
				<ActivityIndicator color={colors[tint]} />
			) : (
				<>
					{icon && (
						<Icon
							name={icon}
							size={compact ? 16 : 18}
							color={tint}
							weight="semibold"
						/>
					)}
					<Text
						style={{
							color: colors[tint],
							fontWeight: "600",
							fontSize: compact ? 14 : 16,
							textAlign: "center",
							flexShrink: 1,
						}}
					>
						{title}
					</Text>
				</>
			)}
		</Pressable>
	);
}
