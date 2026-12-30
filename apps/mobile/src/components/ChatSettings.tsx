import { useState } from "react";
import { Text, View } from "react-native";

import {
	Button,
	ChoiceChip,
	ErrorNotice,
	Field,
	ListRow,
	ListSection,
	Sheet,
	styles,
	SwitchRow,
} from "@/components/ui";
import {
	chatSettingsFromFields,
	defaultChatSettings,
	effortLabels,
	reasoningEfforts,
	usePreferences,
} from "@/lib/preferences";

import type { ChatSettings as ChatSettingsValue } from "@/lib/preferences";

function SettingsForm({ onClose }: { onClose: () => void }) {
	const preferences = usePreferences();
	const initial = preferences.data?.chat ?? defaultChatSettings;
	const [draft, setDraft] = useState(initial);
	const [temperature, setTemperature] = useState(
		initial.temperature?.toString() ?? "",
	);
	const [maxTokens, setMaxTokens] = useState(
		initial.maxTokens?.toString() ?? "",
	);
	const [error, setError] = useState<unknown>();
	const save = (settings: ChatSettingsValue) => {
		preferences.save.mutate(settings, { onSuccess: onClose });
	};
	const submit = () => {
		setError(undefined);
		try {
			save(chatSettingsFromFields(draft, temperature, maxTokens));
		} catch {
			setError(
				new Error(
					"Temperature must be between 0 and 2. Maximum tokens must be a positive whole number.",
				),
			);
		}
	};
	return (
		<>
			<Text style={styles.muted}>
				Used for every new message on this device until you sign out. What a
				model supports depends on the model.
			</Text>
			<Field
				label="System instructions"
				value={draft.systemPrompt}
				onChangeText={(systemPrompt) => setDraft({ ...draft, systemPrompt })}
				placeholder="How should replies sound? What should they always know?"
				multiline
				style={{ minHeight: 120 }}
			/>
			<ListSection>
				<SwitchRow
					icon="globe"
					title="Search the web"
					testID="web-search-switch"
					value={draft.webSearch}
					onValueChange={(webSearch) => setDraft({ ...draft, webSearch })}
				/>
				<ListRow
					icon="brain"
					title="Reasoning effort"
					trailing={
						<ChoiceChip
							label="Reasoning effort"
							value={draft.reasoningEffort}
							options={reasoningEfforts}
							format={(effort) => effortLabels[effort]}
							onChange={(reasoningEffort) =>
								setDraft({ ...draft, reasoningEffort })
							}
						/>
					}
				/>
			</ListSection>
			<View style={{ flexDirection: "row", gap: 12 }}>
				<View style={{ flex: 1 }}>
					<Field
						label="Temperature"
						value={temperature}
						onChangeText={setTemperature}
						placeholder="Default"
						keyboardType="decimal-pad"
					/>
				</View>
				<View style={{ flex: 1 }}>
					<Field
						label="Maximum output tokens"
						value={maxTokens}
						onChangeText={setMaxTokens}
						placeholder="Default"
						keyboardType="number-pad"
					/>
				</View>
			</View>
			<ErrorNotice
				error={error ?? preferences.error ?? preferences.save.error}
			/>
			<Button
				title="Save settings"
				busy={preferences.save.isPending}
				onPress={submit}
			/>
			<Button
				title="Reset settings"
				quiet
				disabled={preferences.save.isPending}
				onPress={() => {
					setError(undefined);
					save(defaultChatSettings);
				}}
			/>
		</>
	);
}

export function ChatSettings({
	visible,
	onClose,
}: {
	visible: boolean;
	onClose: () => void;
}) {
	return (
		<Sheet visible={visible} title="Chat settings" onClose={onClose}>
			<SettingsForm onClose={onClose} />
		</Sheet>
	);
}
