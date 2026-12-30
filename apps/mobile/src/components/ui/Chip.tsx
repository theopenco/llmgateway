import { Pressable, StyleSheet, Text, View } from "react-native";

import { colors, usePalette } from "@/lib/colors";
import { radius } from "@/lib/theme";

import { Icon } from "./Icon";
import { Menu } from "./Menu";

import type { IconName } from "./Icon";
import type { MenuAction } from "./Menu";
import type { ReactNode } from "react";

function ChipFace({
	title,
	icon,
	leading,
	selected,
	chevron,
	disabled,
}: {
	title: string;
	icon?: IconName;
	leading?: ReactNode;
	selected?: boolean;
	chevron?: boolean;
	disabled?: boolean;
}) {
	const palette = usePalette();
	const color = selected ? "gold" : "text";
	return (
		<View
			style={{
				flexDirection: "row",
				alignItems: "center",
				gap: 6,
				minHeight: 36,
				paddingHorizontal: 12,
				borderRadius: radius.pill,
				backgroundColor: selected ? colors.goldSoft : colors.surface,
				borderWidth: StyleSheet.hairlineWidth,
				borderColor: selected ? palette.goldFill : palette.subtle,
				opacity: disabled ? 0.45 : 1,
			}}
		>
			{leading}
			{icon && <Icon name={icon} size={15} color={color} weight="medium" />}
			<Text
				numberOfLines={1}
				style={{
					color: colors[color],
					fontSize: 14,
					fontWeight: "500",
					maxWidth: 190,
				}}
			>
				{title}
			</Text>
			{chevron && (
				<Icon
					name="chevron-up-down"
					size={11}
					color="muted"
					weight="semibold"
				/>
			)}
		</View>
	);
}

/** A tappable pill: a filter, a suggestion, or an on/off option. */
export function Chip({
	title,
	accessibilityLabel,
	icon,
	leading,
	selected,
	disabled,
	onPress,
}: {
	title: string;
	accessibilityLabel?: string;
	icon?: IconName;
	leading?: ReactNode;
	selected?: boolean;
	disabled?: boolean;
	onPress: () => void;
}) {
	return (
		<Pressable
			role="button"
			aria-label={accessibilityLabel ?? title}
			aria-selected={selected}
			aria-disabled={disabled}
			disabled={disabled}
			hitSlop={4}
			onPress={onPress}
			style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
		>
			<ChipFace {...{ title, icon, leading, selected, disabled }} />
		</Pressable>
	);
}

/** A pill that opens a system menu of choices. */
export function MenuChip({
	label,
	value,
	icon,
	leading,
	selected,
	disabled,
	actions,
	menuTitle,
}: {
	label: string;
	value: string;
	icon?: IconName;
	leading?: ReactNode;
	selected?: boolean;
	disabled?: boolean;
	actions: (MenuAction | false | undefined)[];
	menuTitle?: string;
}) {
	return (
		<Menu
			label={label}
			value={value}
			title={menuTitle ?? label}
			actions={actions}
			disabled={disabled}
		>
			<ChipFace
				{...{ title: value, icon, leading, selected, disabled }}
				chevron
			/>
		</Menu>
	);
}

/** A pill that opens a system menu with one choice per option. */
export function ChoiceChip<T extends string>({
	label,
	value,
	options,
	onChange,
	format = (option) => option,
	describe,
	icon,
	leading,
	selected,
	disabled,
}: {
	label: string;
	value: T;
	options: readonly T[];
	onChange: (value: T) => void;
	format?: (value: T) => string;
	/** A second line for each choice in the menu. */
	describe?: (value: T) => string | undefined;
	icon?: IconName;
	leading?: ReactNode;
	selected?: boolean;
	disabled?: boolean;
}) {
	return (
		<MenuChip
			{...{ label, icon, leading, selected, disabled }}
			value={format(value)}
			actions={options.map((option) => ({
				title: format(option),
				subtitle: describe?.(option),
				checked: option === value,
				onPress: () => onChange(option),
			}))}
		/>
	);
}
