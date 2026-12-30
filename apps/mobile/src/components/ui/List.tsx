import { Children, Fragment, isValidElement } from "react";
import { Pressable, StyleSheet, Switch, Text, View } from "react-native";

import { colors, usePalette } from "@/lib/colors";
import { radius } from "@/lib/theme";

import { Icon } from "./Icon";
import { styles } from "./styles";

import type { IconName } from "./Icon";
import type { ColorName } from "@/lib/colors";
import type { PropsWithChildren, ReactNode } from "react";

export function SectionTitle({
	title,
	action,
}: {
	title: string;
	action?: ReactNode;
}) {
	return (
		<View
			style={[styles.row, { justifyContent: "space-between", minHeight: 28 }]}
		>
			<Text role="heading" style={[styles.heading, { flexShrink: 1 }]}>
				{title}
			</Text>
			{action}
		</View>
	);
}

/** Rows grouped in one inset card, divided by hairlines. */
export function ListSection({
	title,
	footer,
	children,
}: PropsWithChildren<{ title?: string; footer?: string }>) {
	const palette = usePalette();
	const rows = Children.toArray(children);
	return (
		<View style={{ gap: 8 }}>
			{!!title && (
				<Text role="heading" style={[styles.eyebrow, { paddingHorizontal: 4 }]}>
					{title}
				</Text>
			)}
			<View
				style={{
					borderRadius: radius.large,
					borderCurve: "continuous",
					overflow: "hidden",
					backgroundColor: colors.panel,
					borderWidth: StyleSheet.hairlineWidth,
					borderColor: palette.subtle,
				}}
			>
				{rows.map((row, index) => (
					<Fragment key={isValidElement(row) ? row.key : index}>
						{index > 0 && (
							<View
								style={{
									height: StyleSheet.hairlineWidth,
									marginLeft: 16,
									backgroundColor: palette.subtle,
								}}
							/>
						)}
						{row}
					</Fragment>
				))}
			</View>
			{!!footer && (
				<Text style={[styles.caption, { paddingHorizontal: 4 }]}>{footer}</Text>
			)}
		</View>
	);
}

function RowFace({
	title,
	subtitle,
	icon,
	leading,
	value,
	trailing,
	chevron,
	tint = "text",
}: {
	title: string;
	subtitle?: string;
	icon?: IconName;
	leading?: ReactNode;
	value?: string;
	trailing?: ReactNode;
	chevron?: boolean;
	tint?: ColorName;
}) {
	return (
		<>
			{leading ??
				(icon && (
					<View
						style={{
							width: 32,
							height: 32,
							borderRadius: 10,
							borderCurve: "continuous",
							alignItems: "center",
							justifyContent: "center",
							backgroundColor: colors.surface,
						}}
					>
						<Icon
							name={icon}
							size={18}
							color={tint === "text" ? "gold" : tint}
							weight="medium"
						/>
					</View>
				))}
			<View style={{ flex: 1, gap: 2 }}>
				<Text
					style={{
						fontSize: 16,
						lineHeight: 21,
						fontWeight: "500",
						color: colors[tint],
					}}
				>
					{title}
				</Text>
				{!!subtitle && <Text style={styles.muted}>{subtitle}</Text>}
			</View>
			{!!value && (
				<Text numberOfLines={1} style={[styles.muted, { maxWidth: "45%" }]}>
					{value}
				</Text>
			)}
			{trailing}
			{chevron && (
				<Icon name="chevron-right" size={13} color="muted" weight="semibold" />
			)}
		</>
	);
}

const rowStyle = {
	flexDirection: "row",
	alignItems: "center",
	gap: 12,
	minHeight: 54,
	paddingHorizontal: 14,
	paddingVertical: 10,
} as const;

export function ListRow({
	accessibilityLabel,
	onPress,
	disabled,
	chevron = !!onPress,
	...face
}: Parameters<typeof RowFace>[0] & {
	accessibilityLabel?: string;
	onPress?: () => void;
	disabled?: boolean;
}) {
	if (!onPress) {
		return (
			<View style={rowStyle}>
				<RowFace {...face} chevron={chevron} />
			</View>
		);
	}
	return (
		<Pressable
			role="button"
			aria-label={accessibilityLabel ?? face.title}
			aria-disabled={disabled}
			disabled={disabled}
			onPress={onPress}
			style={({ pressed }) => [
				rowStyle,
				{
					backgroundColor: pressed ? colors.surface : "transparent",
					opacity: disabled ? 0.45 : 1,
				},
			]}
		>
			<RowFace {...face} chevron={chevron} />
		</Pressable>
	);
}

export function SwitchRow({
	title,
	subtitle,
	icon,
	value,
	onValueChange,
	disabled,
	accessibilityLabel,
	testID,
}: {
	title: string;
	subtitle?: string;
	icon?: IconName;
	value: boolean;
	onValueChange: (value: boolean) => void;
	disabled?: boolean;
	accessibilityLabel?: string;
	testID?: string;
}) {
	return (
		<View style={rowStyle}>
			<RowFace {...{ title, subtitle, icon }} />
			<Toggle
				{...{ value, onValueChange, disabled, testID }}
				accessibilityLabel={accessibilityLabel ?? title}
			/>
		</View>
	);
}

export function Toggle(props: {
	value: boolean;
	onValueChange: (value: boolean) => void;
	disabled?: boolean;
	accessibilityLabel: string;
	testID?: string;
}) {
	return (
		<Switch
			trackColor={{ false: colors.subtle, true: colors.goldFill }}
			{...props}
		/>
	);
}
