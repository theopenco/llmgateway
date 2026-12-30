import { Text, View } from "react-native";

import { Icon, styles } from "@/components/ui";

/** Stands in for something the person reported and hid. */
export function HiddenNotice({ noun }: { noun: string }) {
	return (
		<View style={[styles.row, { gap: 8, paddingVertical: 6 }]}>
			<Icon name="hidden" size={16} color="muted" />
			<Text style={styles.muted}>You reported and hid this {noun}.</Text>
		</View>
	);
}
