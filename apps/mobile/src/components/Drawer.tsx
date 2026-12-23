import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, View, useWindowDimensions } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
	interpolate,
	useAnimatedStyle,
	useSharedValue,
	withSpring,
	withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import { colors, usePalette } from "@/lib/colors";
import { sum } from "@/lib/sum";
import { splitViewWidth } from "@/lib/theme";

import type { ReactNode } from "react";

const spring = { damping: 28, stiffness: 260, mass: 0.9 };

/** A sidebar that slides over the content, or stays beside it on wide windows. */
export function Drawer({
	open,
	onOpenChange,
	swipeToOpen,
	sidebar,
	children,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Whether a swipe from the left edge opens it here. */
	swipeToOpen: boolean;
	sidebar: ReactNode;
	children: ReactNode;
}) {
	const palette = usePalette();
	const { width } = useWindowDimensions();
	const split = width >= splitViewWidth;
	const panel = split ? 330 : Math.min(width * 0.87, 370);
	const progress = useSharedValue(open ? 1 : 0);
	const start = useSharedValue(0);
	const [mounted, setMounted] = useState(open);
	const openRef = useRef(open);
	openRef.current = open;
	const putAway = () => {
		if (!openRef.current) {
			setMounted(false);
		}
	};
	useEffect(() => {
		if (open) {
			setMounted(true);
			progress.value = withSpring(1, spring);
		} else {
			progress.value = withTiming(0, { duration: 210 }, (finished) => {
				if (finished) {
					scheduleOnRN(putAway);
				}
			});
		}
	}, [open, progress]);
	const settle = (velocity: number) => {
		"worklet";
		const opens =
			Math.abs(velocity) > 500 ? velocity > 0 : progress.value > 0.5;
		progress.value = withSpring(opens ? 1 : 0, spring, (finished) => {
			if (finished && !opens) {
				scheduleOnRN(putAway);
			}
		});
		scheduleOnRN(onOpenChange, opens);
	};
	const drag = (gesture: ReturnType<typeof Gesture.Pan>) =>
		gesture
			.onStart(() => {
				"worklet";
				start.value = progress.value;
			})
			.onUpdate((event) => {
				"worklet";
				progress.value = Math.max(
					0,
					Math.min(1, sum(start.value, event.translationX / panel)),
				);
			})
			.onEnd((event) => {
				"worklet";
				settle(event.velocityX);
			});
	const edge = drag(
		Gesture.Pan()
			.withTestId("drawer-edge")
			.enabled(!split && swipeToOpen && !open)
			.hitSlop({ left: 0, width: 28 })
			.activeOffsetX(12)
			.failOffsetY([-14, 14])
			// Drawn ahead of the swipe, and put away when the touch was not one.
			.onBegin(() => scheduleOnRN(setMounted, true))
			.onFinalize((_event, swiped) => {
				if (!swiped) {
					scheduleOnRN(putAway);
				}
			}),
	);
	const close = drag(
		Gesture.Pan()
			.enabled(!split && open)
			.activeOffsetX([-12, 9999])
			.failOffsetY([-14, 14]),
	);
	const panelStyle = useAnimatedStyle(() => ({
		transform: [{ translateX: (progress.value - 1) * panel }],
	}));
	const scrimStyle = useAnimatedStyle(() => ({
		opacity: interpolate(progress.value, [0, 1], [0, 0.42]),
	}));
	const contentStyle = useAnimatedStyle(() => ({
		transform: [{ translateX: progress.value * (split ? 0 : 36) }],
	}));
	return (
		<View
			style={{
				flex: 1,
				flexDirection: "row",
				backgroundColor: colors.background,
			}}
		>
			{split && (
				<View
					style={{
						width: panel,
						borderRightWidth: StyleSheet.hairlineWidth,
						borderRightColor: palette.subtle,
					}}
				>
					{sidebar}
				</View>
			)}
			<View style={{ flex: 1, overflow: "hidden" }}>
				<GestureDetector gesture={edge}>
					<Animated.View
						accessibilityElementsHidden={!split && open}
						style={[{ flex: 1 }, contentStyle]}
					>
						{children}
					</Animated.View>
				</GestureDetector>
				{!split && (open || mounted) && (
					<GestureDetector gesture={close}>
						<View
							testID="drawer-overlay"
							pointerEvents={open ? "auto" : "none"}
							style={StyleSheet.absoluteFill}
							accessibilityViewIsModal={open}
						>
							<Animated.View
								style={[
									StyleSheet.absoluteFill,
									{ backgroundColor: "#000000" },
									scrimStyle,
								]}
							>
								<Pressable
									testID="drawer-scrim"
									accessible={false}
									style={{ flex: 1 }}
									onPress={() => onOpenChange(false)}
								/>
							</Animated.View>
							<Animated.View
								style={[
									{
										width: panel,
										height: "100%",
										backgroundColor: colors.background,
										borderRightWidth: StyleSheet.hairlineWidth,
										borderRightColor: palette.subtle,
									},
									panelStyle,
								]}
							>
								{sidebar}
							</Animated.View>
						</View>
					</GestureDetector>
				)}
			</View>
		</View>
	);
}
