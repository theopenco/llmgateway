"use client";

import { compileSpecStream } from "@json-render/core";
import { JSONUIProvider, Renderer } from "@json-render/react";
import { useQuery } from "@tanstack/react-query";
import {
	Code,
	Download,
	FileImage,
	FileText,
	LayoutTemplate,
	Loader2,
	PenTool,
	Play,
	Square,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
	memo,
	type RefObject,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { toast } from "sonner";

import {
	PromptInput,
	PromptInputBody,
	PromptInputButton,
	PromptInputSubmit,
	PromptInputTextarea,
	PromptInputToolbar,
	PromptInputTools,
} from "@/components/ai-elements/prompt-input";
import { ModelSelector } from "@/components/model-selector";
import { AuthDialog } from "@/components/playground/auth-dialog";
import { CanvasSidebar } from "@/components/playground/canvas-sidebar";
import { NewProjectDialog } from "@/components/playground/new-project-dialog";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
} from "@/components/ui/select";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { Skeleton } from "@/components/ui/skeleton";
import { useIsMobile } from "@/hooks/use-mobile";
import { useRefreshCredits } from "@/hooks/useRefreshCredits";
import { useRefusalText } from "@/hooks/useRefusalText";
import { useUser } from "@/hooks/useUser";
import { rememberChatPlanChoice } from "@/lib/billing-context";
import { registry } from "@/lib/canvas/registry-web";
import { readCanvasStream } from "@/lib/canvas-stream";
import { playgroundProjectHeaders } from "@/lib/constants";
import { downloadText } from "@/lib/download-text";
import { requestEnsuredKey } from "@/lib/ensure-key-request";
import { canvasSuggestions, sampleSuggestions } from "@/lib/hero-suggestions";
import {
	CANVAS_MODEL_COOKIE,
	getModelPreferenceCookie,
	setModelPreferenceCookie,
	resolveCanvasModel,
} from "@/lib/model-preferences";
import { getErrorMessage } from "@/lib/utils";

import { emptySpec, templates } from "@llmgateway/canvas/templates";
import { reportEmailNotVerified } from "@llmgateway/shared/unverified-accounts-client";

import type { ApiModel, ApiProvider } from "@/lib/fetch-models";
import type { Organization, Project } from "@/lib/types";
import type { Spec } from "@json-render/core";

