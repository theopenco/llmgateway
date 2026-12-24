import { Image, StyleSheet, Text, View } from "react-native";

import { colors, palettes, usePalette } from "@/lib/colors";
import { familyMarks, markImages, providerMarks } from "@/lib/marks";
import { fonts } from "@/lib/theme";

import { Icon } from "./Icon";

import type { ColorName } from "@/lib/colors";

const loungeMark = require("../../assets/lounge-mark.png") as number;

/** The Lounge seat inside a speech bubble. */
export function LoungeMark({
	size = 28,
	color = "gold",
}: {
	size?: number;
	color?: ColorName;
}) {
	const palette = usePalette();
	return (
		<Image
			source={loungeMark}
			accessible={false}
			style={{ width: size, height: size, tintColor: palette[color] }}
		/>
	);
}

/** The logo of a model's maker or of a provider, on a small tile. */
export function ModelMark({
	family,
	provider,
	auto,
	size = 32,
}: {
	family?: string | null;
	provider?: string;
	auto?: boolean;
	size?: number;
}) {
	const palette = usePalette();
	const key =
		(provider ? providerMarks[provider] : undefined) ??
		(family ? (familyMarks[family] ?? providerMarks[family]) : undefined);
	const mark = key ? markImages[key] : undefined;
	return (
		<View
			accessible={false}
			style={{
				width: size,
				height: size,
				borderRadius: size * 0.3,
				borderCurve: "continuous",
				alignItems: "center",
				justifyContent: "center",
				backgroundColor: auto ? colors.goldSoft : colors.panel,
				borderWidth: StyleSheet.hairlineWidth,
				borderColor: auto ? palette.goldFill : palette.subtle,
			}}
		>
			{auto ? (
				<Icon name="sparkles" size={size * 0.6} color="gold" weight="medium" />
			) : mark ? (
				<Image
					accessible={false}
					source={palette === palettes.dark ? mark.dark : mark.light}
					resizeMode="contain"
					style={{ width: size * 0.62, height: size * 0.62 }}
				/>
			) : (
				<Icon name="diamond" size={size * 0.42} color="muted" />
			)}
		</View>
	);
}

export function Avatar({
	name,
	image,
	size = 44,
}: {
	name?: string | null;
	image?: string | null;
	size?: number;
}) {
	return image ? (
		<Image
			accessible={false}
			source={{ uri: image }}
			accessibilityIgnoresInvertColors
			style={{
				width: size,
				height: size,
				borderRadius: size / 2,
				backgroundColor: colors.surface,
			}}
		/>
	) : (
		<View
			accessible={false}
			style={{
				width: size,
				height: size,
				borderRadius: size / 2,
				backgroundColor: colors.goldSoft,
				alignItems: "center",
				justifyContent: "center",
			}}
		>
			<Text
				allowFontScaling={false}
				style={{
					fontFamily: fonts.display,
					fontSize: size * 0.4,
					color: colors.gold,
				}}
			>
				{(name?.trim() || "L").slice(0, 1).toUpperCase()}
			</Text>
		</View>
	);
}
