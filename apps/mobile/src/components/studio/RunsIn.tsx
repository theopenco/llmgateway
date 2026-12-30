import { Text, View } from "react-native";

import { Icon, styles } from "@/components/ui";

/** Names the workspace a call uses when that is not the open one. */
export function RunsIn({ workspace }: { workspace?: string }) {
	if (!workspace) {
		return null;
	}
	return (
		<View style={[styles.row, { gap: 6, justifyContent: "center" }]}>
			<Icon name="building" size={13} color="muted" weight="medium" />
			<Text style={styles.caption}>Runs in {workspace}</Text>
		</View>
	);
}
