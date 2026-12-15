import {
	AGENTS,
	formatTokens,
} from "@/app/dashboard/components/coding-agents-shared";
import { fetchPublicProfile } from "@/lib/public-profile";

import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";

export const alt = "DevPass profile";
const AGENT_LABEL_BY_SOURCE = new Map<string, string>();
for (const agent of AGENTS) {
	for (const source of agent.sources) {
		AGENT_LABEL_BY_SOURCE.set(source.toLowerCase(), agent.label);
	}
}

function cellColor(count: number, max: number): string {
	if (count === 0 || max === 0) {
		return "#1f1f23";
	}
	const ratio = count / max;
	if (ratio < 0.15) {
		return "rgba(16,185,129,0.32)";
	}
	if (ratio < 0.4) {
		return "rgba(16,185,129,0.52)";
	}
	if (ratio < 0.7) {
		return "rgba(16,185,129,0.76)";
	}
	return "#10b981";
}

function buildWeeks(activity: { date: string; requestCount: number }[]) {
	const today = new Date();
	today.setUTCHours(0, 0, 0, 0);
	const start = new Date(today);
	start.setUTCDate(start.getUTCDate() - 364);
	const gridStart = new Date(start);
	gridStart.setUTCDate(gridStart.getUTCDate() - start.getUTCDay());

	const counts = new Map<string, number>();
	for (const row of activity) {
		counts.set(row.date.slice(0, 10), row.requestCount ?? 0);
	}

	const weeks: number[][] = [];
	let max = 0;
	const totalWeeks = 53;
	for (let w = 0; w < totalWeeks; w++) {
		const week: number[] = [];
		for (let d = 0; d < 7; d++) {
			const cellDate = new Date(gridStart);
			const offset = w * 7;
			cellDate.setUTCDate(gridStart.getUTCDate() + offset + d);
			if (cellDate < start || cellDate > today) {
				week.push(-1);
				continue;
			}
			const key = cellDate.toISOString().slice(0, 10);
			const c = counts.get(key) ?? 0;
			if (c > max) {
				max = c;
			}
			week.push(c);
		}
		weeks.push(week);
	}
	return { weeks, max };
}

export default async function OgImage({
	params,
}: {
	params: Promise<{ username: string }>;
}) {
	const { username } = await params;
	const profile = await fetchPublicProfile(username);

	const displayName =
		profile?.name?.trim() || (profile ? `@${profile.username}` : "DevPass");
	const handle = profile?.username ? `@${profile.username}` : "";
	const { weeks, max } = buildWeeks(profile?.activity ?? []);
	const topAgentLabel =
		profile && profile.agents.length > 0
			? (AGENT_LABEL_BY_SOURCE.get(profile.agents[0].source.toLowerCase()) ??
				profile.agents[0].source)
			: null;

	return await socialCard({
		brand: "devpass",
		title: displayName,
		eyebrow: handle || "Developer profile",
		detail: profile
			? `${formatTokens(profile.stats.totalTokens)} tokens · ${profile.stats.currentStreak} day streak`
			: undefined,
		visual: profile ? (
			<div
				style={{
					display: "flex",
					flexDirection: "column",
					width: 480,
					padding: 28,
					borderRadius: 28,
					background: "#0b150f",
					border: "1px solid #486937",
					gap: 26,
					transform: "rotate(-6deg)",
				}}
			>
				<div
					style={{
						display: "flex",
						color: "#c1ff48",
						fontSize: 46,
						letterSpacing: "-0.045em",
					}}
				>
					{`${profile.stats.activeDays} active days`}
				</div>
				<div style={{ display: "flex", gap: 2 }}>
					{weeks.map((week, i) => (
						<div
							key={i}
							style={{ display: "flex", flexDirection: "column", gap: 2 }}
						>
							{week.map((count, j) => (
								<div
									key={j}
									style={{
										width: 6,
										height: 14,
										borderRadius: 2,
										background:
											count < 0 ? "transparent" : cellColor(count, max),
									}}
								/>
							))}
						</div>
					))}
				</div>
				{topAgentLabel && (
					<div style={{ display: "block", fontSize: 25, lineClamp: 1 }}>
						{`Top agent: ${topAgentLabel}`}
					</div>
				)}
			</div>
		) : undefined,
	});
}
