import { View } from "react-native";

import { colors } from "@/lib/colors";

import type { ColorName } from "@/lib/colors";

/** A thin progress or level bar. `value` runs from 0 to 1. */
export function Meter({
	label,
	value,
	color = "goldFill",
	height = 6,
}: {
	label: string;
	value: number;
	color?: ColorName;
	height?: number;
}) {
	const share = Math.max(0, Math.min(1, value));
	return (
		<View
			accessible
			accessibilityLabel={label}
			accessibilityRole="progressbar"
			accessibilityValue={{ min: 0, max: 100, now: Math.round(share * 100) }}
			style={{
				height,
				borderRadius: height / 2,
				backgroundColor: colors.subtle,
				overflow: "hidden",
			}}
		>
			<View
				style={{
					height,
					borderRadius: height / 2,
					backgroundColor: colors[color],
					width: `${share * 100}%`,
				}}
			/>
		</View>
	);
}
