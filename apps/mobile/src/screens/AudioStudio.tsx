import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Text, TextInput, View, useColorScheme } from "react-native";

import { audioConfig, defaultAudioSettings, generateSpeech } from "@/api/audio";
import { api, client, queryClient } from "@/api/client";
import { AudioResult } from "@/components/AudioResult";
import { Composer } from "@/components/Composer";
import {
	CompareChip,
	ModelChips,
	PromptHeading,
	ResultHeading,
	ResultPlaceholder,
	Studio,
	StudioIntro,
	UnsavedNotice,
} from "@/components/studio/Studio";
import { HistorySheet, RecentHistory } from "@/components/studio/StudioHistory";
import { VoiceSample } from "@/components/studio/VoiceSample";
import {
	Chip,
	ChoiceChip,
	colors,
	ErrorNotice,
	Glass,
	Icon,
	IconButton,
	styles,
} from "@/components/ui";
import { useGeneration } from "@/hooks/use-generation";
import { useHeaderActions } from "@/hooks/use-header-actions";
import { useStudioModels } from "@/hooks/use-studio-models";
import { modelName } from "@/lib/models";
import { useSafety } from "@/lib/safety";

import { audioStudioSuggestions } from "@llmgateway/shared/lounge-suggestions";
import { voiceDetails } from "@llmgateway/shared/voice-samples";

import type { AudioGeneration, AudioSettings } from "@/api/audio";
import type { ComponentRef } from "react";
import type { ScrollView } from "react-native";

const historyPath = "/playground/audio-history";
const musicIdeas = [
	"Warm piano and upright bass, slow jazz at 70 BPM",
	"Bright funk bass, handclaps and a brass chorus",
	"Soft ambient synth pads, no percussion",
	"A short acoustic guitar theme for a travel podcast",
];

