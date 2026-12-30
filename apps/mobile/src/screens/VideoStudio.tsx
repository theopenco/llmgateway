import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Alert, View } from "react-native";

import { api, client, queryClient } from "@/api/client";
import { startVideos } from "@/api/start-videos";
import { createVideo } from "@/api/videos";
import { Composer } from "@/components/Composer";
import { ShotLibrary } from "@/components/studio/ShotLibrary";
import {
	ModelChips,
	PromptHeading,
	ResultHeading,
	ResultPlaceholder,
	Studio,
	StudioIntro,
	UnsavedNotice,
} from "@/components/studio/Studio";
import { HistorySheet, RecentHistory } from "@/components/studio/StudioHistory";
import {
	Chip,
	ChoiceChip,
	ErrorNotice,
	IconButton,
	styles,
} from "@/components/ui";
import { VideoResult } from "@/components/VideoResult";
import { useAttachments } from "@/hooks/use-attachments";
import { useGeneration } from "@/hooks/use-generation";
import { useHeaderActions } from "@/hooks/use-header-actions";
import { useStudioModels } from "@/hooks/use-studio-models";
import {
	maxVideoLinks,
	noVideoInputs,
	useVideoRequest,
} from "@/hooks/use-video-request";
import { modelName } from "@/lib/models";
import { useSafety } from "@/lib/safety";

import { videoStudioSuggestions } from "@llmgateway/shared/lounge-suggestions";
import {
	getVideoOrientationLabel,
	getVideoResolutionLabel,
} from "@llmgateway/shared/video-generation-config";

import type { Attachment } from "@/api/chat-messages";
import type { VideoGeneration } from "@/api/videos";
import type { MenuAction } from "@/components/ui";
import type { VideoInputs } from "@/hooks/use-video-request";
import type { VideoDuration } from "@llmgateway/shared/video-generation-config";
import type { ComponentRef } from "react";
import type { ScrollView, TextInput } from "react-native";

const historyPath = "/playground/video-history";

function askForLink(title: string, onLink: (url: string) => void) {
	Alert.prompt(
		title,
		"Paste a link that starts with https://",
		(value) => {
			const url = value.trim();
			if (/^https:\/\/\S+$/i.test(url)) {
				onLink(url);
			} else if (url) {
				Alert.alert(
					"That link does not work",
					"Use one that starts with https://",
				);
			}
		},
		"plain-text",
		undefined,
		"url",
	);
}

