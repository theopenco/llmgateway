import { api } from "@/api/client";
import { Chip, ChoiceChip } from "@/components/ui";
import { effortLabels, reasoningEfforts } from "@/lib/preferences";

import type { ActiveSkill } from "@/api/chat-context";
import type { MenuAction } from "@/components/ui";
import type { TurnAbilities } from "@/lib/models";
import type { TurnSettings } from "@/lib/preferences";
import type { Dispatch, ReactNode, SetStateAction } from "react";

/** What follows an @ at the end of the text. */
function mentioned(text: string) {
	return text.match(/(?:^|\s)@([\w-]*)$/)?.[1];
}

/** Web search, reasoning, speed and skills: a composer's menu and its chips. */
export function useTurnOptions(
	{
		abilities,
		settings,
		changeSettings,
		fast,
		setFast,
		skills,
		setSkills,
		prompt,
		setPrompt,
	}: {
		abilities: Pick<
			TurnAbilities,
			"webSearch" | "reasoning" | "fast" | "efforts"
		>;
		settings: TurnSettings;
		changeSettings: (change: Partial<TurnSettings>) => void;
		fast: boolean;
		setFast: (fast: boolean) => void;
		skills: ActiveSkill[];
		setSkills: Dispatch<SetStateAction<ActiveSkill[]>>;
		prompt: string;
		setPrompt: Dispatch<SetStateAction<string>>;
	},
	onManageSkills?: () => void,
): { chips: ReactNode[]; menu: MenuAction[] } {
	const library = api.useQuery("get", "/skills", {});
	const available = (library.data?.skills ?? []).filter(
		(skill) => skill.enabled,
	);
	const active = new Set(skills.map((skill) => skill.id));
	const removeSkill = (id: string) =>
		setSkills((current) => current.filter((skill) => skill.id !== id));
	const addSkill = ({ id, name, instructions }: ActiveSkill) =>
		setSkills((current) => [...current, { id, name, instructions }]);
	const mention = mentioned(prompt);
	const matches =
		mention === undefined
			? []
			: available
					.filter(
						(skill) =>
							!active.has(skill.id) &&
							skill.name.toLowerCase().includes(mention.toLowerCase()),
					)
					.slice(0, 6);
	const efforts = [
		"auto" as const,
		...(abilities.efforts.length
			? reasoningEfforts.filter(
					(effort) => effort !== "auto" && abilities.efforts.includes(effort),
				)
			: (["low", "medium", "high"] as const)),
	];
	return {
		chips: [
			...matches.map((skill) => (
				<Chip
					key={`match-${skill.id}`}
					icon="skills"
					title={skill.name}
					accessibilityLabel={`Use skill ${skill.name}`}
					onPress={() => {
						addSkill(skill);
						setPrompt((current) => current.replace(/@[\w-]*$/, ""));
					}}
				/>
			)),
			settings.webSearch && abilities.webSearch && (
				<Chip
					key="web"
					icon="globe"
					title="Web search"
					accessibilityLabel="Turn off web search"
					selected
					onPress={() => changeSettings({ webSearch: false })}
				/>
			),
			settings.reasoningEffort !== "auto" && abilities.reasoning && (
				<ChoiceChip
					key="effort"
					label="Reasoning effort"
					icon="brain"
					value={settings.reasoningEffort}
					options={efforts}
					format={(value) => effortLabels[value]}
					selected
					onChange={(reasoningEffort) => changeSettings({ reasoningEffort })}
				/>
			),
			fast && (
				<Chip
					key="fast"
					icon="bolt"
					title="Fast"
					accessibilityLabel="Turn off fast replies"
					selected
					onPress={() => setFast(false)}
				/>
			),
			...skills.map((skill) => (
				<Chip
					key={skill.id}
					icon="skills"
					title={skill.name}
					accessibilityLabel={`Remove skill ${skill.name}`}
					selected
					onPress={() => removeSkill(skill.id)}
				/>
			)),
		].filter(Boolean),
		menu: [
			...(abilities.webSearch
				? [
						{
							title: "Search the web",
							icon: "globe" as const,
							section: "turn",
							checked: settings.webSearch,
							onPress: () => changeSettings({ webSearch: !settings.webSearch }),
						},
					]
				: []),
			...(abilities.fast
				? [
						{
							title: "Fast replies",
							subtitle: "Uses more of your allowance",
							icon: "bolt" as const,
							section: "turn",
							checked: fast,
							onPress: () => setFast(!fast),
						},
					]
				: []),
			...(abilities.reasoning
				? efforts.map((effort) => ({
						title: effortLabels[effort],
						submenu: "Reasoning",
						submenuIcon: "brain" as const,
						section: "turn",
						checked: settings.reasoningEffort === effort,
						onPress: () => changeSettings({ reasoningEffort: effort }),
					}))
				: []),
			...available.map((skill) => ({
				title: skill.name,
				subtitle: skill.description,
				submenu: "Skills",
				submenuIcon: "skills" as const,
				section: "turn",
				checked: active.has(skill.id),
				onPress: () =>
					active.has(skill.id) ? removeSkill(skill.id) : addSkill(skill),
			})),
			...(onManageSkills
				? [
						{
							title: available.length ? "Manage skills…" : "Create a skill…",
							submenu: "Skills",
							submenuIcon: "skills" as const,
							section: "turn",
							icon: "sliders" as const,
							onPress: onManageSkills,
						},
					]
				: []),
		],
	};
}