export function AudioStudio({
	organizationId,
	projectId,
}: {
	organizationId: string;
	projectId: string;
}) {
	const scheme = useColorScheme();
	const safety = useSafety();
	const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
	const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
	const { models, setModels, catalogue, error, retry } =
		useStudioModels("audio");
	const config = audioConfig(catalogue, models[0] ?? "");
	const [chosen, setChosen] = useState<Partial<AudioSettings>>({});
	const [prompt, setPrompt] = useState("");
	const [directing, setDirecting] = useState(false);
	const [selectedId, setSelectedId] = useState<string>();
	const [browsing, setBrowsing] = useState(false);
	const own = defaultAudioSettings(config);
	const settings: AudioSettings = {
		voice:
			chosen.voice && config.voices.includes(chosen.voice)
				? chosen.voice
				: own.voice,
		format:
			chosen.format && config.availableFormats.includes(chosen.format)
				? chosen.format
				: own.format,
		speed:
			chosen.speed && config.availableSpeeds.includes(chosen.speed)
				? chosen.speed
				: own.speed,
		instructions: chosen.instructions ?? "",
	};
	const change = (next: Partial<AudioSettings>) =>
		setChosen((current) => ({ ...current, ...next }));
	const voice = voiceDetails(settings.voice);
	const history = api.useQuery("get", historyPath, {
		params: { query: { organizationId } },
	});
	const generation = useGeneration<AudioGeneration>(historyPath, (value, id) =>
		client.POST(historyPath, { body: { ...value, id } }),
	);
	const generate = useMutation({
		mutationFn: async () => {
			const words = prompt.trim();
			const value: AudioGeneration = {
				organizationId,
				prompt: words,
				...(settings.voice && { voice: settings.voice }),
				models: [],
			};
			setSelectedId(undefined);
			generation.show(value);
			scrollRef.current?.scrollTo({ y: 0, animated: true });
			const results = await Promise.all(
				models.map(async (model) => ({
					...(await generateSpeech(
						projectId,
						model,
						words,
						settings,
						audioConfig(catalogue, model),
					)),
					modelName: modelName(catalogue, model),
				})),
			);
			if (results.some((result) => result.audio)) {
				setPrompt("");
				generation.finish({ ...value, models: results });
			} else {
				generation.show({ ...value, models: results });
			}
		},
	});
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: ["get", historyPath] });
	const remove = api.useMutation("delete", "/playground/audio-history/{id}", {
		onSuccess: () => {
			setSelectedId(undefined);
			void refresh();
		},
	});
	const rename = api.useMutation("patch", "/playground/audio-history/{id}", {
		onSuccess: refresh,
	});

	const busy = generate.isPending;
	const items = history.data?.items.filter(
		(item) => !safety.items.includes(`audio:${item.id}`),
	);
	const shown =
		items?.find((item) => item.id === selectedId) ?? generation.current;
	const headerActions = useHeaderActions(
		<View style={[styles.row, { gap: 0 }]}>
			<IconButton
				name="history"
				accessibilityLabel="Your audio"
				onPress={() => setBrowsing(true)}
			/>
			{!!shown && !busy && (
				<IconButton
					name="plus"
					accessibilityLabel="New audio"
					onPress={() => {
						setSelectedId(undefined);
						generation.show(undefined);
						inputRef.current?.focus();
					}}
				/>
			)}
		</View>,
		[!!shown, busy],
	);
	const historyProps = {
		noun: "recording",
		entries: items?.map((item) => ({
			id: item.id,
			title: item.prompt,
			createdAt: item.createdAt,
			detail: [
				...(item.voice ? [voiceDetails(item.voice).label] : []),
				...item.models.map((model) => modelName(catalogue, model.modelId)),
			].join(", "),
		})),
		loading: history.isPending,
		error: history.error ?? remove.error ?? rename.error,
		onRetry: () => void history.refetch(),
		onOpen: setSelectedId,
		onRename: (id: string, title: string) =>
			rename.mutate({ params: { path: { id } }, body: { prompt: title } }),
		onDelete: (id: string) => remove.mutate({ params: { path: { id } } }),
		deleteNote: "Copies saved on your device are kept.",
	};
	return (
		<Studio
			scrollRef={scrollRef}
			composer={(onHeight) => (
				<Composer
					inputRef={inputRef}
					label={config.music ? "Describe the music" : "Words to speak"}
					placeholder={
						config.music
							? "Describe the music, tempo, and mood"
							: "Words to speak"
					}
					value={prompt}
					onChangeText={setPrompt}
					editable={!busy}
					options={
						<>
							<ModelChips
								models={models}
								output="audio"
								label="Audio model"
								disabled={busy}
								onChange={setModels}
							/>
							{config.voices.length > 0 && (
								<ChoiceChip
									label="Voice"
									icon="audio"
									value={settings.voice}
									options={config.voices}
									format={(value) => voiceDetails(value).label}
									describe={(value) => voiceDetails(value).description}
									disabled={busy}
									onChange={(value) => change({ voice: value })}
								/>
							)}
							{!!voice.sample && (
								<VoiceSample
									key={settings.voice}
									name={voice.label}
									url={voice.sample}
								/>
							)}
							{config.supportsInstructions && (
								<Chip
									icon="edit"
									title={settings.instructions.trim() ? "Directed" : "Direct"}
									accessibilityLabel="Voice direction"
									selected={directing || !!settings.instructions.trim()}
									disabled={busy}
									onPress={() => setDirecting(!directing)}
								/>
							)}
							{config.supportsSpeed && (
								<ChoiceChip
									label="Speed"
									icon="timer"
									value={String(settings.speed)}
									options={config.availableSpeeds.map(String)}
									format={(speed) => `${speed}× speed`}
									disabled={busy}
									onChange={(speed) => change({ speed: Number(speed) })}
								/>
							)}
							{config.availableFormats.length > 1 && (
								<ChoiceChip
									label="Format"
									icon="document"
									value={settings.format}
									options={config.availableFormats}
									format={(format) => format.toUpperCase()}
									disabled={busy}
									onChange={(format) => change({ format })}
								/>
							)}
							<CompareChip
								models={models}
								max={4}
								disabled={busy}
								onChange={setModels}
							/>
						</>
					}
					working={busy}
					sendIcon="waveform"
					sendLabel={config.music ? "Create music" : "Create speech"}
					canSend={
						!busy && !generation.unsaved && !!prompt.trim() && !!models.length
					}
					onSend={() => generate.mutate()}
					onHeight={onHeight}
					notice={
						<>
							<ErrorNotice
								error={generate.error ?? error}
								onRetry={error ? retry : undefined}
							/>
							{directing && config.supportsInstructions && (
								<Glass
									radius={22}
									style={{
										flexDirection: "row",
										alignItems: "center",
										paddingLeft: 14,
									}}
								>
									<Icon name="edit" size={16} color="gold" />
									<TextInput
										aria-label="Voice direction"
										autoFocus
										value={settings.instructions}
										onChangeText={(instructions) => change({ instructions })}
										placeholder="Warm and friendly, a little slower"
										placeholderTextColor={colors.placeholder}
										keyboardAppearance={scheme === "dark" ? "dark" : "light"}
										returnKeyType="done"
										maxLength={600}
										style={{
											flex: 1,
											minHeight: 46,
											paddingHorizontal: 10,
											fontSize: 16,
											color: colors.text,
										}}
									/>
									<IconButton
										name="close"
										iconSize={13}
										color="muted"
										accessibilityLabel="Clear voice direction"
										onPress={() => {
											change({ instructions: "" });
											setDirecting(false);
										}}
									/>
								</Glass>
							)}
						</>
					}
				/>
			)}
		>
			{headerActions}
			<UnsavedNotice
				what="Your recording is ready"
				saving={generation.saving}
				error={generation.error}
				onRetry={generation.retry}
			/>
			{shown ? (
				<>
					<PromptHeading prompt={shown.prompt} />
					{shown.models.length === 0
						? models.map((model, index) => (
								<View key={index} style={{ gap: 10 }}>
									<ResultHeading model={model} />
									<ResultPlaceholder
										label="Creating your recording"
										height={96}
									/>
								</View>
							))
						: shown.models.map((result, index) => (
								<AudioResult
									key={`${selectedId ?? "new"}-${result.modelId}-${index}`}
									result={result}
									prompt={shown.prompt}
									reference={`audio:${selectedId ?? generation.id}`}
									onHidden={() => {
										setSelectedId(undefined);
										generation.show(undefined);
									}}
								/>
							))}
					<View style={styles.wrap}>
						<Chip
							icon="retry"
							title="Use these words again"
							disabled={busy}
							onPress={() => {
								setPrompt(shown.prompt);
								inputRef.current?.focus();
							}}
						/>
					</View>
				</>
			) : (
				<>
					<StudioIntro
						title={config.music ? "Compose a mood" : "Give your words a voice"}
						message={
							config.music
								? "Describe a track, or start with one of these."
								: "Write or paste something, pick a voice, and listen. Compare up to four models."
						}
						ideas={config.music ? musicIdeas : audioStudioSuggestions}
						disabled={busy}
						onIdea={(idea) => {
							setPrompt(idea);
							inputRef.current?.focus();
						}}
					/>
					<RecentHistory
						{...historyProps}
						onShowAll={() => setBrowsing(true)}
					/>
				</>
			)}
			{models.length > 1 && !shown && (
				<Text style={styles.caption}>
					A model without the chosen voice or format uses its own.
				</Text>
			)}
			<HistorySheet
				{...historyProps}
				visible={browsing}
				title="Your audio"
				onClose={() => setBrowsing(false)}
			/>
		</Studio>
	);
}
