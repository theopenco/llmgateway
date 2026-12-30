import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Keyboard, ScrollView, Text, View, useColorScheme } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { generateCanvas } from "@/api/canvas";
import { CanvasPreview } from "@/components/CanvasPreview";
import { Composer } from "@/components/Composer";
import { ModelPicker } from "@/components/ModelPicker";
import { ReportSheet } from "@/components/ReportSheet";
import { StudioIntro } from "@/components/studio/Studio";
import { Thinking } from "@/components/Thinking";
import { toast } from "@/components/Toast";
import {
	Button,
	Chip,
	ErrorNotice,
	Field,
	Glass,
	Icon,
	IconButton,
	KeyboardFrame,
	Menu,
	MenuChip,
	Sheet,
	styles,
} from "@/components/ui";
import { useHeaderActions } from "@/hooks/use-header-actions";
import { useLeaveGuard } from "@/hooks/use-leave-guard";
import { askFirst } from "@/lib/ask-first";
import { defaultCanvasModel, useCanvasModel } from "@/lib/canvas-model";
import { exportFile } from "@/lib/export-file";
import { readingWidth } from "@/lib/theme";
import { createUuid } from "@/lib/uuid";

import { validateCanvas } from "@llmgateway/canvas/spec";
import { templates } from "@llmgateway/canvas/templates";
import { canvasSuggestions } from "@llmgateway/shared/lounge-suggestions";

import type { CanvasPreviewHandle } from "@/components/CanvasPreview";
import type { ExportTarget } from "@/lib/export-file";
import type { Spec } from "@llmgateway/canvas/spec";
import type { ComponentRef } from "react";
import type { TextInput } from "react-native";

