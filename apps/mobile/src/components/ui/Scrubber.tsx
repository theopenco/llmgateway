import { useState } from "react";
import { View } from "react-native";

import { colors } from "@/lib/colors";

import type { GestureResponderEvent } from "react-native";

/** A track to drag through playback. Shares run from 0 to 1. */
export function Scrubber({
	label,
	value,
	valueText,
	disabled = false,
	live = false,
	onSeek,
	onStep,
}: {
	label: string;
	value: number;
	/** What VoiceOver reads for the position. */
	valueText: string;
	disabled?: boolean;
	/** Follows the finger instead of waiting for it to lift. */
	live?: boolean;
	onSeek: (share: number) => void;
	/** A VoiceOver swipe up or down. */
	onStep: (direction: 1 | -1) => void;
}) {
	const [width, setWidth] = useState(0);
	const [dragged, setDragged] = useState<number>();
	const at = ({ nativeEvent }: GestureResponderEvent) =>
		width > 0 ? Math.max(0, Math.min(1, nativeEvent.locationX / width)) : 0;
	const drag = (event: GestureResponderEvent) => {
		const share = at(event);
		setDragged(share);
		if (live) {
			onSeek(share);
		}
	};
	const shown = Math.max(0, Math.min(1, dragged ?? value));
	return (
		<View
			accessible
			accessibilityRole="adjustable"
			accessibilityLabel={label}
			accessibilityValue={{ text: valueText }}
			accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
			onAccessibilityAction={({ nativeEvent }) =>
				onStep(nativeEvent.actionName === "increment" ? 1 : -1)
			}
			onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
			onStartShouldSetResponder={() => !disabled}
			onMoveShouldSetResponder={() => !disabled}
			onResponderTerminationRequest={() => false}
			onResponderGrant={drag}
			onResponderMove={drag}
			onResponderRelease={(event) => {
				setDragged(undefined);
				onSeek(at(event));
			}}
			onResponderTerminate={() => setDragged(undefined)}
			style={{ height: 30, justifyContent: "center" }}
		>
			<View
				pointerEvents="none"
				style={{ height: 5, borderRadius: 3, backgroundColor: colors.subtle }}
			>
				<View
					style={{
						height: 5,
						borderRadius: 3,
						width: `${shown * 100}%`,
						backgroundColor: colors.goldFill,
					}}
				/>
			</View>
			<View
				pointerEvents="none"
				style={{
					position: "absolute",
					left: `${shown * 100}%`,
					marginLeft: -7,
					width: 14,
					height: 14,
					borderRadius: 7,
					backgroundColor: colors.goldFill,
				}}
			/>
		</View>
	);
}
