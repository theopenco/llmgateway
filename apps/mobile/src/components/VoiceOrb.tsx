import { useEffect } from "react";
import { StyleSheet, View } from "react-native";
import Animated, {
	Easing,
	useAnimatedStyle,
	useReducedMotion,
	useSharedValue,
	withRepeat,
	withSpring,
	withTiming,
} from "react-native-reanimated";

import { Icon } from "@/components/ui";
import { usePalette } from "@/lib/colors";
import { sum } from "@/lib/sum";

import type { IconName } from "@/components/ui";

export type OrbMood =
	"resting" | "working" | "listening" | "speaking" | "muted";

const icons: Record<OrbMood, IconName> = {
	resting: "mic",
	working: "sparkles",
	listening: "mic",
	speaking: "waveform",
	muted: "mic-off",
};

/** A lamp that glows with the voice it hears or speaks. */
export function VoiceOrb({
	mood,
	level,
	size = 190,
	label = "Microphone level",
}: {
	mood: OrbMood;
	/** How loud the voice is, from 0 to 1. */
	level: number;
	size?: number;
	label?: string;
}) {
	const palette = usePalette();
	const reduced = useReducedMotion();
	const loudness = useSharedValue(0);
	const breath = useSharedValue(0);
	const quiet = mood === "muted" || mood === "resting";
	useEffect(() => {
		loudness.value = withSpring(quiet ? 0 : Math.min(1, level), {
			damping: 16,
			stiffness: 180,
			mass: 0.5,
		});
	}, [level, loudness, quiet]);
	useEffect(() => {
		if (reduced) {
			breath.value = 0.5;
			return;
		}
		breath.value = 0;
		breath.value = withRepeat(
			withTiming(1, {
				duration: mood === "working" ? 760 : 2600,
				easing: Easing.inOut(Easing.quad),
			}),
			-1,
			true,
		);
	}, [breath, mood, reduced]);
	const halo = useAnimatedStyle(() => ({
		opacity: sum(0.35, breath.value * 0.25, loudness.value * 0.4),
		transform: [
			{ scale: sum(0.86, breath.value * 0.08, loudness.value * 0.34) },
		],
	}));
	const ring = useAnimatedStyle(() => ({
		opacity: sum(0.4, loudness.value * 0.6),
		transform: [{ scale: sum(0.9, breath.value * 0.03, loudness.value * 0.2) }],
	}));
	const core = useAnimatedStyle(() => ({
		transform: [{ scale: sum(1, breath.value * 0.025, loudness.value * 0.1) }],
	}));
	const inner = size * 0.52;
	return (
		<View
			accessible
			accessibilityRole="progressbar"
			accessibilityLabel={label}
			accessibilityValue={{ min: 0, max: 100, now: Math.round(level * 100) }}
			style={{
				width: size,
				height: size,
				alignItems: "center",
				justifyContent: "center",
			}}
		>
			<Animated.View
				style={[
					StyleSheet.absoluteFill,
					{
						borderRadius: size / 2,
						backgroundImage: `radial-gradient(circle at 50% 50%, ${mood === "muted" ? "rgba(140,134,120,0.4)" : "rgba(212,176,106,0.55)"} 0%, rgba(212,176,106,0.14) 48%, rgba(212,176,106,0) 72%)`,
					},
					halo,
				]}
			/>
			<Animated.View
				style={[
					{
						position: "absolute",
						width: size * 0.7,
						height: size * 0.7,
						borderRadius: size,
						borderWidth: 1,
						borderColor: mood === "muted" ? palette.border : palette.goldFill,
					},
					ring,
				]}
			/>
			<Animated.View
				style={[
					{
						width: inner,
						height: inner,
						borderRadius: inner / 2,
						alignItems: "center",
						justifyContent: "center",
						backgroundColor:
							mood === "muted" ? palette.surface : palette.goldFill,
						backgroundImage:
							mood === "muted"
								? undefined
								: "radial-gradient(circle at 34% 26%, #F4DFB0 0%, #D4B06A 46%, #A97F35 100%)",
					},
					core,
				]}
			>
				<Icon
					name={icons[mood]}
					size={inner * 0.42}
					color={mood === "muted" ? "muted" : "onGold"}
					weight="medium"
				/>
			</Animated.View>
		</View>
	);
}
