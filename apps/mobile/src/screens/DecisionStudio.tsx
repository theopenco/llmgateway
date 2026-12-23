import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Image, Pressable, Text, View } from "react-native";

import { api, client, queryClient } from "@/api/client";
import { acceptsImages, decisionImage, runDecision } from "@/api/decisions";
import { Composer } from "@/components/Composer";
import { DecisionAnswers } from "@/components/studio/DecisionAnswers";
import { QuestionEditor } from "@/components/studio/QuestionEditor";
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
	Button,
	Card,
	Chip,
	colors,
	ErrorNotice,
	Icon,
	IconButton,
	ListRow,
	ListSection,
	Loading,
	Menu,
	SectionTitle,
	styles,
} from "@/components/ui";
import { useAttachments } from "@/hooks/use-attachments";
import { useGeneration } from "@/hooks/use-generation";
import { useHeaderActions } from "@/hooks/use-header-actions";
import { useStudioModels } from "@/hooks/use-studio-models";
import { inlineImage } from "@/lib/export-image";
import { modelName } from "@/lib/models";
import { hideItem, isHidden, useSafety } from "@/lib/safety";
import { radius } from "@/lib/theme";

import {
	createDecisionQuestion,
	DECISION_QUESTION_TYPE_LABELS,
	decisionQuestionName,
	decisionScenarios,
	MAX_DECISION_INPUT_IMAGES,
	MAX_DECISION_MODELS,
	MAX_DECISION_QUESTIONS,
	validateDecisionQuestions,
} from "@llmgateway/shared/decision-studio";

import type { Attachment } from "@/api/chat-messages";
import type { DecisionRun } from "@/components/studio/DecisionAnswers";
import type {
	DecisionInputImage,
	DecisionQuestion,
} from "@llmgateway/shared/decision-studio";
import type { ComponentRef } from "react";
import type { ScrollView, TextInput } from "react-native";

const historyPath = "/playground/decision-history";

function toAttachment(image: DecisionInputImage, index: number): Attachment {
	return {
		id: `image-${index}`,
		name: `Picture ${index + 1}`,
		mediaType: image.mediaType,
		url: image.dataUrl,
	};
}

function QuestionCard({
	question,
	index,
	count,
	disabled,
	onEdit,
	onMove,
	onRemove,
}: {
	question: DecisionQuestion;
	index: number;
	count: number;
	disabled: boolean;
	onEdit: () => void;
	onMove: (offset: number) => void;
	onRemove: () => void;
}) {
	const options =
		question.type === "choice"
			? question.choices.map((choice) => choice.value)
			: question.type === "score"
				? question.levels.map((level) => level.label)
				: [];
	return (
		<Card style={{ padding: 0, gap: 0 }}>
			<View style={{ flexDirection: "row", alignItems: "flex-start" }}>
				<Pressable
					role="button"
					aria-label={`Edit question ${index + 1}`}
					disabled={disabled}
					onPress={onEdit}
					style={({ pressed }) => ({
						flex: 1,
						padding: 16,
						paddingRight: 0,
						gap: 4,
						opacity: pressed ? 0.6 : 1,
					})}
				>
					<Text style={styles.eyebrow}>
						{decisionQuestionName(question, index)} ·{" "}
						{DECISION_QUESTION_TYPE_LABELS[question.type].label}
					</Text>
					<Text
						style={[
							styles.body,
							{ lineHeight: 22 },
							!question.instructions && { color: colors.placeholder },
						]}
					>
						{question.instructions || "Tap to write your question"}
					</Text>
					{options.some(Boolean) && (
						<Text style={styles.muted}>
							{options.filter(Boolean).join(" · ")}
						</Text>
					)}
				</Pressable>
				<Menu
					label={`Options for question ${index + 1}`}
					disabled={disabled}
					actions={[
						{ title: "Edit", icon: "edit", onPress: onEdit },
						index > 0 && {
							title: "Move up",
							onPress: () => onMove(-1),
						},
						index < count - 1 && {
							title: "Move down",
							onPress: () => onMove(1),
						},
						count > 1 && {
							title: "Remove",
							icon: "trash",
							destructive: true,
							onPress: onRemove,
						},
					]}
				>
					<View
						style={{
							width: 48,
							height: 48,
							alignItems: "center",
							justifyContent: "center",
						}}
					>
						<Icon name="more" size={17} color="muted" />
					</View>
				</Menu>
			</View>
		</Card>
	);
}