/** Everything attached to the video, as tiles for the composer. */
function inputTiles(inputs: VideoInputs) {
	return [
		...(inputs.start
			? [{ ...inputs.start, id: "start", caption: "First" }]
			: []),
		...(inputs.end ? [{ ...inputs.end, id: "end", caption: "Last" }] : []),
		...inputs.pictures.map((picture, index) => ({
			...picture,
			caption: `Reference ${index + 1}`,
		})),
		...[...inputs.videos, ...inputs.audios].map((url) => ({
			id: url,
			name: url.replace(/^https:\/\//i, ""),
			mediaType: inputs.audios.includes(url) ? "audio/link" : "video/link",
			url,
		})),
	];
}

function withoutInput(inputs: VideoInputs, id: string): VideoInputs {
	return {
		start: id === "start" ? undefined : inputs.start,
		end: id === "end" ? undefined : inputs.end,
		pictures: inputs.pictures.filter((picture) => picture.id !== id),
		videos: inputs.videos.filter((url) => url !== id),
		audios: inputs.audios.filter((url) => url !== id),
	};
}

export function VideoStudio({
	organizationId,
	projectId,
}: {
	organizationId: string;
	projectId: string;
}) {
	const safety = useSafety();
	const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
	const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
	const { models, setModels, catalogue, error, retry } =
		useStudioModels("video");
	const video = useVideoRequest(models, catalogue);
	const { abilities, inputs, setInputs } = video;
	const [selectedId, setSelectedId] = useState<string>();
	const [browsing, setBrowsing] = useState(false);
	const history = api.useQuery("get", historyPath, {
		params: { query: { organizationId } },
	});
	/** History rows by generation, for videos that start after the first. */
	const rowsRef = useRef(new Map<string, string>());
	const generation = useGeneration<VideoGeneration>(
		historyPath,
		async (value, id) => {
			const row = rowsRef.current.get(id);
			if (row) {
				await client.PATCH("/playground/video-history/{id}", {
					params: { path: { id: row } },
					body: { models: value.models },
				});
				return;
			}
			const { data } = await client.POST(historyPath, { body: value });
			if (data) {
				rowsRef.current.set(id, data.item.id);
			}
		},
	);

	const first = useAttachments({
		room: 1,
		onAdd: (items) =>
			setInputs((current) => ({
				...noVideoInputs,
				start: items[0] ?? current.start,
				end: current.end,
			})),
	});
	const last = useAttachments({
		room: 1,
		onAdd: (items) =>
			setInputs((current) => ({
				...noVideoInputs,
				start: current.start,
				end: items[0] ?? current.end,
			})),
	});
	const reference = useAttachments({
		room: Math.max(0, video.maxPictures - inputs.pictures.length),
		onAdd: (items) =>
			setInputs((current) => ({
				...current,
				start: undefined,
				end: undefined,
				pictures: [...current.pictures, ...items],
			})),
	});
	const nested = (
		actions: MenuAction[],
		submenu: string,
		submenuIcon: MenuAction["submenuIcon"],
	) => actions.map((action) => ({ ...action, submenu, submenuIcon }));
	const addLink = (kind: "videos" | "audios") => (url: string) =>
		setInputs((current) => ({
			...current,
			start: undefined,
			end: undefined,
			[kind]: [...new Set([...current[kind], url])].slice(0, maxVideoLinks),
		}));
	const menu = [
		...(abilities.frames ? nested(first.actions, "First frame", "image") : []),
		...(abilities.endFrame && !abilities.pictureRequired
			? nested(last.actions, "Last frame", "image")
			: []),
		...(abilities.pictures
			? nested(reference.actions, "Reference picture", "photos")
			: []),
		abilities.videos && {
			title: "Reference video link…",
			icon: "video" as const,
			section: "links",
			disabled: inputs.videos.length >= maxVideoLinks,
			onPress: () => askForLink("Reference video", addLink("videos")),
		},
		abilities.audios && {
			title: "Reference sound link…",
			icon: "audio" as const,
			section: "links",
			disabled: inputs.audios.length >= maxVideoLinks,
			onPress: () => askForLink("Reference sound", addLink("audios")),
		},
	];

	const generate = useMutation({
		mutationFn: async (draft?: {
			jobId: string;
			model: string;
			prompt: string;
		}) => {
			if (draft) {
				const result = await createVideo(projectId, {
					model: draft.model,
					draft_id: draft.jobId,
				});
				if (!result.jobId) {
					throw new Error(result.error ?? "Could not start the 1080p render.");
				}
				setSelectedId(undefined);
				const render: VideoGeneration = {
					organizationId,
					prompt: `1080p · ${draft.prompt}`,
					models: [{ ...result, modelName: modelName(catalogue, draft.model) }],
				};
				generation.finish(generation.show(render), render);
				return;
			}
			const problem = video.problem();
			if (problem) {
				throw new Error(problem);
			}
			const frame = (item?: Attachment) =>
				item ? { dataUrl: item.url, mediaType: item.mediaType } : null;
			const value: VideoGeneration = {
				organizationId,
				prompt: video.prompt.trim() || "Video from keyframes",
				models: [],
				...(video.mode === "frames" && {
					frameInputs: { start: frame(inputs.start), end: frame(inputs.end) },
				}),
				...(inputs.pictures.length > 0 && {
					referenceImages: inputs.pictures.map((item) => ({
						dataUrl: item.url,
						mediaType: item.mediaType,
					})),
				}),
			};
			setSelectedId(undefined);
			const id = generation.show(value);
			scrollRef.current?.scrollTo({ y: 0, animated: true });
			const named = (results: VideoGeneration["models"]) => ({
				...value,
				models: results.map((result) => ({
					...result,
					modelName: modelName(catalogue, result.modelId),
				})),
			});
			let filed = false;
			const started = named(
				await startVideos(projectId, models.map(video.build), (results) => {
					if (filed) {
						generation.finish(id, named(results));
					}
				}),
			);
			if (started.models.some((result) => result.jobId)) {
				video.clear();
				generation.finish(id, started);
				filed = true;
			} else {
				generation.update(id, started);
			}
		},
	});
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: ["get", historyPath] });
	const remove = api.useMutation("delete", "/playground/video-history/{id}", {
		onSuccess: () => {
			setSelectedId(undefined);
			void refresh();
		},
	});
	const rename = api.useMutation("patch", "/playground/video-history/{id}", {
		onSuccess: refresh,
	});

	const busy = generate.isPending;
	const items = history.data?.items.filter(
		(item) =>
			!item.models.some((model) =>
				safety.items.includes(`video:${model.jobId}`),
			),
	);
	const selected = items?.find((item) => item.id === selectedId);
	const shown = selected ?? generation.current;
	const headerActions = useHeaderActions(
		<View style={[styles.row, { gap: 0 }]}>
			<IconButton
				name="history"
				accessibilityLabel="Your videos"
				onPress={() => setBrowsing(true)}
			/>
			{!!shown && !busy && (
				<IconButton
					name="plus"
					accessibilityLabel="New video"
					onPress={() =>
						generation.startOver(() => {
							setSelectedId(undefined);
							inputRef.current?.focus();
						})
					}
				/>
			)}
		</View>,
		[!!shown, busy, generation.atRisk],
	);
	const historyProps = {
		noun: "video",
		entries: items?.map((item) => ({
			id: item.id,
			title: item.prompt,
			createdAt: item.createdAt,
			detail: item.models
				.map((model) => modelName(catalogue, model.modelId))
				.join(", "),
		})),
		loading: history.isPending,
		error: history.error ?? remove.error ?? rename.error,
		onRetry: () => void history.refetch(),
		onOpen: setSelectedId,
		onRename: (id: string, prompt: string) =>
			rename.mutate({ params: { path: { id } }, body: { prompt } }),
		onDelete: (id: string) => remove.mutate({ params: { path: { id } } }),
		deleteNote: "A video still being made is not stopped.",
	};
	return (
		<Studio
			scrollRef={scrollRef}
			composer={(onHeight) => (
				<Composer
					inputRef={inputRef}
					label="Describe your video"
					placeholder={
						video.promptOptional
							? "Describe the motion (optional)"
							: "Describe your video"
					}
					value={video.prompt}
					onChangeText={video.setPrompt}
					editable={!busy}
					attachments={inputTiles(inputs)}
					onRemoveAttachment={(id) =>
						setInputs((current) => withoutInput(current, id))
					}
					menuLabel="Add a frame or reference"
					menu={menu.some(Boolean) ? menu : undefined}
					menuBusy={first.busy || last.busy || reference.busy || busy}
					options={
						<>
							<ModelChips
								models={models}
								max={3}
								output="video"
								label="Video model"
								disabled={busy}
								onChange={setModels}
							/>
							{video.ready && (
								<>
									<ChoiceChip
										label="Length"
										icon="timer"
										value={String(video.duration)}
										options={video.durations.map(String)}
										format={(seconds) => `${seconds} seconds`}
										disabled={busy}
										onChange={(seconds) =>
											video.setDuration(Number(seconds) as VideoDuration)
										}
									/>
									{video.orientations.length > 0 && !video.promptOptional && (
										<ChoiceChip
											label="Shape"
											icon="aspect"
											value={video.orientation}
											options={video.orientations}
											format={getVideoOrientationLabel}
											disabled={busy}
											onChange={video.setOrientation}
										/>
									)}
									<ChoiceChip
										label="Resolution"
										icon="quality"
										value={video.resolution}
										options={video.resolutions}
										format={(value) =>
											video.kling
												? value === "480p"
													? "480p draft"
													: "1080p final"
												: getVideoResolutionLabel(value)
										}
										disabled={busy}
										onChange={video.setResolution}
									/>
									<Chip
										icon="audio"
										title={
											video.soundVaries
												? "Sound varies"
												: video.sound
													? "Sound on"
													: "No sound"
										}
										accessibilityLabel="Generate sound"
										selected={video.sound}
										disabled={busy || !video.canToggleSound}
										onPress={() => video.setSound(!video.sound)}
									/>
									{abilities.reasoning && (
										<ChoiceChip
											label="Prompt reasoning"
											icon="brain"
											value={video.reasoning}
											options={["low", "high"]}
											format={(value) =>
												value === "high" ? "Thinks more" : "Thinks less"
											}
											disabled={busy}
											onChange={video.setReasoning}
										/>
									)}
								</>
							)}
						</>
					}
					working={busy}
					sendLabel="Create video"
					canSend={
						!busy &&
						!generation.unsaved &&
						models.length > 0 &&
						(!!video.prompt.trim() || video.promptOptional)
					}
					onSend={() => generate.mutate(undefined)}
					onHeight={onHeight}
					notice={
						<ErrorNotice
							error={
								generate.error ??
								first.error ??
								last.error ??
								reference.error ??
								error
							}
							onRetry={error ? retry : undefined}
						/>
					}
				/>
			)}
		>
			{headerActions}
			<UnsavedNotice
				what="Your video is on its way"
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
									<ResultHeading model={model} detail="Starting" />
									<ResultPlaceholder
										label="Starting your video"
										aspectRatio={16 / 9}
									/>
								</View>
							))
						: shown.models.map((result, index) => (
								<VideoResult
									key={`${result.jobId ?? result.modelId}-${index}`}
									result={result}
									prompt={shown.prompt}
									waiting={!selected}
									onHidden={() => {
										const made = generation.current?.models;
										if (made?.some(({ jobId }) => jobId === result.jobId)) {
											generation.hide(generation.id);
										}
										setSelectedId(undefined);
									}}
									projectId={projectId}
									onFinishDraft={
										busy || generation.unsaved
											? undefined
											: (jobId) =>
													generate.mutate({
														jobId,
														model: result.modelId,
														prompt: shown.prompt,
													})
									}
								/>
							))}
					<View style={styles.wrap}>
						<Chip
							icon="retry"
							title="Use these words again"
							disabled={busy}
							onPress={() => {
								video.setPrompt(shown.prompt.replace(/^1080p · /, ""));
								inputRef.current?.focus();
							}}
						/>
					</View>
				</>
			) : (
				<>
					<StudioIntro
						title="Roll camera"
						message="Describe a scene, or bring a picture to life. Videos keep rendering after you leave."
						ideas={videoStudioSuggestions}
						disabled={busy}
						onIdea={(idea) => {
							video.setPrompt(idea);
							inputRef.current?.focus();
						}}
					/>
					<ShotLibrary
						chosen={video.shot?.id}
						canAddFrame={abilities.frames && video.mode === "none"}
						disabled={busy}
						onUse={(shot, frame) => {
							video.setShot(shot.id);
							if (frame) {
								setInputs({ ...noVideoInputs, start: frame });
							}
						}}
					/>
					<RecentHistory
						{...historyProps}
						onShowAll={() => setBrowsing(true)}
					/>
				</>
			)}
			<HistorySheet
				{...historyProps}
				visible={browsing}
				title="Your videos"
				onClose={() => setBrowsing(false)}
			/>
		</Studio>
	);
}
