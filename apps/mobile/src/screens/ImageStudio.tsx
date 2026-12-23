import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Pressable, View, useWindowDimensions } from "react-native";

import { api, client, queryClient } from "@/api/client";
import {
	defaultImageSettings,
	drawsOne,
	fitImageSettings,
	generateImages,
} from "@/api/images";
import { Composer } from "@/components/Composer";
import { HistoryThumbnail } from "@/components/HistoryThumbnail";
import { ImageOptionChips } from "@/components/ImageOptions";
import { PictureResults } from "@/components/studio/PictureResults";
import {
	ModelChips,
	PromptHeading,
	Studio,
	StudioIntro,
	UnsavedNotice,
} from "@/components/studio/Studio";
import { HistorySheet } from "@/components/studio/StudioHistory";
import {
	Button,
	ErrorNotice,
	IconButton,
	Loading,
	SectionTitle,
	styles,
} from "@/components/ui";
import { useAttachments } from "@/hooks/use-attachments";
import { useGeneration } from "@/hooks/use-generation";
import { useHeaderActions } from "@/hooks/use-header-actions";
import { useStudioModels } from "@/hooks/use-studio-models";
import { inlineImage } from "@/lib/export-image";
import { findModel, modelName, selectedMappings } from "@/lib/models";
import { useSafety } from "@/lib/safety";
import { readingWidth } from "@/lib/theme";
import { takeTurns } from "@/lib/turns";

import { getModelImageConfig } from "@llmgateway/shared/image-generation-config";
import { heroSuggestionGroups } from "@llmgateway/shared/lounge-suggestions";

import type { Attachment } from "@/api/chat-messages";
import type { GeneratedImage } from "@/api/images";
import type { PictureResult } from "@/components/studio/PictureResults";
import type { ComponentRef } from "react";
import type { ScrollView, TextInput } from "react-native";

interface Generation {
	prompt: string;
	inputs: GeneratedImage[];
	models: PictureResult[];
}

const historyPath = "/playground/image-history";

