import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import Animated, { FadeInDown } from "react-native-reanimated";

import { colors, Icon, styles } from "@/components/ui";
import { usePalette } from "@/lib/colors";
import { pickIdeas } from "@/lib/suggestions";
import { radius } from "@/lib/theme";

/** Three ready-made prompts, with a way to see others. */
export function IdeaList({
	ideas,
	onIdea,
	disabled,
}: {
	ideas: readonly string[];
	onIdea: (idea: string) => void;
	disabled?: boolean;
}) {
	const palette = usePalette();
	const [seed, setSeed] = useState(() => Math.floor(Date.now() / 60_000));
	return (
		<View style={{ gap: 12 }}>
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
				{pickIdeas(ideas, 3, seed).map((idea, index) => (
					<Animated.View
						key={idea}
						entering={FadeInDown.duration(240).delay(index * 45)}
					>
						<Pressable
							role="button"
							aria-label={idea}
							aria-disabled={disabled}
							disabled={disabled}
							onPress={() => onIdea(idea)}
							style={({ pressed }) => ({
								flexDirection: "row",
								alignItems: "center",
								gap: 12,
								minHeight: 54,
								paddingHorizontal: 16,
								paddingVertical: 10,
								borderTopWidth: index ? StyleSheet.hairlineWidth : 0,
								borderTopColor: palette.subtle,
								backgroundColor: pressed ? colors.surface : "transparent",
							})}
						>
							<Text
								numberOfLines={3}
								style={[
									styles.body,
									{ flex: 1, fontSize: 15.5, lineHeight: 21 },
								]}
							>
								{idea}
							</Text>
							<Icon name="arrow-up" size={14} color="muted" weight="semibold" />
						</Pressable>
					</Animated.View>
				))}
			</View>
			<Pressable
				role="button"
				aria-label="More ideas"
				hitSlop={8}
				onPress={() => setSeed((value) => value + 1)}
				style={({ pressed }) => [
					styles.row,
					{
						alignSelf: "center",
						gap: 6,
						minHeight: 32,
						opacity: pressed ? 0.6 : 1,
					},
				]}
			>
				<Icon name="retry" size={14} color="muted" weight="semibold" />
				<Text style={styles.muted}>More ideas</Text>
			</Pressable>
		</View>
	);
}
