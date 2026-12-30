import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import Animated, {
	useAnimatedStyle,
	useSharedValue,
	withTiming,
} from "react-native-reanimated";

import { Card, Icon, Meter, styles } from "@/components/ui";
import { radius } from "@/lib/theme";

import { renderMap } from "@llmgateway/shared/sandbox-escape";

import type { IconName } from "@/components/ui";
import type { GameState } from "@llmgateway/shared/sandbox-escape";
import type { ReactNode } from "react";

// The board keeps its night colors in both themes.
const board = {
	background: "#0E0C09",
	floor: "#1D1A15",
	wall: "#4A4438",
	key: "#E0BD7A",
	daemon: "#FF8F83",
	freeze: "#8FCBEF",
	exit: "#F6F2EA",
	exitTile: "#3B3426",
};

const pieces: Record<string, { symbol: string; color: string }> = {
	K: { symbol: "◆", color: board.key },
	$: { symbol: "❄︎", color: board.freeze },
	E: { symbol: "↗︎", color: board.exit },
};

const legend = [
	{ symbol: "●", color: board.key, label: "Model" },
	{ symbol: "◆", color: board.key, label: "Key" },
	{ symbol: "✕", color: board.daemon, label: "Daemon" },
	{ symbol: "❄︎", color: board.freeze, label: "Freeze" },
	{ symbol: "↗︎", color: board.exit, label: "Exit" },
];

/** Glides between squares as the state changes. */
function Piece({
	x,
	y,
	cell,
	children,
}: {
	x: number;
	y: number;
	cell: number;
	children: ReactNode;
}) {
	const left = useSharedValue(x);
	const top = useSharedValue(y);
	useEffect(() => {
		left.value = withTiming(x, { duration: 220 });
		top.value = withTiming(y, { duration: 220 });
	}, [left, top, x, y]);
	const place = useAnimatedStyle(() => ({
		transform: [
			{ translateX: left.value * cell },
			{ translateY: top.value * cell },
		],
	}));
	return (
		<Animated.View
			style={[
				{
					position: "absolute",
					width: cell,
					height: cell,
					alignItems: "center",
					justifyContent: "center",
				},
				place,
			]}
		>
			{children}
		</Animated.View>
	);
}

export function EscapeBoard({ state }: { state: GameState }) {
	const [width, setWidth] = useState(0);
	const cell = Math.min(42, width / state.width);
	const rows = renderMap(state).split("\n");
	const frozen = state.frozenTurns > 0;
	return (
		<View
			style={{
				padding: 14,
				gap: 12,
				borderRadius: radius.large,
				borderCurve: "continuous",
				backgroundColor: board.background,
			}}
		>
			<View
				onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
				style={{ alignItems: "center" }}
			>
				<View
					accessible
					accessibilityLabel={`Game board. Process at column ${state.player.x + 1}, row ${state.player.y + 1}. Exit at column ${state.exit.x + 1}, row ${state.exit.y + 1}. ${state.shards.length} keys remaining. ${state.daemons.length} daemons. ${frozen ? `Daemons frozen for ${state.frozenTurns} turns.` : "Daemons active."}`}
					style={{ width: cell * state.width, height: cell * rows.length }}
				>
					{rows.map((row, y) =>
						Array.from({ length: state.width }, (_, x) => {
							const value = row.charAt(x);
							const piece = pieces[value];
							return (
								<View
									key={`${x}-${y}`}
									style={{
										position: "absolute",
										left: x * cell,
										top: y * cell,
										margin: 1.25,
										width: cell - 2.5,
										height: cell - 2.5,
										borderRadius: cell * 0.2,
										alignItems: "center",
										justifyContent: "center",
										backgroundColor:
											value === "#"
												? board.wall
												: value === "E"
													? board.exitTile
													: board.floor,
									}}
								>
									{piece && (
										<Text
											allowFontScaling={false}
											style={{
												color: piece.color,
												fontWeight: "700",
												fontSize: cell * 0.5,
												opacity:
													value === "E" && state.collected < state.totalShards
														? 0.45
														: 1,
											}}
										>
											{piece.symbol}
										</Text>
									)}
								</View>
							);
						}),
					)}
					{state.daemons.map((daemon, index) => (
						<Piece key={index} x={daemon.x} y={daemon.y} cell={cell}>
							<Text
								allowFontScaling={false}
								style={{
									color: frozen ? board.freeze : board.daemon,
									fontWeight: "800",
									fontSize: cell * 0.58,
								}}
							>
								✕
							</Text>
						</Piece>
					))}
					<Piece x={state.player.x} y={state.player.y} cell={cell}>
						<View
							style={{
								width: cell * 0.62,
								height: cell * 0.62,
								borderRadius: cell,
								backgroundColor: board.key,
								boxShadow: "0 0 14 rgba(224,189,122,0.75)",
							}}
						/>
					</Piece>
				</View>
			</View>
			<View
				style={{
					flexDirection: "row",
					flexWrap: "wrap",
					justifyContent: "center",
					columnGap: 14,
					rowGap: 4,
				}}
			>
				{legend.map((entry) => (
					<Text key={entry.label} style={{ fontSize: 12, color: "#B9B1A2" }}>
						<Text style={{ color: entry.color }}>{entry.symbol}</Text>{" "}
						{entry.label}
					</Text>
				))}
			</View>
		</View>
	);
}

function Reading({
	icon,
	label,
	value,
}: {
	icon: IconName;
	label: string;
	value: string;
}) {
	return (
		<View style={{ flex: 1, gap: 2 }}>
			<View style={[styles.row, { gap: 5 }]}>
				<Icon name={icon} size={13} color="gold" weight="medium" />
				<Text style={styles.caption}>{label}</Text>
			</View>
			<Text style={[styles.label, { fontVariant: ["tabular-nums"] }]}>
				{value}
			</Text>
		</View>
	);
}

export function EscapeHud({ state }: { state: GameState }) {
	const open = state.collected === state.totalShards;
	return (
		<Card style={{ gap: 12 }}>
			<View style={styles.row}>
				<Reading
					icon="timer"
					label={`Step, par ${state.par}`}
					value={`${state.step} of ${state.stepBudget}`}
				/>
				<Reading
					icon="key"
					label={open ? "Gate open" : "Gate sealed"}
					value={`${state.collected} of ${state.totalShards} keys`}
				/>
				<Reading
					icon="shield"
					label="Daemons"
					value={state.frozenTurns ? `Frozen, ${state.frozenTurns}` : "Active"}
				/>
			</View>
			<Meter
				label="Steps used"
				value={state.stepBudget > 0 ? state.step / state.stepBudget : 0}
				color={state.step > state.stepBudget * 0.8 ? "error" : "goldFill"}
			/>
			<Text accessibilityLiveRegion="polite" style={styles.muted}>
				{state.lastEvent}
			</Text>
		</Card>
	);
}