export function Canvas({ projectId }: { projectId: string }) {
	const dark = useColorScheme() === "dark";
	const insets = useSafeAreaInsets();
	const model = useCanvasModel();
	const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
	const previewRef = useRef<CanvasPreviewHandle>(null);
	const controllerRef = useRef<AbortController | null>(null);
	const revisionRef = useRef(0);
	const [dock, setDock] = useState(130);
	const [prompt, setPrompt] = useState("");
	const [canvas, setCanvas] = useState<{ spec: Spec; revision: number }>();
	const [reporting, setReporting] = useState(false);
	/** The request behind the canvas, unless it is a template. */
	const [requestId, setRequestId] = useState<string>();
	const [editor, setEditor] = useState("");
	const [editing, setEditing] = useState(false);
	const [composing, setComposing] = useState(true);
	const [error, setError] = useState<Error | null>(null);
	const [editorError, setEditorError] = useState<Error | null>(null);
	const [stopped, setStopped] = useState(false);
	useEffect(() => () => controllerRef.current?.abort(), []);
	const apply = (spec: Spec) => {
		setCanvas({ spec, revision: ++revisionRef.current });
		setEditor(JSON.stringify(spec, null, 2));
		setError(null);
		setComposing(false);
	};
	const generate = useMutation({
		mutationFn: async () => {
			if (controllerRef.current) {
				return;
			}
			Keyboard.dismiss();
			const request = new AbortController();
			controllerRef.current = request;
			setError(null);
			setStopped(false);
			const id = createUuid();
			try {
				await generateCanvas({
					projectId,
					requestId: id,
					model: model.data ?? defaultCanvasModel,
					prompt,
					signal: request.signal,
					onProgress: (text, spec) => {
						if (spec) {
							apply(spec);
							setRequestId(id);
						}
						setEditor(text);
					},
				});
			} catch (cause) {
				setComposing(true);
				if (request.signal.aborted) {
					setStopped(true);
				} else {
					setError(
						cause instanceof Error
							? cause
							: new Error("Canvas generation failed."),
					);
				}
			} finally {
				controllerRef.current = null;
			}
		},
	});
	const exporting = useMutation({
		mutationFn: async ({
			format,
			target,
		}: {
			format: "png" | "pdf" | "json";
			target: ExportTarget;
		}) => {
			if (!previewRef.current || !canvas) {
				throw new Error("Create a canvas before exporting.");
			}
			const name = `canvas.${format}`;
			const file =
				format === "json"
					? { name, text: JSON.stringify(canvas.spec, null, 2) }
					: { name, base64: await previewRef.current.export(format) };
			if ((await exportFile(file, target)) && target !== "share") {
				toast(target === "photos" ? "Saved to Photos" : "Saved to Files");
			}
		},
	});
	const busy = generate.isPending || exporting.isPending;
	useLeaveGuard(!!canvas && !!requestId, {
		title: "Leave this canvas?",
		message: "Canvases are not kept. Export it first to keep a copy.",
		agree: "Leave",
	});
	const applyTemplate = (name: string) => {
		const template = templates.find((item) => item.name === name);
		if (template) {
			apply(validateCanvas(template.spec));
			setRequestId(undefined);
			setStopped(false);
		}
	};
	const reset = () => {
		setCanvas(undefined);
		setRequestId(undefined);
		setEditor("");
		setPrompt("");
		setError(null);
		setStopped(false);
		setComposing(true);
		exporting.reset();
	};
	const headerActions = useHeaderActions(
		canvas ? (
			<View style={[styles.row, { gap: 0 }]}>
				<Menu
					label="Canvas options"
					disabled={busy}
					actions={[
						{
							title: "Save picture to Photos",
							icon: "photos",
							section: "save",
							onPress: () =>
								exporting.mutate({ format: "png", target: "photos" }),
						},
						{
							title: "Save PDF to Files",
							icon: "document",
							section: "save",
							onPress: () =>
								exporting.mutate({ format: "pdf", target: "files" }),
						},
						{
							title: "Save JSON to Files",
							icon: "code",
							section: "save",
							onPress: () =>
								exporting.mutate({ format: "json", target: "files" }),
						},
						{
							title: "Share picture",
							icon: "share",
							section: "share",
							onPress: () =>
								exporting.mutate({ format: "png", target: "share" }),
						},
						{
							title: "Share PDF",
							icon: "share",
							section: "share",
							onPress: () =>
								exporting.mutate({ format: "pdf", target: "share" }),
						},
						!!requestId && {
							title: "Report",
							icon: "flag",
							section: "report",
							destructive: true,
							onPress: () => setReporting(true),
						},
					]}
				>
					<View
						style={{
							width: 44,
							height: 44,
							alignItems: "center",
							justifyContent: "center",
							opacity: busy ? 0.4 : 1,
						}}
					>
						<Icon name="more" size={21} />
					</View>
				</Menu>
				<IconButton
					name="plus"
					accessibilityLabel="New canvas"
					disabled={busy}
					onPress={() =>
						askFirst(
							true,
							{
								title: "Start a new canvas?",
								message:
									"This clears the canvas on screen. Export it first to keep a copy.",
								agree: "Start over",
							},
							reset,
						)
					}
				/>
			</View>
		) : undefined,
		[!!canvas, busy, requestId],
	);
	const ready = !model.isPending && !model.isError && !model.save.isPending;
	const notices = (
		<>
			{stopped && (
				<Text style={[styles.muted, { textAlign: "center" }]}>
					Stopped.{canvas ? " Your latest version is still here." : ""}
				</Text>
			)}
			{exporting.isPending && (
				<Text style={[styles.muted, { textAlign: "center" }]}>
					Preparing your file…
				</Text>
			)}
			<ErrorNotice
				error={error ?? exporting.error ?? model.error ?? model.save.error}
			/>
		</>
	);
	return (
		<KeyboardFrame>
			{headerActions}
			{canvas ? (
				<View style={{ flex: 1, paddingBottom: dock }}>
					<CanvasPreview
						dark={dark}
						ref={previewRef}
						{...canvas}
						onError={setError}
					/>
					{generate.isPending && (
						<View
							pointerEvents="none"
							style={{ position: "absolute", top: 14, alignSelf: "center" }}
						>
							<Thinking label="Sketching your canvas" />
						</View>
					)}
				</View>
			) : (
				<ScrollView
					keyboardShouldPersistTaps="handled"
					keyboardDismissMode="interactive"
					contentContainerStyle={{
						gap: 20,
						paddingHorizontal: 18,
						paddingTop: 8,
						paddingBottom: dock + 18,
						width: "100%",
						maxWidth: readingWidth + 36,
						alignSelf: "center",
					}}
				>
					<StudioIntro
						title="Sketch an interface"
						message="Describe a screen and watch it come together. Try it out, then save it as a picture or PDF."
						ideas={canvasSuggestions}
						disabled={busy}
						onIdea={(idea) => {
							setPrompt(idea);
							inputRef.current?.focus();
						}}
					/>
					{generate.isPending && <Thinking label="Sketching your canvas" />}
					<View style={{ gap: 10 }}>
						<Text role="heading" style={styles.eyebrow}>
							Or start from a template
						</Text>
						<View style={styles.wrap}>
							{templates.map((item) => (
								<Chip
									key={item.name}
									title={item.name}
									accessibilityLabel={`Use the ${item.name} template`}
									disabled={busy}
									onPress={() => applyTemplate(item.name)}
								/>
							))}
						</View>
					</View>
				</ScrollView>
			)}
			{composing || generate.isPending ? (
				<Composer
					inputRef={inputRef}
					label="Describe your canvas"
					placeholder="Describe a screen to build"
					value={prompt}
					onChangeText={setPrompt}
					editable={!busy}
					options={
						<>
							<ModelPicker
								variant="chip"
								label="Canvas model"
								output="writing"
								value={model.data ?? defaultCanvasModel}
								disabled={busy || model.save.isPending}
								onChange={(value) => model.save.mutate(value)}
							/>
							<MenuChip
								label="Templates"
								value="Templates"
								icon="grid"
								disabled={busy}
								actions={templates.map((item) => ({
									title: item.name,
									onPress: () => applyTemplate(item.name),
								}))}
							/>
						</>
					}
					working={generate.isPending}
					onStop={() => controllerRef.current?.abort()}
					stopLabel="Stop generation"
					sendLabel="Generate canvas"
					canSend={!!prompt.trim() && !busy && ready}
					onSend={() => generate.mutate()}
					accessory={
						canvas && !generate.isPending ? (
							<IconButton
								name="visible"
								size={42}
								iconSize={19}
								color="muted"
								accessibilityLabel="Show the whole canvas"
								onPress={() => {
									Keyboard.dismiss();
									setComposing(false);
								}}
							/>
						) : undefined
					}
					onHeight={setDock}
					notice={notices}
				/>
			) : (
				<View
					onLayout={({ nativeEvent }) => setDock(nativeEvent.layout.height)}
					style={{
						position: "absolute",
						bottom: 0,
						paddingTop: 8,
						paddingHorizontal: 12,
						paddingBottom: Math.max(12, insets.bottom),
						gap: 8,
						width: "100%",
						maxWidth: readingWidth + 24,
						alignSelf: "center",
					}}
				>
					{notices}
					<Glass
						radius={28}
						style={{ flexDirection: "row", gap: 8, padding: 8 }}
					>
						<Button
							title="Describe another"
							icon="edit"
							compact
							gold
							style={{ flex: 1 }}
							disabled={busy}
							onPress={() => {
								setComposing(true);
								setTimeout(() => inputRef.current?.focus(), 60);
							}}
						/>
						<Button
							title="JSON"
							icon="code"
							accessibilityLabel="Edit JSON"
							compact
							secondary
							disabled={busy || !editor}
							onPress={() => {
								setEditorError(null);
								setEditing(true);
							}}
						/>
					</Glass>
				</View>
			)}
			<Sheet
				visible={editing}
				title="Canvas JSON"
				closeLabel="Close editor"
				onClose={() => setEditing(false)}
				footer={
					<Button
						title="Apply JSON"
						onPress={() => {
							try {
								apply(validateCanvas(JSON.parse(editor)));
								setEditing(false);
							} catch (cause) {
								setEditorError(
									cause instanceof Error
										? cause
										: new Error("Invalid canvas JSON."),
								);
							}
						}}
					/>
				}
			>
				<ErrorNotice error={editorError} />
				<View style={styles.wrap}>
					<Chip
						icon="close"
						title="Clear"
						accessibilityLabel="Clear JSON"
						disabled={!editor}
						onPress={() => setEditor("")}
					/>
				</View>
				<Field
					label="Canvas JSON"
					value={editor}
					onChangeText={setEditor}
					multiline
					autoCorrect={false}
					autoCapitalize="none"
					style={{
						minHeight: 360,
						maxHeight: 480,
						fontFamily: "Menlo",
						fontSize: 12,
					}}
				/>
			</Sheet>
			<ReportSheet
				subject={
					reporting && requestId
						? {
								kind: "canvas",
								name: model.data ?? defaultCanvasModel,
								reference: `canvas:${requestId}`,
								requestId,
								excerpt: `Prompt: ${prompt}\n\n${editor}`,
							}
						: undefined
				}
				onClose={() => setReporting(false)}
				onHidden={reset}
			/>
		</KeyboardFrame>
	);
}