export function DecisionStudio({
	organizationId,
	projectId,
}: {
	organizationId: string;
	projectId: string;
}) {
	const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
	const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
	const { models, setModels, catalogue, error, retry } =
		useStudioModels("decision");
	const [input, setInput] = useState("");
	const [images, setImages] = useState<Attachment[]>([]);
	const [questions, setQuestions] = useState<DecisionQuestion[]>(() => [
		createDecisionQuestion("predicate"),
	]);
	const [editing, setEditing] = useState<number>();
	const [selectedId, setSelectedId] = useState<string>();
	const [browsing, setBrowsing] = useState(false);
	const history = api.useQuery("get", historyPath, {
		params: { query: { organizationId } },
	});
	const detail = api.useQuery(
		"get",
		"/playground/decision-history/{id}",
		{ params: { path: { id: selectedId ?? "" } } },
		{ enabled: !!selectedId },
	);
	const refresh = async () => {
		await queryClient.invalidateQueries({ queryKey: ["get", historyPath] });
		await queryClient.invalidateQueries({
			queryKey: ["get", "/lounge/points/me"],
		});
	};
	const safety = useSafety();
	/** History names a decision itself: what it was called here, and there. */
	const savedAsRef = useRef(new Map<string, string>());
	const generation = useGeneration<DecisionRun>(
		historyPath,
		async (value, id) => {
			const { data } = await client.POST(historyPath, {
				body: {
					organizationId,
					prompt: value.prompt,
					inputImages: value.inputImages,
					questions: value.questions,
					models: value.models,
				},
			});
			await queryClient.invalidateQueries({
				queryKey: ["get", "/lounge/points/me"],
			});
			if (data) {
				savedAsRef.current.set(id, data.item.id);
				if (isHidden(`decision:${id}`)) {
					hideItem(`decision:${data.item.id}`);
				}
			}
			return data?.item.id;
		},
	);
	const readsImages =
		models.length > 0 &&
		models.every((model) => acceptsImages(model, [...catalogue]));
	const problem =
		!input.trim() && !images.length
			? "Write or paste what needs a decision."
			: images.length && !readsImages
				? "This model reads text only. Remove the pictures."
				: validateDecisionQuestions(questions);
	const generate = useMutation({
		mutationFn: async () => {
			const inputImages = images.flatMap((item) => {
				const image = inlineImage(item.url);
				return image ? [decisionImage(image.base64, image.mediaType)] : [];
			});
			const value: DecisionRun = {
				prompt: input.trim(),
				inputImages,
				questions,
				models: [],
			};
			setSelectedId(undefined);
			const id = generation.show(value);
			scrollRef.current?.scrollTo({ y: 0, animated: true });
			const results = await Promise.all(
				models.map(async (model) => ({
					...(await runDecision(
						projectId,
						model,
						value.prompt,
						inputImages,
						questions,
					)),
					modelName: modelName(catalogue, model),
				})),
			);
			if (results.some((result) => result.answers)) {
				setInput("");
				setImages([]);
				generation.finish(id, { ...value, models: results });
			} else {
				generation.update(id, { ...value, models: results });
			}
		},
	});
	const attach = useAttachments({
		room: MAX_DECISION_INPUT_IMAGES - images.length,
		maxEdge: 1280,
		onAdd: (items) => {
			for (const item of items) {
				const image = inlineImage(item.url);
				if (image) {
					decisionImage(image.base64, image.mediaType);
				}
			}
			setImages((current) => [...current, ...items]);
		},
	});
	const remove = api.useMutation(
		"delete",
		"/playground/decision-history/{id}",
		{
			onSuccess: (_data, variables) => {
				setSelectedId((current) =>
					current === variables.params.path.id ? undefined : current,
				);
				void refresh();
			},
		},
	);
	const rename = api.useMutation("patch", "/playground/decision-history/{id}", {
		onSuccess: async () => {
			await refresh();
			await queryClient.invalidateQueries({
				queryKey: ["get", "/playground/decision-history/{id}"],
			});
		},
	});

	const busy = generate.isPending;
	const saved = selectedId ? detail.data?.item : undefined;
	const shown: DecisionRun | undefined = selectedId
		? saved && { ...saved, inputImages: saved.inputImages ?? [] }
		: generation.current;
	const load = (value: {
		prompt: string;
		questions: readonly DecisionQuestion[];
		inputImages?: DecisionInputImage[];
	}) =>
		generation.startOver(() => {
			setSelectedId(undefined);
			setInput(value.prompt);
			setQuestions([...value.questions]);
			setImages((value.inputImages ?? []).map(toAttachment));
			scrollRef.current?.scrollTo({ y: 0, animated: true });
		});
	const addQuestion = () => {
		setEditing(questions.length);
		setQuestions([...questions, createDecisionQuestion("predicate")]);
	};
	const pristine =
		!input.trim() &&
		!images.length &&
		questions.length === 1 &&
		!questions[0].instructions;
	const headerActions = useHeaderActions(
		<View style={[styles.row, { gap: 0 }]}>
			<IconButton
				name="history"
				accessibilityLabel="Your decisions"
				onPress={() => setBrowsing(true)}
			/>
			{(!!shown || !pristine) && !busy && (
				<IconButton
					name="plus"
					accessibilityLabel="New decision"
					onPress={() =>
						load({
							prompt: "",
							questions: [createDecisionQuestion("predicate")],
						})
					}
				/>
			)}
		</View>,
		[!!shown, pristine, busy, generation.atRisk],
	);
	const items = history.data?.items.filter(
		(item) => !safety.items.includes(`decision:${item.id}`),
	);
	const historyProps = {
		noun: "decision",
		entries: items?.map((item) => ({
			id: item.id,
			title: item.title?.trim() || item.prompt.slice(0, 120) || "Untitled",
			createdAt: item.createdAt,
			detail: `${item.questions.length} ${item.questions.length === 1 ? "question" : "questions"}`,
		})),
		loading: history.isPending,
		error: history.error ?? remove.error ?? rename.error,
		onRetry: () => void history.refetch(),
		onOpen: setSelectedId,
		onRename: (id: string, title: string) =>
			rename.mutate({ params: { path: { id } }, body: { title } }),
		onDelete: (id: string) => remove.mutate({ params: { path: { id } } }),
	};
	return (
		<Studio
			scrollRef={scrollRef}
			composer={(onHeight) => (
				<Composer
					inputRef={inputRef}
					label="Text to decide on"
					placeholder="Paste what needs a decision"
					value={input}
					onChangeText={setInput}
					editable={!busy}
					attachments={images}
					onRemoveAttachment={(id) =>
						setImages((current) => current.filter((item) => item.id !== id))
					}
					menuLabel="Add a picture"
					menu={readsImages ? attach.actions : undefined}
					menuBusy={attach.busy || busy}
					options={
						<>
							<ModelChips
								models={models}
								max={MAX_DECISION_MODELS}
								output="decision"
								label="Decision model"
								disabled={busy}
								onChange={setModels}
							/>
							<Chip
								icon="decide"
								title={`${questions.length} ${questions.length === 1 ? "question" : "questions"}`}
								accessibilityLabel="Show questions"
								disabled={busy}
								onPress={() => {
									if (shown) {
										load(shown);
									} else {
										setEditing(0);
									}
								}}
							/>
						</>
					}
					working={busy}
					sendLabel="Run decision"
					canSend={!busy && !problem && !generation.unsaved && !!models.length}
					onSend={() => generate.mutate()}
					onHeight={onHeight}
					notice={
						<>
							<ErrorNotice
								error={generate.error ?? attach.error ?? error}
								onRetry={error ? retry : undefined}
							/>
							{!!problem && !pristine && !shown && (
								<Text style={[styles.caption, { textAlign: "center" }]}>
									{problem}
								</Text>
							)}
						</>
					}
				/>
			)}
		>
			{headerActions}
			<UnsavedNotice
				what="Your answers are ready"
				saving={generation.saving}
				error={generation.error}
				onRetry={generation.retry}
			/>
			{selectedId && detail.isPending && <Loading />}
			<ErrorNotice error={detail.error} onRetry={() => void detail.refetch()} />
			{shown && (
				<>
					<PromptHeading
						prompt={
							("title" in shown && shown.title?.trim()) ||
							shown.prompt ||
							"Pictures"
						}
					/>
					{shown.inputImages.length > 0 && (
						<View style={styles.wrap}>
							{shown.inputImages.map((image, index) => (
								<Image
									key={index}
									accessibilityLabel={`Picture ${index + 1}`}
									source={{ uri: image.dataUrl }}
									style={{
										width: 72,
										height: 72,
										borderRadius: radius.medium,
										backgroundColor: colors.surface,
									}}
								/>
							))}
						</View>
					)}
					{shown.models.length === 0
						? models.map((model, index) => (
								<View key={index} style={{ gap: 12 }}>
									<ResultHeading model={model} />
									{questions.map((_, at) => (
										<ResultPlaceholder
											key={at}
											label="Weighing the options"
											height={120}
										/>
									))}
								</View>
							))
						: shown.models.map((result, index) => (
								<DecisionAnswers
									key={`${result.modelId}-${index}`}
									result={result}
									run={shown}
									reference={`decision:${selectedId ?? generation.id}`}
									onHidden={() => {
										const id = selectedId ?? generation.id ?? "";
										const savedAs = savedAsRef.current.get(id);
										if (savedAs) {
											hideItem(`decision:${savedAs}`);
										}
										generation.hide(id);
										generation.hide(savedAs);
										setSelectedId(undefined);
									}}
								/>
							))}
					{!busy && (
						<View style={styles.wrap}>
							<Chip
								icon="edit"
								title="Edit and run again"
								onPress={() => load(shown)}
							/>
						</View>
					)}
				</>
			)}
			{!shown && !selectedId && (
				<>
					<StudioIntro
						title="Get a straight answer"
						message="Ask yes or no, pick one, or rate. Every option comes back with its odds."
					/>
					{pristine && (
						<ListSection title="Start from an example">
							{decisionScenarios.map((scenario) => (
								<ListRow
									key={scenario.label}
									title={scenario.label}
									subtitle={scenario.questions
										.map((question, index) =>
											decisionQuestionName(question, index).replaceAll(
												"_",
												" ",
											),
										)
										.join(", ")}
									onPress={() =>
										load({
											prompt: scenario.input,
											questions: scenario.questions,
										})
									}
								/>
							))}
						</ListSection>
					)}
					<View style={{ gap: 12 }}>
						<SectionTitle title="Your questions" />
						{questions.map((question, index) => (
							<QuestionCard
								key={index}
								question={question}
								index={index}
								count={questions.length}
								disabled={busy}
								onEdit={() => setEditing(index)}
								onMove={(offset) =>
									setQuestions((current) => {
										const next = [...current];
										const [moved] = next.splice(index, 1);
										next.splice(index + offset, 0, moved);
										return next;
									})
								}
								onRemove={() =>
									setQuestions((current) =>
										current.filter((_, at) => at !== index),
									)
								}
							/>
						))}
						{questions.length < MAX_DECISION_QUESTIONS && (
							<Button
								title="Add question"
								icon="plus"
								secondary
								disabled={busy}
								onPress={addQuestion}
							/>
						)}
					</View>
					{pristine && (
						<RecentHistory
							{...historyProps}
							onShowAll={() => setBrowsing(true)}
						/>
					)}
				</>
			)}
			<QuestionEditor
				question={editing === undefined ? undefined : questions[editing]}
				index={editing ?? 0}
				onClose={() => setEditing(undefined)}
				onChange={(question) =>
					setQuestions((current) =>
						current.map((entry, at) => (at === editing ? question : entry)),
					)
				}
				onRemove={
					questions.length > 1
						? () => {
								setEditing(undefined);
								setQuestions((current) =>
									current.filter((_, at) => at !== editing),
								);
							}
						: undefined
				}
			/>
			<HistorySheet
				{...historyProps}
				visible={browsing}
				title="Your decisions"
				onClose={() => setBrowsing(false)}
			/>
		</Studio>
	);
}
