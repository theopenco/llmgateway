import { DiscordLogoIcon } from "@radix-ui/react-icons";

import type { SVGProps } from "react";

export function SlackMark(props: SVGProps<SVGSVGElement>) {
	return (
		<svg viewBox="0 0 32 32" aria-hidden="true" {...props}>
			{["#36C5F0", "#2EB67D", "#ECB22E", "#E01E5A"].map((color, i) => (
				<g key={color} transform={`rotate(${i * 90} 16 16)`} fill={color}>
					<rect x="1" y="9" width="14" height="6" rx="3" />
					<path d="M15 7h-3a3 3 0 1 1 3-3Z" />
				</g>
			))}
		</svg>
	);
}
export const botNames = { slack: "Slack", discord: "Discord" };
function DiscordMark({ className }: SVGProps<SVGSVGElement>) {
	return <DiscordLogoIcon aria-hidden="true" className={className} />;
}
export const botMarks = { slack: SlackMark, discord: DiscordMark };
export type BotPlatform = keyof typeof botNames;
