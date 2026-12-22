import { useState } from "react";
import {
	KeyboardAvoidingView,
	ScrollView,
	StyleSheet,
	Text,
	View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { api } from "@/api/client";
import { IdeaList } from "@/components/IdeaList";
import { ModelPicker } from "@/components/ModelPicker";
import { Thinking } from "@/components/Thinking";
import {
	Button,
	Card,
	Chip,
	colors,
	ErrorNotice,
	IconButton,
	ModelMark,
	styles,
} from "@/components/ui";
import { usePalette } from "@/lib/colors";
import { findModel, modelName } from "@/lib/models";
import { radius, readingWidth } from "@/lib/theme";

import type { ModelOutput } from "@/lib/models";
import type { ComponentRef, ReactNode, RefObject } from "react";

/** The frame studios share: results above, the composer docked below. */
export function Studio({
	scrollRef,
	composer,
	children,
}: {
	scrollRef?: RefObject<ComponentRef<typeof ScrollView> | null>;
	composer: (onHeight: (height: number) => void) => ReactNode;
	children: ReactNode;
}) {
	const insets = useSafeAreaInsets();
	const [dock, setDock] = useState(150);
	return (
		<KeyboardAvoidingView
			style={styles.screen}
			behavior="padding"
			keyboardVerticalOffset={insets.top + 44}
		>
			<ScrollView
				ref={scrollRef}
				keyboardShouldPersistTaps="handled"
				keyboardDismissMode="interactive"
				scrollIndicatorInsets={{ bottom: dock }}
				contentContainerStyle={{
					flexGrow: 1,
					gap: 22,
					paddingHorizontal: 18,
					paddingTop: 8,
					paddingBottom: dock + 18,
					width: "100%",
					maxWidth: readingWidth + 36,
					alignSelf: "center",
				}}
			>
				{children}
			</ScrollView>
			{composer(setDock)}
		</KeyboardAvoidingView>
	);
}

/** What an empty studio shows: its promise and a few prompts to try. */
export function StudioIntro({
	title,
	message,
	ideas,
	onIdea,
	disabled,
}: {
	title: string;
	message: string;
	ideas?: readonly string[];
	onIdea?: (idea: string) => void;
	disabled?: boolean;
}) {
	return (
		<View style={{ gap: 18, paddingTop: 10 }}>
			<View style={{ gap: 8 }}>
				<Text role="heading" maxFontSizeMultiplier={1.5} style={styles.display}>
					{title}
				</Text>
				<Text style={[styles.muted, { fontSize: 16, lineHeight: 23 }]}>
					{message}
				</Text>
			</View>
			{ideas && onIdea && (
				<IdeaList ideas={ideas} onIdea={onIdea} disabled={disabled} />
			)}
		</View>
	);
}

/** Model pills for a composer, with one extra for each model compared. */
export function ModelChips({
	models,
	output,
	label,
	disabled,
	onChange,
}: {
	models: readonly string[];
	output: ModelOutput;
	label: string;
	disabled?: boolean;
	onChange: (models: string[]) => void;
}) {
	return (
		<>
			{models.map((model, index) => (
				<View
					key={index}
					style={{ flexDirection: "row", alignItems: "center" }}
				>
					<ModelPicker
						variant="chip"
						output={output}
						label={models.length > 1 ? `${label} ${index + 1}` : label}
						value={model}
						disabled={disabled}
						onChange={(value) =>
							onChange(models.map((item, at) => (at === index ? value : item)))
						}
					/>
					{models.length > 1 && (
						<IconButton
							name="close"
							size={30}
							iconSize={11}
							color="muted"
							disabled={disabled}
							accessibilityLabel={`Remove ${label.toLowerCase()} ${index + 1}`}
							onPress={() => onChange(models.filter((_, at) => at !== index))}
						/>
					)}
				</View>
			))}
		</>
	);
}

/** Adds one more model to answer the same request. */
export function CompareChip({
	models,
	max,
	disabled,
	onChange,
}: {
	models: readonly string[];
	max: number;
	disabled?: boolean;
	onChange: (models: string[]) => void;
}) {
	const last = models.at(-1);
	return last && models.length < max ? (
		<Chip
			icon="compare"
			title="Compare"
			accessibilityLabel="Compare another model"
			disabled={disabled}
			onPress={() => onChange([...models, last])}
		/>
	) : null;
}

/** Names the model behind a result. */
export function ResultHeading({
	model,
	detail,
	trailing,
}: {
	model: string;
	detail?: string;
	trailing?: ReactNode;
}) {
	const models = api.useQuery(
		"get",
		"/internal/models",
		{},
		{ staleTime: 300_000 },
	);
	return (
		<View style={[styles.row, { gap: 10, minHeight: 32 }]}>
			<ModelMark
				auto={model === "auto"}
				family={findModel(models.data?.models, model)?.family}
				size={28}
			/>
			<View style={{ flex: 1 }}>
				<Text numberOfLines={1} style={[styles.label, { fontSize: 15 }]}>
					{modelName(models.data?.models, model)}
				</Text>
				{!!detail && (
					<Text numberOfLines={1} style={styles.caption}>
						{detail}
					</Text>
				)}
			</View>
			{trailing}
		</View>
	);
}

/** The words that started a result, as a quote the eye can skip. */
export function PromptHeading({
	prompt,
	eyebrow,
}: {
	prompt: string;
	eyebrow?: string;
}) {
	return (
		<View style={{ gap: 4 }}>
			{!!eyebrow && <Text style={styles.eyebrow}>{eyebrow}</Text>}
			<Text
				role="heading"
				selectable
				numberOfLines={6}
				style={[styles.heading, { fontSize: 19, lineHeight: 26 }]}
			>
				{prompt}
			</Text>
		</View>
	);
}

/** Holds a result's place while a model works on it. */
export function ResultPlaceholder({
	label,
	aspectRatio = 1,
	height,
	children,
}: {
	label: string;
	aspectRatio?: number;
	height?: number;
	children?: ReactNode;
}) {
	const palette = usePalette();
	return (
		<View
			style={{
				flex: height ? undefined : 1,
				height,
				aspectRatio: height ? undefined : aspectRatio,
				alignItems: "center",
				justifyContent: "center",
				gap: 6,
				borderRadius: radius.medium,
				borderCurve: "continuous",
				borderWidth: StyleSheet.hairlineWidth,
				borderColor: palette.subtle,
				backgroundColor: colors.surface,
			}}
		>
			<Thinking label={label} />
			{children}
		</View>
	);
}

/** Offers to file a finished result again after a failed save. */
export function UnsavedNotice({
	what,
	saving,
	error,
	onRetry,
}: {
	/** For example "Your pictures are ready". */
	what: string;
	saving: boolean;
	error: unknown;
	onRetry: () => void;
}) {
	if (!error) {
		return null;
	}
	return (
		<Card>
			<Text style={styles.body}>
				{what}, but not in your history yet. Save a copy or try again.
			</Text>
			<ErrorNotice error={error} />
			<Button
				title="Retry saving to history"
				secondary
				compact
				busy={saving}
				onPress={onRetry}
			/>
		</Card>
	);
}