interface CanvasPageClientProps {
	models: ApiModel[];
	providers: ApiProvider[];
	organizations: Organization[];
	selectedOrganization: Organization | null;
	projects: Project[];
	selectedProject: Project | null;
	projectsLoadFailed: boolean;
	initialModelPreference?: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isRenderableSpec(value: unknown): value is Spec {
	if (!isRecord(value)) {
		return false;
	}

	const elements = value.elements;

	return (
		Boolean(value.root) &&
		isRecord(elements) &&
		Object.keys(elements).length > 0
	);
}

const EMPTY_SPEC_JSON = JSON.stringify(emptySpec, null, 2);
const EMPTY_SPEC_COMPACT_JSON = JSON.stringify(emptySpec);

function CanvasSpecSkeleton() {
	return (
		<div className="flex h-full min-h-[280px] flex-col gap-3 p-4">
			<Skeleton className="h-3 w-20 rounded-sm" />
			<div className="space-y-2 pl-4">
				<Skeleton className="h-3 w-32 rounded-sm" />
				<Skeleton className="h-3 w-48 rounded-sm" />
				<Skeleton className="h-3 w-28 rounded-sm" />
			</div>
			<Skeleton className="h-3 w-24 rounded-sm" />
			<div className="space-y-2 pl-4">
				<Skeleton className="h-3 w-56 rounded-sm" />
				<Skeleton className="h-3 w-44 rounded-sm" />
				<Skeleton className="h-3 w-64 rounded-sm" />
				<Skeleton className="h-3 w-36 rounded-sm" />
			</div>
			<Skeleton className="h-3 w-28 rounded-sm" />
			<div className="space-y-2 pl-4">
				<Skeleton className="h-3 w-48 rounded-sm" />
				<Skeleton className="h-3 w-72 rounded-sm" />
				<Skeleton className="h-3 w-52 rounded-sm" />
				<Skeleton className="h-3 w-60 rounded-sm" />
			</div>
			<Skeleton className="h-3 w-24 rounded-sm" />
			<div className="space-y-2 pl-8">
				<Skeleton className="h-3 w-44 rounded-sm" />
				<Skeleton className="h-3 w-56 rounded-sm" />
				<Skeleton className="h-3 w-36 rounded-sm" />
			</div>
			<Skeleton className="h-3 w-16 rounded-sm" />
			<div className="space-y-2 pl-4">
				<Skeleton className="h-3 w-64 rounded-sm" />
				<Skeleton className="h-3 w-40 rounded-sm" />
				<Skeleton className="h-3 w-72 rounded-sm" />
			</div>
			<Skeleton className="h-3 w-12 rounded-sm" />
		</div>
	);
}

function CanvasSpecEditor({
	title,
	headerClassName,
	parseError,
	onApply,
	showGenerationLoading,
	editorValue,
	onChange,
	onKeyDown,
	isGenerating,
}: {
	title: React.ReactNode;
	headerClassName?: string;
	parseError: string | null;
	onApply: () => void;
	showGenerationLoading: boolean;
	editorValue: string;
	onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => void;
	onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
	isGenerating: boolean;
}) {
	return (
		<>
			<div
				className={`flex items-center justify-between border-b px-4 py-2 ${headerClassName ?? ""}`}
			>
				{title}
				<div className="flex items-center gap-2">
					{parseError && (
						<span className="max-w-[180px] truncate text-xs text-destructive">
							{parseError}
						</span>
					)}
					<Button size="sm" variant="secondary" onClick={onApply}>
						<Play className="mr-1.5 h-3 w-3" />
						Apply
					</Button>
				</div>
			</div>
			{showGenerationLoading ? (
				<CanvasSpecSkeleton />
			) : (
				<textarea
					value={editorValue}
					onChange={onChange}
					onKeyDown={onKeyDown}
					readOnly={isGenerating}
					spellCheck={false}
					className={`flex-1 resize-none bg-muted/30 p-4 font-mono text-xs leading-relaxed outline-none ${
						isGenerating ? "cursor-wait select-none" : ""
					}`}
				/>
			)}
		</>
	);
}

function CanvasPreviewSkeleton() {
	return (
		<div className="mx-auto flex w-full max-w-4xl flex-col gap-5">
			<Skeleton className="h-10 w-2/5" />
			<Skeleton className="h-4 w-3/5" />
			<div className="grid gap-4 sm:grid-cols-3">
				<Skeleton className="h-28" />
				<Skeleton className="h-28" />
				<Skeleton className="h-28" />
			</div>
			<Skeleton className="h-52 w-full" />
			<div className="grid gap-4 sm:grid-cols-2">
				<Skeleton className="h-32" />
				<Skeleton className="h-32" />
			</div>
		</div>
	);
}

function CanvasEmptyState({
	onSuggestionClick,
	disabled,
}: {
	onSuggestionClick: (prompt: string) => void;
	disabled: boolean;
}) {
	const [suggestions, setSuggestions] = useState<readonly string[] | null>(
		null,
	);
	useEffect(() => setSuggestions(sampleSuggestions(canvasSuggestions, 6)), []);

	return (
		<div className="flex h-full flex-col items-center justify-center-safe py-20 text-center">
			<PenTool className="h-16 w-16 text-muted-foreground/30 mb-6" />
			<h3 className="text-lg font-medium mb-2">No canvas yet</h3>
			<p className="text-sm text-muted-foreground mb-8 max-w-md">
				Describe the UI you want to build and watch it render live, or pick a
				template above.
			</p>
			<AnimatePresence>
				{suggestions ? (
					<motion.div
						key="suggestions"
						initial={{ opacity: 0 }}
						animate={{ opacity: 1 }}
						exit={{ opacity: 0 }}
						transition={{ duration: 0.07, ease: "easeOut" }}
						className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-w-2xl w-full"
					>
						{suggestions.map((s, index) => (
							<motion.button
								key={s}
								type="button"
								initial={{ opacity: 0, y: -6 }}
								animate={{ opacity: 1, y: 0 }}
								transition={{
									duration: 0.12,
									delay: index * 0.025,
									ease: "easeOut",
								}}
								disabled={disabled}
								onClick={() => onSuggestionClick(s)}
								className="rounded-md border px-4 py-3 text-left text-sm hover:bg-muted/60 transition-colors"
							>
								{s}
							</motion.button>
						))}
					</motion.div>
				) : null}
			</AnimatePresence>
		</div>
	);
}

async function getResponseErrorMessage(response: Response): Promise<string> {
	const fallback = `HTTP ${response.status}: ${response.statusText}`;
	const text = await response.text().catch(() => "");

	if (!text.trim()) {
		return fallback;
	}

	try {
		const payload: unknown = JSON.parse(text);
		const message = getErrorMessage(payload);

		return message === "An unknown error occurred" ? fallback : message;
	} catch {
		const message = getErrorMessage(text);

		return message === "An unknown error occurred" ? fallback : message;
	}
}

interface CanvasPromptInputProps {
	isGenerating: boolean;
	disabled: boolean;
	onGenerate: (prompt: string) => void;
	onStop: () => void;
	promptRef: RefObject<HTMLTextAreaElement | null>;
}

const CanvasPromptInput = memo(function CanvasPromptInput({
	isGenerating,
	disabled,
	onGenerate,
	onStop,
	promptRef,
}: CanvasPromptInputProps) {
	const [prompt, setPrompt] = useState("");

	const handleSubmit = useCallback(() => {
		onGenerate(prompt);
	}, [onGenerate, prompt]);

	return (
		<div className="px-0 pb-0 sm:px-4">
			<div className="mx-auto w-full max-w-3xl bg-background px-0 pb-0 pt-2 sm:px-4">
				<PromptInput
					onSubmit={handleSubmit}
					aria-disabled={isGenerating || disabled}
					className="[&_[data-slot=input-group]]:rounded-none [&_[data-slot=input-group]]:border-x-0 [&_[data-slot=input-group]]:border-b-0 sm:[&_[data-slot=input-group]]:rounded-md sm:[&_[data-slot=input-group]]:border"
				>
					<PromptInputBody>
						<PromptInputTextarea
							ref={promptRef}
							value={prompt}
							onChange={(e) => setPrompt(e.currentTarget.value)}
							placeholder="Describe the UI you want to build..."
							disabled={isGenerating || disabled}
						/>
					</PromptInputBody>
					<PromptInputToolbar>
						<PromptInputTools />
						{isGenerating ? (
							<PromptInputButton onClick={onStop} variant="ghost">
								<Square className="h-3.5 w-3.5" />
							</PromptInputButton>
						) : (
							<PromptInputSubmit disabled={disabled || !prompt.trim()} />
						)}
					</PromptInputToolbar>
				</PromptInput>
			</div>
		</div>
	);
});

export default function CanvasPageClient({
	models,
	providers,
	organizations,
	selectedOrganization,
	selectedProject,
	projectsLoadFailed,
	initialModelPreference,
}: CanvasPageClientProps) {
	const [selectedModel, setSelectedModel] = useState<string>(() => {
		const stored =
			getModelPreferenceCookie(CANVAS_MODEL_COOKIE) ?? initialModelPreference;
		return resolveCanvasModel(stored, models);
	});

	const [spec, setSpec] = useState<Spec>(emptySpec);
	const [editorValue, setEditorValue] = useState(EMPTY_SPEC_JSON);
	const [failure, setFailure] = useState<{
		message: string;
		prompt: string;
	} | null>(null);
	const [parseError, setParseError] = useState<string | null>(null);
	const [selectedTemplateName, setSelectedTemplateName] = useState<string>("");
	const [showResetDialog, setShowResetDialog] = useState(false);
	const [promptResetKey, setPromptResetKey] = useState(0);
	const promptRef = useRef<HTMLTextAreaElement>(null);
	const [isGenerating, setIsGenerating] = useState(false);
	const [hasStreamingSpec, setHasStreamingSpec] = useState(false);
	// The JSON spec is an advanced feature — hidden by default so the canvas
	// reads as prompt → live preview.
	const [showEditor, setShowEditor] = useState(false);
	const [previewExpanded, _setPreviewExpanded] = useState(false);
	const [exporting, setExporting] = useState<"pdf" | "image" | null>(null);
	const previewRef = useRef<HTMLDivElement>(null);
	const abortRef = useRef<AbortController | null>(null);

	const isMobile = useIsMobile();

	const { user, isLoading: isUserLoading } = useUser();
	const refusalText = useRefusalText();
	const refreshCredits = useRefreshCredits();
	const pathname = usePathname();
	const router = useRouter();
	const searchParams = useSearchParams();
	const handleSelectOrganization = useCallback(
		(org: Organization | null) => {
			const params = new URLSearchParams(Array.from(searchParams.entries()));
			if (org?.id) {
				params.set("orgId", org.id);
			} else {
				params.delete("orgId");
			}
			params.delete("projectId");
			router.push(
				params.toString() ? `/canvas?${params.toString()}` : "/canvas",
			);
		},
		[router, searchParams],
	);
	const [isNewProjectOpen, setIsNewProjectOpen] = useState(false);
	const handleProjectCreated = useCallback(
		(project: Project) => {
			if (!selectedOrganization) {
				return;
			}
			const params = new URLSearchParams(Array.from(searchParams.entries()));
			params.set("orgId", selectedOrganization.id);
			params.set("projectId", project.id);
			router.push(`/canvas?${params.toString()}`);
		},
		[router, searchParams, selectedOrganization],
	);
	const isAuthenticated = !isUserLoading && !!user;
	const showAuthDialog = !isAuthenticated && !isUserLoading && !user;

	useEffect(() => {
		if (selectedModel) {
			setModelPreferenceCookie(CANVAS_MODEL_COOKIE, selectedModel);
		}
	}, [selectedModel]);

	const keyRetried = useRef(false);
	const keyQuery = useQuery({
		queryKey: ["canvas-playground-key", selectedProject?.id],
		enabled: isAuthenticated && !!selectedOrganization && !!selectedProject,
		staleTime: 0,
		queryFn: async ({ signal }) => {
			const background = !keyRetried.current;
			keyRetried.current = false;
			const response = await requestEnsuredKey(selectedProject?.id ?? "", {
				signal,
				background,
			});
			if (!response.ok) {
				throw new Error("Could not prepare your project for generation.");
			}
			return true;
		},
	});
	const generationReady = keyQuery.isSuccess && !keyQuery.isFetching;

	const handleEditorChange = useCallback(
		(e: React.ChangeEvent<HTMLTextAreaElement>) => {
			setEditorValue(e.target.value);
		},
		[],
	);

	const handleApply = useCallback(() => {
		try {
			const parsed = JSON.parse(editorValue) as Spec;
			if (!parsed.root || !parsed.elements) {
				setParseError("Spec must have 'root' and 'elements' fields");
				return;
			}
			setSpec(parsed);
			setParseError(null);
		} catch (err) {
			setParseError(err instanceof Error ? err.message : "Invalid JSON");
		}
	}, [editorValue]);

	const handleEditorKeyDown = useCallback(
		(e: React.KeyboardEvent<HTMLTextAreaElement>) => {
			if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
				e.preventDefault();
				handleApply();
			}
			if (e.key === "Tab") {
				e.preventDefault();
				const target = e.currentTarget;
				const start = target.selectionStart;
				const end = target.selectionEnd;
				const value = target.value;
				const newValue =
					value.substring(0, start) + "\t" + value.substring(end);
				setEditorValue(newValue);
				requestAnimationFrame(() => {
					target.selectionStart = target.selectionEnd = start + 1;
				});
			}
		},
		[handleApply],
	);

