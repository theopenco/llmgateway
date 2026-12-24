import { StyleSheet, Text, View } from "react-native";

import { LoungeMark } from "@/components/ui";
import { fonts } from "@/lib/theme";

/** The dark, gold-lined panel that greets people at the door. */
export function Lobby({
	headline,
	message,
	compact = false,
}: {
	headline: string;
	message: string;
	compact?: boolean;
}) {
	return (
		<View
			style={{
				borderRadius: 34,
				borderCurve: "continuous",
				overflow: "hidden",
				backgroundColor: "#0E0C09",
				backgroundImage:
					"radial-gradient(circle at 50% 100%, rgba(212,176,106,0.34) 0%, rgba(212,176,106,0.1) 42%, rgba(14,12,9,0) 72%)",
				padding: 9,
			}}
		>
			<View
				style={{
					borderRadius: 26,
					borderCurve: "continuous",
					borderWidth: StyleSheet.hairlineWidth * 2,
					borderColor: "rgba(212,176,106,0.34)",
					padding: 5,
				}}
			>
				<View
					style={{
						borderRadius: 21,
						borderCurve: "continuous",
						borderWidth: StyleSheet.hairlineWidth,
						borderColor: "rgba(212,176,106,0.2)",
						paddingHorizontal: 22,
						paddingTop: compact ? 22 : 34,
						paddingBottom: compact ? 22 : 32,
						gap: 12,
					}}
				>
					<LoungeMark size={compact ? 34 : 46} color="goldFill" />
					<Text
						role="heading"
						maxFontSizeMultiplier={1.4}
						style={{
							fontFamily: fonts.display,
							fontSize: compact ? 28 : 37,
							lineHeight: compact ? 34 : 43,
							letterSpacing: -0.6,
							color: "#FBF7EE",
						}}
					>
						{headline}
					</Text>
					<Text
						maxFontSizeMultiplier={1.6}
						style={{
							fontSize: 16,
							lineHeight: 23,
							color: "rgba(251,247,238,0.7)",
						}}
					>
						{message}
					</Text>
				</View>
			</View>
		</View>
	);
}