export function ImageStudio({
	organizationId,
	projectId,
	initialPrompt = "",
}: {
	organizationId: string;
	projectId: string;
	initialPrompt?: string;
}) {
	const { width } = useWindowDimensions();
	const safety = useSafety();
	const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
	const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
	const controllerRef = useRef<AbortController | null>(null);
	const { models, setModels, catalogue, error, retry } =
		useStudioModels("image");
	const [prompt, setPrompt] = useState(initialPrompt);
	const [shared, setShared] = useState(() => defaultImageSettings(models[0]));
	const [count, setCount] = useState(1);
	const [inputs, setInputs] = useState<Attachment[]>([]);
	const [selectedId, setSelectedId] = useState<string>();
	const [browsing, setBrowsing] = useState(false);
	const history = api.useQuery("get", historyPath, {
		params: { query: { organizationId } },
	});
	const detail = api.useQuery(
		"get",
		"/playground/image-history/{id}",
		{ params: { path: { id: selectedId ?? "" } } },
		{ enabled: !!selectedId },
	);
	const generation = useGeneration<Generation>(historyPath, (value, id) =>
		client.POST(historyPath, {
			body: {
				id,
				organizationId,
				prompt: value.prompt,
				models: value.models,
				inputImages: value.inputs.map((image) => ({
					dataUrl: `data:${image.mediaType};base64,${image.base64}`,
					mediaType: image.mediaType,
				})),
			},
		}),
	);

	const settings = models.map((model) => fitImageSettings(model, shared));
	const inputLimit = Math.min(
		...models.map((model) =>
			model === "auto" ||
			findModel(catalogue, model)?.mappings.some((mapping) => mapping.vision)
				? getModelImageConfig(model).maxInputImages
				: 0,
		),
	);
	const needsPicture = models.some(
		(model) => findModel(catalogue, model)?.imageInputRequired,
	);
	const hasFlex = (model: string) =>
		selectedMappings(catalogue, model).some((mapping) =>
			mapping.serviceTiers?.includes("flex"),
		);

	const generate = useMutation({
		mutationFn: async () => {
			const words = prompt.trim();
			if (inputs.length > inputLimit) {
				throw new Error(
					inputLimit
						? `These models accept at most ${inputLimit} pictures. Remove some first.`
						: "This model does not take pictures. Remove them or choose another.",
				);
			}
			if (needsPicture && !inputs.length) {
				throw new Error("This model edits pictures. Add one to start.");
			}
			const references = inputs.flatMap((item) => inlineImage(item.url) ?? []);
			const base: Generation = {
				prompt: words,
				inputs: references,
				models: settings.map((option) => ({
					modelId: option.model,
					modelName: modelName(catalogue, option.model),
					imageSize: option.size,
					images: [],
					pending: drawsOne(option) ? 1 : count,
				})),
			};
			const controller = new AbortController();
			controllerRef.current = controller;
			setSelectedId(undefined);
			setPrompt("");
			setInputs([]);
			let live = base;
			const id = generation.show(live);
			scrollRef.current?.scrollTo({ y: 0, animated: true });
			const takeTurn = takeTurns();
			await Promise.all(
				settings.map(async (option, index) => {
					const { pending: _, ...entry } = base.models[index];
					let result: PictureResult;
					try {
						const drawn = await takeTurn(() =>
							generateImages(
								projectId,
								words,
								{ ...option, flex: !!shared.flex && hasFlex(option.model) },
								references,
								count,
								controller.signal,
							),
						);
						result = { ...entry, images: drawn.images };
					} catch (cause) {
						result = {
							...entry,
							error: controller.signal.aborted
								? "Stopped."
								: cause instanceof Error
									? cause.message
									: "The picture could not be created.",
						};
					}
					live = {
						...live,
						models: live.models.map((model, at) =>
							at === index ? result : model,
						),
					};
					generation.update(id, live);
				}),
			);
			if (live.models.some((model) => model.images.length)) {
				generation.finish(id, live);
			} else {
				setPrompt((current) => current || words);
				setInputs((current) => (current.length ? current : inputs));
			}
		},
	});
	const attach = useAttachments({
		room: Math.max(0, inputLimit - inputs.length),
		onAdd: (items) => {
			setShared((current) => ({ ...current, format: "image" }));
			setInputs((current) => [...current, ...items]);
		},
	});
	const remove = api.useMutation("delete", "/playground/image-history/{id}", {
		onSuccess: () => {
			setSelectedId(undefined);
			void queryClient.invalidateQueries({ queryKey: ["get", historyPath] });
		},
	});
	const rename = api.useMutation("patch", "/playground/image-history/{id}", {
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: ["get", historyPath] });
			await queryClient.invalidateQueries({
				queryKey: ["get", "/playground/image-history/{id}"],
			});
		},
	});

	const busy = generate.isPending;
	const shown: Generation | undefined = selectedId
		? detail.data && {
				prompt: detail.data.item.prompt,
				inputs: [],
				models: detail.data.item.models,
			}
		: generation.current;
	const empty = !selectedId && !generation.current;
	const startOver = () =>
		generation.startOver(() => {
			setSelectedId(undefined);
			inputRef.current?.focus();
		});
	const headerActions = useHeaderActions(
		<View style={[styles.row, { gap: 0 }]}>
			<IconButton
				name="history"
				accessibilityLabel="Your pictures"
				onPress={() => setBrowsing(true)}
			/>
			{!empty && !busy && (
				<IconButton
					name="plus"
					accessibilityLabel="New picture"
					onPress={startOver}
				/>
			)}
		</View>,
		[empty, busy, generation.atRisk],
	);
	const items = history.data?.items.filter(
		(item) => !safety.items.includes(`image:${item.id}`),
	);
	const columns = Math.min(width, readingWidth) >= 600 ? 5 : 3;
	return (
		<Studio
			scrollRef={scrollRef}
			composer={(onHeight) => (
				<Composer
					inputRef={inputRef}
					label="Describe your picture"
					placeholder={
						inputs.length ? "Describe the change" : "Describe your picture"
					}
					value={prompt}
					onChangeText={setPrompt}
					attachments={inputs}
					onRemoveAttachment={(id) =>
						setInputs((current) => current.filter((item) => item.id !== id))
					}
					menuLabel="Add a picture"
					menu={inputLimit > 0 ? attach.actions : undefined}
					menuBusy={attach.busy || busy}
					options={
						<>
							<ModelChips
								models={models}
								max={4}
								output="image"
								label="Image model"
								disabled={busy}
								onChange={(next) => {
									if (next[0] !== models[0]) {
										setShared((current) => ({
											...fitImageSettings(next[0], current),
											quality: defaultImageSettings(next[0]).quality,
										}));
									}
									setModels(next);
								}}
							/>
							<ImageOptionChips
								value={settings[0]}
								onChange={setShared}
								count={count}
								onCountChange={setCount}
								single={settings.every(drawsOne)}
								hasReferences={inputs.length > 0}
								supportsFlex={models.some(hasFlex)}
								disabled={busy}
							/>
						</>
					}
					working={busy}
					stopLabel="Stop drawing"
					onStop={() => controllerRef.current?.abort()}
					sendLabel={inputs.length ? "Edit picture" : "Create picture"}
					canSend={
						!!prompt.trim() &&
						!busy &&
						!generation.saving &&
						!generation.unsaved
					}
					onSend={() => generate.mutate()}
					onHeight={onHeight}
					notice={
						<ErrorNotice
							error={generate.error ?? attach.error ?? error}
							onRetry={error ? retry : undefined}
						/>
					}
				/>
			)}
		>
			{headerActions}
			{empty && (
				<StudioIntro
					title="Picture something new"
					message="Describe it, or start from a photo of your own. Up to four models can draw the same idea."
					ideas={heroSuggestionGroups["Image gen"]}
					onIdea={(idea) => {
						setPrompt(idea);
						inputRef.current?.focus();
					}}
				/>
			)}
			<UnsavedNotice
				what="Your pictures are ready"
				saving={generation.saving}
				error={generation.error}
				onRetry={generation.retry}
			/>
			{selectedId && detail.isPending && <Loading />}
			<ErrorNotice error={detail.error} onRetry={() => void detail.refetch()} />
			{shown && (
				<>
					<PromptHeading prompt={shown.prompt} />
					<PictureResults
						prompt={shown.prompt}
						results={shown.models}
						reference={`image:${selectedId ?? generation.id}`}
						busy={busy}
						onHidden={() => {
							if (!selectedId) {
								generation.hide();
							}
							setSelectedId(undefined);
						}}
						onEdit={(image) => {
							setShared((current) => ({ ...current, format: "image" }));
							setInputs([
								{
									id: "picture-to-edit",
									name: "Picture",
									mediaType: image.mediaType,
									url: `data:${image.mediaType};base64,${image.base64}`,
								},
							]);
							inputRef.current?.focus();
						}}
						onReuse={() => {
							setPrompt(shown.prompt);
							inputRef.current?.focus();
						}}
					/>
				</>
			)}
			<ErrorNotice
				error={history.error ?? remove.error ?? rename.error}
				onRetry={history.isError ? () => void history.refetch() : undefined}
			/>
			{empty && !!items?.length && (
				<View style={{ gap: 10 }}>
					<SectionTitle
						title="Your pictures"
						action={
							<Button
								title="See all"
								quiet
								compact
								onPress={() => setBrowsing(true)}
							/>
						}
					/>
					<View style={{ flexDirection: "row", flexWrap: "wrap", margin: -3 }}>
						{items.slice(0, columns * 3).map((item) => (
							<View
								key={item.id}
								style={{ width: `${100 / columns}%`, padding: 3 }}
							>
								<Pressable
									role="button"
									aria-label={`Open ${item.prompt}`}
									onPress={() => setSelectedId(item.id)}
									style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}
								>
									<HistoryThumbnail id={item.id} size="100%" radius={14} />
								</Pressable>
							</View>
						))}
					</View>
				</View>
			)}
			<HistorySheet
				visible={browsing}
				title="Your pictures"
				noun="picture"
				onClose={() => setBrowsing(false)}
				entries={items?.map((item) => ({
					id: item.id,
					title: item.prompt,
					createdAt: item.createdAt,
					detail: item.models
						.map((model) => modelName(catalogue, model.modelId))
						.join(", "),
					leading: <HistoryThumbnail id={item.id} />,
				}))}
				loading={history.isPending}
				error={history.error ?? remove.error ?? rename.error}
				onRetry={() => void history.refetch()}
				onOpen={setSelectedId}
				onRename={(id, title) =>
					rename.mutate({ params: { path: { id } }, body: { prompt: title } })
				}
				onDelete={(id) => remove.mutate({ params: { path: { id } } })}
				deleteNote="Copies saved on your device are kept."
			/>
		</Studio>
	);
}
