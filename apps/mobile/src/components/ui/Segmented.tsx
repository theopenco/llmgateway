import { Pressable, StyleSheet, Text, View } from "react-native";

import { colors, usePalette } from "@/lib/colors";
import { haptic } from "@/lib/haptics";
import { radius } from "@/lib/theme";

import { Icon } from "./Icon";

import type { IconName } from "./Icon";

export function Segmented<T extends string>({
	label,
	value,
	options,
	onChange,
	disabled,
}: {
	label: string;
	value: T;
	options: readonly {
		value: T;
		label: string;
		icon?: IconName;
		accessibilityLabel?: string;
		testID?: string;
	}[];
	onChange: (value: T) => void;
	disabled?: boolean;
}) {
	const palette = usePalette();
	return (
		<View
			role="radiogroup"
			accessibilityLabel={label}
			style={{
				flexDirection: "row",
				padding: 3,
				gap: 2,
				borderRadius: radius.pill,
				backgroundColor: colors.surface,
				opacity: disabled ? 0.5 : 1,
			}}
		>
			{options.map((option) => {
				const active = option.value === value;
				return (
					<Pressable
						key={option.value}
						testID={option.testID}
						role="radio"
						accessibilityLabel={option.accessibilityLabel ?? option.label}
						accessibilityState={{ checked: active, disabled: !!disabled }}
						disabled={disabled}
						onPress={() => {
							if (!active) {
								haptic("selection");
								onChange(option.value);
							}
						}}
						style={{
							flex: 1,
							flexDirection: "row",
							gap: 6,
							minHeight: 38,
							paddingHorizontal: 10,
							alignItems: "center",
							justifyContent: "center",
							borderRadius: radius.pill,
							backgroundColor: active ? colors.panel : "transparent",
							borderWidth: StyleSheet.hairlineWidth,
							borderColor: active ? palette.subtle : "transparent",
						}}
					>
						{option.icon && (
							<Icon
								name={option.icon}
								size={15}
								color={active ? "text" : "muted"}
								weight="medium"
							/>
						)}
						<Text
							numberOfLines={1}
							adjustsFontSizeToFit
							minimumFontScale={0.6}
							maxFontSizeMultiplier={1.7}
							style={{
								color: active ? colors.text : colors.muted,
								fontSize: 14.5,
								fontWeight: active ? "600" : "500",
							}}
						>
							{option.label}
						</Text>
					</Pressable>
				);
			})}
		</View>
	);
}