	const applySpec = useCallback((nextSpec: Spec) => {
		setSpec(nextSpec);
		setEditorValue(JSON.stringify(nextSpec, null, 2));
		setParseError(null);
	}, []);

	const handleGenerate = useCallback(
		async (prompt: string) => {
			if (!prompt.trim() || isGenerating || !generationReady) {
				return;
			}

			const controller = new AbortController();
			setFailure(null);
			setIsGenerating(true);
			setParseError(null);
			setSelectedTemplateName("");
			setHasStreamingSpec(false);
			abortRef.current = controller;

			try {
				const response = await fetch("/api/canvas/generate", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						...playgroundProjectHeaders(selectedProject?.id),
					},
					body: JSON.stringify({
						prompt,
						model: selectedModel,
					}),
					signal: controller.signal,
				});
				await reportEmailNotVerified(response);

				if (!response.ok) {
					throw new Error(await getResponseErrorMessage(response));
				}

				const reader = response.body?.getReader();
				if (!reader) {
					throw new Error("No response stream");
				}

				const decoder = new TextDecoder();
				let streamed = "";
				let specStreamBuffer = "";
				let didResetForStream = false;

				while (true) {
					const { done, value } = await reader.read();
					if (done) {
						break;
					}

					streamed += decoder.decode(value, { stream: true });
					const { spec, failure } = readCanvasStream(streamed);
					if (failure !== undefined) {
						// Read the rest of the failure message.
						continue;
					}
					specStreamBuffer = spec;

					if (specStreamBuffer.trim()) {
						if (!didResetForStream) {
							setSpec(emptySpec);
							didResetForStream = true;
						}
						setHasStreamingSpec(true);
						setEditorValue(specStreamBuffer);

						try {
							const compiled = compileSpecStream(specStreamBuffer) as unknown;
							if (isRenderableSpec(compiled)) {
								applySpec(compiled);
							}
						} catch {
							// Spec not complete yet, continue
						}
					}
				}

				const { failure } = readCanvasStream(streamed);
				if (failure !== undefined) {
					throw new Error(failure);
				}

				if (!specStreamBuffer.trim()) {
					throw new Error(
						"The model returned an empty canvas. Try again or pick another model.",
					);
				}

				let appliedFinalSpec = false;
				try {
					const compiled = compileSpecStream(specStreamBuffer) as unknown;
					if (isRenderableSpec(compiled)) {
						applySpec(compiled);
						setHasStreamingSpec(true);
						appliedFinalSpec = true;
					}
				} catch {
					// Fall back to JSON.parse below.
				}

				if (!appliedFinalSpec) {
					try {
						const parsed = JSON.parse(specStreamBuffer) as unknown;
						if (isRenderableSpec(parsed)) {
							applySpec(parsed);
							setHasStreamingSpec(true);
						} else {
							setParseError("Failed to parse AI response as a valid spec");
						}
					} catch {
						setParseError("Failed to parse AI response as a valid spec");
					}
				}
			} catch (err) {
				if (err instanceof DOMException && err.name === "AbortError") {
					return;
				}
				setFailure({
					message:
						err instanceof Error
							? refusalText(err.message)
							: "Generation failed",
					prompt,
				});
			} finally {
				if (abortRef.current === controller) {
					setIsGenerating(false);
					abortRef.current = null;
				}
				refreshCredits();
			}
		},
		[
			applySpec,
			isGenerating,
			selectedModel,
			generationReady,
			refreshCredits,
			refusalText,
			selectedProject?.id,
		],
	);

	const handleStop = useCallback(() => {
		abortRef.current?.abort();
		setIsGenerating(false);
	}, []);

	const handleTemplateSelect = useCallback((templateName: string) => {
		const template = templates.find((t) => t.name === templateName);
		if (template) {
			const json = JSON.stringify(template.spec, null, 2);
			setEditorValue(json);
			setSpec(template.spec);
			setParseError(null);
			setSelectedTemplateName(templateName);
			setFailure(null);
		}
	}, []);

	const handleExport = useCallback(async (format: "pdf" | "png") => {
		const node = previewRef.current;
		if (!node) {
			toast.error("Preview not available");
			return;
		}
		setExporting(format === "png" ? "image" : "pdf");
		try {
			const { toPng } = await import("html-to-image");
			const backgroundColor = window.getComputedStyle(
				document.body,
			).backgroundColor;
			const dataUrl = await toPng(node, {
				cacheBust: true,
				pixelRatio: 2,
				backgroundColor,
				width: node.scrollWidth,
				height: node.scrollHeight,
				style: {
					overflow: "visible",
					maxHeight: "none",
				},
			});

			if (format === "png") {
				const a = document.createElement("a");
				a.href = dataUrl;
				a.download = "canvas-export.png";
				a.click();
				toast.success("PNG exported");
				return;
			}

			const { jsPDF } = await import("jspdf");
			const pxW = node.scrollWidth * 2;
			const pxH = node.scrollHeight * 2;
			const ptW = pxW * (72 / 96);
			const ptH = pxH * (72 / 96);
			// eslint-disable-next-line new-cap
			const pdf = new jsPDF({
				orientation: ptW > ptH ? "landscape" : "portrait",
				unit: "pt",
				format: [ptW, ptH],
			});
			const rgb = backgroundColor.match(/\d+/g);
			if (rgb && rgb.length >= 3) {
				pdf.setFillColor(Number(rgb[0]), Number(rgb[1]), Number(rgb[2]));
				pdf.rect(0, 0, ptW, ptH, "F");
			}
			pdf.addImage(dataUrl, "PNG", 0, 0, ptW, ptH);
			pdf.save("canvas-export.pdf");
			toast.success("PDF exported");
		} catch {
			toast.error(`Failed to export ${format.toUpperCase()}`);
		} finally {
			setExporting(null);
		}
	}, []);

	const hasSpec = useMemo(
		() => spec.root !== null && Object.keys(spec.elements).length > 0,
		[spec],
	);
	const isDefaultSpec = useMemo(
		() => JSON.stringify(spec) === EMPTY_SPEC_COMPACT_JSON,
		[spec],
	);
	const specStateKey = useMemo(
		() => JSON.stringify(spec.state ?? {}),
		[spec.state],
	);
	const showGenerationLoading = isGenerating && !hasStreamingSpec;

	const handleResetCanvas = useCallback(() => {
		setSpec(emptySpec);
		setEditorValue(EMPTY_SPEC_JSON);
		setParseError(null);
		setHasStreamingSpec(false);
		setSelectedTemplateName("");
		setFailure(null);
		setPromptResetKey((key) => key + 1);
		setShowResetDialog(false);
		setTimeout(() => promptRef.current?.focus(), 50);
	}, []);

	const handleNewCanvas = useCallback(() => {
		if (hasSpec && !isDefaultSpec) {
			setShowResetDialog(true);
		} else {
			promptRef.current?.focus();
		}
	}, [hasSpec, isDefaultSpec]);

	return (
		<>
			<SidebarProvider>
				<div className="flex h-dvh w-full">
					<CanvasSidebar
						organizations={organizations}
						selectedOrganization={selectedOrganization}
						onSelectOrganization={handleSelectOrganization}
						onNewCanvas={handleNewCanvas}
					/>
					<div className="flex min-w-0 flex-1 flex-col">
						{/* Header */}
						<header className="bg-background flex items-center border-b p-4">
							<div className="flex min-w-0 flex-1 items-center gap-3">
								<SidebarTrigger />
								<div className="flex w-full min-w-0 max-w-[360px] items-center gap-2 sm:max-w-[420px]">
									<ModelSelector
										models={models}
										providers={providers}
										value={selectedModel}
										onValueChange={setSelectedModel}
										placeholder="Search and select a model..."
									/>
								</div>
							</div>
							<div className="ml-3 flex items-center gap-2">
								<Select
									value={selectedTemplateName}
									onValueChange={handleTemplateSelect}
								>
									<SelectTrigger
										aria-label="Templates"
										className="h-9 w-auto max-w-[220px] sm:min-w-[120px]"
									>
										<div className="flex min-w-0 items-center gap-2 overflow-hidden">
											<LayoutTemplate className="h-4 w-4 shrink-0" />
											<span className="hidden truncate text-sm sm:inline">
												{selectedTemplateName || "Templates"}
											</span>
										</div>
									</SelectTrigger>
									<SelectContent>
										{templates.map((t) => (
											<SelectItem key={t.name} value={t.name}>
												<div>
													<div className="font-medium">{t.name}</div>
													<div className="text-xs text-muted-foreground">
														{t.description}
													</div>
												</div>
											</SelectItem>
										))}
									</SelectContent>
								</Select>
								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<Button
											variant="outline"
											aria-label="Export"
											disabled={
												exporting !== null ||
												isGenerating ||
												!hasSpec ||
												isDefaultSpec
											}
										>
											<Download className="h-4 w-4 sm:mr-2" />
											<span className="hidden sm:inline">Export</span>
										</Button>
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end">
										<DropdownMenuItem onClick={() => handleExport("pdf")}>
											<FileText className="mr-2 h-4 w-4" />
											Export as PDF
										</DropdownMenuItem>
										<DropdownMenuItem
											onClick={() => {
												downloadText(
													JSON.stringify(spec, null, 2),
													"canvas.json",
													"application/json",
												);
											}}
										>
											<Code className="mr-2 size-4" />
											Export as JSON
										</DropdownMenuItem>
										<DropdownMenuItem onClick={() => handleExport("png")}>
											<FileImage className="mr-2 h-4 w-4" />
											Export as PNG
										</DropdownMenuItem>
									</DropdownMenuContent>
								</DropdownMenu>
							</div>
						</header>

						{/* Main content */}
						<div className="flex flex-1 overflow-hidden">
							{/* Editor Panel - Sheet on mobile, side column on desktop */}
							{isMobile ? (
								<Sheet open={showEditor} onOpenChange={setShowEditor}>
									<SheetContent
										side="left"
										className="flex flex-col gap-0 p-0"
										aria-describedby={undefined}
									>
										<CanvasSpecEditor
											title={
												<SheetTitle className="text-sm font-medium text-muted-foreground">
													JSON Spec
												</SheetTitle>
											}
											headerClassName="pr-12"
											parseError={parseError}
											onApply={handleApply}
											showGenerationLoading={showGenerationLoading}
											editorValue={editorValue}
											onChange={handleEditorChange}
											onKeyDown={handleEditorKeyDown}
											isGenerating={isGenerating}
										/>
									</SheetContent>
								</Sheet>
							) : (
								showEditor &&
								!previewExpanded && (
									<div className="flex w-[400px] flex-col border-r">
										<CanvasSpecEditor
											title={
												<span className="text-sm font-medium text-muted-foreground">
													JSON Spec
												</span>
											}
											parseError={parseError}
											onApply={handleApply}
											showGenerationLoading={showGenerationLoading}
											editorValue={editorValue}
											onChange={handleEditorChange}
											onKeyDown={handleEditorKeyDown}
											isGenerating={isGenerating}
										/>
									</div>
								)
							)}

							{/* Preview Panel */}
							<div className="flex flex-1 flex-col">
								<div className="flex items-center justify-between border-b px-4 py-2">
									<div className="flex items-center gap-2">
										<span className="text-sm font-medium text-muted-foreground">
											Preview
										</span>
										{isGenerating && (
											<div className="flex items-center gap-1.5 text-xs text-muted-foreground">
												<Loader2 className="h-3 w-3 animate-spin" />
												Generating...
											</div>
										)}
									</div>
									<div className="flex items-center gap-1">
										<Button
											variant={showEditor ? "secondary" : "ghost"}
											size="sm"
											aria-label={showEditor ? "Hide JSON" : "Show JSON"}
											onClick={() => setShowEditor(!showEditor)}
										>
											<Code className="h-3.5 w-3.5 sm:mr-1.5" />
											<span className="hidden sm:inline">
												{showEditor ? "Hide JSON" : "Show JSON"}
											</span>
										</Button>
										{/* Hidden: expand/collapse button is redundant for now */}
										{/* <Button
										variant="ghost"
										size="icon"
										className="h-8 w-8"
										onClick={() =>
											setPreviewExpanded(
												!previewExpanded,
											)
										}
									>
										{previewExpanded ? (
											<Minimize2 className="h-3.5 w-3.5" />
										) : (
											<Maximize2 className="h-3.5 w-3.5" />
										)}
									</Button> */}
									</div>
								</div>

								{failure && (
									<div
										role="alert"
										className="flex items-center justify-between gap-3 border-b px-4 py-2 text-sm text-destructive"
									>
										<span>{failure.message}</span>
										<Button
											variant="outline"
											size="sm"
											disabled={!generationReady || isGenerating}
											onClick={() => void handleGenerate(failure.prompt)}
										>
											Retry
										</Button>
									</div>
								)}
								<div ref={previewRef} className="flex-1 overflow-auto p-6">
									{showGenerationLoading ? (
										<CanvasPreviewSkeleton />
									) : isDefaultSpec && !isGenerating ? (
										<CanvasEmptyState
											disabled={!generationReady}
											onSuggestionClick={(suggestion) => {
												void handleGenerate(suggestion);
											}}
										/>
									) : (
										<JSONUIProvider
											key={specStateKey}
											registry={registry}
											initialState={spec.state ?? {}}
										>
											<Renderer spec={spec} registry={registry} />
										</JSONUIProvider>
									)}
								</div>

								{isAuthenticated && !selectedProject && (
									<div
										role="alert"
										className="flex items-center justify-between gap-3 px-4 py-2 text-sm"
									>
										<span>
											{projectsLoadFailed
												? "Could not load the projects for this organization."
												: "This organization has no project to generate with."}
										</span>
										{projectsLoadFailed ||
										selectedOrganization?.kind === "chat" ? (
											<Button
												variant="outline"
												size="sm"
												onClick={() => router.refresh()}
											>
												Reload
											</Button>
										) : (
											<div className="flex shrink-0 gap-2">
												<Button
													variant="outline"
													size="sm"
													onClick={() => setIsNewProjectOpen(true)}
												>
													Create project
												</Button>
												<Button
													variant="ghost"
													size="sm"
													onClick={() => {
														rememberChatPlanChoice(true);
														handleSelectOrganization(null);
													}}
												>
													Use Chat plan
												</Button>
											</div>
										)}
									</div>
								)}
								{selectedOrganization?.kind !== "chat" && (
									<NewProjectDialog
										isOpen={isNewProjectOpen}
										setIsOpen={setIsNewProjectOpen}
										selectedOrganization={selectedOrganization}
										onProjectCreated={handleProjectCreated}
									/>
								)}
								{keyQuery.isError && (
									<div
										role="alert"
										className="flex items-center justify-between gap-3 px-4 py-2 text-sm"
									>
										<span>Could not prepare your project for generation.</span>
										<Button
											variant="outline"
											size="sm"
											onClick={() => {
												keyRetried.current = true;
												void keyQuery.refetch();
											}}
										>
											Retry
										</Button>
									</div>
								)}
								{/* Prompt input */}
								<CanvasPromptInput
									key={promptResetKey}
									disabled={!generationReady}
									isGenerating={isGenerating}
									onGenerate={(prompt) => {
										void handleGenerate(prompt);
									}}
									onStop={handleStop}
									promptRef={promptRef}
								/>
							</div>
						</div>
					</div>
				</div>
			</SidebarProvider>
			<Dialog open={showResetDialog} onOpenChange={setShowResetDialog}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Reset canvas?</DialogTitle>
						<DialogDescription>
							Your current canvas has content. Starting a new canvas will clear
							everything. This cannot be undone.
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button variant="outline" onClick={() => setShowResetDialog(false)}>
							Cancel
						</Button>
						<Button variant="destructive" onClick={handleResetCanvas}>
							Reset canvas
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
			<AuthDialog open={showAuthDialog} returnUrl={pathname} />
		</>
	);
}
