import { StyleSheet } from "react-native";

import { colors } from "@/lib/colors";
import { fonts, radius } from "@/lib/theme";

export const styles = StyleSheet.create({
	screen: { flex: 1, backgroundColor: colors.background },
	content: { padding: 20, gap: 20, flexGrow: 1 },
	display: {
		fontFamily: fonts.display,
		fontSize: 34,
		lineHeight: 40,
		color: colors.text,
		letterSpacing: -0.6,
	},
	title: {
		fontFamily: fonts.display,
		fontSize: 27,
		lineHeight: 33,
		color: colors.text,
		letterSpacing: -0.4,
	},
	heading: {
		fontFamily: fonts.display,
		fontSize: 20,
		lineHeight: 26,
		color: colors.text,
		letterSpacing: -0.2,
	},
	label: {
		fontSize: 16,
		lineHeight: 22,
		fontWeight: "600",
		color: colors.text,
	},
	body: { fontSize: 16, lineHeight: 24, color: colors.text },
	muted: { fontSize: 14, lineHeight: 20, color: colors.muted },
	caption: { fontSize: 12.5, lineHeight: 17, color: colors.muted },
	eyebrow: {
		fontSize: 11.5,
		lineHeight: 16,
		letterSpacing: 1.3,
		fontWeight: "600",
		color: colors.gold,
		textTransform: "uppercase",
	},
	card: {
		padding: 16,
		borderRadius: radius.large,
		borderCurve: "continuous",
		backgroundColor: colors.panel,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: colors.subtle,
		gap: 10,
	},
	row: { flexDirection: "row", alignItems: "center", gap: 12 },
	wrap: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
	error: { color: colors.error, fontSize: 15, lineHeight: 21, flexShrink: 1 },
});
