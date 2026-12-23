import { useEffect, useSyncExternalStore } from "react";
import { AccessibilityInfo, StyleSheet, Text, View } from "react-native";
import Animated, { FadeInUp, FadeOutUp } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Icon } from "@/components/ui/Icon";
import { colors, usePalette } from "@/lib/colors";
import { haptic } from "@/lib/haptics";
import { radius } from "@/lib/theme";

import type { IconName } from "@/components/ui/Icon";
import type { Haptic } from "@/lib/haptics";

interface Message {
	id: number;
	title: string;
	icon: IconName;
}

let current: Message | undefined;
let sequence = 0;
const listeners = new Set<() => void>();

function set(message: Message | undefined) {
	current = message;
	for (const listener of listeners) {
		listener();
	}
}

/** Shows a short confirmation at the top of the screen. */
export function toast(
	title: string,
	icon: IconName = "check-circle",
	feedback: Haptic = "success",
) {
	haptic(feedback);
	AccessibilityInfo.announceForAccessibility(title);
	set({ id: ++sequence, title, icon });
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function ToastHost() {
	const message = useSyncExternalStore(subscribe, () => current);
	const insets = useSafeAreaInsets();
	const palette = usePalette();
	useEffect(() => {
		if (!message) {
			return;
		}
		const timer = setTimeout(
			() => {
				if (current?.id === message.id) {
					set(undefined);
				}
			},
			// Long enough to read, however long the note is.
			Math.max(3000, message.title.length * 80),
		);
		return () => clearTimeout(timer);
	}, [message]);
	if (!message) {
		return null;
	}
	return (
		<View
			pointerEvents="none"
			style={{
				position: "absolute",
				top: insets.top + 8,
				left: 20,
				right: 20,
				alignItems: "center",
			}}
		>
			<Animated.View
				key={message.id}
				entering={FadeInUp.duration(220)}
				exiting={FadeOutUp.duration(180)}
				style={{
					flexDirection: "row",
					alignItems: "center",
					gap: 8,
					paddingHorizontal: 16,
					paddingVertical: 11,
					borderRadius: radius.pill,
					backgroundColor: colors.panel,
					borderWidth: StyleSheet.hairlineWidth,
					borderColor: palette.subtle,
					boxShadow: "0 8 24 rgba(0,0,0,0.18)",
				}}
			>
				<Icon name={message.icon} size={18} color="gold" weight="semibold" />
				<Text
					numberOfLines={2}
					style={{
						color: colors.text,
						fontSize: 15,
						fontWeight: "600",
						flexShrink: 1,
					}}
				>
					{message.title}
				</Text>
			</Animated.View>
		</View>
	);
}
