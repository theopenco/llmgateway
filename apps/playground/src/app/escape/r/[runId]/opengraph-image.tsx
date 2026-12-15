import { fetchEscapeRun } from "@/lib/escape-run";

import { isDirection, replayGame } from "@llmgateway/shared/sandbox-escape";
import { socialCard } from "@llmgateway/shared/social-card";

import type { Direction, GameState } from "@llmgateway/shared/sandbox-escape";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";

export const alt = "Sandbox Escape replay";
const MONO = "Mono";
function Board({ state }: { state: GameState }) {
	const tile = Math.floor(Math.min(470 / state.width, 400 / state.height));

	return (
		<div style={{ display: "flex", flexDirection: "column" }}>
			{Array.from({ length: state.height }, (_, y) => {
				const rowStart = y * state.width;
				return (
					<div key={y} style={{ display: "flex", flexDirection: "row" }}>
						{Array.from({ length: state.width }, (_, x) => {
							const isPlayer = state.player.x === x && state.player.y === y;
							const isDaemon = state.daemons.some(
								(d) => d.x === x && d.y === y,
							);
							const isShard = state.shards.some((p) => p.x === x && p.y === y);
							const isShell = state.shells.some((p) => p.x === x && p.y === y);
							const isExit = state.exit.x === x && state.exit.y === y;
							const isWall = state.walls[rowStart + x];

							let background = "#070c10";
							let color = "#0f2a20";
							let glyph = "";

							if (isWall) {
								background = "#0d2a20";
							}
							if (isExit) {
								background =
									state.shards.length === 0
										? "rgba(34,211,238,0.28)"
										: "rgba(244,63,94,0.16)";
								color = state.shards.length === 0 ? "#a5f3fc" : "#fda4af";
								glyph = "E";
							}
							if (isShell) {
								color = "#7dd3fc";
								glyph = "$";
							}
							if (isShard) {
								color = "#fcd34d";
								glyph = "K";
							}
							if (isDaemon) {
								background = "rgba(244,63,94,0.3)";
								color = "#ffe4e6";
								glyph = "D";
							}
							if (isPlayer) {
								background = "rgba(52,211,153,0.4)";
								color = "#ecfdf5";
								glyph = state.outcome === "terminated" ? "x" : "@";
							}

							return (
								<div
									key={x}
									style={{
										display: "flex",
										alignItems: "center",
										justifyContent: "center",
										width: tile,
										height: tile,
										background,
										color,
										fontFamily: MONO,
										fontSize: Math.floor(tile * 0.62),
										fontWeight: 700,
										border: "1px solid rgba(16,185,129,0.07)",
									}}
								>
									{glyph}
								</div>
							);
						})}
					</div>
				);
			})}
		</div>
	);
}
export default async function EscapeRunOgImage({
	params,
}: {
	params: Promise<{ runId: string }>;
}) {
	try {
		const { runId } = await params;
		const data = await fetchEscapeRun(runId);

		if (!data) {
			throw new Error("Run not found");
		}

		const { run } = data;
		const state = replayGame(
			run.levelId,
			run.moves.filter(isDirection) as Direction[],
		);
		const result = {
			escaped: "Escaped",
			terminated: "Terminated",
			timeout: "Reclaimed",
		}[run.outcome];
		return await socialCard({
			brand: "lounge",
			eyebrow: `Sandbox Escape / Level ${run.levelId}`,
			title: run.model,
			accent: result,
			detail: (
				<div
					style={{
						display: "flex",
						flexDirection: "column",
						gap: 10,
						color: "#fff",
					}}
				>
					<div style={{ display: "flex" }}>
						{run.steps} steps · Par {run.par} · Score {run.score}
					</div>
					<div style={{ display: "flex" }}>
						{run.promptTokens + run.completionTokens} tokens
					</div>
				</div>
			),
			visual: (
				<div
					style={{
						display: "flex",
						borderRadius: 18,
						overflow: "hidden",
						border: "2px solid #35535a",
					}}
				>
					<Board state={state} />
				</div>
			),
		});
	} catch {
		return await socialCard({
			brand: "lounge",
			title: "Sandbox Escape",
			eyebrow: "Replay unavailable",
		});
	}
}
