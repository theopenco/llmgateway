import { useState } from "react";
import { Text, View } from "react-native";

import { api } from "@/api/client";
import { IdeaList } from "@/components/IdeaList";
import { Chip, Icon, LoungeMark, styles } from "@/components/ui";
import { VerifyEmail } from "@/components/VerifyEmail";

import { heroSuggestionGroups } from "@llmgateway/shared/lounge-suggestions";

import type { HeroSuggestionGroup } from "@llmgateway/shared/lounge-suggestions";

const groups: { id: HeroSuggestionGroup; label: string }[] = [
	{ id: "Create", label: "Create" },
	{ id: "Explore", label: "Explore" },
	{ id: "Code", label: "Code" },
	{ id: "Image gen", label: "Pictures" },
];

function greeting(hour: number) {
	return hour < 5
		? "Good evening"
		: hour < 12
			? "Good morning"
			: hour < 18
				? "Good afternoon"
				: "Good evening";
}

/** What an empty conversation shows: a welcome and a few ideas. */
export function ChatHome({
	temporary,
	drawsPictures,
	onIdea,
	onPicture,
}: {
	temporary: boolean;
	/** The chosen model draws, so every idea is a picture. */
	drawsPictures: boolean;
	onIdea: (idea: string) => void;
	onPicture: (idea: string) => void;
}) {
	const user = api.useQuery("get", "/user/me", {});
	const [now] = useState(() => new Date());
	const [chosen, setChosen] = useState<HeroSuggestionGroup>("Create");
	const group = drawsPictures ? "Image gen" : chosen;
	const firstName = user.data?.user?.name?.trim().split(/\s+/)[0];
	return (
		<View style={{ flex: 1, justifyContent: "center", gap: 24 }}>
			<View style={{ alignItems: "center", gap: 12 }}>
				{temporary ? (
					<Icon name="incognito" size={40} color="gold" weight="light" />
				) : (
					<LoungeMark size={44} />
				)}
				<Text
					role="heading"
					maxFontSizeMultiplier={1.4}
					style={[styles.display, { textAlign: "center" }]}
				>
					{temporary
						? "Off the record"
						: `${greeting(now.getHours())}${firstName ? `, ${firstName}` : ""}`}
				</Text>
				<Text style={[styles.muted, { fontSize: 16, textAlign: "center" }]}>
					{temporary
						? "This chat will not appear in your history. Billing, activity logs, and safety checks may still apply."
						: "What would you like to work on?"}
				</Text>
			</View>
			{!temporary && <VerifyEmail />}
			{!temporary && (
				<View style={{ gap: 12 }}>
					{!drawsPictures && (
						<View style={[styles.wrap, { justifyContent: "center" }]}>
							{groups.map((entry) => (
								<Chip
									key={entry.id}
									title={entry.label}
									selected={group === entry.id}
									onPress={() => setChosen(entry.id)}
								/>
							))}
						</View>
					)}
					<IdeaList
						key={group}
						ideas={heroSuggestionGroups[group]}
						onIdea={
							group === "Image gen" && !drawsPictures ? onPicture : onIdea
						}
					/>
				</View>
			)}
		</View>
	);
}
