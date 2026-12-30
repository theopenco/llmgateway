import { useEffect } from "react";
import { View } from "react-native";
import Animated, {
	useAnimatedStyle,
	useReducedMotion,
	useSharedValue,
	withDelay,
	withRepeat,
	withSequence,
	withTiming,
} from "react-native-reanimated";

import { colors } from "@/components/ui";
import { sum } from "@/lib/sum";

function Beat({ index }: { index: number }) {
	const reduced = useReducedMotion();
	const level = useSharedValue(0.3);
	useEffect(() => {
		if (reduced) {
			level.value = 0.8;
			return;
		}
		level.value = withDelay(
			index * 160,
			withRepeat(
				withSequence(
					withTiming(1, { duration: 420 }),
					withTiming(0.3, { duration: 420 }),
				),
				-1,
			),
		);
	}, [index, level, reduced]);
	const style = useAnimatedStyle(() => ({
		opacity: level.value,
		transform: [{ rotate: "45deg" }, { scale: sum(0.7, level.value * 0.3) }],
	}));
	return (
		<Animated.View
			style={[
				{
					width: 9,
					height: 9,
					borderRadius: 2,
					backgroundColor: colors.goldFill,
				},
				style,
			]}
		/>
	);
}

/** Three gold diamonds that pulse while a model works. */
export function Thinking({ label = "Thinking" }: { label?: string }) {
	return (
		<View
			accessible
			aria-label={label}
			style={{
				flexDirection: "row",
				gap: 8,
				paddingVertical: 10,
				paddingHorizontal: 3,
			}}
		>
			{[0, 1, 2].map((index) => (
				<Beat key={index} index={index} />
			))}
		</View>
	);
}
